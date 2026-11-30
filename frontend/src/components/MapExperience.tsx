
import { useCallback, useEffect, useRef, useState } from "react";
import * as maplibregl from "maplibre-gl";
import mapWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";
import "./MapExperience.css";
import { api } from "../api/client";
import { MapNavigation } from "./MapNavigation";

maplibregl.setWorkerUrl(mapWorkerUrl);

type Category =
  | "food"
  | "cafe"
  | "fuel"
  | "parking"
  | "bike"
  | "beach"
  | "attraction"
  | "hotel"
  | "temple"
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

interface NavigationDestination {
  latitude: number;
  longitude: number;
  name: string;
}

const CATEGORIES: {
  value: Category;
  label: string;
  color: string;
}[] = [
  { value: "food", label: "Рестораны", color: "#e84393" },
  { value: "cafe", label: "Кафе", color: "#d99a38" },
  { value: "fuel", label: "Заправки", color: "#3989df" },
  { value: "parking", label: "Парковки", color: "#7778e8" },
  { value: "bike", label: "Байки", color: "#25a879" },
  { value: "beach", label: "Пляжи", color: "#1aa6ba" },
  { value: "attraction", label: "Достопримечательности", color: "#a15bd0" },
  { value: "hotel", label: "Отели", color: "#d97757" },
  { value: "temple", label: "Храмы", color: "#c49b45" },
  { value: "other", label: "Другое", color: "#8393a5" },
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
  return url;
}

function categoryInfo(category: Category) {
  return (
    CATEGORIES.find((item) => item.value === category) ??
    CATEGORIES[CATEGORIES.length - 1]
  );
}

