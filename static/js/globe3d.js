/**
 * SkyGuard 3D Globe Engine (MapLibre GL JS v5 WebGL Globe Projection)
 * 100% free basemap tiles (Esri Dark/Light Gray Canvas, Esri Satellite, OSM) — zero API key.
 * Clean, refined 3D Globe presentation matching the 2D color palette with subtle depth,
 * elegant curved FIR & Indonesia ID Box overlays, and crisp aircraft icons.
 */
(() => {
  const TILE_SOURCES = {
    dark: {
      base: ["https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}"],
      ref: ["https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}"],
      maxzoom: 16
    },
    light: {
      base: ["https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}"],
      ref: ["https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}"],
      maxzoom: 16
    },
    satellite: {
      base: ["https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"],
      ref: ["https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}"],
      maxzoom: 18
    },
    osm: {
      base: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
      ref: null,
      maxzoom: 19
    }
  };

  let globeMap = null;
  let isStyleReady = false;
  let currentBasemap = "dark";
  let pendingState = {
    flights: [],
    selectedIcao: null,
    firGeoJson: null,
    firVisible: true,
    indoBox: null,
    indoBoxVisible: false,
    trailCoords: []
  };
  let onSelectFlightCb = null;
  let hoverPopup = null;
  let eventsBound = false;

  // Balanced padding so the 3D Globe sits dead-center between top nav pills and bottom dock
  const GLOBE_PADDING = { top: 32, bottom: 82, left: 16, right: 16 };
  const DEFAULT_CENTER = [116.5, -3.5];
  const DEFAULT_ZOOM = 2.25;

  /**
   * Renders the exact 2D aerodynamic SVG silhouette from AircraftIcons.SVG_PATHS
   * onto a crisp high-DPI canvas with a subtle floating shadow for the 3D Globe.
   */
  function makeSvgPathIconCanvas(svgPathStr, fillColor, strokeColor, isSelected = false, isCritical = false) {
    const size = 72;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    const cx = size / 2;
    const cy = size / 2;

    if (isCritical) {
      ctx.beginPath();
      ctx.arc(cx, cy, 29, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(239, 68, 68, 0.22)";
      ctx.fill();
      ctx.strokeStyle = "#ef4444";
      ctx.lineWidth = 2.4;
      ctx.stroke();
    } else if (isSelected) {
      ctx.beginPath();
      ctx.arc(cx, cy, 29, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(250, 204, 21, 0.22)";
      ctx.fill();
      ctx.strokeStyle = "#facc15";
      ctx.lineWidth = 2.4;
      ctx.stroke();
    }

    // Scale 24x24 SVG viewBox cleanly into 48x48 centered inside 72x72 canvas
    const scale = 2.05;
    const offset = (size - 24 * scale) / 2;

    ctx.save();
    ctx.translate(offset, offset);
    ctx.scale(scale, scale);

    ctx.shadowColor = "rgba(2, 6, 23, 0.5)";
    ctx.shadowBlur = 4;
    ctx.shadowOffsetX = 1.5;
    ctx.shadowOffsetY = 2.5;

    const p2d = new Path2D(svgPathStr);
    ctx.fillStyle = fillColor;
    ctx.fill(p2d);

    ctx.shadowColor = "transparent";
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = 0.75;
    ctx.lineJoin = "round";
    ctx.stroke(p2d);
    ctx.restore();

    const imgData = ctx.getImageData(0, 0, size, size);
    return { width: size, height: size, data: new Uint8Array(imgData.data.buffer) };
  }

  // Soft Yellow -> Gold -> Warm Yellow-Orange altitude bands + Red selected target
  const ALT_BANDS = [
    ["gnd", "#94a3b8"],
    ["a1",  "#fff59d"], // < 5,000 ft (soft light yellow)
    ["a2",  "#ffee58"], // 5k - 15k ft (bright canary yellow)
    ["a3",  "#ffd54f"], // 15k - 25k ft (classic aviation gold)
    ["a4",  "#ffc107"], // 25k - 35k ft (warm golden amber)
    ["a5",  "#ffa726"]  // > 35,000 ft (soft yellow-orange)
  ];

  function getAltBand(altFt, onGround) {
    if (onGround) return ["gnd", "#94a3b8"];
    if (altFt == null) return ["a3", "#ffd54f"];
    if (altFt < 5000)  return ["a1", "#fff59d"];
    if (altFt < 15000) return ["a2", "#ffee58"];
    if (altFt < 25000) return ["a3", "#ffd54f"];
    if (altFt < 35000) return ["a4", "#ffc107"];
    return ["a5", "#ffa726"];
  }

  function registerAll2DIcons() {
    if (!globeMap) return;
    const paths = (typeof AircraftIcons !== "undefined" && AircraftIcons.SVG_PATHS) ? AircraftIcons.SVG_PATHS : null;
    if (!paths) return;

    Object.keys(paths).forEach((cat) => {
      const svgPath = paths[cat];
      ALT_BANDS.forEach(([band, fillCol]) => {
        const name = `sg-${cat}-${band}`;
        try {
          if (!globeMap.hasImage(name)) {
            globeMap.addImage(name, makeSvgPathIconCanvas(svgPath, fillCol, "#18181b", false, false), { pixelRatio: 2 });
          }
        } catch (e) {}
      });
      const specials = [
        [`sg-${cat}-sel`, "#ffe066", "#18181b", true, false],
        [`sg-${cat}-crit`, "#ef4444", "#ffffff", false, true]
      ];
      specials.forEach(([name, fill, stroke, isSel, isCrit]) => {
        try {
          if (!globeMap.hasImage(name)) {
            globeMap.addImage(name, makeSvgPathIconCanvas(svgPath, fill, stroke, isSel, isCrit), { pixelRatio: 2 });
          }
        } catch (e) {}
      });
    });
  }

  function buildStyle(basemapKey) {
    const key = TILE_SOURCES[basemapKey] ? basemapKey : "dark";
    const src = TILE_SOURCES[key];
    const sources = {
      "base-raster": {
        type: "raster",
        tiles: src.base,
        tileSize: 256,
        maxzoom: src.maxzoom
      }
    };
    const layers = [
      {
        id: "base-raster-layer",
        type: "raster",
        source: "base-raster"
      }
    ];

    if (src.ref) {
      sources["ref-raster"] = {
        type: "raster",
        tiles: src.ref,
        tileSize: 256,
        maxzoom: src.maxzoom
      };
      layers.push({
        id: "ref-raster-layer",
        type: "raster",
        source: "ref-raster",
        paint: { "raster-opacity": 0.72 }
      });
    }

    return {
      version: 8,
      glyphs: "https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf",
      projection: { type: "globe" },
      sky: {
        "sky-color": "#091529",
        "horizon-color": "#1e40af",
        "fog-color": "#0b1120",
        "atmosphere-blend": 0.45
      },
      sources,
      layers
    };
  }

  function buildFlightsGeoJson(flights, selectedIcao) {
    const paths = (typeof AircraftIcons !== "undefined" && AircraftIcons.SVG_PATHS) ? AircraftIcons.SVG_PATHS : {};
    const colors = (typeof AircraftIcons !== "undefined" && AircraftIcons.CATEGORY_COLORS) ? AircraftIcons.CATEGORY_COLORS : {};
    const features = [];
    for (let i = 0; i < flights.length; i++) {
      const f = flights[i];
      if (!Number.isFinite(f.lat) || !Number.isFinite(f.lon)) continue;
      const isSelected = selectedIcao && f.icao24 === selectedIcao;
      const isCritical = !!(f.is_emergency || f.max_severity === "critical");
      const rawCat = f.category || (f.is_military ? "military_general" : "airline");
      const cat = paths[rawCat] ? rawCat : (f.is_military ? "military_general" : "airline");
      const altFt = f.alt_ft != null ? Math.max(0, Math.round(f.alt_ft)) : 0;
      const [band, bandColor] = getAltBand(f.alt_ft, f.on_ground);

      let icon = `sg-${cat}-${band}`;
      let color = bandColor;
      if (isSelected) {
        icon = `sg-${cat}-sel`;
        color = "#fde047";
      } else if (isCritical) {
        icon = `sg-${cat}-crit`;
        color = "#ef4444";
      }

      features.push({
        type: "Feature",
        geometry: { type: "Point", coordinates: [f.lon, f.lat] },
        properties: {
          icao24: f.icao24 || "",
          callsign: f.callsign || f.icao24 || "UNKNOWN",
          model: f.desc || f.model || f.type || "",
          alt_ft: altFt,
          speed_kts: f.speed_kts != null ? Math.round(f.speed_kts) : 0,
          heading: Number.isFinite(f.heading) ? f.heading : 0,
          icon: icon,
          color: color,
          sortKey: isSelected ? 10 : (isCritical ? 8 : (f.is_military ? 5 : 1))
        }
      });
    }
    return { type: "FeatureCollection", features };
  }

  function buildIndoBoxGeoJson(box) {
    if (!box) return { type: "FeatureCollection", features: [] };
    return {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: {
            type: "Polygon",
            coordinates: [[
              [box.west, box.south],
              [box.east, box.south],
              [box.east, box.north],
              [box.west, box.north],
              [box.west, box.south]
            ]]
          },
          properties: {}
        }
      ]
    };
  }

  function buildTrailGeoJson(coords) {
    if (!Array.isArray(coords) || coords.length < 2) {
      return { type: "FeatureCollection", features: [] };
    }
    return {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: {
            type: "LineString",
            coordinates: coords.map(c => [c[1], c[0]])
          },
          properties: {}
        }
      ]
    };
  }

  function bindInteractionEvents() {
    if (!globeMap || eventsBound) return;
    eventsBound = true;

    const handleClick = (e) => {
      const feat = e.features && e.features[0];
      if (feat && feat.properties && feat.properties.icao24 && typeof onSelectFlightCb === "function") {
        onSelectFlightCb(feat.properties.icao24);
      }
    };

    const handleEnter = (e) => {
      globeMap.getCanvas().style.cursor = "pointer";
      const feat = e.features && e.features[0];
      if (!feat || !feat.properties) return;
      const p = feat.properties;
      const coords = feat.geometry.coordinates.slice();
      if (!hoverPopup && window.maplibregl) {
        hoverPopup = new window.maplibregl.Popup({
          closeButton: false,
          closeOnClick: false,
          offset: 12,
          className: "globe3d-popup"
        });
      }
      if (hoverPopup) {
        hoverPopup
          .setLngLat(coords)
          .setHTML(
            `<div class="g3d-tip"><strong>${p.callsign}</strong>${p.model ? `<span>${p.model}</span>` : ""}<em>${p.alt_ft.toLocaleString()} ft · ${p.speed_kts} kts</em></div>`
          )
          .addTo(globeMap);
      }
    };

    const handleLeave = () => {
      globeMap.getCanvas().style.cursor = "";
      if (hoverPopup) hoverPopup.remove();
    };

    ["flights-symbol-layer", "flights-circle-layer"].forEach((layerId) => {
      globeMap.on("click", layerId, handleClick);
      globeMap.on("mouseenter", layerId, handleEnter);
      globeMap.on("mouseleave", layerId, handleLeave);
    });
  }

  function setLayerVis(layerId, visible) {
    if (globeMap && globeMap.getLayer(layerId)) {
      globeMap.setLayoutProperty(layerId, "visibility", visible ? "visible" : "none");
    }
  }

  function setupOverlayLayers() {
    if (!globeMap) return;
    isStyleReady = true;

    // Register exact 2D aerodynamic SVG icons for all 17 aircraft categories
    registerAll2DIcons();

    // 1. Refined FIR Indonesia Airspace (whisper-light tint + soft glow + crisp dashed border)
    const firVis = pendingState.firVisible ? "visible" : "none";
    if (!globeMap.getSource("fir-source")) {
      globeMap.addSource("fir-source", {
        type: "geojson",
        data: pendingState.firGeoJson || { type: "FeatureCollection", features: [] }
      });
    }
    if (!globeMap.getLayer("fir-fill-layer")) {
      globeMap.addLayer({
        id: "fir-fill-layer",
        type: "fill",
        source: "fir-source",
        layout: { visibility: firVis },
        paint: {
          "fill-color": "#f97316",
          "fill-opacity": 0.035
        }
      });
    }
    if (!globeMap.getLayer("fir-glow-layer")) {
      globeMap.addLayer({
        id: "fir-glow-layer",
        type: "line",
        source: "fir-source",
        layout: { visibility: firVis },
        paint: {
          "line-color": "#f97316",
          "line-width": 4.5,
          "line-blur": 3.5,
          "line-opacity": 0.22
        }
      });
    }
    if (!globeMap.getLayer("fir-line-layer")) {
      globeMap.addLayer({
        id: "fir-line-layer",
        type: "line",
        source: "fir-source",
        layout: { visibility: firVis },
        paint: {
          "line-color": "#f97316",
          "line-width": 1.65,
          "line-opacity": 0.88,
          "line-dasharray": [5, 4]
        }
      });
    }

    // 2. Refined Indonesia 3° Outer Box (elegant soft glow + crisp dashed perimeter — no blocky wall)
    const boxVis = pendingState.indoBoxVisible ? "visible" : "none";
    if (!globeMap.getSource("indobox-source")) {
      globeMap.addSource("indobox-source", {
        type: "geojson",
        data: buildIndoBoxGeoJson(pendingState.indoBox)
      });
    }
    if (!globeMap.getLayer("indobox-fill-layer")) {
      globeMap.addLayer({
        id: "indobox-fill-layer",
        type: "fill",
        source: "indobox-source",
        layout: { visibility: boxVis },
        paint: {
          "fill-color": "#10b981",
          "fill-opacity": 0.02
        }
      });
    }
    if (!globeMap.getLayer("indobox-glow-layer")) {
      globeMap.addLayer({
        id: "indobox-glow-layer",
        type: "line",
        source: "indobox-source",
        layout: { visibility: boxVis },
        paint: {
          "line-color": "#10b981",
          "line-width": 4.5,
          "line-blur": 3.5,
          "line-opacity": 0.22
        }
      });
    }
    if (!globeMap.getLayer("indobox-line-layer")) {
      globeMap.addLayer({
        id: "indobox-line-layer",
        type: "line",
        source: "indobox-source",
        layout: { visibility: boxVis },
        paint: {
          "line-color": "#10b981",
          "line-width": 1.75,
          "line-opacity": 0.88,
          "line-dasharray": [6, 4]
        }
      });
    }

    // 3. Selected Aircraft Trail (clean soft glow + dashed line)
    if (!globeMap.getSource("trail-source")) {
      globeMap.addSource("trail-source", {
        type: "geojson",
        data: buildTrailGeoJson(pendingState.trailCoords)
      });
    }
    if (!globeMap.getLayer("trail-glow-layer")) {
      globeMap.addLayer({
        id: "trail-glow-layer",
        type: "line",
        source: "trail-source",
        paint: {
          "line-color": "#38bdf8",
          "line-width": 5,
          "line-blur": 4,
          "line-opacity": 0.28
        }
      });
    }
    if (!globeMap.getLayer("trail-line-layer")) {
      globeMap.addLayer({
        id: "trail-line-layer",
        type: "line",
        source: "trail-source",
        paint: {
          "line-color": "#7dd3fc",
          "line-width": 2.0,
          "line-opacity": 0.92,
          "line-dasharray": [3, 2]
        }
      });
    }

    // 4. Aircraft Markers (2D-matched colors + subtle halo + crisp rotated sprite)
    const flightData = buildFlightsGeoJson(pendingState.flights, pendingState.selectedIcao);
    if (!globeMap.getSource("flights-source")) {
      globeMap.addSource("flights-source", {
        type: "geojson",
        data: flightData
      });
    } else {
      globeMap.getSource("flights-source").setData(flightData);
    }

    if (!globeMap.getLayer("flights-circle-layer")) {
      globeMap.addLayer({
        id: "flights-circle-layer",
        type: "circle",
        source: "flights-source",
        paint: {
          "circle-radius": [
            "interpolate", ["linear"], ["zoom"],
            1, 3.0,
            3, 4.2,
            6, 5.5
          ],
          "circle-color": ["get", "color"],
          "circle-opacity": 0.26,
          "circle-blur": 0.4
        }
      });
    }

    if (!globeMap.getLayer("flights-symbol-layer")) {
      globeMap.addLayer({
        id: "flights-symbol-layer",
        type: "symbol",
        source: "flights-source",
        layout: {
          "icon-image": ["get", "icon"],
          "icon-size": [
            "interpolate", ["linear"], ["zoom"],
            1.2, 0.52,
            3.5, 0.72,
            7, 0.95
          ],
          "icon-rotate": ["get", "heading"],
          "icon-rotation-alignment": "map",
          "icon-pitch-alignment": "map",
          "icon-allow-overlap": true,
          "icon-ignore-placement": true,
          "symbol-sort-key": ["get", "sortKey"]
        }
      });
    }

    // Separate optional callsign label layer so aircraft icons NEVER depend on external font glyphs
    if (!globeMap.getLayer("flights-label-layer")) {
      globeMap.addLayer({
        id: "flights-label-layer",
        type: "symbol",
        source: "flights-source",
        layout: {
          "text-field": ["get", "callsign"],
          "text-font": ["Open Sans Regular"],
          "text-size": [
            "interpolate", ["linear"], ["zoom"],
            1.5, 8.5,
            4, 10,
            7, 11.5
          ],
          "text-offset": [0, 1.55],
          "text-anchor": "top",
          "text-allow-overlap": false,
          "symbol-sort-key": ["get", "sortKey"]
        },
        paint: {
          "text-color": "#f8fafc",
          "text-halo-color": "#020617",
          "text-halo-width": 1.3
        }
      });
    }

    bindInteractionEvents();
  }

  function init(containerId, options = {}) {
    if (options.flights) pendingState.flights = options.flights;
    if (options.selectedIcao !== undefined) pendingState.selectedIcao = options.selectedIcao;
    if (options.firGeoJson) pendingState.firGeoJson = options.firGeoJson;
    if (options.firVisible !== undefined) pendingState.firVisible = !!options.firVisible;
    if (options.indoBox) pendingState.indoBox = options.indoBox;
    if (options.indoBoxVisible !== undefined) pendingState.indoBoxVisible = !!options.indoBoxVisible;
    if (options.onSelectFlight) onSelectFlightCb = options.onSelectFlight;

    if (globeMap) return true;
    if (!window.maplibregl) {
      console.warn("[GLOBE3D] MapLibre GL JS not loaded.");
      return false;
    }

    currentBasemap = TILE_SOURCES[options.basemap] ? options.basemap : "dark";

    globeMap = new window.maplibregl.Map({
      container: containerId,
      style: buildStyle(currentBasemap),
      center: DEFAULT_CENTER,
      zoom: DEFAULT_ZOOM,
      pitch: 0,
      bearing: 0,
      antialias: true,
      attributionControl: false
    });

    globeMap.addControl(new window.maplibregl.NavigationControl({ visualizePitch: true }), "top-left");

    globeMap.on("style.load", setupOverlayLayers);
    globeMap.on("moveend", () => {
      try {
        const containerEl = globeMap.getContainer();
        if (!containerEl || containerEl.style.display === "none") return;
        const c = globeMap.getCenter();
        const z = globeMap.getZoom();
        if (c && Number.isFinite(c.lat) && Number.isFinite(c.lng) && Number.isFinite(z)) {
          const nextHash = `#@${c.lat.toFixed(4)},${c.lng.toFixed(4)},${z.toFixed(2)}z`;
          if (window.location.hash !== nextHash) {
            window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${nextHash}`);
          }
        }
      } catch (e) {}
    });
    globeMap.on("load", () => {
      if (!isStyleReady) setupOverlayLayers();
      globeMap.jumpTo({
        center: DEFAULT_CENTER,
        zoom: DEFAULT_ZOOM,
        pitch: 0,
        bearing: 0,
        padding: GLOBE_PADDING
      });
      setFlights(pendingState.flights, pendingState.selectedIcao);
    });
    return true;
  }

  function setBasemap(basemapKey) {
    const key = TILE_SOURCES[basemapKey] ? basemapKey : "dark";
    if (currentBasemap === key && isStyleReady) return;
    currentBasemap = key;
    if (!globeMap) return;

    if (!isStyleReady) {
      globeMap.setStyle(buildStyle(key), { diff: false });
      return;
    }

    // Swap raster basemap layers in-place BEFORE overlay layers so flights, FIR,
    // Indonesia Box, trail, and aircraft sprites NEVER disappear on theme switch!
    const src = TILE_SOURCES[key];
    const beforeId = globeMap.getLayer("fir-fill-layer")
      ? "fir-fill-layer"
      : (globeMap.getLayer("flights-circle-layer") ? "flights-circle-layer" : undefined);

    if (globeMap.getLayer("ref-raster-layer")) globeMap.removeLayer("ref-raster-layer");
    if (globeMap.getSource("ref-raster")) globeMap.removeSource("ref-raster");
    if (globeMap.getLayer("base-raster-layer")) globeMap.removeLayer("base-raster-layer");
    if (globeMap.getSource("base-raster")) globeMap.removeSource("base-raster");

    globeMap.addSource("base-raster", {
      type: "raster",
      tiles: src.base,
      tileSize: 256,
      maxzoom: src.maxzoom
    });
    globeMap.addLayer({
      id: "base-raster-layer",
      type: "raster",
      source: "base-raster"
    }, beforeId);

    if (src.ref) {
      globeMap.addSource("ref-raster", {
        type: "raster",
        tiles: src.ref,
        tileSize: 256,
        maxzoom: src.maxzoom
      });
      globeMap.addLayer({
        id: "ref-raster-layer",
        type: "raster",
        source: "ref-raster",
        paint: { "raster-opacity": 0.72 }
      }, beforeId);
    }
  }

  function setFlights(flights, selectedIcao = null) {
    pendingState.flights = flights || [];
    pendingState.selectedIcao = selectedIcao || null;
    if (!globeMap || !isStyleReady) return;
    const src = globeMap.getSource("flights-source");
    if (src) {
      src.setData(buildFlightsGeoJson(pendingState.flights, pendingState.selectedIcao));
    }
  }

  function setFirData(geojson, visible = true) {
    if (geojson) pendingState.firGeoJson = geojson;
    pendingState.firVisible = !!visible;
    if (!globeMap || !isStyleReady) return;
    const src = globeMap.getSource("fir-source");
    if (src && pendingState.firGeoJson) src.setData(pendingState.firGeoJson);
    setLayerVis("fir-fill-layer", pendingState.firVisible);
    setLayerVis("fir-glow-layer", pendingState.firVisible);
    setLayerVis("fir-line-layer", pendingState.firVisible);
  }

  function setIndoBox(box, visible = false) {
    if (box) pendingState.indoBox = box;
    pendingState.indoBoxVisible = !!visible;
    if (!globeMap || !isStyleReady) return;
    const src = globeMap.getSource("indobox-source");
    if (src && pendingState.indoBox) src.setData(buildIndoBoxGeoJson(pendingState.indoBox));
    setLayerVis("indobox-fill-layer", pendingState.indoBoxVisible);
    setLayerVis("indobox-glow-layer", pendingState.indoBoxVisible);
    setLayerVis("indobox-line-layer", pendingState.indoBoxVisible);
  }

  function setTrail(coords) {
    pendingState.trailCoords = coords || [];
    if (!globeMap || !isStyleReady) return;
    const src = globeMap.getSource("trail-source");
    if (src) src.setData(buildTrailGeoJson(pendingState.trailCoords));
  }

  function easeOutCubic(t) {
    return 1 - Math.pow(1 - t, 3);
  }

  function flyTo(lat, lon, zoom = 4.2, pitch = 0) {
    if (!globeMap || !Number.isFinite(lat) || !Number.isFinite(lon)) return;
    globeMap.flyTo({
      center: [lon, lat],
      zoom: Math.max(1.2, Math.min(10, zoom)),
      pitch: pitch,
      bearing: 0,
      padding: GLOBE_PADDING,
      duration: 750,
      easing: easeOutCubic,
      essential: true
    });
  }

  function fitIndonesia() {
    if (!globeMap) return;
    globeMap.flyTo({
      center: DEFAULT_CENTER,
      zoom: DEFAULT_ZOOM,
      pitch: 0,
      bearing: 0,
      padding: GLOBE_PADDING,
      duration: 750,
      easing: easeOutCubic,
      essential: true
    });
  }

  function resize() {
    if (globeMap) {
      globeMap.resize();
    }
  }

  function isReady() {
    return !!globeMap;
  }

  window.SkyGuardGlobe3D = {
    init,
    setBasemap,
    setFlights,
    setFirData,
    setIndoBox,
    setTrail,
    flyTo,
    fitIndonesia,
    resize,
    isReady
  };
})();
