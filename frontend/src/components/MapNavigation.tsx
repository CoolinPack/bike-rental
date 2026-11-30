
import { useCallback, useEffect, useRef, useState } from "react";
import type { PointerEvent } from "react";
import * as maplibregl from "maplibre-gl";
import type { Feature, LineString } from "geojson";
import "./MapNavigation.css";

type TravelMode = "bicycle" | "pedestrian";

type ValhallaManeuver = {
  instruction?: string;
  verbal_pre_transition_instruction?: string;
  length?: number;
  time?: number;
};

type RouteShape =
  | string
  | {
      type?: "LineString";
      coordinates?: [number, number][];
    };

type ValhallaResponse = {
  trip?: {
    status?: number;
    status_message?: string;
    summary?: {
      length?: number;
      time?: number;
    };
    legs?: Array<{
      shape?: RouteShape;
      maneuvers?: ValhallaManeuver[];
    }>;
  };
  error?: string;
  error_code?: number;
};

type Props = {
  map: maplibregl.Map;
  destination: {
    latitude: number;
    longitude: number;
    name: string;
  };
  onExpandedChange: (expanded: boolean) => void;
  onFinish: () => void;
};

const ROUTE_SOURCE = "bike-rental-navigation-route";
const ROUTE_LAYER = "bike-rental-navigation-route-line";

function formatDistance(km: number) {
  if (km < 1) {
    return `${Math.round(km * 1000)} м`;
  }

  return `${km.toFixed(1).replace(".", ",")} км`;
}

function formatDuration(seconds: number) {
  const minutes = Math.max(1, Math.round(seconds / 60));

  if (minutes < 60) {
    return `${minutes} мин`;
  }

  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;

  return rest ? `${hours} ч ${rest} мин` : `${hours} ч`;
}

/**
 * Декодирует encoded polyline с точностью 6 знаков,
 * которую использует Valhalla.
 *
 * Результат: массив координат [longitude, latitude].
 */
function decodePolyline6(encoded: string): [number, number][] {
  const coordinates: [number, number][] = [];

  let index = 0;
  let latitude = 0;
  let longitude = 0;

  while (index < encoded.length) {
    let result = 0;
    let shift = 0;
    let byte: number;

    do {
      if (index >= encoded.length) {
        throw new Error("Повреждённые данные маршрута.");
      }

      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;

      if (shift > 30) {
        throw new Error("Некорректный формат координат маршрута.");
      }
    } while (byte >= 0x20);

    latitude += result & 1 ? ~(result >> 1) : result >> 1;

    result = 0;
    shift = 0;

    do {
      if (index >= encoded.length) {
        throw new Error("Повреждённые данные маршрута.");
      }

      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;

      if (shift > 30) {
        throw new Error("Некорректный формат координат маршрута.");
      }
    } while (byte >= 0x20);

    longitude += result & 1 ? ~(result >> 1) : result >> 1;

    coordinates.push([
      longitude / 1_000_000,
      latitude / 1_000_000,
    ]);
  }

  return coordinates;
}

function distanceMeters(
  a: GeolocationCoordinates,
  b: GeolocationCoordinates
) {
  const toRad = (value: number) => (value * Math.PI) / 180;

  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);

  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);

  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) *
      Math.cos(lat2) *
      Math.sin(dLon / 2) ** 2;

  return (
    6371000 *
    2 *
    Math.atan2(Math.sqrt(h), Math.sqrt(1 - h))
  );
}

function removeRouteFromMap(map: maplibregl.Map) {
  if (map.getLayer(ROUTE_LAYER)) {
    map.removeLayer(ROUTE_LAYER);
  }

  if (map.getSource(ROUTE_SOURCE)) {
    map.removeSource(ROUTE_SOURCE);
  }
}

function getRouteCoordinates(
  shape: RouteShape | undefined
): [number, number][] {
  if (!shape) {
    throw new Error("Сервер не вернул геометрию маршрута.");
  }

  let coordinates: [number, number][] | undefined;

  if (typeof shape === "string") {
    coordinates = decodePolyline6(shape);
  } else if (
    shape.type === "LineString" &&
    Array.isArray(shape.coordinates)
  ) {
    coordinates = shape.coordinates;
  }

  if (!coordinates || coordinates.length < 2) {
    throw new Error("Не удалось получить координаты маршрута.");
  }

  const valid = coordinates.every(
    (coordinate) =>
      Array.isArray(coordinate) &&
      coordinate.length >= 2 &&
      Number.isFinite(coordinate[0]) &&
      Number.isFinite(coordinate[1]) &&
      Math.abs(coordinate[0]) <= 180 &&
      Math.abs(coordinate[1]) <= 90
  );

  if (!valid) {
    throw new Error("Сервер вернул некорректные координаты маршрута.");
  }

  return coordinates;
}