export function MapExperience({ owner = false }: { owner?: boolean }) {
  const mapContainer = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const markerRef = useRef<maplibregl.Marker | null>(null);
  const pointMarkersRef = useRef<Map<number, maplibregl.Marker>>(new Map());
  const photoInputRef = useRef<HTMLInputElement>(null);

  const filteredPointsRef = useRef<MapPoint[]>([]);
  const addingRef = useRef(false);
  const selectRef = useRef<(id: number) => void>(() => {});
  const addPositionRef = useRef<(lat: number, lng: number) => void>(() => {});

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
  const [categoryMenuOpen, setCategoryMenuOpen] = useState(false);

  const [detailsOpen, setDetailsOpen] = useState(false);
  const [mapReady, setMapReady] = useState(false);

  // Точка назначения для встроенной навигации.
  const [navigationDestination, setNavigationDestination] =
    useState<NavigationDestination | null>(null);

  // Состояние раскрытия панели навигации.
  const [navigationPanelExpanded, setNavigationPanelExpanded] =
    useState(false);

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
        e instanceof Error ? e.message : "Не удалось загрузить места"
      );
    } finally {
      setLoading(false);
    }
  }, [owner]);

  useEffect(() => {
    void loadPoints();
  }, [loadPoints]);

  useEffect(() => {
    addingRef.current = adding;
  }, [adding]);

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

  filteredPointsRef.current = filtered;

  const selected =
    points.find((point) => point.id === selectedId) ?? null;

  useEffect(() => {
    selectRef.current = (id) => {
      setSelectedId(id);
      setDetailsOpen(true);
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

  // Обновление данных кластеров.
  useEffect(() => {
    const source = mapRef.current?.getSource(
      "map-points"
    ) as maplibregl.GeoJSONSource | undefined;

    source?.setData(toGeoJSON(filtered));
  }, [filtered]);

  // Создание карты.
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

    map.on("error", (event) => {
      console.error("[MapLibre]", event.error);

      setMapError(
        (current) =>
          current ||
          event.error?.message ||
          "Неизвестная ошибка загрузки карты"
      );
    });

    map.addControl(
      new maplibregl.GeolocateControl({
        positionOptions: {
          enableHighAccuracy: true,
        },
        trackUserLocation: true,
        showUserLocation: true,
        showAccuracyCircle: true,
      }),
      "bottom-right"
    );

    map.on("load", () => {
      map.addSource("map-points", {
        type: "geojson",
        data: toGeoJSON(filteredPointsRef.current),
        cluster: true,
        clusterMaxZoom: 14,
        clusterRadius: 48,
      });

      map.addLayer({
        id: "map-points-clusters",
        type: "circle",
        source: "map-points",
        filter: ["has", "point_count"],
        paint: {
          "circle-color": "#344c66",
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

      // Клик по кластеру увеличивает масштаб карты.
      map.on("click", "map-points-clusters", (event) => {
        const features = map.queryRenderedFeatures(event.point, {
          layers: ["map-points-clusters"],
        });

        const feature = features[0];
        if (!feature) return;

        const clusterId = feature.properties?.cluster_id;
        if (clusterId === undefined) return;

        const source = map.getSource(
          "map-points"
        ) as maplibregl.GeoJSONSource;

        source.getClusterExpansionZoom(Number(clusterId)).then((zoom) => {
          const coordinates = (
            feature.geometry as GeoJSON.Point
          ).coordinates;

          map.easeTo({
            center: coordinates as [number, number],
            zoom,
          });
        });
      });

      // Клик по свободному месту карты при добавлении точки.
      map.on("click", (event) => {
        const hits = map.queryRenderedFeatures(event.point, {
          layers: ["map-points-clusters"],
        });

        if (hits.length || !addingRef.current) return;

        addPositionRef.current(event.lngLat.lat, event.lngLat.lng);
      });

      map.on("mouseenter", "map-points-clusters", () => {
        map.getCanvas().style.cursor = "pointer";
      });

      map.on("mouseleave", "map-points-clusters", () => {
        map.getCanvas().style.cursor = "";
      });

      setMapReady(true);
    });

    return () => {
      pointMarkersRef.current.forEach((marker) => marker.remove());
      pointMarkersRef.current.clear();

      markerRef.current?.remove();
      markerRef.current = null;

      map.remove();
      mapRef.current = null;
      setMapReady(false);
    };
  }, []);

  // При переключении вкладок обновляем размеры карты.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || view !== "map") return;

    requestAnimationFrame(() => {
      map.resize();
    });
  }, [view]);

  // Обновляем размер карты при раскрытии и сворачивании навигации.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const frame = requestAnimationFrame(() => {
      map.resize();
    });

    return () => cancelAnimationFrame(frame);
  }, [navigationPanelExpanded]);

  // Фотографии в качестве маркеров.
  // При масштабе до 14 показываем кластеры, после 14 — отдельные маркеры.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    pointMarkersRef.current.forEach((marker) => marker.remove());
    pointMarkersRef.current.clear();

    const markers = new Map<number, maplibregl.Marker>();

    filtered.forEach((point) => {
      const categoryColor = categoryInfo(point.category).color;

      const element = document.createElement("button");
      element.type = "button";
      element.className = "map-photo-marker";
      element.setAttribute("aria-label", point.name);
      element.style.setProperty("--marker-color", categoryColor);

      if (point.photos?.[0]) {
        const img = document.createElement("img");
        img.src = photoUrl(point.photos[0]);
        img.alt = "";
        img.loading = "lazy";
        element.appendChild(img);
      } else {
        const placeholder = document.createElement("span");
        placeholder.className = "map-photo-marker-placeholder";
        placeholder.textContent = "⌖";
        element.appendChild(placeholder);
      }

      element.addEventListener("click", (event) => {
        event.stopPropagation();
        selectRef.current(point.id);
      });

      const marker = new maplibregl.Marker({
        element,
        anchor: "bottom",
      })
        .setLngLat([point.longitude, point.latitude])
        .addTo(map);

      markers.set(point.id, marker);
    });

    pointMarkersRef.current = markers;

    const updateMarkerVisibility = () => {
      const visible = map.getZoom() > 14;

      pointMarkersRef.current.forEach((marker) => {
        const element = marker.getElement();
        element.style.display = visible ? "" : "none";
      });
    };

    updateMarkerVisibility();
    map.on("zoom", updateMarkerVisibility);

    return () => {
      map.off("zoom", updateMarkerVisibility);

      pointMarkersRef.current.forEach((marker) => marker.remove());
      pointMarkersRef.current.clear();
    };
  }, [filtered, mapReady]);

  // Маркер, который владелец может перемещать при создании или редактировании.
  useEffect(() => {
    if (!formOpen || !owner || !mapRef.current) {
      markerRef.current?.remove();
      markerRef.current = null;
      return;
    }

    markerRef.current?.remove();

    const marker = new maplibregl.Marker({
      color:
        CATEGORIES.find((item) => item.value === form.category)?.color ||
        "#8393a5",
      draggable: true,
    })
      .setLngLat([form.longitude, form.latitude])
      .addTo(mapRef.current);

    marker.on("dragend", () => {
      const position = marker.getLngLat();

      setForm((current) => ({
        ...current,
        latitude: position.lat,
        longitude: position.lng,
      }));
    });

    markerRef.current = marker;

    mapRef.current.flyTo({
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
    form.category,
    owner,
  ]);

  const openNewPoint = () => {
    setForm({ ...EMPTY_FORM });
    setEditingId(null);
    setPhotoFiles([]);
    setCategoryMenuOpen(false);
    setAdding(true);
    setFormOpen(false);
    setDetailsOpen(false);
    setError("");
    setView("map");
  };

  const cancelAdding = () => {
    setAdding(false);
    setFormOpen(false);
    setPhotoFiles([]);
    setEditingId(null);
    setCategoryMenuOpen(false);

    if (photoInputRef.current) {
      photoInputRef.current.value = "";
    }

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
    setCategoryMenuOpen(false);
    setDetailsOpen(false);
    setFormOpen(true);
    setAdding(false);
  };

  const handlePhotoChange = (
    event: React.ChangeEvent<HTMLInputElement>
  ) => {
    const files = Array.from(event.target.files || []);
    setPhotoFiles(files.slice(0, 10));
  };

  const removePhoto = (index: number) => {
    setPhotoFiles((current) => current.filter((_, i) => i !== index));

    if (photoInputRef.current) {
      photoInputRef.current.value = "";
    }
  };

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
        saved = await api.post<MapPoint>("/owner/map-points", form);
        setEditingId(saved.id);
      }

      const remainingFiles = [...photoFiles];

      while (remainingFiles.length > 0) {
        const file = remainingFiles[0];
        const data = new FormData();

        data.append("file", file);

        await api.upload(`/owner/map-points/${saved.id}/photos`, data);

        remainingFiles.shift();
        setPhotoFiles([...remainingFiles]);
      }

      setFormOpen(false);
      setAdding(false);
      setPhotoFiles([]);
      setEditingId(null);
      setCategoryMenuOpen(false);

      if (photoInputRef.current) {
        photoInputRef.current.value = "";
      }

      markerRef.current?.remove();
      markerRef.current = null;

      await loadPoints();

      setSelectedId(saved.id);
      setDetailsOpen(true);

      mapRef.current?.flyTo({
        center: [saved.longitude, saved.latitude],
        zoom: 15,
      });
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Не удалось сохранить место"
      );
    } finally {
      setSaving(false);
    }
  };

  const deletePoint = async (point: MapPoint) => {
    if (!window.confirm(`Удалить место «${point.name}»?`)) return;

    try {
      await api.delete(`/owner/map-points/${point.id}`);

      setDetailsOpen(false);
      setSelectedId(null);

      await loadPoints();
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Не удалось удалить место"
      );
    }
  };

  // Открываем подробности, не меняя режим карты или списка.
  const showPoint = (point: MapPoint) => {
    setSelectedId(point.id);
    setDetailsOpen(true);
  };

  // Запускаем навигацию внутри приложения.
  const startNavigation = (point: MapPoint) => {
    setDetailsOpen(false);
    setView("map");
    setNavigationPanelExpanded(true);

    setNavigationDestination({
      latitude: point.latitude,
      longitude: point.longitude,
      name: point.name,
    });
  };

  const selectedCategory = categoryInfo(form.category);

  return (
    <div className="map-page">
      <header className="map-header">
        <div>
          <div className="map-eyebrow">
            {owner ? "УПРАВЛЕНИЕ ПАРКОМ" : "BIKE RENTAL"}
          </div>
          <h1>{owner ? "Точки на карте" : "Карта мест"}</h1>
          <p>
            {owner
              ? "Добавляйте места, которые полезны вашим клиентам"
              : "Полезные места рядом с вами"}
          </p>
        </div>
      </header>

      <div className="map-tools">
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Поиск места или адреса"
          aria-label="Поиск места или адреса"
        />

        <div className="map-categories">
          <button
            data-category="all"
            className={category === "all" ? "active" : ""}
            onClick={() => setCategory("all")}
          >
            Все
          </button>

          {CATEGORIES.map((item) => (
            <button
              key={item.value}
              data-category={item.value}
              className={category === item.value ? "active" : ""}
              onClick={() => setCategory(item.value)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {error && <div className="map-error">{error}</div>}

      <div className="map-workspace">
        <div className="map-canvas-wrap">
          <div ref={mapContainer} className="map-canvas" />

          {mapError && (
            <div className="map-error">
              <strong>Ошибка загрузки карты:</strong>
              <div>{mapError}</div>
            </div>
          )}

          {adding && owner && (
            <div className="map-hint">
              <span>
                Нажмите на карту, чтобы поставить точку. Маркер можно
                перемещать.
              </span>
              <button onClick={cancelAdding}>Отмена</button>
            </div>
          )}

          {/* Встроенная навигация поверх карты. */}
          {navigationDestination && mapRef.current && (
            <MapNavigation
              map={mapRef.current}
              destination={navigationDestination}
              onExpandedChange={setNavigationPanelExpanded}
              onFinish={() => {
                setNavigationDestination(null);
                setNavigationPanelExpanded(false);
              }}
            />
          )}
        </div>

        {view === "list" && (
          <div className="map-list">
            {loading ? (
              <div className="empty">Загрузка мест...</div>
            ) : filtered.length === 0 ? (
              <div className="empty">Места не найдены</div>
            ) : (
              filtered.map((point) => (
                <button
                  className="map-list-item"
                  key={point.id}
                  onClick={() => showPoint(point)}
                >
                  {point.photos[0] ? (
                    <img src={photoUrl(point.photos[0])} alt="" />
                  ) : (
                    <div className="map-list-placeholder">⌖</div>
                  )}

                  <span>
                    <strong>{point.name}</strong>
                    <small>
                      {point.address ||
                        categoryInfo(point.category).label}
                    </small>
                  </span>

                  <b>›</b>
                </button>
              ))
            )}
          </div>
        )}
      </div>

      {/* Нижняя панель скрывается только при раскрытой навигации. */}
      {!navigationPanelExpanded && (
        <div className="map-bottom-bar">
          {owner && (
            <button className="map-add-button" onClick={openNewPoint}>
              <span>＋</span>
              Добавить точку
            </button>
          )}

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
        </div>
      )}

      {/* Подробная карточка места */}
      {detailsOpen && selected && (
        <div
          className="map-details-backdrop"
          onClick={() => setDetailsOpen(false)}
        >
          <section
            className="map-details"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="map-details-close"
              aria-label="Закрыть"
              onClick={() => setDetailsOpen(false)}
            >
              ×
            </button>

            {selected.photos.length > 0 && (
              <div className="map-details-gallery">
                {selected.photos.map((photo, index) => (
                  <img
                    key={`${photo}-${index}`}
                    src={photoUrl(photo)}
                    alt={`${selected.name} — фото ${index + 1}`}
                  />
                ))}
              </div>
            )}

            <div className="map-details-content">
              <div
                className="map-details-category"
                style={{
                  color: categoryInfo(selected.category).color,
                }}
              >
                {categoryInfo(selected.category).label}
              </div>

              <h2>{selected.name}</h2>

              {selected.address && (
                <div className="map-details-address">
                  <span>⌖</span>
                  {selected.address}
                </div>
              )}

              {selected.description && (
                <p className="map-details-description">
                  {selected.description}
                </p>
              )}

              <div className="map-details-coordinates">
                <span>Широта: {selected.latitude.toFixed(6)}</span>
                <span>Долгота: {selected.longitude.toFixed(6)}</span>
              </div>

              <div className="map-details-actions">
                <button
                  className="map-route-button"
                  onClick={() => startNavigation(selected)}
                >
                  Маршрут
                </button>

                {owner && (
                  <>
                    <button onClick={() => editPoint(selected)}>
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
          </section>
        </div>
      )}

      {/* Форма создания и редактирования */}
      {formOpen && owner && (
        <div className="map-modal-backdrop" onClick={cancelAdding}>
          <form
            className="map-modal"
            onSubmit={savePoint}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="map-modal-handle" />

            <h2>
              {editingId !== null ? "Изменить место" : "Новая точка"}
            </h2>

            <label>
              Название
              <input
                required
                maxLength={160}
                value={form.name}
                onChange={(e) =>
                  setForm({ ...form, name: e.target.value })
                }
              />
            </label>

            <label className="map-category-field">
              Категория
              <button
                type="button"
                className="map-category-trigger"
                aria-haspopup="listbox"
                aria-expanded={categoryMenuOpen}
                onClick={() => setCategoryMenuOpen((open) => !open)}
              >
                <span
                  className="map-category-dot"
                  style={{ backgroundColor: selectedCategory.color }}
                />
                <span>{selectedCategory.label}</span>
                <span className="map-category-chevron">
                  {categoryMenuOpen ? "⌃" : "⌄"}
                </span>
              </button>

              {categoryMenuOpen && (
                <div className="map-category-menu" role="listbox">
                  {CATEGORIES.map((item) => (
                    <button
                      key={item.value}
                      type="button"
                      role="option"
                      aria-selected={form.category === item.value}
                      className={
                        form.category === item.value ? "selected" : ""
                      }
                      onClick={() => {
                        setForm({ ...form, category: item.value });
                        setCategoryMenuOpen(false);
                      }}
                    >
                      <span
                        className="map-category-dot"
                        style={{ backgroundColor: item.color }}
                      />
                      <span>{item.label}</span>
                      {form.category === item.value && (
                        <span className="map-category-check">✓</span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </label>

            <label>
              Адрес
              <input
                maxLength={500}
                value={form.address}
                onChange={(e) =>
                  setForm({ ...form, address: e.target.value })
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
                  setForm({ ...form, description: e.target.value })
                }
              />
            </label>

            <div className="map-coordinates">
              <span>Широта: {form.latitude.toFixed(6)}</span>
              <span>Долгота: {form.longitude.toFixed(6)}</span>
            </div>

            <div className="map-photo-field">
              <span className="map-photo-label">
                Фотографии <small>до 10 на точку</small>
              </span>

              <input
                ref={photoInputRef}
                className="map-photo-input"
                type="file"
                accept="image/*"
                multiple
                onChange={handlePhotoChange}
              />

              <button
                type="button"
                className="map-photo-picker"
                onClick={() => photoInputRef.current?.click()}
              >
                <span className="map-photo-picker-icon">＋</span>
                <span>Выбрать фотографии</span>
              </button>

              {photoFiles.length > 0 && (
                <div className="map-photo-selected">
                  <div className="map-photo-count">
                    Выбрано: {photoFiles.length} из 10
                  </div>

                  {photoFiles.map((file, index) => (
                    <div
                      className="map-photo-file"
                      key={`${file.name}-${index}`}
                    >
                      <span className="map-photo-file-name">
                        {file.name}
                      </span>
                      <button
                        type="button"
                        aria-label={`Убрать ${file.name}`}
                        onClick={() => removePhoto(index)}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="map-modal-actions">
              <button
                type="button"
                onClick={cancelAdding}
                disabled={saving}
              >
                Отмена
              </button>

              <button type="submit" disabled={saving}>
                {saving ? "Сохранение..." : "Сохранить"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
