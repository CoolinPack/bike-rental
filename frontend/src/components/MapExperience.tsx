
import { useCallback, useEffect, useRef, useState } from "react";
import * as maplibregl from "maplibre-gl";
import mapWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";
import "./MapExperience.css";
import { api } from "../api/client";

// Явно подключаем Worker для MapLibre GL JS 6 + Vite.
maplibregl.setWorkerUrl(mapWorkerUrl);

type Category =
  | "food"
  | "cafe"
  | "fuel"
  | "parking"
  | "bike"
  | "beach"
  | "attraction"
  | "other";

interface MapPoint {
  id: number;
  park_id: number;
  name: string;
  description: string;
  address: string;
  category: Category;
  latitude: number;
  longitude: number;
  photos: string[];
  created_at: string;
}

interface PointForm {
  name: string;
  description: string;
  address: string;
  category: Category;
  latitude: number;
  longitude: number;
}

const CATEGORIES: { value: Category; label: string }[] = [
  { value: "food", label: "Рестораны" },
  { value: "cafe", label: "Кафе" },
  { value: "fuel", label: "Заправки" },
  { value: "parking", label: "Парковки" },
  { value: "bike", label: "Байки" },
  { value: "beach", label: "Пляжи" },
  { value: "attraction", label: "Достопримечательности" },
  { value: "other", label: "Другое" },
];

const EMPTY_FORM: PointForm = {
  name: "",
  description: "",
  address: "",
  category: "other",
  latitude: 12.2388,
  longitude: 109.1967,
};

function toGeoJSON(points: MapPoint[]): GeoJSON.FeatureCollection {
  return {
    type: "FeatureCollection",
    features: points.map((point) => ({
      type: "Feature",
      geometry: {
        type: "Point",
        coordinates: [point.longitude, point.latitude],
      },
      properties: {
        id: point.id,
        name: point.name,
        category: point.category,
      },
    })),
  };
}

function photoUrl(url: string) {
  if (url.startsWith("http://") || url.startsWith("https://")) {
    return url;
  }
  return url;
}