export function MapNavigation({
  map,
  destination,
  onExpandedChange,
  onFinish,
}: Props) {
  const [mode, setMode] = useState<TravelMode>("bicycle");
  const [expanded, setExpanded] = useState(true);

  const [status, setStatus] = useState(
    "Получаем ваше местоположение…"
  );

  const [routeDistance, setRouteDistance] =
    useState<number | null>(null);

  const [routeTime, setRouteTime] =
    useState<number | null>(null);

  const [maneuver, setManeuver] = useState("");
  const [error, setError] = useState("");
  const [tracking, setTracking] = useState(false);

  const watchIdRef = useRef<number | null>(null);

  const positionMarkerRef =
    useRef<maplibregl.Marker | null>(null);

  const lastPositionRef =
    useRef<GeolocationPosition | null>(null);

  const lastRoutedAtRef = useRef(0);
  const lastAttemptAtRef = useRef(0);

  const requestRef = useRef(0);

  const modeRef = useRef<TravelMode>(mode);

  const activeRef = useRef(true);
  const trackingRef = useRef(false);
  const routeBuiltRef = useRef(false);
  const requestInFlightRef = useRef(false);

  const swipeStartYRef = useRef<number | null>(null);
  const suppressClickRef = useRef(false);

  // Сообщаем родительскому компоненту о состоянии панели.
  useEffect(() => {
    onExpandedChange(expanded);
  }, [expanded, onExpandedChange]);

  const handleGrabberPointerDown = (
    event: PointerEvent<HTMLButtonElement>
  ) => {
    swipeStartYRef.current = event.clientY;
    suppressClickRef.current = false;
  };

  const handleGrabberPointerUp = (
    event: PointerEvent<HTMLButtonElement>
  ) => {
    if (swipeStartYRef.current === null) return;

    const difference = event.clientY - swipeStartYRef.current;

    swipeStartYRef.current = null;

    if (Math.abs(difference) < 30) return;

    suppressClickRef.current = true;

    if (difference > 0) {
      setExpanded(false);
    } else {
      setExpanded(true);
    };
  };

  const handleGrabberClick = () => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }

    setExpanded((current) => !current);
  };

  // Синхронизируем режим для GPS-обработчика.
  useEffect(() => {
    modeRef.current = mode;

    const position = lastPositionRef.current;

    if (position && activeRef.current) {
      void drawRoute(position, mode);
    }
  }, [mode]);

  const clearRoute = useCallback(() => {
    removeRouteFromMap(map);

    routeBuiltRef.current = false;

    setRouteDistance(null);
    setRouteTime(null);
    setManeuver("");
  }, [map]);

  const drawRoute = useCallback(
    async (
      position: GeolocationPosition,
      selectedMode: TravelMode
    ) => {
      if (!activeRef.current) return;

      const requestId = ++requestRef.current;

      const start = {
        lat: position.coords.latitude,
        lon: position.coords.longitude,
      };

      requestInFlightRef.current = true;
      lastAttemptAtRef.current = Date.now();

      setStatus("Строим маршрут…");
      setError("");

      try {
        const response = await fetch(
          "https://valhalla1.openstreetmap.de/route",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              locations: [
                {
                  lat: start.lat,
                  lon: start.lon,
                },
                {
                  lat: destination.latitude,
                  lon: destination.longitude,
                },
              ],
              costing: selectedMode,
              units: "kilometers",
              language: "ru-RU",
              shape_format: "polyline6",
              directions_options: {
                units: "kilometers",
              },
            }),
          }
        );

        const responseText = await response.text();

        let data: ValhallaResponse;

        try {
          data = JSON.parse(responseText) as ValhallaResponse;
        } catch {
          throw new Error(
            `Сервис маршрутов вернул некорректный ответ (HTTP ${response.status}).`
          );
        }

        if (
          requestId !== requestRef.current ||
          !activeRef.current
        ) {
          return;
        }

        if (!response.ok) {
          const serverMessage =
            data.error ||
            data.trip?.status_message;

          throw new Error(
            serverMessage ||
              `Сервис маршрутов ответил ошибкой HTTP ${response.status}.`
          );
        }

        if (data.error) {
          throw new Error(data.error);
        }

        const trip = data.trip;
        const leg = trip?.legs?.[0];

        if (!trip || !leg) {
          throw new Error(
            trip?.status_message ||
              "Сервис не смог построить маршрут между этими точками."
          );
        }

        const coordinates = getRouteCoordinates(leg.shape);

        const feature: Feature<LineString> = {
          type: "Feature",
          properties: {},
          geometry: {
            type: "LineString",
            coordinates,
          },
        };

        removeRouteFromMap(map);

        map.addSource(ROUTE_SOURCE, {
          type: "geojson",
          data: feature,
        });

        map.addLayer({
          id: ROUTE_LAYER,
          type: "line",
          source: ROUTE_SOURCE,
          layout: {
            "line-cap": "round",
            "line-join": "round",
          },
          paint: {
            "line-color": "#2389ff",
            "line-width": 6,
            "line-opacity": 0.92,
          },
        });

        const bounds = coordinates.reduce(
          (result, coordinate) =>
            result.extend(coordinate as [number, number]),
          new maplibregl.LngLatBounds(
            coordinates[0],
            coordinates[0]
          )
        );

        map.fitBounds(bounds, {
          padding: {
            top: 100,
            right: 45,
            bottom: 240,
            left: 45,
          },
          maxZoom: 16,
          duration: 700,
        });

        const summary = trip.summary;

        setRouteDistance(summary?.length ?? null);
        setRouteTime(summary?.time ?? null);

        setManeuver(
          leg.maneuvers?.[0]?.instruction ||
            leg.maneuvers?.[0]
              ?.verbal_pre_transition_instruction ||
            "Следуйте по выделенному маршруту"
        );

        routeBuiltRef.current = true;
        lastRoutedAtRef.current = Date.now();

        setStatus("Маршрут построен");
        setError("");
      } catch (cause) {
        if (
          requestId !== requestRef.current ||
          !activeRef.current
        ) {
          return;
        }

        const message =
          cause instanceof Error
            ? cause.message
            : "Не удалось построить маршрут.";

        setError(message);
        setStatus("Не удалось построить маршрут");
      } finally {
        if (requestId === requestRef.current) {
          requestInFlightRef.current = false;
        }
      }
    },
    [
      destination.latitude,
      destination.longitude,
      map,
    ]
  );

  const handlePosition = useCallback(
    (position: GeolocationPosition) => {
      if (!activeRef.current) return;

      const previous = lastPositionRef.current;

      lastPositionRef.current = position;

      const lngLat: [number, number] = [
        position.coords.longitude,
        position.coords.latitude,
      ];

      if (!positionMarkerRef.current) {
        const element = document.createElement("div");

        element.className = "map-navigation-user-marker";

        positionMarkerRef.current =
          new maplibregl.Marker({
            element,
            anchor: "center",
          })
            .setLngLat(lngLat)
            .addTo(map);
      } else {
        positionMarkerRef.current.setLngLat(lngLat);
      }

      if (!trackingRef.current) {
        trackingRef.current = true;
        setTracking(true);

        map.easeTo({
          center: lngLat,
          zoom: Math.max(map.getZoom(), 15),
        });
      }

      const movedEnough =
        !previous ||
        distanceMeters(
          previous.coords,
          position.coords
        ) >= 80;

      const timeToRebuild =
        Date.now() - lastRoutedAtRef.current > 45000;

      const firstRouteNeeded =
        !routeBuiltRef.current &&
        Date.now() - lastAttemptAtRef.current > 10000;

      const shouldRebuild =
        firstRouteNeeded ||
        (routeBuiltRef.current &&
          (movedEnough || timeToRebuild));

      if (
        shouldRebuild &&
        !requestInFlightRef.current
      ) {
        void drawRoute(position, modeRef.current);
      }
    },
    [drawRoute, map]
  );

  // Запуск GPS и отслеживания положения.
  useEffect(() => {
    activeRef.current = true;

    if (!navigator.geolocation) {
      setError(
        "Геолокация не поддерживается этим устройством или браузером."
      );

      setStatus("Геолокация недоступна");

      return;
    }

    const onSuccess = (
      position: GeolocationPosition
    ) => {
      handlePosition(position);
    };

    const onError = (
      geoError: GeolocationPositionError
    ) => {
      const message =
        geoError.code === geoError.PERMISSION_DENIED
          ? "Нет доступа к геолокации. Разрешите доступ к местоположению в Telegram или настройках браузера."
          : geoError.code === geoError.TIMEOUT
            ? "Не удалось определить местоположение вовремя. Попробуйте ещё раз."
            : "Не удалось получить местоположение устройства.";

      setError(message);
      setStatus("Ожидаем геолокацию");
    };

    navigator.geolocation.getCurrentPosition(
      onSuccess,
      onError,
      {
        enableHighAccuracy: true,
        timeout: 20000,
        maximumAge: 5000,
      }
    );

    watchIdRef.current =
      navigator.geolocation.watchPosition(
        onSuccess,
        onError,
        {
          enableHighAccuracy: true,
          timeout: 20000,
          maximumAge: 3000,
        }
      );

    return () => {
      activeRef.current = false;

      requestRef.current += 1;
      requestInFlightRef.current = false;

      if (watchIdRef.current !== null) {
        navigator.geolocation.clearWatch(
          watchIdRef.current
        );

        watchIdRef.current = null;
      }

      positionMarkerRef.current?.remove();
      positionMarkerRef.current = null;

      removeRouteFromMap(map);
    };
  }, [handlePosition, map]);

  const finishNavigation = () => {
    activeRef.current = false;

    requestRef.current += 1;
    requestInFlightRef.current = false;

    if (watchIdRef.current !== null) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }

    positionMarkerRef.current?.remove();
    positionMarkerRef.current = null;

    trackingRef.current = false;
    routeBuiltRef.current = false;

    clearRoute();

    onFinish();
  };

  return (
    <section
      className={`map-navigation-panel ${
        expanded ? "expanded" : "collapsed"
      }`}
      aria-label="Навигация"
    >
      <button
        type="button"
        className="map-navigation-grabber"
        aria-label={
          expanded
            ? "Свернуть панель маршрута"
            : "Развернуть панель маршрута"
        }
        aria-expanded={expanded}
        onPointerDown={handleGrabberPointerDown}
        onPointerUp={handleGrabberPointerUp}
        onPointerCancel={() => {
          swipeStartYRef.current = null;
        }}
        onClick={handleGrabberClick}
      >
        <span />
      </button>

      {expanded ? (
        <>
          <div className="map-navigation-heading">
            <div>
              <span className="map-navigation-eyebrow">
                МАРШРУТ ДО МЕСТА
              </span>

              <strong>{destination.name}</strong>
            </div>

            <button
              type="button"
              className="map-navigation-close"
              aria-label="Свернуть навигацию"
              onClick={() => setExpanded(false)}
            >
              ×
            </button>
          </div>

          <div className="map-navigation-modes">
            <button
              type="button"
              className={mode === "bicycle" ? "active" : ""}
              onClick={() => setMode("bicycle")}
            >
              Велосипед
            </button>

            <button
              type="button"
              className={mode === "pedestrian" ? "active" : ""}
              onClick={() => setMode("pedestrian")}
            >
              Пешком
            </button>
          </div>

          <div className="map-navigation-summary">
            <div>
              <strong>
                {routeDistance === null
                  ? "—"
                  : formatDistance(routeDistance)}
              </strong>
              <span>Расстояние</span>
            </div>

            <div>
              <strong>
                {routeTime === null
                  ? "—"
                  : formatDuration(routeTime)}
              </strong>
              <span>В пути</span>
            </div>

            <div className="map-navigation-status">
              <span
                className={
                  tracking
                    ? "map-navigation-dot live"
                    : "map-navigation-dot"
                }
              />
              <span>{status}</span>
            </div>
          </div>

          {maneuver && (
            <div className="map-navigation-instruction">
              <span>↗</span>
              <p>{maneuver}</p>
            </div>
          )}

          {error && (
            <div className="map-navigation-error">
              {error}
            </div>
          )}

          <button
            type="button"
            className="map-navigation-stop"
            onClick={finishNavigation}
          >
            Завершить маршрут
          </button>

          <p className="map-navigation-note">
            GPS работает, пока Mini App открыт. Не закрывайте
            приложение во время поездки.
          </p>
        </>
      ) : (
        <button
          type="button"
          className="map-navigation-collapsed-info"
          onClick={() => setExpanded(true)}
        >
          <span className="map-navigation-collapsed-name">
            {destination.name}
          </span>

          <span className="map-navigation-collapsed-stats">
            {routeDistance === null
              ? "Маршрут строится"
              : formatDistance(routeDistance)}
            {" · "}
            {routeTime === null
              ? "—"
              : formatDuration(routeTime)}
          </span>

          <span className="map-navigation-collapsed-arrow">
            ⌃
          </span>
        </button>
      )}
    </section>
  );
}
