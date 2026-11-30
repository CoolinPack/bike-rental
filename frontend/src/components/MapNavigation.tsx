import { useCallback, useEffect, useRef, useState } from "react";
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

type ValhallaResponse = {
  trip?: {
    summary?: {
      length?: number;
      time?: number;
    };
    legs?: Array<{
      shape?: {
        type?: "LineString";
        coordinates?: [number, number][];
      };
      maneuvers?: ValhallaManeuver[];
    }>;
  };
  error?: string;
  error_code?: number;
};

type Props = {
  map: maplibregl.Map;
  destination: { latitude: number; longitude: number; name: string };
  onClose: () => void;
};

const ROUTE_SOURCE = "bike-rental-navigation-route";
const ROUTE_LAYER = "bike-rental-navigation-route-line";

function formatDistance(km: number) {
  if (km < 1) return `${Math.round(km * 1000)} м`;
  return `${km.toFixed(1).replace(".", ",")} км`;
}

function formatDuration(seconds: number) {
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes} мин`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} ч ${rest} мин` : `${hours} ч`;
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
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

export function MapNavigation({ map, destination, onClose }: Props) {
  const [mode, setMode] = useState<TravelMode>("bicycle");
  const [status, setStatus] = useState("Получаем ваше местоположение…");
  const [routeDistance, setRouteDistance] = useState<number | null>(null);
  const [routeTime, setRouteTime] = useState<number | null>(null);
  const [maneuver, setManeuver] = useState("");
  const [error, setError] = useState("");
  const [tracking, setTracking] = useState(false);

  const watchIdRef = useRef<number | null>(null);
  const positionMarkerRef = useRef<maplibregl.Marker | null>(null);
  const lastPositionRef = useRef<GeolocationPosition | null>(null);
  const lastRoutedAtRef = useRef(0);
  const requestRef = useRef(0);
  const modeRef = useRef(mode);
  const activeRef = useRef(true);

  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  const clearRoute = useCallback(() => {
    if (map.getLayer(ROUTE_LAYER)) map.removeLayer(ROUTE_LAYER);
    if (map.getSource(ROUTE_SOURCE)) map.removeSource(ROUTE_SOURCE);
    setRouteDistance(null);
    setRouteTime(null);
    setManeuver("");
  }, [map]);

  const drawRoute = useCallback(
    async (position: GeolocationPosition, selectedMode: TravelMode) => {
      const requestId = ++requestRef.current;
      const start = {
        lat: position.coords.latitude,
        lon: position.coords.longitude,
      };

      setStatus("Строим маршрут…");
      setError("");

      try {
        const response = await fetch("https://valhalla1.openstreetmap.de/route", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            locations: [
              { lat: start.lat, lon: start.lon },
              { lat: destination.latitude, lon: destination.longitude },
            ],
            costing: selectedMode,
            units: "kilometers",
            language: "ru-RU",
            shape_format: "geojson",
            directions_options: { units: "kilometers" },
          }),
        });

        if (!response.ok) {
          throw new Error(
            response.status === 429
              ? "Сервис маршрутов временно перегружен. Попробуйте позже."
              : `Сервис маршрутов ответил ошибкой ${response.status}.`
          );
        }

        const data = (await response.json()) as ValhallaResponse;
        if (requestId !== requestRef.current || !activeRef.current) return;

        const trip = data.trip;
        const leg = trip?.legs?.[0];
        const coordinates = leg?.shape?.coordinates;

        if (!coordinates || coordinates.length < 2) {
          throw new Error(data.error || "Не удалось построить маршрут до этой точки.");
        }

        const feature: Feature<LineString> = {
          type: "Feature",
          properties: {},
          geometry: { type: "LineString", coordinates },
        };

        clearRoute();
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
            coordinates[0] as [number, number],
            coordinates[0] as [number, number]
          )
        );

        map.fitBounds(bounds, {
          padding: { top: 100, right: 45, bottom: 240, left: 45 },
          maxZoom: 16,
          duration: 700,
        });

        const summary = trip?.summary;
        setRouteDistance(summary?.length ?? null);
        setRouteTime(summary?.time ?? null);
        setManeuver(
          leg?.maneuvers?.[0]?.instruction ||
            leg?.maneuvers?.[0]?.verbal_pre_transition_instruction ||
            "Следуйте по выделенному маршруту"
        );
        setStatus("Маршрут построен");
        lastRoutedAtRef.current = Date.now();
      } catch (cause) {
        if (requestId !== requestRef.current || !activeRef.current) return;
        setError(
          cause instanceof Error
            ? cause.message
            : "Не удалось построить маршрут."
        );
        setStatus("Не удалось построить маршрут");
      }
    },
    [clearRoute, destination.latitude, destination.longitude, map]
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
        positionMarkerRef.current = new maplibregl.Marker({
          element,
          anchor: "center",
        })
          .setLngLat(lngLat)
          .addTo(map);
      } else {
        positionMarkerRef.current.setLngLat(lngLat);
      }

      if (!tracking) {
        setTracking(true);
        map.easeTo({ center: lngLat, zoom: Math.max(map.getZoom(), 15) });
      }

      const movedEnough =
        !previous ||
        distanceMeters(previous.coords, position.coords) >= 80;
      const shouldRebuild =
        routeDistance === null ||
        movedEnough ||
        Date.now() - lastRoutedAtRef.current > 45000;

      if (shouldRebuild) {
        void drawRoute(position, modeRef.current);
      }
    },
    [drawRoute, map, routeDistance, tracking]
  );

  useEffect(() => {
    activeRef.current = true;

    if (!navigator.geolocation) {
      setError("Геолокация не поддерживается этим устройством или браузером.");
      setStatus("Геолокация недоступна");
      return;
    }

    const onSuccess = (position: GeolocationPosition) => {
      handlePosition(position);
    };

    const onError = (geoError: GeolocationPositionError) => {
      const message =
        geoError.code === geoError.PERMISSION_DENIED
          ? "Нет доступа к геолокации. Разрешите доступ к местоположению в Telegram или настройках браузера."
          : geoError.code === geoError.TIMEOUT
            ? "Не удалось определить местоположение вовремя. Попробуйте ещё раз."
            : "Не удалось получить местоположение устройства.";
      setError(message);
      setStatus("Ожидаем геолокацию");
    };

    navigator.geolocation.getCurrentPosition(onSuccess, onError, {
      enableHighAccuracy: true,
      timeout: 20000,
      maximumAge: 5000,
    });

    watchIdRef.current = navigator.geolocation.watchPosition(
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
      if (watchIdRef.current !== null) {
        navigator.geolocation.clearWatch(watchIdRef.current);
        watchIdRef.current = null;
      }
      positionMarkerRef.current?.remove();
      positionMarkerRef.current = null;
      clearRoute();
    };
  }, [clearRoute, handlePosition]);

  useEffect(() => {
    const position = lastPositionRef.current;
    if (position) void drawRoute(position, mode);
  }, [mode, drawRoute]);

  const stopNavigation = () => {
    activeRef.current = false;
    requestRef.current += 1;
    if (watchIdRef.current !== null) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }
    positionMarkerRef.current?.remove();
    positionMarkerRef.current = null;
    clearRoute();
    onClose();
  };

  return (
    <section className="map-navigation-panel" aria-label="Навигация">
      <div className="map-navigation-grabber" />
      <div className="map-navigation-heading">
        <div>
          <span className="map-navigation-eyebrow">МАРШРУТ ДО МЕСТА</span>
          <strong>{destination.name}</strong>
        </div>
        <button
          type="button"
          className="map-navigation-close"
          aria-label="Закрыть навигацию"
          onClick={stopNavigation}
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
            {routeDistance === null ? "—" : formatDistance(routeDistance)}
          </strong>
          <span>Расстояние</span>
        </div>
        <div>
          <strong>
            {routeTime === null ? "—" : formatDuration(routeTime)}
          </strong>
          <span>В пути</span>
        </div>
        <div className="map-navigation-status">
          <span className={tracking ? "map-navigation-dot live" : "map-navigation-dot"} />
          <span>{status}</span>
        </div>
      </div>

      {maneuver && (
        <div className="map-navigation-instruction">
          <span>↗</span>
          <p>{maneuver}</p>
        </div>
      )}

      {error && <div className="map-navigation-error">{error}</div>}

      <button
        type="button"
        className="map-navigation-stop"
        onClick={stopNavigation}
      >
        Завершить маршрут
      </button>
      <p className="map-navigation-note">
        GPS работает, пока Mini App открыт. Не закрывайте приложение во время поездки.
      </p>
    </section>
  );
}
