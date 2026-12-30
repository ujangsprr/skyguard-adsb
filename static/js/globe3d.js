/**
 * SkyGuard 3D Globe Engine (MapLibre GL JS v5 WebGL Globe Projection)
 * Zero API-key required — wraps CartoDB Dark/Light, Esri Satellite, and OSM
 * tiles around an interactive 3D Earth globe with GPU-accelerated aircraft icons,
 * FIR Indonesia airspace lines, Indonesia 3° outer box, and selected flight trails.
 */
(() => {
  const TILE_SOURCES = {
    dark: {
      tiles: [
        "https://a.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png",
        "https://b.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png",
        "https://c.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png"
      ],
      tileSize: 256
    },
    light: {
      tiles: [
        "https://a.basemaps.cartocdn.com/light_all/{z}/{x}/{y}@2x.png",
        "https://b.basemaps.cartocdn.com/light_all/{z}/{x}/{y}@2x.png",
        "https://c.basemaps.cartocdn.com/light_all/{z}/{x}/{y}@2x.png"
      ],
      tileSize: 256
    },
    satellite: {
      tiles: [
        "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
      ],
      tileSize: 256
    },
    osm: {
      tiles: [
        "https://tile.openstreetmap.org/{z}/{x}/{y}.png"
      ],
      tileSize: 256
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

  function makeAircraftIconCanvas(fillColor, strokeColor, isHelo = false, isSelected = false) {
    const size = 64;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    ctx.translate(size / 2, size / 2);

    if (isSelected) {
      ctx.beginPath();
      ctx.arc(0, 0, 26, 0, Math.PI * 2);
      ctx.strokeStyle = "#facc15";
      ctx.lineWidth = 3.5;
      ctx.fillStyle = "rgba(250, 204, 21, 0.22)";
      ctx.fill();
      ctx.stroke();
    }

    ctx.fillStyle = fillColor;
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = 2;
    ctx.lineJoin = "round";

    if (isHelo) {
      // Helicopter body + rotor cross
      ctx.beginPath();
      ctx.ellipse(0, 2, 6, 12, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, 13);
      ctx.lineTo(0, 23);
      ctx.moveTo(-5, 22);
      ctx.lineTo(5, 22);
      ctx.stroke();
      ctx.strokeStyle = "#f8fafc";
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.moveTo(-18, -14);
      ctx.lineTo(18, 14);
      ctx.moveTo(18, -14);
      ctx.lineTo(-18, 14);
      ctx.stroke();
    } else {
      // Crisp swept-wing aircraft pointing North (0 deg)
      ctx.beginPath();
      ctx.moveTo(0, -22);
      ctx.lineTo(4, -8);
      ctx.lineTo(22, 3);
      ctx.lineTo(22, 7);
      ctx.lineTo(4, 3);
      ctx.lineTo(3, 15);
      ctx.lineTo(10, 20);
      ctx.lineTo(10, 23);
      ctx.lineTo(0, 20);
      ctx.lineTo(-10, 23);
      ctx.lineTo(-10, 20);
      ctx.lineTo(-3, 15);
      ctx.lineTo(-4, 3);
      ctx.lineTo(-22, 7);
      ctx.lineTo(-22, 3);
      ctx.lineTo(-4, -8);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }

    const imgData = ctx.getImageData(0, 0, size, size);
    return { width: size, height: size, data: new Uint8Array(imgData.data.buffer) };
  }

  function buildStyle(basemapKey) {
    const key = TILE_SOURCES[basemapKey] ? basemapKey : "dark";
    const src = TILE_SOURCES[key];
    return {
      version: 8,
      projection: { type: "globe" },
      sources: {
        "base-raster": {
          type: "raster",
          tiles: src.tiles,
          tileSize: src.tileSize,
          maxzoom: 18
        }
      },
      layers: [
        {
          id: "base-raster-layer",
          type: "raster",
          source: "base-raster"
        }
      ]
    };
  }

  function buildFlightsGeoJson(flights, selectedIcao) {
    const features = [];
    for (let i = 0; i < flights.length; i++) {
      const f = flights[i];
      if (!Number.isFinite(f.lat) || !Number.isFinite(f.lon)) continue;
      const isSelected = selectedIcao && f.icao24 === selectedIcao;
      const cat = (f.category || "").toLowerCase();
      const isHelo = cat.includes("helo") || cat.includes("helicopter") || cat.includes("rotor") || cat.includes("drone");
      let icon = "sg-com";
      if (isSelected) icon = "sg-selected";
      else if (isHelo) icon = "sg-helo";
      else if (f.is_military) icon = "sg-mil";

      features.push({
        type: "Feature",
        geometry: { type: "Point", coordinates: [f.lon, f.lat] },
        properties: {
          icao24: f.icao24 || "",
          callsign: f.callsign || f.icao24 || "UNKNOWN",
          model: f.model || f.type || "",
          alt_ft: f.alt_ft != null ? Math.round(f.alt_ft) : 0,
          speed_kts: f.speed_kts != null ? Math.round(f.speed_kts) : 0,
          heading: Number.isFinite(f.heading) ? f.heading : 0,
          icon: icon,
          sortKey: isSelected ? 10 : (f.is_military ? 5 : 1)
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

  function setupOverlayLayers() {
    if (!globeMap) return;
    isStyleReady = true;

    try {
      globeMap.setProjection({ type: "globe" });
    } catch (e) {}

    // Register aircraft sprites
    const icons = [
      ["sg-mil", makeAircraftIconCanvas("#ef4444", "#7f1d1d", false, false)],
      ["sg-com", makeAircraftIconCanvas("#38bdf8", "#0c4a6e", false, false)],
      ["sg-helo", makeAircraftIconCanvas("#c084fc", "#581c87", true, false)],
      ["sg-selected", makeAircraftIconCanvas("#facc15", "#713f12", false, true)]
    ];
    icons.forEach(([name, img]) => {
      if (!globeMap.hasImage(name)) {
        globeMap.addImage(name, img, { pixelRatio: 2 });
      }
    });

    // 1. FIR Indonesia Airspace Boundaries
    globeMap.addSource("fir-source", {
      type: "geojson",
      data: pendingState.firGeoJson || { type: "FeatureCollection", features: [] }
    });
    globeMap.addLayer({
      id: "fir-line-layer",
      type: "line",
      source: "fir-source",
      layout: { visibility: pendingState.firVisible ? "visible" : "none" },
      paint: {
        "line-color": "#f97316",
        "line-width": 2,
        "line-opacity": 0.85,
        "line-dasharray": [4, 3]
      }
    });

    // 2. Indonesia 3° Outer Perimeter Box
    globeMap.addSource("indobox-source", {
      type: "geojson",
      data: buildIndoBoxGeoJson(pendingState.indoBox)
    });
    globeMap.addLayer({
      id: "indobox-line-layer",
      type: "line",
      source: "indobox-source",
      layout: { visibility: pendingState.indoBoxVisible ? "visible" : "none" },
      paint: {
        "line-color": "#10b981",
        "line-width": 2,
        "line-opacity": 0.82,
        "line-dasharray": [5, 3]
      }
    });

    // 3. Selected Aircraft Trail
    globeMap.addSource("trail-source", {
      type: "geojson",
      data: buildTrailGeoJson(pendingState.trailCoords)
    });
    globeMap.addLayer({
      id: "trail-line-layer",
      type: "line",
      source: "trail-source",
      paint: {
        "line-color": "#38bdf8",
        "line-width": 2.5,
        "line-opacity": 0.9,
        "line-dasharray": [3, 2]
      }
    });

    // 4. Flights Symbol Layer
    globeMap.addSource("flights-source", {
      type: "geojson",
      data: buildFlightsGeoJson(pendingState.flights, pendingState.selectedIcao)
    });
    globeMap.addLayer({
      id: "flights-symbol-layer",
      type: "symbol",
      source: "flights-source",
      layout: {
        "icon-image": ["get", "icon"],
        "icon-size": [
          "interpolate", ["linear"], ["zoom"],
          1.5, 0.42,
          4, 0.62,
          8, 0.85
        ],
        "icon-rotate": ["get", "heading"],
        "icon-rotation-alignment": "map",
        "icon-allow-overlap": true,
        "icon-ignore-placement": true,
        "symbol-sort-key": ["get", "sortKey"]
      }
    });

    // Click to select aircraft
    globeMap.on("click", "flights-symbol-layer", (e) => {
      const feat = e.features && e.features[0];
      if (feat && feat.properties && feat.properties.icao24 && typeof onSelectFlightCb === "function") {
        onSelectFlightCb(feat.properties.icao24);
      }
    });

    // Hover tooltip
    globeMap.on("mouseenter", "flights-symbol-layer", (e) => {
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
    });

    globeMap.on("mouseleave", "flights-symbol-layer", () => {
      globeMap.getCanvas().style.cursor = "";
      if (hoverPopup) hoverPopup.remove();
    });
  }

  function init(containerId, options = {}) {
    if (globeMap) return true;
    if (!window.maplibregl) {
      console.warn("[GLOBE3D] MapLibre GL JS not loaded.");
      return false;
    }

    currentBasemap = options.basemap || "dark";
    onSelectFlightCb = options.onSelectFlight || null;

    globeMap = new window.maplibregl.Map({
      container: containerId,
      style: buildStyle(currentBasemap),
      center: [116.5, -3.0],
      zoom: 2.6,
      pitch: 18,
      bearing: 0,
      antialias: true,
      attributionControl: false
    });

    globeMap.addControl(new window.maplibregl.NavigationControl({ visualizePitch: true }), "top-left");

    globeMap.on("style.load", setupOverlayLayers);
    return true;
  }

  function setBasemap(basemapKey) {
    const key = TILE_SOURCES[basemapKey] ? basemapKey : "dark";
    currentBasemap = key;
    if (!globeMap) return;
    isStyleReady = false;
    globeMap.setStyle(buildStyle(key));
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
    if (globeMap.getLayer("fir-line-layer")) {
      globeMap.setLayoutProperty("fir-line-layer", "visibility", pendingState.firVisible ? "visible" : "none");
    }
  }

  function setIndoBox(box, visible = false) {
    if (box) pendingState.indoBox = box;
    pendingState.indoBoxVisible = !!visible;
    if (!globeMap || !isStyleReady) return;
    const src = globeMap.getSource("indobox-source");
    if (src && pendingState.indoBox) src.setData(buildIndoBoxGeoJson(pendingState.indoBox));
    if (globeMap.getLayer("indobox-line-layer")) {
      globeMap.setLayoutProperty("indobox-line-layer", "visibility", pendingState.indoBoxVisible ? "visible" : "none");
    }
  }

  function setTrail(coords) {
    pendingState.trailCoords = coords || [];
    if (!globeMap || !isStyleReady) return;
    const src = globeMap.getSource("trail-source");
    if (src) src.setData(buildTrailGeoJson(pendingState.trailCoords));
  }

  function flyTo(lat, lon, zoom = 4.2, pitch = 22) {
    if (!globeMap || !Number.isFinite(lat) || !Number.isFinite(lon)) return;
    globeMap.flyTo({
      center: [lon, lat],
      zoom: Math.max(1.2, Math.min(10, zoom)),
      pitch: pitch,
      duration: 1100,
      essential: true
    });
  }

  function fitIndonesia() {
    if (!globeMap) return;
    globeMap.flyTo({
      center: [116.5, -3.0],
      zoom: 2.8,
      pitch: 18,
      bearing: 0,
      duration: 1100,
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
