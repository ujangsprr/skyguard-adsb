/**
 * SkyGuard 3D Globe Engine (MapLibre GL JS v5 WebGL Globe Projection)
 * 100% free basemap tiles (Esri Dark/Light Gray Canvas, Esri Satellite, OSM) — zero API key.
 * Renders GPU-accelerated aircraft markers (icon + halo dot), FIR Indonesia airspace lines,
 * Indonesia 3° outer perimeter box, and selected flight trails on an interactive 3D globe.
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

  const GLOBE_PADDING = { top: 48, bottom: 68, left: 20, right: 20 };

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
      ctx.fillStyle = "rgba(250, 204, 21, 0.25)";
      ctx.fill();
      ctx.stroke();
    }

    ctx.fillStyle = fillColor;
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = 2.2;
    ctx.lineJoin = "round";

    if (isHelo) {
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
      ctx.beginPath();
      ctx.moveTo(0, -22);
      ctx.lineTo(4.5, -8);
      ctx.lineTo(22, 3);
      ctx.lineTo(22, 7.5);
      ctx.lineTo(4.5, 3);
      ctx.lineTo(3.5, 15);
      ctx.lineTo(10, 20);
      ctx.lineTo(10, 23);
      ctx.lineTo(0, 20);
      ctx.lineTo(-10, 23);
      ctx.lineTo(-10, 20);
      ctx.lineTo(-3.5, 15);
      ctx.lineTo(-4.5, 3);
      ctx.lineTo(-22, 7.5);
      ctx.lineTo(-22, 3);
      ctx.lineTo(-4.5, -8);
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
      projection: { type: "globe" },
      sources,
      layers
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
      let color = "#38bdf8";
      if (isSelected) {
        icon = "sg-selected";
        color = "#facc15";
      } else if (isHelo) {
        icon = "sg-helo";
        color = "#c084fc";
      } else if (f.is_military) {
        icon = "sg-mil";
        color = "#ef4444";
      }

      features.push({
        type: "Feature",
        geometry: { type: "Point", coordinates: [f.lon, f.lat] },
        properties: {
          icao24: f.icao24 || "",
          callsign: f.callsign || f.icao24 || "UNKNOWN",
          model: f.desc || f.model || f.type || "",
          alt_ft: f.alt_ft != null ? Math.round(f.alt_ft) : 0,
          speed_kts: f.speed_kts != null ? Math.round(f.speed_kts) : 0,
          heading: Number.isFinite(f.heading) ? f.heading : 0,
          icon: icon,
          color: color,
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

  function setupOverlayLayers() {
    if (!globeMap) return;
    isStyleReady = true;

    // Register aircraft sprites
    const icons = [
      ["sg-mil", makeAircraftIconCanvas("#ef4444", "#ffffff", false, false)],
      ["sg-com", makeAircraftIconCanvas("#38bdf8", "#0c4a6e", false, false)],
      ["sg-helo", makeAircraftIconCanvas("#c084fc", "#ffffff", true, false)],
      ["sg-selected", makeAircraftIconCanvas("#facc15", "#713f12", false, true)]
    ];
    icons.forEach(([name, img]) => {
      try {
        if (!globeMap.hasImage(name)) {
          globeMap.addImage(name, img, { pixelRatio: 2 });
        }
      } catch (e) {}
    });

    // 1. FIR Indonesia Airspace Boundaries
    if (!globeMap.getSource("fir-source")) {
      globeMap.addSource("fir-source", {
        type: "geojson",
        data: pendingState.firGeoJson || { type: "FeatureCollection", features: [] }
      });
    }
    if (!globeMap.getLayer("fir-line-layer")) {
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
    }

    // 2. Indonesia 3° Outer Perimeter Box
    if (!globeMap.getSource("indobox-source")) {
      globeMap.addSource("indobox-source", {
        type: "geojson",
        data: buildIndoBoxGeoJson(pendingState.indoBox)
      });
    }
    if (!globeMap.getLayer("indobox-line-layer")) {
      globeMap.addLayer({
        id: "indobox-line-layer",
        type: "line",
        source: "indobox-source",
        layout: { visibility: pendingState.indoBoxVisible ? "visible" : "none" },
        paint: {
          "line-color": "#10b981",
          "line-width": 2,
          "line-opacity": 0.85,
          "line-dasharray": [5, 3]
        }
      });
    }

    // 3. Selected Aircraft Trail
    if (!globeMap.getSource("trail-source")) {
      globeMap.addSource("trail-source", {
        type: "geojson",
        data: buildTrailGeoJson(pendingState.trailCoords)
      });
    }
    if (!globeMap.getLayer("trail-line-layer")) {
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
    }

    // 4. Flights Source + Guaranteed Circle Dot Layer + Rotated Aircraft Icon Layer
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
            1, 3.2,
            3, 4.5,
            6, 6.0
          ],
          "circle-color": ["get", "color"],
          "circle-opacity": 0.45,
          "circle-stroke-color": "#ffffff",
          "circle-stroke-width": 0.8,
          "circle-stroke-opacity": 0.7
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
            1.2, 0.48,
            3.5, 0.68,
            7, 0.92
          ],
          "icon-rotate": ["get", "heading"],
          "icon-rotation-alignment": "map",
          "icon-allow-overlap": true,
          "icon-ignore-placement": true,
          "symbol-sort-key": ["get", "sortKey"]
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
      center: [116.5, -2.5],
      zoom: 2.35,
      pitch: 0,
      bearing: 0,
      antialias: true,
      attributionControl: false
    });

    globeMap.addControl(new window.maplibregl.NavigationControl({ visualizePitch: true }), "top-left");

    globeMap.on("style.load", setupOverlayLayers);
    globeMap.on("load", () => {
      if (!isStyleReady) setupOverlayLayers();
      globeMap.easeTo({
        center: [116.5, -2.5],
        zoom: 2.35,
        pitch: 0,
        bearing: 0,
        padding: GLOBE_PADDING,
        duration: 400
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
    // Indonesia box, trail, and aircraft sprites NEVER disappear on theme switch!
    const src = TILE_SOURCES[key];
    const beforeId = globeMap.getLayer("fir-line-layer")
      ? "fir-line-layer"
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

  function flyTo(lat, lon, zoom = 4.2, pitch = 0) {
    if (!globeMap || !Number.isFinite(lat) || !Number.isFinite(lon)) return;
    globeMap.flyTo({
      center: [lon, lat],
      zoom: Math.max(1.2, Math.min(10, zoom)),
      pitch: pitch,
      bearing: 0,
      padding: GLOBE_PADDING,
      duration: 900,
      essential: true
    });
  }

  function fitIndonesia() {
    if (!globeMap) return;
    globeMap.flyTo({
      center: [116.5, -2.5],
      zoom: 2.35,
      pitch: 0,
      bearing: 0,
      padding: GLOBE_PADDING,
      duration: 950,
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