export function MapExperience({ owner = false }: { owner?: boolean }) {
  const mapContainer = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const markerRef = useRef<maplibregl.Marker | null>(null);

  const pointsRef = useRef<MapPoint[]>([]);
  const filteredPointsRef = useRef<MapPoint[]>([]);
  const addingRef = useRef(false);

  const selectRef = useRef<(id: number) => void>(() => {});
  const addPositionRef = useRef<(lat: number, lng: number) => void>(
    () => {}
  );

  const [points, setPoints] = useState<MapPoint[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);

  const [view, setView] = useState<"map" | "list">("map");
  const [category, setCategory] = useState<Category | "all">("all");
  const [search, setSearch] = useState("");

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [mapError, setMapError] = useState("");

  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState<PointForm>(EMPTY_FORM);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [formOpen, setFormOpen] = useState(false);

  const [saving, setSaving] = useState(false);
  const [photoFiles, setPhotoFiles] = useState<File[]>([]);

  const loadPoints = useCallback(async () => {
    setLoading(true);
    setError("");

    try {
      const data = await api.get<MapPoint[]>(
        owner ? "/owner/map-points" : "/client/map-points"
      );

      setPoints(data);

      setSelectedId((current) =>
        current && data.some((point) => point.id === current)
          ? current
          : data[0]?.id ?? null
      );
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "Не удалось загрузить места"
      );
    } finally {
      setLoading(false);
    }
  }, [owner]);

  useEffect(() => {
    void loadPoints();
  }, [loadPoints]);

  useEffect(() => {
    pointsRef.current = points;
  }, [points]);

  useEffect(() => {
    addingRef.current = adding;
  }, [adding]);

  useEffect(() => {
    selectRef.current = (id) => {
      setSelectedId(id);
    };

    addPositionRef.current = (lat, lng) => {
      setForm((current) => ({
        ...current,
        latitude: lat,
        longitude: lng,
      }));

      setEditingId(null);
      setPhotoFiles([]);
      setFormOpen(true);
    };
  }, []);

  // Фильтрация точек для карты и списка.
  const filtered = points.filter((point) => {
    const matchesCategory =
      category === "all" || point.category === category;

    const query = search.trim().toLowerCase();

    const matchesSearch =
      !query ||
      point.name.toLowerCase().includes(query) ||
      point.address.toLowerCase().includes(query);

    return matchesCategory && matchesSearch;
  });

  // Сохраняем актуальный результат фильтрации для MapLibre.
  filteredPointsRef.current = filtered;

  // Обновляем маркеры карты при изменении поиска или категории.
  useEffect(() => {
    const map = mapRef.current;

    const source = map?.getSource(
      "map-points"
    ) as maplibregl.GeoJSONSource | undefined;

    source?.setData(toGeoJSON(filtered));
  }, [filtered]);

  const selected =
    points.find((point) => point.id === selectedId) ?? null;

  // Инициализация карты.
  useEffect(() => {
    if (!mapContainer.current || mapRef.current) return;

    const map = new maplibregl.Map({
      container: mapContainer.current,
      style: "https://tiles.openfreemap.org/styles/liberty",
      center: [109.1967, 12.2388],
      zoom: 12,
      attributionControl: { compact: true },
    });

    mapRef.current = map;

    // Диагностика ошибок загрузки карты, стиля и тайлов.
    map.on("error", (event) => {
      console.error("[MapLibre]", event.error);

      setMapError((current) =>
        current ||
        event.error?.message ||
        "Неизвестная ошибка загрузки карты"
      );
    });

    map.addControl(
      new maplibregl.NavigationControl(),
      "top-right"
    );

    map.on("load", () => {
      map.addSource("map-points", {
        type: "geojson",
        data: toGeoJSON(filteredPointsRef.current),
        cluster: true,
        clusterMaxZoom: 14,
        clusterRadius: 48,
      });

      // Кластеры.
      map.addLayer({
        id: "map-points-clusters",
        type: "circle",
        source: "map-points",
        filter: ["has", "point_count"],
        paint: {
          "circle-color": "#202b38",
          "circle-radius": [
            "step",
            ["get", "point_count"],
            18,
            10,
            23,
            30,
            29,
          ],
          "circle-stroke-width": 3,
          "circle-stroke-color": "#ffffff",
        },
      });

      // Количество точек в кластере.
      map.addLayer({
        id: "map-points-cluster-count",
        type: "symbol",
        source: "map-points",
        filter: ["has", "point_count"],
        layout: {
          "text-field": "{point_count_abbreviated}",
          "text-size": 12,
        },
        paint: {
          "text-color": "#ffffff",
        },
      });

      // Одиночные точки.
      map.addLayer({
        id: "map-points-single",
        type: "circle",
        source: "map-points",
        filter: ["!", ["has", "point_count"]],
        paint: {
          "circle-color": "#e6a23c",
          "circle-radius": 9,
          "circle-stroke-width": 3,
          "circle-stroke-color": "#ffffff",
        },
      });

      // Раскрытие кластера.
      map.on(
        "click",
        "map-points-clusters",
        (event: maplibregl.MapLayerMouseEvent) => {
          const features = map.queryRenderedFeatures(event.point, {
            layers: ["map-points-clusters"],
          });

          const feature = features[0];
          if (!feature) return;

          const clusterId = feature.properties?.cluster_id;

          const source = map.getSource(
            "map-points"
          ) as maplibregl.GeoJSONSource;

          source
            .getClusterExpansionZoom(clusterId)
            .then((zoom: number) => {
              const coordinates = (
                feature.geometry as GeoJSON.Point
              ).coordinates;

              map.easeTo({
                center: coordinates as [number, number],
                zoom,
              });
            });
        }
      );

      // Выбор отдельной точки.
      map.on(
        "click",
        "map-points-single",
        (event: maplibregl.MapLayerMouseEvent) => {
          const feature = map.queryRenderedFeatures(event.point, {
            layers: ["map-points-single"],
          })[0];

          const id = Number(feature?.properties?.id);

          if (id) {
            selectRef.current(id);
          }
        }
      );

      // Добавление точки нажатием на карту.
      map.on("click", (event: maplibregl.MapMouseEvent) => {
        const hits = map.queryRenderedFeatures(event.point, {
          layers: [
            "map-points-clusters",
            "map-points-single",
          ],
        });

        if (hits.length || !addingRef.current) return;

        addPositionRef.current(
          event.lngLat.lat,
          event.lngLat.lng
        );
      });

      map.on("mouseenter", "map-points-single", () => {
        map.getCanvas().style.cursor = "pointer";
      });

      map.on("mouseleave", "map-points-single", () => {
        map.getCanvas().style.cursor = "";
      });
    });

    return () => {
      markerRef.current?.remove();
      markerRef.current = null;

      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Изменение размеров карты при переключении представления.
  useEffect(() => {
    const map = mapRef.current;

    if (!map) return;

    if (view === "map") {
      requestAnimationFrame(() => map.resize());
    }
  }, [view]);

  // Маркер редактируемой точки.
  useEffect(() => {
    if (!formOpen || !owner) {
      markerRef.current?.remove();
      markerRef.current = null;
      return;
    }

    markerRef.current?.remove();

    const marker = new maplibregl.Marker({
      color: "#e6a23c",
      draggable: true,
    })
      .setLngLat([form.longitude, form.latitude])
      .addTo(mapRef.current!);

    marker.on("dragend", () => {
      const position = marker.getLngLat();

      setForm((current) => ({
        ...current,
        latitude: position.lat,
        longitude: position.lng,
      }));
    });

    markerRef.current = marker;

    mapRef.current?.flyTo({
      center: [form.longitude, form.latitude],
      zoom: 15,
    });

    return () => {
      marker.remove();

      if (markerRef.current === marker) {
        markerRef.current = null;
      }
    };
  }, [
    formOpen,
    form.latitude,
    form.longitude,
    owner,
  ]);

  const openNewPoint = () => {
    setForm({ ...EMPTY_FORM });
    setEditingId(null);
    setPhotoFiles([]);
    setAdding(true);
    setFormOpen(false);
    setError("");
  };

  const cancelAdding = () => {
    setAdding(false);
    setFormOpen(false);
    setPhotoFiles([]);
    setEditingId(null);

    markerRef.current?.remove();
    markerRef.current = null;
  };

  const editPoint = (point: MapPoint) => {
    setForm({
      name: point.name,
      description: point.description,
      address: point.address,
      category: point.category,
      latitude: point.latitude,
      longitude: point.longitude,
    });

    setEditingId(point.id);
    setPhotoFiles([]);
    setFormOpen(true);
    setAdding(false);
  };

  // Создание / редактирование точки и загрузка фотографий.
  const savePoint = async (event: React.FormEvent) => {
    event.preventDefault();

    if (!form.name.trim()) return;

    setSaving(true);
    setError("");

    try {
      let saved: MapPoint;

      if (editingId !== null) {
        saved = await api.patch<MapPoint>(
          `/owner/map-points/${editingId}`,
          form
        );
      } else {
        saved = await api.post<MapPoint>(
          "/owner/map-points",
          form
        );

        // Сохраняем ID сразу после создания.
        // При повторной попытке будет PATCH, а не POST.
        setEditingId(saved.id);
      }

      const remainingFiles = [...photoFiles];

      while (remainingFiles.length > 0) {
        const file = remainingFiles[0];
        const data = new FormData();

        data.append("file", file);

        await api.upload(
          `/owner/map-points/${saved.id}/photos`,
          data
        );

        // Удаляем файл из очереди только после успешной загрузки.
        remainingFiles.shift();
        setPhotoFiles([...remainingFiles]);
      }

      setFormOpen(false);
      setAdding(false);
      setPhotoFiles([]);
      setEditingId(null);

      markerRef.current?.remove();
      markerRef.current = null;

      await loadPoints();

      setSelectedId(saved.id);

      mapRef.current?.flyTo({
        center: [saved.longitude, saved.latitude],
        zoom: 15,
      });
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "Не удалось сохранить место"
      );
    } finally {
      setSaving(false);
    }
  };

  const deletePoint = async (point: MapPoint) => {
    if (!window.confirm(`Удалить место «${point.name}»?`)) {
      return;
    }

    try {
      await api.delete(
        `/owner/map-points/${point.id}`
      );

      await loadPoints();
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "Не удалось удалить место"
      );
    }
  };

  const showPoint = (point: MapPoint) => {
    setSelectedId(point.id);
    setView("map");

    mapRef.current?.flyTo({
      center: [point.longitude, point.latitude],
      zoom: 15,
    });
  };

  return (
    <div className="map-page">
      <header className="map-header">
        <div>
          <div className="map-eyebrow">
            {owner ? "УПРАВЛЕНИЕ ПАРКОМ" : "BIKE RENTAL"}
          </div>

          <h1>
            {owner ? "Точки на карте" : "Карта мест"}
          </h1>

          <p>
            {owner
              ? "Добавляйте места, которые полезны вашим клиентам"
              : "Полезные места рядом с вами"}
          </p>
        </div>

        <div className="map-view-switch">
          <button
            className={view === "map" ? "active" : ""}
            onClick={() => setView("map")}
          >
            Карта
          </button>

          <button
            className={view === "list" ? "active" : ""}
            onClick={() => setView("list")}
          >
            Список
          </button>
        </div>
      </header>

      <div className="map-tools">
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Поиск места или адреса"
        />

        <div className="map-categories">
          <button
            className={category === "all" ? "active" : ""}
            onClick={() => setCategory("all")}
          >
            Все
          </button>

          {CATEGORIES.map((item) => (
            <button
              key={item.value}
              className={
                category === item.value ? "active" : ""
              }
              onClick={() => setCategory(item.value)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="map-error">
          {error}
        </div>
      )}

      <div className="map-workspace">
        <div
          className="map-canvas-wrap"
          style={{
            display: view === "map" ? "block" : "none",
          }}
        >
          <div
            ref={mapContainer}
            className="map-canvas"
          />

          {mapError && (
            <div
              style={{
                position: "absolute",
                top: 12,
                left: 12,
                right: 12,
                zIndex: 20,
                padding: 12,
                background: "#fff0f0",
                color: "#9b2020",
                borderRadius: 10,
                fontSize: 12,
                overflowWrap: "anywhere",
                boxShadow: "0 2px 10px rgba(0,0,0,0.12)",
              }}
            >
              <strong>Ошибка загрузки карты:</strong>
              <div>{mapError}</div>
            </div>
          )}

          {adding && (
            <div className="map-hint">
              Нажмите на карту, чтобы поставить точку.
              Маркер можно перемещать.

              <button onClick={cancelAdding}>
                Отмена
              </button>
            </div>
          )}
        </div>

        {view === "list" && (
          <div className="map-list">
            {loading ? (
              <div className="empty">
                Загрузка мест...
              </div>
            ) : filtered.length === 0 ? (
              <div className="empty">
                Места не найдены
              </div>
            ) : (
              filtered.map((point) => (
                <button
                  className="map-list-item"
                  key={point.id}
                  onClick={() => showPoint(point)}
                >
                  {point.photos[0] ? (
                    <img
                      src={photoUrl(point.photos[0])}
                      alt=""
                    />
                  ) : (
                    <div className="map-list-placeholder">
                      ⌖
                    </div>
                  )}

                  <span>
                    <strong>{point.name}</strong>

                    <small>
                      {point.address ||
                        CATEGORIES.find(
                          (c) => c.value === point.category
                        )?.label}
                    </small>
                  </span>

                  <b>›</b>
                </button>
              ))
            )}
          </div>
        )}

        {view === "map" && selected && (
          <div className="map-place-card">
            {selected.photos[0] && (
              <img
                className="map-place-photo"
                src={photoUrl(selected.photos[0])}
                alt={selected.name}
              />
            )}

            <div className="map-place-content">
              <div className="map-place-category">
                {CATEGORIES.find(
                  (c) => c.value === selected.category
                )?.label}
              </div>

              <strong>{selected.name}</strong>

              {selected.address && (
                <p>{selected.address}</p>
              )}

              {selected.description && (
                <p>{selected.description}</p>
              )}

              <div className="map-place-actions">
                <button
                  className="map-route-button"
                  onClick={() =>
                    window.open(
                      `https://www.google.com/maps/dir/?api=1&destination=${selected.latitude},${selected.longitude}`,
                      "_blank",
                      "noopener,noreferrer"
                    )
                  }
                >
                  Построить маршрут
                </button>

                {owner && (
                  <>
                    <button
                      onClick={() => editPoint(selected)}
                    >
                      Изменить
                    </button>

                    <button
                      className="danger"
                      onClick={() => void deletePoint(selected)}
                    >
                      Удалить
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        )}

        {view === "map" && !selected && !loading && (
          <div className="map-empty-card">
            {filtered.length === 0
              ? "Места не найдены"
              : "Пока нет добавленных мест"}
          </div>
        )}
      </div>

      {owner && (
        <button
          className="map-add-button"
          onClick={openNewPoint}
        >
          <span>＋</span> Добавить точку
        </button>
      )}

      {formOpen && owner && (
        <div
          className="map-modal-backdrop"
          onClick={cancelAdding}
        >
          <form
            className="map-modal"
            onSubmit={savePoint}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="map-modal-handle" />

            <h2>
              {editingId
                ? "Изменить место"
                : "Новая точка"}
            </h2>

            <label>
              Название

              <input
                required
                maxLength={160}
                value={form.name}
                onChange={(e) =>
                  setForm({
                    ...form,
                    name: e.target.value,
                  })
                }
              />
            </label>

            <label>
              Категория

              <select
                value={form.category}
                onChange={(e) =>
                  setForm({
                    ...form,
                    category: e.target.value as Category,
                  })
                }
              >
                {CATEGORIES.map((c) => (
                  <option
                    key={c.value}
                    value={c.value}
                  >
                    {c.label}
                  </option>
                ))}
              </select>
            </label>

            <label>
              Адрес

              <input
                maxLength={500}
                value={form.address}
                onChange={(e) =>
                  setForm({
                    ...form,
                    address: e.target.value,
                  })
                }
              />
            </label>

            <label>
              Описание

              <textarea
                rows={3}
                maxLength={5000}
                value={form.description}
                onChange={(e) =>
                  setForm({
                    ...form,
                    description: e.target.value,
                  })
                }
              />
            </label>

            <div className="map-coordinates">
              <span>
                Широта: {form.latitude.toFixed(6)}
              </span>

              <span>
                Долгота: {form.longitude.toFixed(6)}
              </span>
            </div>

            <label>
              Фотографии (до 10 на точку)

              <input
                type="file"
                accept="image/*"
                multiple
                onChange={(e) =>
                  setPhotoFiles(
                    Array.from(e.target.files || []).slice(
                      0,
                      Math.max(0, 10)
                    )
                  )
                }
              />
            </label>

            {photoFiles.length > 0 && (
              <small>
                Выбрано файлов: {photoFiles.length}
              </small>
            )}

            <div className="map-modal-actions">
              <button
                type="button"
                onClick={cancelAdding}
                disabled={saving}
              >
                Отмена
              </button>

              <button
                type="submit"
                disabled={saving}
              >
                {saving ? "Сохранение..." : "Сохранить"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
