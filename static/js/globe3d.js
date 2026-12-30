/**
 * SkyGuard 3D Globe Engine (MapLibre GL JS v5 WebGL Globe Projection)
 * 100% free basemap tiles (Esri Dark/Light Gray Canvas, Esri Satellite, OSM) — zero API key.
 * Renders 3D volumetric FIR Indonesia airspace, 3D holographic Indonesia ID Box perimeter wall,
 * and 3D-shaded elevated aircraft (ground shadow + altitude-scaled halo + shaded 3D jet/heli sprite).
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

  /**
   * Draws a 3D-shaded aircraft / helicopter sprite with soft floating ground shadow,
   * lit/shaded fuselage bevel, cockpit highlight, and subtle rim light so it pops off the 3D globe.
   */
  function makeAircraftIconCanvas(lightColor, darkColor, strokeColor, isHelo = false, isSelected = false) {
    const size = 96;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    const cx = size / 2;
    const cy = size / 2;

    if (isSelected) {
      const gradHalo = ctx.createRadialGradient(cx, cy, 8, cx, cy, 42);
      gradHalo.addColorStop(0, "rgba(250, 204, 21, 0.48)");
      gradHalo.addColorStop(0.65, "rgba(250, 204, 21, 0.14)");
      gradHalo.addColorStop(1, "rgba(250, 204, 21, 0)");
      ctx.fillStyle = gradHalo;
      ctx.beginPath();
      ctx.arc(cx, cy, 42, 0, Math.PI * 2);
      ctx.fill();

      ctx.beginPath();
      ctx.arc(cx, cy, 34, 0, Math.PI * 2);
      ctx.strokeStyle = "#facc15";
      ctx.lineWidth = 3;
      ctx.stroke();
    }

    function traceJetPath(c) {
      c.beginPath();
      c.moveTo(0, -30);
      c.lineTo(5.5, -11);
      c.lineTo(31, 4);
      c.lineTo(31, 10);
      c.lineTo(5.5, 4);
      c.lineTo(4.5, 20);
      c.lineTo(14, 27);
      c.lineTo(14, 31);
      c.lineTo(0, 27);
      c.lineTo(-14, 31);
      c.lineTo(-14, 27);
      c.lineTo(-4.5, 20);
      c.lineTo(-5.5, 4);
      c.lineTo(-31, 10);
      c.lineTo(-31, 4);
      c.lineTo(-5.5, -11);
      c.closePath();
    }

    // 1. Floating drop-shadow (offset down-right to give 3D altitude depth)
    ctx.save();
    ctx.translate(cx + 5, cy + 8);
    ctx.fillStyle = "rgba(0, 0, 0, 0.48)";
    ctx.shadowColor = "rgba(0, 0, 0, 0.65)";
    ctx.shadowBlur = 7;
    if (isHelo) {
      ctx.beginPath();
      ctx.ellipse(0, 2, 8, 16, 0, 0, Math.PI * 2);
      ctx.fill();
    } else {
      traceJetPath(ctx);
      ctx.fill();
    }
    ctx.restore();

    // 2. Main 3D shaded body
    ctx.save();
    ctx.translate(cx, cy);

    const bodyGrad = ctx.createLinearGradient(-28, -24, 28, 24);
    bodyGrad.addColorStop(0, lightColor);
    bodyGrad.addColorStop(0.52, lightColor);
    bodyGrad.addColorStop(1, darkColor);

    if (isHelo) {
      // Helicopter fuselage with 3D specular highlight
      ctx.fillStyle = bodyGrad;
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.ellipse(0, 2, 8.5, 16, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Tail boom
      ctx.beginPath();
      ctx.moveTo(0, 17);
      ctx.lineTo(0, 31);
      ctx.moveTo(-7, 29);
      ctx.lineTo(7, 29);
      ctx.stroke();

      // Translucent 3D rotor disc
      ctx.beginPath();
      ctx.arc(0, 0, 24, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(255, 255, 255, 0.14)";
      ctx.fill();
      ctx.strokeStyle = "rgba(255, 255, 255, 0.72)";
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(-22, -16);
      ctx.lineTo(22, 16);
      ctx.moveTo(22, -16);
      ctx.lineTo(-22, 16);
      ctx.stroke();
    } else {
      // Swept-wing jet with 3D sunlit left/shaded right bevel
      traceJetPath(ctx);
      ctx.fillStyle = bodyGrad;
      ctx.fill();

      // Darker shaded right-half bevel for crisp 3D depth
      ctx.save();
      ctx.clip();
      ctx.fillStyle = "rgba(0, 0, 0, 0.22)";
      ctx.fillRect(0, -34, 36, 70);
      // Specular fuselage ridge highlight
      ctx.fillStyle = "rgba(255, 255, 255, 0.36)";
      ctx.fillRect(-2, -26, 2.6, 48);
      ctx.restore();

      traceJetPath(ctx);
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = 2;
      ctx.lineJoin = "round";
      ctx.stroke();

      // Cockpit canopy glint
      ctx.beginPath();
      ctx.ellipse(0, -14, 2.6, 5.5, 0, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(255, 255, 255, 0.85)";
      ctx.fill();
    }

    ctx.restore();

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
      sky: {
        "sky-color": "#0b1930",
        "horizon-color": "#1d4ed8",
        "fog-color": "#0b1120",
        "atmosphere-blend": 0.65
      },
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
      const altFt = f.alt_ft != null ? Math.max(0, Math.round(f.alt_ft)) : 0;
      // Normalize altitude 0..45000ft -> 0..1 for 3D visual elevation scaling
      const altNorm = Math.min(1, altFt / 45000);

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
          alt_ft: altFt,
          alt_norm: altNorm,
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

  /**
   * Builds a hollow 3D perimeter wall ribbon around INDONESIA_OUTER_BOX so fill-extrusion
   * renders a glowing 3D holographic radar fence rising off the Earth's surface!
   */
  function buildIndoBoxWallGeoJson(box) {
    if (!box) return { type: "FeatureCollection", features: [] };
    const t = 0.22; // wall thickness in degrees
    const outer = [
      [box.west, box.south],
      [box.east, box.south],
      [box.east, box.north],
      [box.west, box.north],
      [box.west, box.south]
    ];
    const inner = [
      [box.west + t, box.south + t],
      [box.west + t, box.north - t],
      [box.east - t, box.north - t],
      [box.east - t, box.south + t],
      [box.west + t, box.south + t]
    ];
    return {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: {
            type: "Polygon",
            coordinates: [outer, inner]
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
          offset: 14,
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

    // Register 3D-shaded aircraft sprites
    const icons = [
      ["sg-mil", makeAircraftIconCanvas("#ff5252", "#991b1b", "#ffffff", false, false)],
      ["sg-com", makeAircraftIconCanvas("#60a5fa", "#0284c7", "#ffffff", false, false)],
      ["sg-helo", makeAircraftIconCanvas("#d8b4fe", "#7e22ce", "#ffffff", true, false)],
      ["sg-selected", makeAircraftIconCanvas("#fde047", "#ca8a04", "#713f12", false, true)]
    ];
    icons.forEach(([name, img]) => {
      try {
        if (!globeMap.hasImage(name)) {
          globeMap.addImage(name, img, { pixelRatio: 2 });
        }
      } catch (e) {}
    });

    // 1. 3D Volumetric FIR Indonesia Airspace (Extruded 3D Volume + Outer Glow + Crisp Top Border)
    const firVis = pendingState.firVisible ? "visible" : "none";
    if (!globeMap.getSource("fir-source")) {
      globeMap.addSource("fir-source", {
        type: "geojson",
        data: pendingState.firGeoJson || { type: "FeatureCollection", features: [] }
      });
    }
    if (!globeMap.getLayer("fir-3d-volume")) {
      globeMap.addLayer({
        id: "fir-3d-volume",
        type: "fill-extrusion",
        source: "fir-source",
        layout: { visibility: firVis },
        paint: {
          "fill-extrusion-color": "#f97316",
          "fill-extrusion-height": 42000,
          "fill-extrusion-base": 0,
          "fill-extrusion-opacity": 0.14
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
          "line-width": 7,
          "line-blur": 5,
          "line-opacity": 0.38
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
          "line-color": "#fb923c",
          "line-width": 2.2,
          "line-opacity": 0.92,
          "line-dasharray": [4, 3]
        }
      });
    }

    // 2. 3D Holographic Indonesia Outer Perimeter Box (3D Extruded Fence Wall + Glow + Top Line)
    const boxVis = pendingState.indoBoxVisible ? "visible" : "none";
    if (!globeMap.getSource("indobox-source")) {
      globeMap.addSource("indobox-source", {
        type: "geojson",
        data: buildIndoBoxGeoJson(pendingState.indoBox)
      });
    }
    if (!globeMap.getSource("indobox-wall-source")) {
      globeMap.addSource("indobox-wall-source", {
        type: "geojson",
        data: buildIndoBoxWallGeoJson(pendingState.indoBox)
      });
    }
    if (!globeMap.getLayer("indobox-3d-wall")) {
      globeMap.addLayer({
        id: "indobox-3d-wall",
        type: "fill-extrusion",
        source: "indobox-wall-source",
        layout: { visibility: boxVis },
        paint: {
          "fill-extrusion-color": "#10b981",
          "fill-extrusion-height": 68000,
          "fill-extrusion-base": 0,
          "fill-extrusion-opacity": 0.32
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
          "line-width": 8,
          "line-blur": 6,
          "line-opacity": 0.36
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
          "line-color": "#34d399",
          "line-width": 2.2,
          "line-opacity": 0.92,
          "line-dasharray": [5, 3]
        }
      });
    }

    // 3. Selected Aircraft Trail (Glowing 3D Arc)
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
          "line-width": 7,
          "line-blur": 5,
          "line-opacity": 0.35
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
          "line-width": 2.4,
          "line-opacity": 0.95,
          "line-dasharray": [3, 2]
        }
      });
    }

    // 4. 3D Elevated Aircraft: Ground Shadow + Altitude Halo + Shaded 3D Aircraft Sprite
    const flightData = buildFlightsGeoJson(pendingState.flights, pendingState.selectedIcao);
    if (!globeMap.getSource("flights-source")) {
      globeMap.addSource("flights-source", {
        type: "geojson",
        data: flightData
      });
    } else {
      globeMap.getSource("flights-source").setData(flightData);
    }

    if (!globeMap.getLayer("flights-ground-shadow")) {
      globeMap.addLayer({
        id: "flights-ground-shadow",
        type: "circle",
        source: "flights-source",
        paint: {
          "circle-radius": [
            "interpolate", ["linear"], ["zoom"],
            1, 2.5,
            4, 5.5,
            7, 8.5
          ],
          "circle-color": "#020617",
          "circle-opacity": 0.42,
          "circle-blur": 0.7,
          "circle-translate": [3, 6]
        }
      });
    }

    if (!globeMap.getLayer("flights-circle-layer")) {
      globeMap.addLayer({
        id: "flights-circle-layer",
        type: "circle",
        source: "flights-source",
        paint: {
          "circle-radius": [
            "interpolate", ["linear"], ["zoom"],
            1, 3.8,
            3, 5.5,
            6, 7.5
          ],
          "circle-color": ["get", "color"],
          "circle-opacity": 0.34,
          "circle-blur": 0.45,
          "circle-stroke-color": "#ffffff",
          "circle-stroke-width": 0.7,
          "circle-stroke-opacity": 0.65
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
            1.2, 0.38,
            3.5, 0.58,
            7, 0.82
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
      pitch: 14,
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
        pitch: 14,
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

    // Swap raster basemap layers in-place BEFORE 3D overlay layers so flights, 3D FIR,
    // 3D Indonesia Box, trail, and aircraft sprites NEVER disappear on theme switch!
    const src = TILE_SOURCES[key];
    const beforeId = globeMap.getLayer("fir-3d-volume")
      ? "fir-3d-volume"
      : (globeMap.getLayer("flights-ground-shadow") ? "flights-ground-shadow" : undefined);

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
    setLayerVis("fir-3d-volume", pendingState.firVisible);
    setLayerVis("fir-glow-layer", pendingState.firVisible);
    setLayerVis("fir-line-layer", pendingState.firVisible);
  }

  function setIndoBox(box, visible = false) {
    if (box) pendingState.indoBox = box;
    pendingState.indoBoxVisible = !!visible;
    if (!globeMap || !isStyleReady) return;
    const src = globeMap.getSource("indobox-source");
    if (src && pendingState.indoBox) src.setData(buildIndoBoxGeoJson(pendingState.indoBox));
    const wallSrc = globeMap.getSource("indobox-wall-source");
    if (wallSrc && pendingState.indoBox) wallSrc.setData(buildIndoBoxWallGeoJson(pendingState.indoBox));
    setLayerVis("indobox-3d-wall", pendingState.indoBoxVisible);
    setLayerVis("indobox-glow-layer", pendingState.indoBoxVisible);
    setLayerVis("indobox-line-layer", pendingState.indoBoxVisible);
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
      pitch: 14,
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
