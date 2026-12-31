/**
 * SkyGuard Sentinel — Professional Aviation ADS-B Tracker
 * Features:
 * - Minimalist Aviation Operations Interface (No Clutter, Clean Data)
 * - Esri World Dark Gray Basemap & Satellite Switcher
 * - FIR Indonesia (Clean Airspace Area Line Only, No Labels)
 * - Auto-Polling ON/OFF Toggle
 * - Route Engine: Origin (Asal) & Destination (Tujuan)
 * - Full Telemetry Inspection & Data Export
 */

(() => {
  // Indonesian Airspace Sector Presets (Feniks Style)
  const REGIONS = {
    fir_indonesia: { lat: -3.0, lon: 116.5, zoom: 4.75 },
    sumatera: { lat: 0.5, lon: 101.5, zoom: 6.25 },
    jakarta: { lat: -6.18, lon: 106.75, zoom: 8.0 },
    surabaya: { lat: -7.35, lon: 112.75, zoom: 8.0 },
    bali: { lat: -8.65, lon: 115.25, zoom: 8.25 },
    kalimantan: { lat: -0.5, lon: 114.5, zoom: 6.25 },
    makassar: { lat: -5.05, lon: 119.55, zoom: 7.5 },
    papua: { lat: -3.55, lon: 138.2, zoom: 6.75 }
  };

  // Basemap Tile Layers (Free, No Watermarks)
  const BASEMAPS = {
    dark: {
      base: "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}",
      ref: "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}",
      maxZoom: 16
    },
    light: {
      base: "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}",
      ref: "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}",
      maxZoom: 16
    },
    satellite: {
      base: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      ref: "https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}",
      maxZoom: 18
    },
    osm: {
      base: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
      ref: null,
      maxZoom: 19
    }
  };

  // State
  let map;
  let baseTileLayer = null;
  let refTileLayer = null;
  let markerLayer;
  let trailLayer;
  let firLayer;
  let indoBoxLayer;
  let kotaLayer;
  let airportsLayer;
  let airportsLoaded = false;
  let isAirportsVisible = false;
  let kotaGeoJsonLayer = null;
  let isFirVisible = true;
  let isKotaVisible = true;
  let currentMapView = "2d"; // "2d" | "3d"
  let currentBasemapKey = "dark";
  let firGeoJsonCache = null;

  // Outer Radar Perimeter Box around FIR Indonesia (FIR: lat [-12, 6], lon [92, 141] + 3° buffer)
  const INDONESIA_OUTER_BOX = {
    south: -15.0,
    north: 9.0,
    west: 89.0,
    east: 144.0
  };

  function isInsideIndonesiaBox(flight) {
    if (!flight || !Number.isFinite(flight.lat) || !Number.isFinite(flight.lon)) return false;
    return (
      flight.lat >= INDONESIA_OUTER_BOX.south &&
      flight.lat <= INDONESIA_OUTER_BOX.north &&
      flight.lon >= INDONESIA_OUTER_BOX.west &&
      flight.lon <= INDONESIA_OUTER_BOX.east
    );
  }
  let isPollingActive = true;
  let allFlights = [];        // flights matching current mode
  let allFlightsRaw = [];     // military only (from /api/military-flights)
  let allFlightsAll = [];     // all flights (military + commercial)
  let filteredFlights = [];
  let markersMap = new Map(); // icao -> Leaflet Marker
  let selectedIcao = null;
  let isRouteTrackActive = false;
  let routeLineLayer = null; // L.layerGroup for drawn route line between airports
  let currentRouteData = null;
  let currentTrailData = [];
  let isSidebarCollapsed = false;
  let isAudioEnabled = true;
  let countdownTimer = null;
  let mapLayoutTimer = null;
  let secondsRemaining = 10;
  let pollIntervalSeconds = 10;

  // Flight display mode: 'all' | 'military' | 'commercial'
  let flightMode = 'military';

  // ─────────────────────────────────────────────────────
  // Theme (Dark / Light Mode)
  // ─────────────────────────────────────────────────────
  let currentTheme = (() => {
    try { return localStorage.getItem('skyguard_theme') || 'dark'; } catch (e) { return 'dark'; }
  })();

  function setTheme(theme) {
    currentTheme = theme;
    // Set data-theme on <html> and update <meta name="color-scheme">
    document.documentElement.setAttribute('data-theme', theme);
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) meta.content = theme;
    // Persist (remove if matches system to avoid locking)
    try { localStorage.setItem('skyguard_theme', theme); } catch (e) {}

    // Minimalist SVG icons matching header line-icon style
    const SUN_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>`;
    const MOON_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>`;

    // Update toggle button
    const icon = document.getElementById('themeToggleIcon');
    const text = document.getElementById('themeToggleText');
    if (theme === 'light') {
      if (icon) icon.innerHTML = MOON_SVG;
      if (text) text.textContent = 'Dark';
    } else {
      if (icon) icon.innerHTML = SUN_SVG;
      if (text) text.textContent = 'Light';
    }

    // Auto-switch basemap: when switching to light theme, switch from dark to light map;
    // when switching to dark theme, switch from light map to dark map.
    const basemapBtns = document.querySelectorAll('.basemap-btn');
    const activeBasemap = Array.from(basemapBtns).find(b => b.classList.contains('active'));
    const activeBasemapType = activeBasemap ? activeBasemap.dataset.basemap : null;

    if (theme === 'light' && activeBasemapType === 'dark') {
      setBasemap('light');
      basemapBtns.forEach(b => b.classList.remove('active'));
      const lightBtn = document.querySelector('.basemap-btn[data-basemap="light"]');
      if (lightBtn) lightBtn.classList.add('active');
    } else if (theme === 'dark' && activeBasemapType === 'light') {
      setBasemap('dark');
      basemapBtns.forEach(b => b.classList.remove('active'));
      const darkBtn = document.querySelector('.basemap-btn[data-basemap="dark"]');
      if (darkBtn) darkBtn.classList.add('active');
    }
  }

  // ─────────────────────────────────────────────────────
  // Top Loading Progress Bar (YouTube-style)
  // ─────────────────────────────────────────────────────
  const TopLoader = (() => {
    let _bar = null;
    let _fill = null;
    let _timer = null;
    let _currentWidth = 0;
    let _target = 0;

    function _el() {
      if (!_bar)  _bar  = document.getElementById('topProgressBar');
      if (!_fill) _fill = document.getElementById('topProgressFill');
    }

    function _setWidth(w) {
      _currentWidth = Math.min(w, 100);
      if (_fill) _fill.style.width = _currentWidth + '%';
    }

    // Incrementally grow bar up to 90% while waiting
    function _tick() {
      if (_currentWidth < _target) {
        const step = (_target - _currentWidth) * 0.12 + 0.4;
        _setWidth(_currentWidth + step);
      }
      if (_currentWidth < _target) {
        _timer = setTimeout(_tick, 80);
      }
    }

    function start() {
      _el();
      clearTimeout(_timer);
      _currentWidth = 0;
      _target = 85;
      if (_bar) {
        _bar.classList.remove('error');
        _bar.classList.add('loading');
      }
      _setWidth(2); // immediate small bump
      _timer = setTimeout(_tick, 50);
    }

    function finish() {
      _el();
      clearTimeout(_timer);
      _target = 100;
      _setWidth(100);
      setTimeout(() => {
        if (_bar) _bar.classList.remove('loading');
        _setWidth(0);
      }, 400);
    }

    function error() {
      _el();
      clearTimeout(_timer);
      _setWidth(100);
      if (_bar) _bar.classList.add('error');
      setTimeout(() => {
        if (_bar) _bar.classList.remove('loading', 'error');
        _setWidth(0);
      }, 600);
    }

    return { start, finish, error };
  })();

  let mapResizeRaf = null;
  function refreshMapLayout(panCenter = true) {
    if (mapResizeRaf) window.cancelAnimationFrame(mapResizeRaf);
    const startTs = performance.now();
    // Run smooth 60fps invalidateSize/resize throughout the 300ms panel slide transition
    function step(ts) {
      map?.invalidateSize({ animate: false, pan: panCenter });
      window.SkyGuardGlobe3D?.resize();
      if (ts - startTs < 320) {
        mapResizeRaf = window.requestAnimationFrame(step);
      } else {
        mapResizeRaf = null;
      }
    }
    mapResizeRaf = window.requestAnimationFrame(step);
  }

  // Active filters
  const filters = {
    search: "",
    category: "all",
    country: "all",
    source: "all",
    airborneOnly: true,
    inFirIndoOnly: false,
    indoBoxOnly: false
  };

  // Web Audio Synthesizer (Subtle, professional)
  const SoundFX = (() => {
    let ctx = null;

    function getAudioContext() {
      if (!ctx) {
        const AudioContext = window.AudioContext || window.webkitAudioContext;
        ctx = new AudioContext();
      }
      if (ctx.state === "suspended") {
        ctx.resume();
      }
      return ctx;
    }

    function playRadarBeep() {
      if (!isAudioEnabled) return;
      try {
        const audio = getAudioContext();
        const osc = audio.createOscillator();
        const gain = audio.createGain();

        osc.type = "sine";
        osc.frequency.setValueAtTime(1100, audio.currentTime);
        osc.frequency.exponentialRampToValueAtTime(750, audio.currentTime + 0.06);

        gain.gain.setValueAtTime(0.02, audio.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.06);

        osc.connect(gain);
        gain.connect(audio.destination);

        osc.start();
        osc.stop(audio.currentTime + 0.06);
      } catch (e) {}
    }

    function playTargetLock() {
      if (!isAudioEnabled) return;
      try {
        const audio = getAudioContext();
        const osc = audio.createOscillator();
        const gain = audio.createGain();

        osc.type = "sine";
        osc.frequency.setValueAtTime(850, audio.currentTime);
        osc.frequency.setValueAtTime(1300, audio.currentTime + 0.04);

        gain.gain.setValueAtTime(0.03, audio.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.06);

        osc.connect(gain);
        gain.connect(audio.destination);

        osc.start();
        osc.stop(audio.currentTime + 0.06);
      } catch (e) {}
    }

    function playEmergencyAlarm() {
      if (!isAudioEnabled) return;
      try {
        const audio = getAudioContext();
        const osc = audio.createOscillator();
        const gain = audio.createGain();

        osc.type = "sawtooth";
        osc.frequency.setValueAtTime(750, audio.currentTime);
        osc.frequency.setValueAtTime(550, audio.currentTime + 0.08);
        osc.frequency.setValueAtTime(750, audio.currentTime + 0.16);

        gain.gain.setValueAtTime(0.04, audio.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.28);

        osc.connect(gain);
        gain.connect(audio.destination);

        osc.start();
        osc.stop(audio.currentTime + 0.28);
      } catch (e) {}
    }

    return { playRadarBeep, playTargetLock, playEmergencyAlarm };
  })();

  // Parse map coordinates & zoom from URL hash (#@lat,lon,zoomz) or query (?lat=...&lon=...&z=...)
  function parseMapViewFromUrl() {
    try {
      const hash = (window.location.hash || "").trim();
      const m = hash.match(/^#@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(\d+(?:\.\d+)?)z?$/i);
      if (m) {
        const lat = parseFloat(m[1]);
        const lon = parseFloat(m[2]);
        const zoom = parseFloat(m[3]);
        if (Number.isFinite(lat) && Number.isFinite(lon) && Number.isFinite(zoom)
            && lat >= -85 && lat <= 85 && lon >= -180 && lon <= 180 && zoom >= 2 && zoom <= 18) {
          return { lat, lon, zoom };
        }
      }
      const sp = new URLSearchParams(window.location.search);
      const qLat = parseFloat(sp.get("lat"));
      const qLon = parseFloat(sp.get("lon") ?? sp.get("lng"));
      const qZoom = parseFloat(sp.get("z") ?? sp.get("zoom"));
      if (Number.isFinite(qLat) && Number.isFinite(qLon)
          && qLat >= -85 && qLat <= 85 && qLon >= -180 && qLon <= 180) {
        const z = Number.isFinite(qZoom) ? Math.min(18, Math.max(2, qZoom)) : 5.25;
        return { lat: qLat, lon: qLon, zoom: z };
      }
    } catch (e) {}
    return null;
  }

  let _suppressHashSync = false;
  function syncMapViewToUrl(lat, lon, zoom) {
    if (_suppressHashSync) return;
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(zoom)) return;
    const nextHash = `#@${lat.toFixed(4)},${lon.toFixed(4)},${zoom.toFixed(2)}z`;
    if (window.location.hash !== nextHash) {
      try {
        window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${nextHash}`);
      } catch (e) {}
    }
  }

  function fitIndonesiaBounds(animate = false) {
    if (!map) return;
    // Tight FIR Indonesia framing matching desktop radar overview (~zoom 5.25)
    const bounds = [
      [-12.2, 92.2],
      [7.2, 141.5]
    ];
    map.fitBounds(bounds, {
      paddingTopLeft: [42, 46],
      paddingBottomRight: [42, 58],
      maxZoom: 5.75,
      animate: animate,
      duration: animate ? 0.65 : 0,
      easeLinearity: 0.22
    });
  }

  // Initialize Map (Default centered tightly on FIR Indonesia, or restored from URL #@lat,lon,zoomz)
  function initMap() {
    const initialUrlView = parseMapViewFromUrl();
    map = L.map("radarMap", {
      center: initialUrlView ? [initialUrlView.lat, initialUrlView.lon] : [-2.5, 116.85],
      zoom: initialUrlView ? initialUrlView.zoom : 5.25,
      zoomSnap: 0.25,
      zoomDelta: 0.5,
      zoomControl: true,
      attributionControl: false,
      zoomAnimation: true,
      fadeAnimation: true,
      markerZoomAnimation: true,
      inertia: true,
      inertiaDeceleration: 2400,
      easeLinearity: 0.2,
      wheelDebounceTime: 35,
      wheelPxPerZoomLevel: 95
    });

    // Keep 2D & 3D map canvases synced cleanly on any window/container resize
    if (typeof ResizeObserver !== "undefined") {
      const vp = document.querySelector(".main-viewport");
      if (vp) {
        let roRaf = null;
        const ro = new ResizeObserver(() => {
          if (roRaf) return;
          roRaf = window.requestAnimationFrame(() => {
            roRaf = null;
            map?.invalidateSize({ animate: false, pan: true });
            window.SkyGuardGlobe3D?.resize();
          });
        });
        ro.observe(vp);
      }
    }

    // Zoom-aware label decluttering: show all callsign+logo badges only when zoomed in (>= 6.5)
    function syncMapZoomClass() {
      const mapEl = document.getElementById("radarMap");
      if (!mapEl || !map) return;
      const z = map.getZoom();
      mapEl.classList.toggle("map-show-labels", z >= 6.5);
    }
    syncMapZoomClass();
    map.on("zoomend", syncMapZoomClass);

    window.requestAnimationFrame(() => {
      map.invalidateSize({ pan: false });
      if (initialUrlView) {
        map.setView([initialUrlView.lat, initialUrlView.lon], initialUrlView.zoom, { animate: false });
      } else {
        fitIndonesiaBounds(false);
      }
      syncMapZoomClass();
      const c = map.getCenter();
      syncMapViewToUrl(c.lat, c.lng, map.getZoom());
    });

    // Initialize with theme-aware basemap
    setBasemap(currentTheme === 'light' ? 'light' : 'dark');

    kotaLayer = L.layerGroup().addTo(map);
    indoBoxLayer = L.layerGroup();
    if (filters.indoBoxOnly) indoBoxLayer.addTo(map);
    firLayer = L.layerGroup().addTo(map);
    trailLayer = L.layerGroup().addTo(map);
    markerLayer = L.layerGroup().addTo(map);

    map.on("click", (e) => {
      if (e.originalEvent.target.id === "radarMap" || e.originalEvent.target.classList.contains("leaflet-container")) {
        deselectTarget();
      }
    });

    // Re-render markers & sync URL (#@lat,lon,zoomz) on pan/zoom
    let moveRenderTimer = null;
    map.on("moveend", () => {
      if (currentMapView === "2d") {
        const c = map.getCenter();
        syncMapViewToUrl(c.lat, c.lng, map.getZoom());
      }
      clearTimeout(moveRenderTimer);
      moveRenderTimer = setTimeout(() => {
        if (filteredFlights && filteredFlights.length > 0) {
          renderMarkers();
        }
      }, 120);
    });

    // Support manual URL hash edits (#@lat,lon,zoomz)
    window.addEventListener("hashchange", () => {
      const parsed = parseMapViewFromUrl();
      if (!parsed || !map) return;
      _suppressHashSync = true;
      if (currentMapView === "3d") {
        window.SkyGuardGlobe3D?.flyTo(parsed.lat, parsed.lon, parsed.zoom);
      } else {
        map.setView([parsed.lat, parsed.lon], parsed.zoom, { animate: true });
      }
      setTimeout(() => { _suppressHashSync = false; }, 350);
    });

    // Load clean FIR boundaries, outer Indonesia radar box, and City/Regency boundaries
    loadKotaIndonesia();
    renderIndonesiaOuterBox();
    loadFirIndonesia();
  }

  // Switch between 2D Flat Map (Leaflet) and 3D Interactive Globe (MapLibre GL v5)
  function setMapViewMode(mode) {
    const nextMode = (mode === "3d") ? "3d" : "2d";
    currentMapView = nextMode;

    const map2dEl = document.getElementById("radarMap");
    const globe3dEl = document.getElementById("radarGlobe3D");
    const btn2d = document.getElementById("btnView2D");
    const btn3d = document.getElementById("btnView3D");

    if (btn2d) btn2d.classList.toggle("active", nextMode === "2d");
    if (btn3d) btn3d.classList.toggle("active", nextMode === "3d");

    if (nextMode === "3d") {
      if (map2dEl) map2dEl.style.display = "none";
      if (globe3dEl) globe3dEl.style.display = "block";
      const g = window.SkyGuardGlobe3D;
      if (g) {
        if (!g.isReady()) {
          g.init("radarGlobe3D", {
            basemap: currentBasemapKey,
            flights: filteredFlights,
            selectedIcao: selectedIcao,
            firGeoJson: firGeoJsonCache,
            firVisible: isFirVisible,
            indoBox: INDONESIA_OUTER_BOX,
            indoBoxVisible: filters.indoBoxOnly,
            onSelectFlight: (icao) => {
              const target = filteredFlights.find(x => x.icao24 === icao) || allFlights.find(x => x.icao24 === icao);
              if (target) selectTarget(target, true);
            }
          });
        } else {
          g.setBasemap(currentBasemapKey);
          g.setFirData(firGeoJsonCache, isFirVisible);
          g.setIndoBox(INDONESIA_OUTER_BOX, filters.indoBoxOnly);
          g.setFlights(filteredFlights, selectedIcao);
        }
        window.requestAnimationFrame(() => {
          g.resize();
          if (!selectedIcao) g.fitIndonesia();
        });
      }
    } else {
      if (globe3dEl) globe3dEl.style.display = "none";
      if (map2dEl) map2dEl.style.display = "block";
      window.requestAnimationFrame(() => {
        map?.invalidateSize({ pan: false });
        renderMarkers();
      });
    }
  }

  // Switch Basemap Layer
  function setBasemap(type) {
    currentBasemapKey = BASEMAPS[type] ? type : "dark";
    const cfg = BASEMAPS[currentBasemapKey];

    if (baseTileLayer) map.removeLayer(baseTileLayer);
    if (refTileLayer) map.removeLayer(refTileLayer);

    baseTileLayer = L.tileLayer(cfg.base, { maxZoom: cfg.maxZoom }).addTo(map);
    if (cfg.ref) {
      refTileLayer = L.tileLayer(cfg.ref, { maxZoom: cfg.maxZoom, opacity: 0.65 }).addTo(map);
    }

    if (window.SkyGuardGlobe3D?.isReady()) {
      window.SkyGuardGlobe3D.setBasemap(currentBasemapKey);
    }
  }

  // Load and Render Clean FIR Indonesia Boundaries (Line only, NO text/labels, NO box)
  async function loadFirIndonesia() {
    try {
      const resp = await fetch("/data/fir_indonesia_clean.geojson");
      if (!resp.ok) return;
      const geojsonData = await resp.json();
      firGeoJsonCache = geojsonData;
      window.SkyGuardGlobe3D?.setFirData(geojsonData, isFirVisible);

      L.geoJSON(geojsonData, {
        style: function (feature) {
          const isUpg = (feature.properties.name || "").includes("Ujung Pandang");
          return {
            color: isUpg ? "#ef4444" : "#f97316",
            weight: 1.8,
            opacity: 0.8,
            dashArray: "5, 5",
            fill: false,
            interactive: false
          };
        }
      }).addTo(firLayer);

    } catch (e) {
      console.warn("Could not load FIR Indonesia GeoJSON:", e);
    }
  }

  // Toggle FIR Indonesia Visibility
  function toggleFirLayer() {
    isFirVisible = !isFirVisible;
    const btn = document.getElementById("btnToggleFir");
    const statusText = document.getElementById("firStatusText");

    if (isFirVisible) {
      map.addLayer(firLayer);
      btn.classList.add("fir-btn-active");
      statusText.textContent = "FIR";
    } else {
      map.removeLayer(firLayer);
      btn.classList.remove("fir-btn-active");
      statusText.textContent = "FIR";
    }
    window.SkyGuardGlobe3D?.setFirData(firGeoJsonCache, isFirVisible);
  }

  // Load and Render Indonesian Kabupaten/Kota Administrative Boundaries
  async function loadKotaIndonesia() {
    try {
      const resp = await fetch("/data/indonesia_kota.geojson");
      if (!resp.ok) return;
      const geojsonData = await resp.json();

      const canvasRenderer = L.canvas({ padding: 0.5 });
      const getBaseStyle = () => ({
        color: currentTheme === "light" ? "#0284c7" : "#38bdf8",
        weight: 0.85,
        opacity: currentTheme === "light" ? 0.5 : 0.4,
        dashArray: "2, 3",
        fillColor: currentTheme === "light" ? "#0ea5e9" : "#38bdf8",
        fillOpacity: 0.015
      });

      kotaGeoJsonLayer = L.geoJSON(geojsonData, {
        renderer: canvasRenderer,
        style: getBaseStyle,
        onEachFeature: function (feature, layer) {
          const name = feature.properties && feature.properties.name;
          if (name) {
            layer.bindTooltip(name, {
              sticky: true,
              direction: "top",
              className: "kota-tooltip",
              opacity: 0.95
            });
          }
          layer.on("mouseover", function () {
            layer.setStyle({ weight: 1.8, opacity: 0.9, fillOpacity: 0.08 });
          });
          layer.on("mouseout", function () {
            if (kotaGeoJsonLayer) kotaGeoJsonLayer.resetStyle(layer);
          });
        }
      }).addTo(kotaLayer);
    } catch (e) {
      console.warn("Could not load Indonesia Kota GeoJSON:", e);
    }
  }

  // Draw Outer Radar Perimeter Box outside FIR Indonesia (3° buffer)
  function renderIndonesiaOuterBox() {
    if (!indoBoxLayer) return;
    indoBoxLayer.clearLayers();
    const bounds = [
      [INDONESIA_OUTER_BOX.south, INDONESIA_OUTER_BOX.west],
      [INDONESIA_OUTER_BOX.north, INDONESIA_OUTER_BOX.east]
    ];
    L.rectangle(bounds, {
      color: "#10b981",
      weight: 1.8,
      opacity: 0.78,
      dashArray: "10, 6",
      fillColor: "#10b981",
      fillOpacity: 0.015,
      interactive: false
    }).addTo(indoBoxLayer);
  }

  function setIndoBoxActive(active) {
    filters.indoBoxOnly = !!active;
    const btn = document.getElementById("btnToggleIndoBox");
    const txt = document.getElementById("indoBoxStatusText");
    if (filters.indoBoxOnly) {
      if (map && indoBoxLayer && !map.hasLayer(indoBoxLayer)) map.addLayer(indoBoxLayer);
      if (btn) btn.classList.add("indobox-btn-active");
      if (txt) txt.textContent = "Box ID";
    } else {
      if (map && indoBoxLayer && map.hasLayer(indoBoxLayer)) map.removeLayer(indoBoxLayer);
      if (btn) btn.classList.remove("indobox-btn-active");
      if (txt) txt.textContent = "Box ID";
    }
    window.SkyGuardGlobe3D?.setIndoBox(INDONESIA_OUTER_BOX, filters.indoBoxOnly);
    updateSourceComparisonCounts(allFlights);
    applyFilters();
  }

  // Toggle 685 Indonesian Airports Layer (from Feniks / airports_indonesia.json)
  async function loadAirportsIndonesia() {
    if (airportsLoaded || !airportsLayer) return;
    airportsLoaded = true;
    try {
      const resp = await fetch("/api/airports-indonesia");
      if (!resp.ok) return;
      const payload = await resp.json();
      const list = Array.isArray(payload) ? payload : (payload.airports || []);
      const canvasRenderer = L.canvas({ padding: 0.4 });
      const typeColors = {
        large: "#38bdf8",
        medium: "#10b981",
        small: "#f59e0b",
        heliport: "#c084fc"
      };
      list.forEach((ap) => {
        const lat = Number(ap.latitude ?? ap.lat);
        const lon = Number(ap.longitude ?? ap.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
        const t = (ap.airport_type || ap.type || "small").toLowerCase();
        const col = typeColors[t] || "#f59e0b";
        const r = t === "large" ? 5 : (t === "medium" ? 3.8 : 2.6);
        const code = ap.iata || ap.icao || ap.ident || "";
        const label = `${code ? `[${code}] ` : ""}${ap.name || "Bandara"}${ap.region ? ` · ${ap.region}` : ""}`;
        L.circleMarker([lat, lon], {
          renderer: canvasRenderer,
          radius: r,
          color: col,
          weight: 1.2,
          fillColor: col,
          fillOpacity: 0.65
        }).bindTooltip(label, { direction: "top", opacity: 0.92 }).addTo(airportsLayer);
      });
    } catch (e) {
      console.warn("[AIRPORTS] Failed to load Indonesia airports:", e);
    }
  }

  async function toggleAirportsLayer() {
    isAirportsVisible = !isAirportsVisible;
    const btn = document.getElementById("btnToggleAirports");
    const txt = document.getElementById("airportsStatusText");
    if (isAirportsVisible) {
      if (!airportsLayer) airportsLayer = L.layerGroup();
      await loadAirportsIndonesia();
      if (map && !map.hasLayer(airportsLayer)) map.addLayer(airportsLayer);
      if (btn) btn.classList.add("airport-btn-active");
      if (txt) txt.textContent = "Bandara";
    } else {
      if (map && airportsLayer && map.hasLayer(airportsLayer)) map.removeLayer(airportsLayer);
      if (btn) btn.classList.remove("airport-btn-active");
      if (txt) txt.textContent = "Bandara";
    }
  }

  // Toggle Indonesian Kota/Kabupaten Boundaries Visibility
  function toggleKotaLayer() {
    isKotaVisible = !isKotaVisible;
    const btn = document.getElementById("btnToggleKota");
    const statusText = document.getElementById("kotaStatusText");

    if (isKotaVisible) {
      map.addLayer(kotaLayer);
      if (btn) btn.classList.add("kota-btn-active");
      if (statusText) statusText.textContent = "Kota";
    } else {
      map.removeLayer(kotaLayer);
      if (btn) btn.classList.remove("kota-btn-active");
      if (statusText) statusText.textContent = "Kota";
    }
  }

  // Fetch Live Flights from Backend (mode-aware)
  async function fetchFlights(isManual = false) {
    const statusText = document.getElementById("apiStatusText");
    const refreshBtn = document.getElementById("btnManualRefresh");
    
    if (isManual && refreshBtn) {
      refreshBtn.classList.add("active");
    }

    // Start top loading bar
    TopLoader.start();

    try {
      // Fetch only what the active mode needs (military-only is ~20x smaller than all-flights)
      const isMilOnly = (flightMode === 'military');
      const url = isManual
        ? (isMilOnly ? "/api/refresh" : "/api/refresh-all")
        : (isMilOnly ? "/api/military-flights" : "/api/all-flights");
      const method = isManual ? "POST" : "GET";
      
      const response = await fetch(url, { method });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      
      const data = await response.json();
      const fetchedData = data.flights || [];
      const stats = data.stats || {};

      if (isMilOnly) {
        allFlightsRaw = fetchedData;
        if (!allFlightsAll.length) {
          allFlightsAll = fetchedData;
        }
        window.__skyguardHasAllFlights = false;
      } else {
        allFlightsRaw = fetchedData.filter(f => f.is_military);
        allFlightsAll = fetchedData;
        window.__skyguardHasAllFlights = true;
      }

      // Set allFlights based on current mode
      updateFlightsByMode();

      const totalShown = allFlights.length;
      const statusPill = document.getElementById("apiStatusPill");
      const liveDot = document.getElementById("livePulseDot");
      const pbDot = document.getElementById("pushbuildBtnDot");
      const srcInfo = stats.sources || {};
      const pbPart = srcInfo.pushbuild_configured
        ? ` · Pushbuild: ${srcInfo.pushbuild_military || 0} (+${srcInfo.pushbuild_added || 0})`
        : "";
      const lolPart = ` · ADSB.lol: ${srcInfo.adsblol_military || 0} mil / ${srcInfo.adsblol_indonesia || 0} ID`;
      const srcSuffix = `${pbPart}${lolPart}`;

      if (pbDot) {
        if (srcInfo.pushbuild_last_error) pbDot.className = "src2-dot error";
        else if (srcInfo.pushbuild_configured) pbDot.className = "src2-dot active";
        else pbDot.className = "src2-dot";
      }

      if (stats.quota && stats.quota.rate_limited) {
        if (statusText) statusText.textContent = `CACHED (${totalShown})`;
        if (statusPill) statusPill.title = `OpenSky daily quota reached (4,000 credits). Serving cached flights seamlessly. Retrying in ${stats.quota.retry_after_s || 180}s.${srcSuffix}`;
        if (liveDot) liveDot.className = "live-pulse paused";
      } else if (isPollingActive) {
        if (statusText) statusText.textContent = `LIVE (${totalShown})`;
        if (statusPill) statusPill.title = `OpenSky Network ADS-B Stream Active · Daily Allowance: 4,000 credits${srcSuffix}`;
        if (liveDot) liveDot.className = "live-pulse";
      } else {
        if (statusText) statusText.textContent = `PAUSED (${totalShown})`;
        if (liveDot) liveDot.className = "live-pulse paused";
      }

      updateStatsBar(stats);
      updateCountryDropdown(allFlights);
      updateCategoryCounts(stats, allFlights);
      updateSourceComparisonCounts(allFlights);
      checkForeignMilFirAlerts(allFlightsRaw.length ? allFlightsRaw : allFlightsAll);

      applyFilters();

      // Complete the top loading bar — data rendered successfully
      TopLoader.finish();

      SoundFX.playRadarBeep();

      // Emergency & Detection Alerts Banner (exclude foreign_mil_fir to avoid redundancy with dedicated bottom-right HUD)
      const emergencyBanner = document.getElementById("emergencyBanner");
      const emergencyText = document.getElementById("emergencyBannerText");
      const emergencySub = document.getElementById("emergencyBannerSub");

      const nonFirAlerts = (stats.alerts || []).filter(a => {
        const lbl = (a.label || "").toUpperCase();
        return a.type !== "foreign_mil_fir" && !lbl.includes("FOREIGN MIL IN FIR");
      });
      const criticalAlerts = nonFirAlerts.filter(a => a.severity === "critical");
      const totalAlerts = nonFirAlerts.length;

      const formatBannerCs = (a) => {
        const cs = (a.callsign || "").trim();
        if (cs && cs.toUpperCase() !== "N/A" && cs.toUpperCase() !== "NO CALL") return cs;
        return (a.icao24 || "TARGET").toUpperCase();
      };

      if (criticalAlerts.length > 0) {
        const topAlert = criticalAlerts[0];
        if (emergencyBanner) {
          emergencyBanner.style.display = "flex";
          emergencyBanner.style.background = "";
          emergencyBanner.style.borderColor = "";
          emergencyBanner.classList.add("is-critical");
          emergencyBanner.classList.remove("is-warning");
          if (emergencyText) emergencyText.textContent = `${formatBannerCs(topAlert)}: ${topAlert.label}`;
          if (emergencySub) emergencySub.textContent = criticalAlerts.length > 1 ? `+${criticalAlerts.length - 1} MORE` : "TRACK";
          emergencyBanner.onclick = () => {
            const target = allFlights.find(f => f.icao24 === topAlert.icao24);
            if (target) selectTarget(target, true);
          };
        }
        SoundFX.playEmergencyAlarm();
      } else if (totalAlerts > 0) {
        const topAlert = nonFirAlerts[0];
        if (emergencyBanner) {
          emergencyBanner.style.display = "flex";
          emergencyBanner.style.background = "";
          emergencyBanner.style.borderColor = "";
          emergencyBanner.classList.add("is-warning");
          emergencyBanner.classList.remove("is-critical");
          if (emergencyText) emergencyText.textContent = `${formatBannerCs(topAlert)}: ${topAlert.label}`;
          if (emergencySub) emergencySub.textContent = "TRACK";
          emergencyBanner.onclick = () => {
            const target = allFlights.find(f => f.icao24 === topAlert.icao24);
            if (target) selectTarget(target, true);
          };
        }
      } else {
        if (emergencyBanner) emergencyBanner.style.display = "none";
      }

      if (stats && stats.quota && stats.quota.poll_interval_s) {
        pollIntervalSeconds = stats.quota.poll_interval_s;
        const cdBox = document.getElementById("countdownBox");
        if (cdBox) {
          const isPeak = stats.quota.schedule_mode === "PEAK_WIB";
          const label = isPeak ? "⚡ PEAK (08:00-16:30 WIB: 10s)" : "🌙 STANDBY (16:30-08:00 WIB: 70s)";
          cdBox.title = `Next radar scan: ${pollIntervalSeconds}s [${label}]`;
        }
      }

      secondsRemaining = pollIntervalSeconds;

      // Update trajectory & HUD detail panel smoothly on periodic radar sweeps
      if (selectedIcao) {
        const activeTarget = (allFlightsAll || []).find(f => f.icao24 === selectedIcao)
          || (allFlights || []).find(f => f.icao24 === selectedIcao);
        if (activeTarget) {
          updateDetailPanel(activeTarget);
          updateTargetTrajectory(activeTarget, false);
        }
      }

    } catch (err) {
      console.error("Flight fetch error:", err);
      statusText.textContent = "RECONNECTING...";
      TopLoader.error();
    } finally {
      if (refreshBtn) refreshBtn.classList.remove("active");
    }
  }

  // Update allFlights array based on current flightMode
  function updateFlightsByMode() {
    if (flightMode === 'military') {
      allFlights = allFlightsRaw;
    } else if (flightMode === 'commercial') {
      allFlights = allFlightsAll.filter(f => !f.is_military);
    } else { // 'all'
      allFlights = allFlightsAll;
    }
  }

  // Update Stats Bar UI
  function updateStatsBar(stats) {
    document.getElementById("statAirborne").textContent = stats.airborne ?? 0;
    document.getElementById("statFirIndo").textContent = stats.in_fir_indonesia ?? 0;
    document.getElementById("statNations").textContent = (stats.top_countries ? stats.top_countries.length : 0);
    
    // Military stats
    const milCats = stats.military_categories || stats.categories || {};
    document.getElementById("statMilitary").textContent = stats.total_military ?? 0;
    document.getElementById("statFighters").textContent = milCats.fighter ?? 0;
    document.getElementById("statCargo").textContent = (milCats.transport || 0) + (milCats.tanker || 0);
    document.getElementById("statHelos").textContent = milCats.helicopter ?? 0;
    document.getElementById("statRecon").textContent = milCats.recon ?? 0;
    const droneCount = milCats.drone ?? 0;
    const droneStatEl = document.getElementById("statDrones");
    const droneItemEl = document.getElementById("statDronesItem");
    if (droneStatEl) droneStatEl.textContent = droneCount;
    if (droneItemEl) droneItemEl.classList.toggle("has-active-drones", droneCount > 0);

    // Commercial stats
    const comCats = stats.commercial_categories || {};
    document.getElementById("statCommercial").textContent = stats.total_commercial ?? 0;
    document.getElementById("statAirlines").textContent = comCats.airline ?? 0;
    document.getElementById("statCargoCom").textContent = comCats.cargo_commercial ?? 0;

    // Toggle visibility of stat groups based on mode
    const showMil = (flightMode === 'military' || flightMode === 'all');
    const showCom = (flightMode === 'commercial' || flightMode === 'all');
    document.querySelectorAll('.mil-stat-group').forEach(el => {
      el.style.display = showMil ? '' : 'none';
    });
    document.querySelectorAll('.com-stat-group').forEach(el => {
      el.style.display = showCom ? '' : 'none';
    });
  }

  // Update Category Counts on Pills
  function updateCategoryCounts(stats, currentFlights) {
    const total = currentFlights.length;
    const firIndoCount = currentFlights.filter(f => f.in_fir_indonesia).length;
    const detCount = currentFlights.filter(f => f.has_detection).length;
    const milCats = stats.military_categories || stats.categories || {};
    const comCats = stats.commercial_categories || {};

    // Count commercial cats from live data for "all" mode accuracy
    const liveComCats = {};
    currentFlights.filter(f => f.is_commercial).forEach(f => {
      const cat = f.category || 'airline';
      liveComCats[cat] = (liveComCats[cat] || 0) + 1;
    });

    const pillLabels = {
      // Military
      fighter: 'Fighter', bomber: 'Bomber', transport: 'Transport',
      tanker: 'Tanker', recon: 'Recon', trainer: 'Trainer',
      drone: 'UAV', military_general: 'Other military',
      // Commercial
      heavy: 'Heavy', airline: 'Airline', cargo_commercial: 'Cargo',
      charter: 'Charter', turboprop: 'Turboprop', business_jet: 'Business jet',
      light_aircraft: 'Light GA', general_aviation: 'Other GA',
    };

    document.querySelectorAll('.cat-pill').forEach(pill => {
      const cat = pill.dataset.category;
      if (cat === 'all') {
        pill.textContent = `All (${total})`;
      } else if (cat === 'fir_indo') {
        pill.textContent = `In FIR (${firIndoCount})`;
      } else if (cat === 'detections') {
        pill.textContent = `Alerts (${detCount})`;
      } else if (cat === 'helicopter') {
        // helicopter exists in both mil + com pills
        const isMilPill = pill.classList.contains('mil-cat-pill');
        const count = isMilPill ? (milCats.helicopter || 0) : (liveComCats.helicopter || comCats.helicopter || 0);
        const label = isMilPill ? 'Helicopter' : 'Helicopter';
        pill.textContent = `${label} (${count})`;
      } else {
        const label = pillLabels[cat] || (cat.charAt(0).toUpperCase() + cat.slice(1).replace('_', ' '));
        const isMilCat = ['fighter','bomber','transport','tanker','recon','trainer','drone','military_general'].includes(cat);
        const count = isMilCat ? (milCats[cat] || 0) : (liveComCats[cat] || comCats[cat] || 0);
        pill.textContent = `${label} (${count})`;
      }
    });
  }

  // Update Country Filter Dropdown
  function updateCountryDropdown(flights) {
    const select = document.getElementById("countrySelect");
    const currentVal = select.value;
    
    const countryCounts = {};
    flights.forEach(f => {
      if (f.country) countryCounts[f.country] = (countryCounts[f.country] || 0) + 1;
    });

    const sortedCountries = Object.entries(countryCounts).sort((a, b) => b[1] - a[1]);

    select.innerHTML = `<option value="all">All Countries (${flights.length})</option>`;
    sortedCountries.forEach(([country, count]) => {
      const opt = document.createElement("option");
      opt.value = country;
      opt.textContent = `${country} (${count})`;
      if (country === currentVal) opt.selected = true;
      select.appendChild(opt);
    });
  }

  function getSourceBadgeMeta(dataSource) {
    const ds = (dataSource || "opensky").toLowerCase();
    const isMulti = ds.includes("+");
    let cls = "src-opensky";
    if (isMulti) cls = "src-multi";
    else if (ds.includes("fr24")) cls = "src-fr24";
    else if (ds.includes("adsb.lol")) cls = "src-adsblol";
    else if (ds.includes("pushbuild")) cls = "src-pushbuild";

    const shortLabel = isMulti
      ? ds.replace("opensky", "OS").replace("pushbuild", "PB").replace("adsb.lol", "LOL").replace("fr24", "FR24").toUpperCase()
      : (ds === "opensky" ? "OPENSKY" : ds.toUpperCase());
    return { ds: ds.toUpperCase(), cls, shortLabel };
  }

  function updateSourceComparisonCounts(flights) {
    let osCount = 0;
    let lolCount = 0;
    let pbCount = 0;
    let fr24Count = 0;
    let overlapCount = 0;
    let totalInScope = 0;

    for (let i = 0; i < flights.length; i++) {
      const f = flights[i];
      if (filters.indoBoxOnly && !isInsideIndonesiaBox(f)) continue;
      totalInScope++;
      const ds = (f.data_source || "opensky").toLowerCase();
      if (ds.includes("opensky")) osCount++;
      if (ds.includes("adsb.lol")) lolCount++;
      if (ds.includes("pushbuild")) pbCount++;
      if (ds.includes("fr24")) fr24Count++;
      if (ds.includes("+")) overlapCount++;
    }

    const setTxt = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = val;
    };
    setTxt("srcCountAll", totalInScope);
    setTxt("srcCountOpenSky", osCount);
    setTxt("srcCountAdsbLol", lolCount);
    setTxt("srcCountPushbuild", pbCount);
    setTxt("srcCountFr24", fr24Count);
    setTxt("srcCountOverlap", overlapCount);

    setTxt("dockSrcAll", totalInScope);
    setTxt("dockSrcOpenSky", osCount);
    setTxt("dockSrcAdsbLol", lolCount);
    setTxt("dockSrcPushbuild", pbCount);
    setTxt("dockSrcFr24", fr24Count);
  }

  // Apply Search & Filters
  function applyFilters() {
    const q = filters.search.toLowerCase().trim();
    
    filteredFlights = allFlights.filter(f => {
      if (filters.airborneOnly && f.on_ground) return false;
      if (filters.indoBoxOnly && !isInsideIndonesiaBox(f)) return false;
      if (filters.inFirIndoOnly && !f.in_fir_indonesia) return false;

      if (filters.source !== "all") {
        const ds = (f.data_source || "opensky").toLowerCase();
        if (filters.source === "multi") {
          if (!ds.includes("+")) return false;
        } else if (!ds.includes(filters.source)) {
          return false;
        }
      }

      // Mode-based filtering for category
      if (filters.category === "fir_indo") {
        if (!f.in_fir_indonesia) return false;
      } else if (filters.category === "detections") {
        if (!f.has_detection) return false;
      } else if (filters.category !== "all") {
        // For military mode, category maps directly
        // For commercial mode, category maps to flight_type
        const flightCat = f.category || f.flight_type || "";
        if (flightCat !== filters.category) return false;
      }

      if (filters.country !== "all" && f.country !== filters.country) return false;

      if (q) {
        const matchCall = (f.callsign || "").toLowerCase().includes(q);
        const matchIcao = (f.icao24 || "").toLowerCase().includes(q);
        const matchDesc = (f.desc || "").toLowerCase().includes(q);
        const matchOp = (f.operator || "").toLowerCase().includes(q);
        const matchType = (f.type_code || "").toLowerCase().includes(q);
        const matchCountry = (f.country || "").toLowerCase().includes(q);
        const matchOrigin = (f.origin || "").toLowerCase().includes(q);
        const matchDest = (f.destination || "").toLowerCase().includes(q);

        if (!matchCall && !matchIcao && !matchDesc && !matchOp && !matchType && !matchCountry && !matchOrigin && !matchDest) {
          return false;
        }
      }

      return true;
    });

    renderMarkers();
    renderFlightsList();
    renderTelemetryTable();
  }

  // Render or Update Map Markers efficiently (with Viewport Culling + Marker Cap)
  const MAX_RENDERED_MARKERS = 650;
  function renderMarkers() {
    if (window.SkyGuardGlobe3D?.isReady()) {
      window.SkyGuardGlobe3D.setFlights(filteredFlights, selectedIcao);
    }
    if (currentMapView === "3d") return;

    const currentIcaos = new Set();
    const bounds = map ? map.getBounds().pad(0.25) : null;

    // 1. Filter to aircraft inside visible map bounds (always keep selected target)
    let visibleFlights = [];
    for (let i = 0; i < filteredFlights.length; i++) {
      const flight = filteredFlights[i];
      if (!Number.isFinite(flight.lat) || !Number.isFinite(flight.lon)) continue;
      const isSelected = flight.icao24 === selectedIcao;
      if (!bounds || isSelected || bounds.contains([flight.lat, flight.lon])) {
        visibleFlights.push(flight);
      }
    }

    // 2. Cap rendered SVG markers when zoomed out globally so DOM stays fast
    if (visibleFlights.length > MAX_RENDERED_MARKERS) {
      visibleFlights.sort((a, b) => {
        const score = (f) => (
          (f.icao24 === selectedIcao ? 1000 : 0) +
          (f.is_emergency || f.max_severity === "critical" ? 500 : 0) +
          (f.in_fir_indonesia ? 200 : 0) +
          (f.is_military ? 100 : 0) +
          (f.has_detection ? 50 : 0) +
          (!f.on_ground ? 10 : 0)
        );
        return score(b) - score(a);
      });
      visibleFlights = visibleFlights.slice(0, MAX_RENDERED_MARKERS);
    }

    visibleFlights.forEach(flight => {
      currentIcaos.add(flight.icao24);
      const isSelected = flight.icao24 === selectedIcao;
      const isForeignMilInFir = Boolean(
        flight.is_military && flight.in_fir_indonesia && flight.country && flight.country.toLowerCase() !== "indonesia"
      );
      const hasCritical = Boolean(flight.is_emergency || flight.max_severity === "critical" || isForeignMilInFir);
      const isDrone = (flight.category || "").toLowerCase() === "drone";
      const zOffset = isSelected
        ? 3000
        : (hasCritical ? 2500 : (isDrone ? 1500 : (flight.is_military ? 800 : 100)));

      const icon = AircraftIcons.createMarkerIcon(flight, isSelected);

      if (markersMap.has(flight.icao24)) {
        const marker = markersMap.get(flight.icao24);
        marker.setLatLng([flight.lat, flight.lon]);
        marker.setIcon(icon);
        marker.setZIndexOffset(zOffset);
      } else {
        const marker = L.marker([flight.lat, flight.lon], { icon, zIndexOffset: zOffset });
        marker.on("click", (e) => {
          L.DomEvent.stopPropagation(e);
          selectTarget(flight);
        });
        markerLayer.addLayer(marker);
        markersMap.set(flight.icao24, marker);
      }
    });

    markersMap.forEach((marker, icao) => {
      if (!currentIcaos.has(icao)) {
        markerLayer.removeLayer(marker);
        markersMap.delete(icao);
      }
    });
  }

  // Render Sidebar Flight Cards (Incremental Batched Rendering)
  const LIST_BATCH_SIZE = 80;
  let renderedListCount = 0;

  function buildFlightCardElement(flight) {
    const isCommercial = flight.is_commercial;
    const hasCritical = flight.is_emergency || flight.max_severity === "critical";
    const hasWarning = flight.max_severity === "warning";

    const card = document.createElement("div");
    card.className = `flight-card ${flight.icao24 === selectedIcao ? "active" : ""} ${hasCritical ? "has-critical" : (hasWarning ? "has-warning" : "")} ${flight.in_fir_indonesia ? "in-fir-indo" : ""} ${isCommercial ? "is-commercial" : ""}`;
    card.dataset.icao = flight.icao24;

    const altDisplay = flight.on_ground ? "ON GROUND" : (flight.alt_ft ? `${flight.alt_ft.toLocaleString()} ft` : "N/A");
    const speedDisplay = flight.speed_kts ? `${flight.speed_kts} kts` : "N/A";
    const modelDisplay = flight.desc || flight.type_code || (isCommercial ? "Commercial Aircraft" : "Tactical Airframe");

    const firBadgeHtml = flight.in_fir_indonesia
      ? `<span class="card-fir-badge">${flight.fir_name || 'FIR INDO'}</span>`
      : "";

    const srcMeta = getSourceBadgeMeta(flight.data_source);
    const sourceBadgeHtml = `<span class="card-source-badge ${srcMeta.cls}" title="Source ADS-B: ${escapeHtml(srcMeta.ds)}">${escapeHtml(srcMeta.shortLabel)}</span>`;

    let miniBadgesHtml = "";
    if (flight.detections && flight.detections.length > 0) {
      miniBadgesHtml = `<div class="card-detections-row">` +
        flight.detections.slice(0, 3).map(d => `<span class="det-badge ${d.severity}">${d.label}</span>`).join("") +
        (flight.detections.length > 3 ? `<span class="det-badge info">+${flight.detections.length - 3}</span>` : "") +
        `</div>`;
    }

    const CAT_LABEL_MAP = {
      heavy: 'WIDEBODY', airline: 'AIRLINE', cargo_commercial: 'CARGO',
      charter: 'CHARTER', turboprop: 'TURBOPROP', business_jet: 'BIZJET',
      light_aircraft: 'LIGHT GA', helicopter: 'HELICOPTER', general_aviation: 'GEN. AVIATION',
      fighter: 'FIGHTER', bomber: 'BOMBER', transport: 'MIL TRANSPORT',
      tanker: 'TANKER', recon: 'ISR/RECON', trainer: 'TRAINER',
      drone: 'UAV/DRONE', military_general: 'MILITARY'
    };
    const typeLabel = CAT_LABEL_MAP[flight.category] || (flight.category || 'UNKNOWN').replace(/_/g, ' ').toUpperCase();
    const typeCodePart = flight.type_code ? ` · ${flight.type_code}` : '';

    card.innerHTML = `
      <div class="flight-card-top">
        <div class="card-callsign">
          <span>${flight.callsign}</span>
          <span class="card-icao-badge">#${flight.icao24}</span>
          ${firBadgeHtml}
          ${sourceBadgeHtml}
        </div>
        <div class="card-country-flag">${flight.country || "Unknown"}</div>
      </div>
      <div class="card-model-row">
        <span>${modelDisplay}</span>
        <span class="card-type-badge cat-${(flight.category || 'general').replace(/_/g, '-')}">${typeLabel}${typeCodePart}</span>
      </div>
      ${miniBadgesHtml}
      <div class="card-route-row">
        <span>${flight.origin || (isCommercial ? 'Origin' : 'Tactical Origin')}</span>
        <span>➔</span>
        <span>${flight.destination || (isCommercial ? 'Destination' : 'In Flight')}</span>
      </div>
      <div class="card-telemetry-row">
        <div class="telemetry-item">ALT: <span>${altDisplay}</span></div>
        <div class="telemetry-item">SPD: <span>${speedDisplay}</span></div>
        <div class="telemetry-item">SQK: <span>${flight.squawk || "---"}</span></div>
      </div>
    `;

    card.addEventListener("click", () => {
      selectTarget(flight, true);
    });

    return card;
  }

  function appendFlightCardBatch() {
    const container = document.getElementById("flightsListContainer");
    if (!container || renderedListCount >= filteredFlights.length) return;

    const existingMore = container.querySelector(".flight-list-load-more");
    if (existingMore) existingMore.remove();

    const end = Math.min(renderedListCount + LIST_BATCH_SIZE, filteredFlights.length);
    const frag = document.createDocumentFragment();
    for (let i = renderedListCount; i < end; i++) {
      frag.appendChild(buildFlightCardElement(filteredFlights[i]));
    }
    renderedListCount = end;

    if (renderedListCount < filteredFlights.length) {
      const remaining = filteredFlights.length - renderedListCount;
      const moreBtn = document.createElement("button");
      moreBtn.type = "button";
      moreBtn.className = "flight-list-load-more";
      moreBtn.style.cssText = "width:100%;padding:8px;margin-top:6px;background:var(--bg-card);border:1px solid var(--border-subtle);border-radius:6px;color:var(--accent-cyan);font-size:0.75rem;font-weight:600;cursor:pointer;";
      moreBtn.textContent = `Muat ${Math.min(LIST_BATCH_SIZE, remaining)} lagi (${remaining} tersisa)`;
      moreBtn.addEventListener("click", appendFlightCardBatch);
      frag.appendChild(moreBtn);
    }

    container.appendChild(frag);
  }

  function renderFlightsList() {
    const container = document.getElementById("flightsListContainer");
    container.innerHTML = "";
    renderedListCount = 0;

    if (filteredFlights.length === 0) {
      container.innerHTML = `
        <div style="text-align: center; padding: 30px 16px; color: var(--text-dim); font-size: 0.8rem;">
          <div>No aircraft matching active criteria.</div>
        </div>
      `;
      return;
    }

    appendFlightCardBatch();

    if (!container.dataset.scrollBound) {
      container.dataset.scrollBound = "1";
      container.addEventListener("scroll", () => {
        if (renderedListCount < filteredFlights.length &&
            container.scrollTop + container.clientHeight >= container.scrollHeight - 120) {
          appendFlightCardBatch();
        }
      });
    }
  }

  // Update Left Target HUD Panel with live flight telemetry
  function updateDetailPanel(flight) {
    if (!flight) return;

    const callsignEl = document.getElementById("targetCallsign");
    if (callsignEl) callsignEl.textContent = flight.callsign || "---";

    const icaoEl = document.getElementById("targetIcao");
    if (icaoEl) icaoEl.textContent = `#${flight.icao24}`;

    const descEl = document.getElementById("targetDesc");
    if (descEl) descEl.textContent = flight.desc || flight.type_code || "Aircraft";

    const opEl = document.getElementById("targetOperator");
    if (opEl) opEl.textContent = flight.operator || `${flight.country} Operator`;

    const logoEl = document.getElementById("targetAirlineLogo");
    if (logoEl) {
      if (flight.airline_iata && /^[A-Z0-9]{2}$/i.test(flight.airline_iata)) {
        logoEl.onerror = () => { logoEl.style.display = "none"; };
        logoEl.onload = () => { logoEl.style.display = "inline-block"; };
        logoEl.src = `/api/airline-logo/${encodeURIComponent(flight.airline_iata.toUpperCase())}`;
        logoEl.alt = flight.operator || flight.airline_iata;
      } else {
        logoEl.style.display = "none";
        logoEl.removeAttribute("src");
      }
    }

    const seatEl = document.getElementById("targetSeatCap");
    if (seatEl) {
      if (flight.seat_capacity) {
        seatEl.textContent = flight.seat_capacity;
        seatEl.style.display = "inline-flex";
      } else {
        seatEl.style.display = "none";
      }
    }

    const droneBadge = document.getElementById("targetDroneBadge");
    if (droneBadge) {
      const isDrone = (flight.category || "").toLowerCase() === "drone";
      droneBadge.style.display = isDrone ? "inline-flex" : "none";
    }

    const firBadge = document.getElementById("targetFirBadge");
    const firName = document.getElementById("targetFirName");
    if (firBadge) {
      if (flight.in_fir_indonesia) {
        firBadge.style.display = "flex";
        if (firName) firName.textContent = (flight.fir_name || "FIR INDONESIA").toUpperCase();
      } else {
        firBadge.style.display = "none";
      }
    }

    const srcBadge = document.getElementById("targetSourceBadge");
    if (srcBadge) {
      const srcMeta = getSourceBadgeMeta(flight.data_source);
      srcBadge.textContent = `SRC: ${srcMeta.ds}`;
      srcBadge.className = `target-source-badge ${srcMeta.cls}`;
      srcBadge.style.display = "inline-flex";
    }

    // Render Active Detections & Flight Anomalies in Target HUD
    const detBox = document.getElementById("targetDetectionsBox");
    const detList = document.getElementById("targetDetectionsList");
    if (detBox && detList) {
      if (flight.detections && flight.detections.length > 0) {
        detBox.style.display = "block";
        detList.innerHTML = flight.detections.map(d => `
          <div class="hud-detection-item ${d.severity}">
            <div class="hud-det-top">
              <span class="hud-det-label ${d.severity}">${d.label}</span>
              <span style="font-size:0.58rem; text-transform:uppercase; color:${d.severity === 'critical' ? '#ef4444' : (d.severity === 'warning' ? '#f59e0b' : '#38bdf8')}; font-weight:700;">${d.severity}</span>
            </div>
            <div class="hud-det-desc">${d.desc}</div>
          </div>
        `).join("");
      } else {
        detBox.style.display = "none";
      }
    }

    const origEl = document.getElementById("targetOrigin");
    if (origEl) {
      if (currentRouteData && currentRouteData.origin_display) {
        origEl.textContent = currentRouteData.origin_display;
      } else if (flight.origin) {
        origEl.textContent = flight.origin;
      } else if (!origEl.textContent || origEl.textContent === "---" || origEl.textContent.includes("Loading")) {
        origEl.textContent = "Resolving origin departure...";
      }
    }

    const destEl = document.getElementById("targetDest");
    if (destEl) {
      if (currentRouteData && currentRouteData.dest_display) {
        destEl.textContent = currentRouteData.dest_display;
      } else if (flight.destination) {
        destEl.textContent = flight.destination;
      } else if (!destEl.textContent || destEl.textContent === "---" || destEl.textContent.includes("Loading")) {
        destEl.textContent = "Resolving destination...";
      }
    }

    const altEl = document.getElementById("targetAlt");
    if (altEl) {
      altEl.innerHTML = flight.on_ground 
        ? `GROUND <span class="gauge-unit">SFC</span>` 
        : `${(flight.alt_ft ?? 0).toLocaleString()} <span class="gauge-unit">FT</span>`;
    }

    const spdEl = document.getElementById("targetSpeed");
    if (spdEl) spdEl.innerHTML = `${flight.speed_kts ?? 0} <span class="gauge-unit">KTS</span>`;

    const hdgEl = document.getElementById("targetHeading");
    if (hdgEl) hdgEl.innerHTML = `${Math.round(flight.heading ?? 0)}° <span class="gauge-unit">TRUE</span>`;
    
    const vr = flight.vert_rate_fpm ?? 0;
    const vrPrefix = vr > 0 ? "+" : "";
    const vrEl = document.getElementById("targetVertRate");
    if (vrEl) vrEl.innerHTML = `${vrPrefix}${vr} <span class="gauge-unit">FPM</span>`;
    
    const sqkEl = document.getElementById("targetSquawk");
    if (sqkEl) sqkEl.textContent = flight.squawk || "NONE";

    const ctyEl = document.getElementById("targetCountry");
    if (ctyEl) ctyEl.textContent = flight.country || "Unknown";
  }

  // Select Target Aircraft & Display HUD Card
  async function selectTarget(flight, shouldFly = true) {
    selectedIcao = flight.icao24;
    SoundFX.playTargetLock();

    const detailPanel = document.getElementById("detailPanel");
    detailPanel.classList.add("visible");
    document.querySelector(".main-viewport").classList.add("detail-open");

    // Avoid reducing the map to an unusable strip on compact desktops.
    // The flight list remains available from its edge handle.
    if (window.matchMedia("(max-width: 1280px)").matches) {
      isSidebarCollapsed = true;
      document.querySelector(".main-viewport").classList.add("sidebar-collapsed");
      document.getElementById("sidebarHud").classList.add("collapsed");
      document.getElementById("btnMinimizeSidebar").textContent = "‹";
    }
    map?.invalidateSize({ pan: false });

    updateDetailPanel(flight);

    if (shouldFly && Number.isFinite(flight.lat) && Number.isFinite(flight.lon)) {
      if (currentMapView === "3d") {
        window.requestAnimationFrame(() => {
          window.SkyGuardGlobe3D?.resize();
          window.SkyGuardGlobe3D?.flyTo(flight.lat, flight.lon, 4.8, 0);
        });
      } else {
        window.requestAnimationFrame(() => {
          map?.invalidateSize({ pan: false });
          map.flyTo([flight.lat, flight.lon], Math.max(map.getZoom(), 7), {
            duration: 0.9
          });
        });
      }
    }

    renderMarkers();
    document.querySelectorAll(".flight-card").forEach(c => {
      c.classList.toggle("active", c.dataset.icao === selectedIcao);
    });

    currentRouteData = null;
    currentTrailData = [];
    updateTargetTrajectory(flight, isRouteTrackActive);
    fetchAircraftPhoto(flight);
    fetchRelatedNewsForFlight(flight);
  }

  // OSINT-Radar Fusion (Direction 1: Selected Radar Target -> Related News)
  let relatedNewsSeq = 0;
  let relatedNewsAbort = null;

  async function fetchRelatedNewsForFlight(flight) {
    const box = document.getElementById("targetRelatedNewsBox");
    const list = document.getElementById("targetRelatedNewsList");
    const countEl = document.getElementById("targetRelatedNewsCount");
    if (!box || !list) return;

    const seq = ++relatedNewsSeq;
    if (relatedNewsAbort) {
      try { relatedNewsAbort.abort(); } catch (e) {}
    }
    relatedNewsAbort = new AbortController();

    box.style.display = "none";
    list.innerHTML = "";
    if (!flight || !flight.icao24) return;

    try {
      const resp = await fetch(`/api/flight-news/${encodeURIComponent(flight.icao24)}`, {
        signal: relatedNewsAbort.signal
      });
      if (seq !== relatedNewsSeq || flight.icao24 !== selectedIcao) return;
      if (!resp.ok) return;
      const json = await resp.json();
      if (seq !== relatedNewsSeq || flight.icao24 !== selectedIcao) return;

      const articles = (json && json.articles) ? json.articles : [];
      if (!articles.length) {
        box.style.display = "none";
        return;
      }

      if (countEl) countEl.textContent = String(articles.length);
      list.innerHTML = "";
      articles.slice(0, 3).forEach((art) => {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "related-news-item";
        item.innerHTML = `
          <div class="related-news-meta">
            <span class="related-news-reason">${escapeHtml(art.match_reason || "Terkait")}</span>
            <span class="related-news-src">${escapeHtml(art.media || "")}${art.time_ago ? ` · ${escapeHtml(art.time_ago)}` : ""}</span>
          </div>
          <div class="related-news-title">${escapeHtml(art.title || "")}</div>
        `;
        item.addEventListener("click", (e) => {
          e.stopPropagation();
          openArticleDetail(art);
        });
        list.appendChild(item);
      });
      box.style.display = "block";
    } catch (err) {
      if (err && err.name === "AbortError") return;
    }
  }

  // OSINT-Radar Fusion (Direction 2: News Target Chip -> Focus Live Radar Target)
  function jumpFromNewsToFlight(mf) {
    if (!mf || !mf.icao24) return;
    closeArticleDetail();
    const newsDrawer = document.getElementById("newsDrawer");
    if (newsDrawer) newsDrawer.classList.remove("open");

    const liveTarget = allFlightsAll.find(f => f.icao24 === mf.icao24)
      || allFlights.find(f => f.icao24 === mf.icao24)
      || allFlightsRaw.find(f => f.icao24 === mf.icao24);

    if (liveTarget) {
      // Ensure current flightMode displays this target
      if (flightMode === "military" && !liveTarget.is_military) {
        switchFlightMode("all");
      } else if (flightMode === "commercial" && liveTarget.is_military) {
        switchFlightMode("all");
      }
      selectTarget(liveTarget, true);
    } else if (Number.isFinite(mf.lat) && Number.isFinite(mf.lon)) {
      if (currentMapView === "3d") {
        window.SkyGuardGlobe3D?.flyTo(mf.lat, mf.lon, 6.0, 0);
      } else if (map) {
        map.flyTo([mf.lat, mf.lon], 8, { duration: 0.9 });
      }
    }
  }

  // Fetch and display aircraft photo from multi-provider backend with zero stale-image bleed & smooth decode transition
  let photoFetchSeq = 0;
  let photoAbortCtrl = null;
  const photoClientCache = new Map();

  function preloadImageUrl(url) {
    return new Promise((resolve, reject) => {
      if (!url) return reject(new Error("Empty URL"));
      const probe = new Image();
      probe.decoding = "async";
      probe.onload = () => {
        if (typeof probe.decode === "function") {
          probe.decode().then(() => resolve(url)).catch(() => resolve(url));
        } else {
          resolve(url);
        }
      };
      probe.onerror = () => reject(new Error("Image failed"));
      probe.src = url;
    });
  }

  async function fetchAircraftPhoto(flight) {
    const icao = typeof flight === "string" ? flight : (flight?.icao24 || "");
    const reg = typeof flight === "object" ? (flight.reg || flight.registration || "") : "";
    const typeCode = typeof flight === "object" ? (flight.type_code || "") : "";
    const model = typeof flight === "object" ? (flight.desc || "") : "";
    const category = typeof flight === "object" ? (flight.category || "") : "";

    const photoCard = document.getElementById("targetPhotoCard");
    const photoImg = document.getElementById("targetPhotoImg");
    const photoPlaceholder = document.getElementById("targetPhotoPlaceholder");
    const photoStatus = document.getElementById("targetPhotoStatus");
    const photoFooter = document.getElementById("targetPhotoFooter");
    const photographer = document.getElementById("targetPhotographer");
    const photoLink = document.getElementById("targetPhotoLink");

    if (!photoImg || !photoPlaceholder) return;

    // Cancel any previous in-flight photo fetch immediately
    const seq = ++photoFetchSeq;
    if (photoAbortCtrl) {
      try { photoAbortCtrl.abort(); } catch (e) {}
    }
    photoAbortCtrl = new AbortController();

    // Immediately clear previous aircraft bitmap so it NEVER lingers when switching targets
    photoImg.classList.remove("is-loaded");
    photoImg.style.display = "none";
    photoImg.removeAttribute("src");
    photoPlaceholder.classList.remove("is-hidden");
    photoPlaceholder.style.display = "flex";
    if (photoCard) photoCard.classList.add("is-loading");
    if (photoStatus) photoStatus.textContent = "Memuat foto pesawat...";
    if (photoFooter) photoFooter.style.display = "none";

    const showDecodedPhoto = async (data) => {
      if (seq !== photoFetchSeq || icao !== selectedIcao) return;
      if (!data || !data.has_photo || (!data.large && !data.thumbnail)) {
        if (photoCard) photoCard.classList.remove("is-loading");
        if (photoStatus) photoStatus.textContent = "Classified Sortie / No Photo on Record";
        return;
      }

      let readyUrl = null;
      try {
        readyUrl = await preloadImageUrl(data.large || data.thumbnail);
      } catch (e) {
        if (data.thumbnail && data.thumbnail !== data.large) {
          try {
            readyUrl = await preloadImageUrl(data.thumbnail);
          } catch (e2) {
            readyUrl = null;
          }
        }
      }

      // Discard if user already switched to another aircraft while decoding
      if (seq !== photoFetchSeq || icao !== selectedIcao) return;
      if (photoCard) photoCard.classList.remove("is-loading");

      if (!readyUrl) {
        if (photoStatus) photoStatus.textContent = "Classified / Wireframe Profile";
        return;
      }

      photoImg.src = readyUrl;
      photoImg.style.display = "block";
      window.requestAnimationFrame(() => {
        if (seq !== photoFetchSeq || icao !== selectedIcao) return;
        photoImg.classList.add("is-loaded");
        photoPlaceholder.classList.add("is-hidden");
        if (photoFooter) photoFooter.style.display = "flex";
        if (photographer) {
          const srcName = data.source || "Planespotters";
          if (data.match_type === "model") {
            photographer.textContent = `Ref. ${data.photographer || typeCode || "Model"} · ${srcName}`;
          } else if (data.match_type === "category") {
            photographer.textContent = `Ref. Aircraft · ${srcName}`;
          } else {
            photographer.textContent = `Photo © ${data.photographer || srcName} · ${srcName}`;
          }
        }
        if (photoLink) photoLink.href = data.link || readyUrl;
      });
    };

    const cacheKey = `${icao}|${reg}|${typeCode}|${category}`;
    if (photoClientCache.has(cacheKey)) {
      await showDecodedPhoto(photoClientCache.get(cacheKey));
      return;
    }

    try {
      const params = new URLSearchParams();
      if (reg && reg !== "N/A") params.set("reg", reg);
      if (typeCode && typeCode !== "N/A") params.set("type", typeCode);
      if (model && model !== "N/A") params.set("model", model);
      if (category) params.set("cat", category);
      const qs = params.toString() ? `?${params.toString()}` : "";

      const resp = await fetch(`/api/aircraft-photo/${encodeURIComponent(icao)}${qs}`, {
        signal: photoAbortCtrl.signal
      });
      if (seq !== photoFetchSeq || icao !== selectedIcao) return;
      if (!resp.ok) {
        if (photoCard) photoCard.classList.remove("is-loading");
        if (photoStatus) photoStatus.textContent = "Classified / Wireframe Profile";
        return;
      }
      const data = await resp.json();
      if (data && data.has_photo) {
        photoClientCache.set(cacheKey, data);
      }
      await showDecodedPhoto(data);
    } catch (err) {
      if (err && err.name === "AbortError") return;
      if (seq !== photoFetchSeq || icao !== selectedIcao) return;
      if (photoCard) photoCard.classList.remove("is-loading");
      if (photoStatus) photoStatus.textContent = "Photo service unavailable";
    }
  }

  // Unified Flight Trajectory Engine:
  // - Origin Airport -> First ADS-B point: DASHED (putus-putus)
  // - Active ADS-B continuous stream: SOLID (nyambung utuh, no dash)
  // - Lost ADS-B gap (dt > 85s): DASHED (putus-putus reconnect)
  // - Current Plane -> Destination Airport: DASHED (putus-putus proyeksi)
  function renderCompleteTrajectory(flight, autoFit = false) {
    if (!trailLayer) return;
    trailLayer.clearLayers();
    if (routeLineLayer) routeLineLayer.clearLayers();

    if (!flight || !Number.isFinite(flight.lat) || !Number.isFinite(flight.lon)) return;

    const boundsPoints = [];
    const liveLatLng = [flight.lat, flight.lon];
    boundsPoints.push(liveLatLng);

    // Filter valid trail points: [lat, lon, alt_ft, timestamp]
    const validTrail = (currentTrailData || []).filter(pt => 
      Array.isArray(pt) && Number.isFinite(pt[0]) && Number.isFinite(pt[1])
    );

    const firstAdsbPoint = validTrail.length > 0 ? [validTrail[0][0], validTrail[0][1]] : liveLatLng;
    const lastAdsbPoint = validTrail.length > 0 ? [validTrail[validTrail.length - 1][0], validTrail[validTrail.length - 1][1]] : liveLatLng;

    // 1. ORIGIN AIRPORT (🛫) -> FIRST ADS-B POINT (DASHED)
    if (currentRouteData && currentRouteData.origin && Number.isFinite(currentRouteData.origin.lat) && Number.isFinite(currentRouteData.origin.lon)) {
      const origLatLng = [currentRouteData.origin.lat, currentRouteData.origin.lon];
      boundsPoints.push(origLatLng);

      // Marker Bandara Asal
      const originMarker = L.circleMarker(origLatLng, {
        radius: 7,
        fillColor: "#22c55e",
        fillOpacity: 0.95,
        color: "#0b0f15",
        weight: 2
      }).bindTooltip(`🛫 ${currentRouteData.origin_display || 'Origin Airport'}`, { permanent: false, direction: "top" });
      trailLayer.addLayer(originMarker);

      // Garis putus-putus dari Bandara Asal ke Titik Terdeteksi Pertama
      const origToAdsb = L.polyline([origLatLng, firstAdsbPoint], {
        color: "#38bdf8",
        weight: 2.5,
        opacity: 0.75,
        dashArray: "6, 6"
      });
      trailLayer.addLayer(origToAdsb);
    }

    // 2. ACTIVE ADS-B TRAIL (SOLID continuous, DASHED on signal loss gap)
    if (validTrail.length > 1) {
      for (let i = 1; i < validTrail.length; i++) {
        const prev = validTrail[i - 1];
        const curr = validTrail[i];
        const p1 = [prev[0], prev[1]];
        const p2 = [curr[0], curr[1]];
        boundsPoints.push(p2);

        // Check time gap between consecutive points (gap > 85s = signal loss / transponder off)
        const dt = (curr[3] && prev[3]) ? Math.abs(curr[3] - prev[3]) : 0;
        const isGap = dt > 85;

        const segment = L.polyline([p1, p2], {
          color: isGap ? "#f59e0b" : "#38bdf8",
          weight: isGap ? 2.5 : 3.5,
          opacity: isGap ? 0.85 : 0.95,
          dashArray: isGap ? "5, 5" : null // SOLID while active, DASHED if gap!
        });
        trailLayer.addLayer(segment);
      }
    }

    // Connect last trail point to live plane marker position with SOLID line
    if (validTrail.length > 0) {
      const liveSegment = L.polyline([lastAdsbPoint, liveLatLng], {
        color: "#38bdf8",
        weight: 3.5,
        opacity: 0.95,
        dashArray: null // Solid live connection
      });
      trailLayer.addLayer(liveSegment);
    }

    // Breadcrumb dot markers on all recorded coordinates
    validTrail.forEach(pt => {
      const circle = L.circleMarker([pt[0], pt[1]], {
        radius: 2.5,
        fillColor: "#38bdf8",
        fillOpacity: 0.9,
        color: "#0b0f15",
        weight: 1
      });
      trailLayer.addLayer(circle);
    });

    // 3. LIVE POSITION -> DESTINATION AIRPORT (🛬) (DASHED)
    if (currentRouteData && currentRouteData.destination && Number.isFinite(currentRouteData.destination.lat) && Number.isFinite(currentRouteData.destination.lon)) {
      const destLatLng = [currentRouteData.destination.lat, currentRouteData.destination.lon];
      boundsPoints.push(destLatLng);

      // Marker Bandara Tujuan
      const destMarker = L.circleMarker(destLatLng, {
        radius: 7,
        fillColor: "#f97316",
        fillOpacity: 0.95,
        color: "#0b0f15",
        weight: 2
      }).bindTooltip(`🛬 ${currentRouteData.dest_display || 'Destination Airport'}`, { permanent: false, direction: "top" });
      trailLayer.addLayer(destMarker);

      // Garis putus-putus proyeksi rute menuju Bandara Tujuan
      const adsbToDest = L.polyline([liveLatLng, destLatLng], {
        color: "#c084fc",
        weight: 2.5,
        opacity: 0.8,
        dashArray: "6, 6"
      });
      trailLayer.addLayer(adsbToDest);
    }

    // Auto-fit camera if requested or when "Track route" is toggled
    if (autoFit && boundsPoints.length > 1) {
      try {
        map.fitBounds(L.latLngBounds(boundsPoints).pad(0.2));
      } catch (err) {
        // ignore
      }
    }
  }

  // Fetch Origin, Destination Route & ADS-B Trail in parallel
  async function updateTargetTrajectory(flight, autoFit = false) {
    if (!flight || flight.icao24 !== selectedIcao) return;
    const icao = flight.icao24;

    try {
      const [trailRes, routeRes] = await Promise.allSettled([
        fetch(`/api/track/${icao}`).then(r => r.ok ? r.json() : null),
        fetch(`/api/flight-route/${icao}`).then(r => r.ok ? r.json() : null)
      ]);

      if (icao !== selectedIcao) return;

      if (trailRes.status === "fulfilled" && trailRes.value) {
        currentTrailData = trailRes.value.trail || [];
      }

      if (routeRes.status === "fulfilled" && routeRes.value) {
        currentRouteData = routeRes.value;
        if (currentRouteData.origin_display) {
          const el = document.getElementById("targetOrigin");
          if (el) el.textContent = currentRouteData.origin_display;
        }
        if (currentRouteData.dest_display) {
          const el = document.getElementById("targetDest");
          if (el) el.textContent = currentRouteData.dest_display;
        }
        flight.origin = currentRouteData.origin_display;
        flight.destination = currentRouteData.dest_display;
        renderFlightsList();
      }

      renderCompleteTrajectory(flight, autoFit);
    } catch (e) {
      console.warn("Trajectory resolution error:", e);
    }
  }

  // Deselect Target Aircraft
  function deselectTarget() {
    selectedIcao = null;
    currentRouteData = null;
    currentTrailData = [];
    document.getElementById("detailPanel").classList.remove("visible");
    document.querySelector(".main-viewport").classList.remove("detail-open");
    // juga clear route track jika aktif
    if (routeLineLayer) { routeLineLayer.clearLayers(); }
    isRouteTrackActive = false;
    const btnTrack = document.getElementById("btnTrackRoute");
    if (btnTrack) {
      btnTrack.classList.remove("active");
      btnTrack.textContent = "Track route";
    }
    trailLayer.clearLayers();
    renderMarkers();
    document.querySelectorAll(".flight-card").forEach(c => c.classList.remove("active"));
    refreshMapLayout();
  }

  // Populate Telemetry Drawer Table (Lazy-rendered only when drawer is open)
  function renderTelemetryTable() {
    const drawer = document.getElementById("telemetryDrawer");
    if (!drawer || !drawer.classList.contains("open")) return;

    const tbody = document.getElementById("telemetryTableBody");
    tbody.innerHTML = "";

    const MAX_TABLE_ROWS = 400;
    const rowsToRender = filteredFlights.slice(0, MAX_TABLE_ROWS);
    const frag = document.createDocumentFragment();

    rowsToRender.forEach(f => {
      const tr = document.createElement("tr");
      const firTag = f.in_fir_indonesia ? `<span style="color:#fdba74; font-weight:600;">${f.fir_name || 'FIR INDO'}</span>` : "International";

      const srcMeta = getSourceBadgeMeta(f.data_source);
      tr.innerHTML = `
        <td style="font-weight:700; color:var(--accent-cyan); font-family:var(--font-mono);">${f.callsign}</td>
        <td style="font-family:var(--font-mono);">${f.icao24}</td>
        <td>${f.type_code || "---"}</td>
        <td>${f.desc || "---"}</td>
        <td style="color:#38bdf8;">${f.origin || 'Tactical'}</td>
        <td style="color:#c084fc;">${f.destination || 'En Route'}</td>
        <td>${firTag}</td>
        <td>${f.operator || "---"}</td>
        <td>${f.country}</td>
        <td>${f.on_ground ? "GND" : (f.alt_ft ? f.alt_ft.toLocaleString() + " ft" : "N/A")}</td>
        <td>${f.speed_kts ? f.speed_kts + " kts" : "N/A"}</td>
        <td>${f.heading !== null ? Math.round(f.heading) + "°" : "N/A"}</td>
        <td>${f.squawk || "---"}</td>
        <td><span class="card-source-badge ${srcMeta.cls}">${escapeHtml(srcMeta.shortLabel)}</span></td>
        <td>${f.on_ground ? "On Ground" : "Airborne"}</td>
      `;

      tr.addEventListener("click", () => {
        drawer.classList.remove("open");
        selectTarget(f, true);
      });

      frag.appendChild(tr);
    });

    tbody.appendChild(frag);
  }

  // Export to CSV
  function exportCsv() {
    const headers = ["Callsign", "ICAO24", "Type", "Description", "Asal_Origin", "Tujuan_Destination", "In_FIR_Indo", "FIR_Name", "Operator", "Country", "Latitude", "Longitude", "Altitude_FT", "Speed_KTS", "Heading", "Squawk", "OnGround"];
    const rows = filteredFlights.map(f => [
      `"${f.callsign}"`,
      `"${f.icao24}"`,
      `"${f.type_code || ""}"`,
      `"${(f.desc || "").replace(/"/g, '""')}"`,
      `"${(f.origin || "").replace(/"/g, '""')}"`,
      `"${(f.destination || "").replace(/"/g, '""')}"`,
      f.in_fir_indonesia ? "1" : "0",
      `"${f.fir_name || ""}"`,
      `"${(f.operator || "").replace(/"/g, '""')}"`,
      `"${f.country || ""}"`,
      f.lat ?? "",
      f.lon ?? "",
      f.alt_ft ?? "",
      f.speed_kts ?? "",
      f.heading ?? "",
      `"${f.squawk || ""}"`,
      f.on_ground ? "1" : "0"
    ]);

    const csvContent = [headers.join(","), ...rows.map(r => r.join(","))].join("\n");
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `SkyGuard_Military_Flights_${new Date().toISOString().replace(/[:.]/g, "-")}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }

  // Export to JSON
  function exportJson() {
    const blob = new Blob([JSON.stringify(filteredFlights, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `SkyGuard_Military_Flights_${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    link.click();
    URL.revokeObjectURL(url);
  }

  // Setup Event Listeners
  function setupEvents() {
    const pollingToggle = document.getElementById("pollingToggle");
    const pollingStatusText = document.getElementById("pollingStatusText");
    const livePulseDot = document.getElementById("livePulseDot");
    const countdownVal = document.getElementById("countdownVal");
    const apiStatusText = document.getElementById("apiStatusText");

    pollingToggle.addEventListener("change", (e) => {
      isPollingActive = e.target.checked;
      if (isPollingActive) {
        pollingStatusText.textContent = "ON";
        pollingStatusText.className = "switch-status-text on";
        livePulseDot.classList.remove("paused");
        apiStatusText.textContent = `LIVE (${allFlights.length})`;
        secondsRemaining = pollIntervalSeconds;
        countdownVal.textContent = `${secondsRemaining}s`;
        fetchFlights();
      } else {
        pollingStatusText.textContent = "OFF";
        pollingStatusText.className = "switch-status-text off";
        livePulseDot.classList.add("paused");
        apiStatusText.textContent = "PAUSED (OFF)";
        countdownVal.textContent = "PAUSED";
      }
    });

    document.querySelectorAll(".basemap-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".basemap-btn").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        setBasemap(btn.dataset.basemap);
      });
    });

    // Theme Toggle Button
    const btnThemeToggle = document.getElementById("btnThemeToggle");
    if (btnThemeToggle) {
      btnThemeToggle.addEventListener("click", () => {
        setTheme(currentTheme === 'dark' ? 'light' : 'dark');
      });
    }

    // Apply initial theme on page load (sync button state + basemap active indicator)
    (() => {
      const icon = document.getElementById('themeToggleIcon');
      const text = document.getElementById('themeToggleText');
      if (currentTheme === 'light') {
        if (icon) icon.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>`;
        if (text) text.textContent = 'Dark';
        // Set active basemap button to "light"
        document.querySelectorAll(".basemap-btn").forEach(b => b.classList.remove("active"));
        const lightBtn = document.querySelector(".basemap-btn[data-basemap=\"light\"]");
        if (lightBtn) lightBtn.classList.add("active");
      }
      // Dark theme is default — the HTML already has data-basemap="dark" button active
    })();

    document.getElementById("btnToggleFir").addEventListener("click", toggleFirLayer);
    document.getElementById("btnToggleAirports")?.addEventListener("click", toggleAirportsLayer);
    const btnKota = document.getElementById("btnToggleKota");
    if (btnKota) btnKota.addEventListener("click", toggleKotaLayer);
    const btnIndoBox = document.getElementById("btnToggleIndoBox");
    if (btnIndoBox) btnIndoBox.addEventListener("click", () => setIndoBoxActive(!filters.indoBoxOnly));

    const searchInput = document.getElementById("searchInput");
    searchInput.addEventListener("input", (e) => {
      filters.search = e.target.value;
      applyFilters();
    });

    document.querySelectorAll(".cat-pill").forEach(pill => {
      pill.addEventListener("click", () => {
        document.querySelectorAll(".cat-pill").forEach(p => p.classList.remove("active"));
        pill.classList.add("active");
        filters.category = pill.dataset.category;
        applyFilters();
      });
    });

    // Flight Mode Toggle
    document.querySelectorAll(".mode-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".mode-btn").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        flightMode = btn.dataset.mode;
        switchFlightMode(flightMode);
      });
    });

    document.getElementById("statDronesItem")?.addEventListener("click", () => {
      const dronePill = document.querySelector(".cat-pill[data-category='drone']");
      if (dronePill) {
        document.querySelectorAll(".cat-pill").forEach(p => p.classList.remove("active"));
        dronePill.classList.add("active");
        filters.category = "drone";
        applyFilters();
      }
    });

    document.getElementById("statFirIndoItem").addEventListener("click", () => {
      const firPill = document.querySelector(".cat-pill[data-category='fir_indo']");
      if (firPill) {
        document.querySelectorAll(".cat-pill").forEach(p => p.classList.remove("active"));
        firPill.classList.add("active");
        filters.category = "fir_indo";
        applyFilters();

        map.flyTo([-2.5, 118.0], 5, { duration: 1.0 });
      }
    });

    const countrySelect = document.getElementById("countrySelect");
    countrySelect.addEventListener("change", (e) => {
      filters.country = e.target.value;
      applyFilters();
    });

    function setSourceFilter(sourceVal) {
      filters.source = sourceVal || "all";
      document.querySelectorAll("#sourceCompareStrip .src-pill").forEach(p => {
        p.classList.toggle("active", (p.dataset.source || "all") === filters.source);
      });
      document.querySelectorAll("#dockSourceGroup .dock-src-btn").forEach(b => {
        b.classList.toggle("active", (b.dataset.source || "all") === filters.source);
      });
      applyFilters();
      const statusText = document.getElementById("apiStatusText");
      if (statusText) {
        if (filters.source === "all") {
          statusText.textContent = `${isPollingActive ? "LIVE" : "PAUSED"} (${allFlights.length})`;
        } else {
          const lbl = filters.source === "multi" ? "OVERLAP" : filters.source.toUpperCase();
          statusText.textContent = `${lbl} (${filteredFlights.length})`;
        }
      }
    }

    document.querySelectorAll("#sourceCompareStrip .src-pill").forEach(pill => {
      pill.addEventListener("click", () => {
        setSourceFilter(pill.dataset.source || "all");
      });
    });

    document.querySelectorAll("#dockSourceGroup .dock-src-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        setSourceFilter(btn.dataset.source || "all");
      });
    });

    const airborneCheck = document.getElementById("checkAirborneOnly");
    airborneCheck.addEventListener("change", (e) => {
      filters.airborneOnly = e.target.checked;
      applyFilters();
    });

    document.getElementById("btnManualRefresh").addEventListener("click", () => {
      fetchFlights(true);
    });

    const audioBtn = document.getElementById("btnAudioToggle");
    audioBtn.addEventListener("click", () => {
      isAudioEnabled = !isAudioEnabled;
      document.getElementById("audioStatusText").textContent = isAudioEnabled ? "Audio" : "Muted";
      audioBtn.classList.toggle("active", isAudioEnabled);
    });

    document.querySelectorAll(".nav-pill-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".nav-pill-btn").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        const regionKey = btn.dataset.region;
        if (regionKey === "fir_indonesia") {
          if (currentMapView === "3d") {
            window.SkyGuardGlobe3D?.fitIndonesia();
          } else {
            fitIndonesiaBounds(true);
          }
        } else {
          const reg = REGIONS[regionKey];
          if (reg) {
            if (currentMapView === "3d") {
              const gZoom = Math.max(3.6, reg.zoom - 1.5);
              window.SkyGuardGlobe3D?.flyTo(reg.lat, reg.lon, gZoom, 0);
            } else {
              map.flyTo([reg.lat, reg.lon], reg.zoom, { duration: 0.85 });
            }
          }
        }
      });
    });

    // 2D / 3D Globe Mode Switcher
    document.getElementById("btnView2D")?.addEventListener("click", () => setMapViewMode("2d"));
    document.getElementById("btnView3D")?.addEventListener("click", () => setMapViewMode("3d"));

    document.getElementById("btnCloseTarget").addEventListener("click", deselectTarget);

    document.getElementById("btnFocusTarget").addEventListener("click", () => {
      if (!selectedIcao) return;
      const f = allFlights.find(x => x.icao24 === selectedIcao);
      if (f && Number.isFinite(f.lat) && Number.isFinite(f.lon)) {
        if (currentMapView === "3d") {
          window.SkyGuardGlobe3D?.resize();
          window.SkyGuardGlobe3D?.flyTo(f.lat, f.lon, 5.8, 0);
        } else {
          map.flyTo([f.lat, f.lon], 9, { duration: 1 });
        }
      }
    });

    document.getElementById("btnCopyTelemetry").addEventListener("click", () => {
      if (!selectedIcao) return;
      const f = allFlights.find(x => x.icao24 === selectedIcao);
      if (!f) return;
      const telemetryText = `[MILITARY TELEMETRY]\nCallsign: ${f.callsign}\nICAO: ${f.icao24}\nModel: ${f.desc}\nAsal: ${f.origin}\nTujuan: ${f.destination}\nAirspace: ${f.fir_name || 'International'}\nOperator: ${f.operator}\nCountry: ${f.country}\nAlt: ${f.alt_ft} ft\nSpeed: ${f.speed_kts} kts\nHeading: ${f.heading}°\nSquawk: ${f.squawk}\nCoordinates: ${f.lat}, ${f.lon}`;
      navigator.clipboard.writeText(telemetryText).then(() => {
        const btn = document.getElementById("btnCopyTelemetry");
        const prev = btn.textContent;
        btn.textContent = "Copied!";
        setTimeout(() => { btn.textContent = prev; }, 1800);
      });
    });

    // Sidebar minimize/expand helper (synced between edge button & header button)
    function setSidebarCollapsed(collapsed) {
      isSidebarCollapsed = !!collapsed;
      const viewport = document.querySelector(".main-viewport");
      const sidebar = document.getElementById("sidebarHud");
      const minBtn = document.getElementById("btnMinimizeSidebar");
      const hdrBtn = document.getElementById("btnToggleSidebar");
      const hdrTxt = document.getElementById("sidebarToggleText");
      if (viewport) viewport.classList.toggle("sidebar-collapsed", isSidebarCollapsed);
      if (sidebar) sidebar.classList.toggle("collapsed", isSidebarCollapsed);
      if (minBtn) {
        minBtn.textContent = isSidebarCollapsed ? "‹" : "›";
        minBtn.title = isSidebarCollapsed ? "Buka Panel Kanan ke Kiri" : "Tutup Panel Kanan ke Kanan";
      }
      if (hdrBtn) hdrBtn.classList.toggle("panel-btn-active", !isSidebarCollapsed);
      if (hdrTxt) hdrTxt.textContent = isSidebarCollapsed ? "Panel: OFF" : "Panel: ON";
      try { localStorage.setItem("skyguard_sidebar_collapsed", isSidebarCollapsed ? "1" : "0"); } catch (e) {}
      refreshMapLayout(true);
    }

    document.getElementById("btnMinimizeSidebar").addEventListener("click", () => {
      setSidebarCollapsed(!isSidebarCollapsed);
    });
    const btnToggleSidebar = document.getElementById("btnToggleSidebar");
    if (btnToggleSidebar) {
      btnToggleSidebar.addEventListener("click", () => {
        setSidebarCollapsed(!isSidebarCollapsed);
      });
    }

    // Restore saved sidebar state on desktop
    try {
      if (!window.matchMedia("(max-width: 900px)").matches && localStorage.getItem("skyguard_sidebar_collapsed") === "1") {
        setSidebarCollapsed(true);
      }
    } catch (e) {}

    // Track Route button
    document.getElementById("btnTrackRoute").addEventListener("click", () => {
      const btn = document.getElementById("btnTrackRoute");
      if (!selectedIcao) return;

      const flight = (allFlightsAll || []).find(f => f.icao24 === selectedIcao) || allFlights.find(f => f.icao24 === selectedIcao);
      if (!flight) return;

      isRouteTrackActive = !isRouteTrackActive;
      btn.classList.toggle("active", isRouteTrackActive);
      btn.textContent = isRouteTrackActive ? "Stop route" : "Track route";

      // Re-render trajectory and fit camera bounds if active
      renderCompleteTrajectory(flight, isRouteTrackActive);
    });

    const drawer = document.getElementById("telemetryDrawer");
    document.getElementById("btnOpenTable").addEventListener("click", () => {
      drawer.classList.add("open");
      renderTelemetryTable();
    });
    document.getElementById("btnCloseDrawer").addEventListener("click", () => {
      drawer.classList.remove("open");
    });
    document.getElementById("btnExportCsv").addEventListener("click", exportCsv);
    document.getElementById("btnExportJson").addEventListener("click", exportJson);

    window.SkyGuardNewsEvents.setup({
      fetchNews,
      state: newsState,
      closeDetail: closeArticleDetail
    });

    setupPushbuildEvents();
    setupGlobalSearch();

    countdownTimer = setInterval(() => {
      if (!isPollingActive) return;

      secondsRemaining--;
      if (secondsRemaining <= 0) {
        secondsRemaining = pollIntervalSeconds;
        fetchFlights();
      }
      const cdEl = document.getElementById("countdownVal");
      if (cdEl) cdEl.textContent = `${secondsRemaining}s`;
    }, 1000);
  }

  // Switch flight display mode and update UI accordingly
  function switchFlightMode(mode) {
    flightMode = mode;

    // Update header tag
    const modeTag = document.getElementById("headerModeTag");
    const drawerTitle = document.getElementById("drawerTitle");
    if (mode === 'military') {
      if (modeTag) { modeTag.textContent = 'MILITARY ADS-B'; modeTag.style.background = '#b91c1c'; }
      if (drawerTitle) drawerTitle.textContent = 'MILITARY FLIGHT TELEMETRY DATA MATRIX';
    } else if (mode === 'commercial') {
      if (modeTag) { modeTag.textContent = 'COMMERCIAL ADS-B'; modeTag.style.background = '#1d4ed8'; }
      if (drawerTitle) drawerTitle.textContent = 'COMMERCIAL FLIGHT TELEMETRY DATA MATRIX';
    } else {
      if (modeTag) { modeTag.textContent = 'ALL FLIGHTS ADS-B'; modeTag.style.background = '#065f46'; }
      if (drawerTitle) drawerTitle.textContent = 'ALL FLIGHTS TELEMETRY DATA MATRIX';
    }

    // Show/hide category pills based on mode
    document.querySelectorAll('.mil-cat-pill').forEach(p => {
      p.style.display = (mode === 'military' || mode === 'all') ? '' : 'none';
    });
    document.querySelectorAll('.com-cat-pill').forEach(p => {
      p.style.display = (mode === 'commercial' || mode === 'all') ? '' : 'none';
    });

    // Reset category filter to "all" on mode switch
    filters.category = 'all';
    document.querySelectorAll('.cat-pill').forEach(p => p.classList.remove('active'));
    const allPill = document.querySelector('.cat-pill[data-category="all"]');
    if (allPill) allPill.classList.add('active');

    // Update flights array and re-render
    updateFlightsByMode();
    updateCountryDropdown(allFlights);
    window.SkyGuardGlobe3D?.setIndoBox(INDONESIA_OUTER_BOX, filters.indoBoxOnly);
    updateSourceComparisonCounts(allFlights);
    applyFilters();

    // If switching to commercial/all and we only fetched military-only so far, fetch all flights now
    if ((mode === 'commercial' || mode === 'all') && !window.__skyguardHasAllFlights) {
      fetchFlights(false);
    }
  }

  // =========================================================================
  // Indonesian Aviation & Disaster News Module
  // =========================================================================
  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // =========================================================================
  // Real-Time Persistent Alert HUD: Foreign Military Aircraft in FIR Indonesia
  // =========================================================================
  const foreignMilFirState = {
    activeSet: new Set(),
    lastNotifiedAt: new Map(), // icao24 -> ms timestamp (10m sound/OS cooldown)
    cooldownMs: 10 * 60 * 1000,
    permissionRequested: false,
    minimized: false
  };

  function requestBrowserNotifOnce() {
    if (foreignMilFirState.permissionRequested) return;
    foreignMilFirState.permissionRequested = true;
    if ("Notification" in window && Notification.permission === "default") {
      try { Notification.requestPermission().catch(() => {}); } catch (e) {}
    }
  }
  window.addEventListener("pointerdown", requestBrowserNotifOnce, { once: true });

  function getFlightDisplayId(f) {
    const cs = (f.callsign || "").trim();
    const invalidCs = !cs || cs.toUpperCase() === "NO CALL" || cs.toUpperCase() === "N/A" || cs.toUpperCase() === "UNKNOWN";
    if (!invalidCs) return { id: cs, hasCallsign: true };
    const reg = (f.registration || "").trim();
    if (reg && reg.toUpperCase() !== "N/A") return { id: reg, hasCallsign: false };
    const tc = (f.type_code || "").trim();
    if (tc && tc.toUpperCase() !== "N/A") return { id: tc, hasCallsign: false };
    return { id: (f.icao24 || "UNKNOWN").toUpperCase(), hasCallsign: false };
  }

  function renderPersistentForeignMilAlert(activeList) {
    const stack = document.getElementById("firAlertToastStack");
    if (!stack) return;

    if (!activeList || activeList.length === 0) {
      stack.innerHTML = "";
      stack.style.display = "none";
      return;
    }

    stack.style.display = "flex";
    const isMin = foreignMilFirState.minimized;
    const rowsHtml = activeList.slice(0, 8).map((f) => {
      const { id: primaryId, hasCallsign } = getFlightDisplayId(f);
      const country = f.country && f.country !== "Unknown" ? f.country : "Asing";
      const firName = f.fir_name || "FIR Indonesia";
      const srcLabel = (f.data_source || "ADSB").toUpperCase();
      const modelTxt = (f.desc || f.operator || f.type_code || "Military Aircraft").trim();
      const altTxt = f.alt_ft != null ? `${Math.round(f.alt_ft).toLocaleString()} ft` : "—";
      const spdTxt = f.speed_kts != null ? `${Math.round(f.speed_kts)} kts` : "—";
      const hdgTxt = f.heading != null ? `${Math.round(f.heading)}°` : "—";
      const noCsTag = !hasCallsign ? `<span class="fir-row-nocs">NO CS</span>` : "";

      return `
        <div class="fir-alert-row" role="button" tabindex="0" data-icao="${escapeHtml(f.icao24)}" title="Klik untuk melacak ${escapeHtml(primaryId)} (${escapeHtml(country)})">
          <div class="fir-row-top">
            <div class="fir-row-idgroup">
              <span class="fir-row-cs">${escapeHtml(primaryId)}</span>
              ${noCsTag}
              <span class="fir-row-country">${escapeHtml(country)}</span>
              <span class="fir-row-src">${escapeHtml(srcLabel)}</span>
            </div>
            <span class="fir-row-track">Lacak ↗</span>
          </div>
          <div class="fir-row-mid">
            <span class="fir-row-model">${escapeHtml(modelTxt)}</span>
            <span class="fir-row-fir">${escapeHtml(firName)}</span>
          </div>
          <div class="fir-row-telemetry">
            <span><strong>ALT</strong> ${escapeHtml(altTxt)}</span>
            <span><strong>SPD</strong> ${escapeHtml(spdTxt)}</span>
            <span><strong>HDG</strong> ${escapeHtml(hdgTxt)}</span>
          </div>
        </div>
      `;
    }).join("");

    stack.innerHTML = `
      <div class="fir-alert-card ${isMin ? "minimized" : ""}">
        <div class="fir-alert-bar" id="firAlertToggleBar" title="Klik untuk lipat / buka daftar">
          <div class="fir-bar-left">
            <span class="fir-toast-dot"></span>
            <span class="fir-toast-title">MILITER ASING · FIR ID</span>
            <span class="fir-toast-count">${activeList.length} AKTIF</span>
          </div>
          <span class="fir-alert-caret" aria-hidden="true">${isMin ? "▴" : "▾"}</span>
        </div>
        <div class="fir-alert-list">${rowsHtml}</div>
      </div>
    `;

    stack.querySelector("#firAlertToggleBar")?.addEventListener("click", () => {
      foreignMilFirState.minimized = !foreignMilFirState.minimized;
      renderPersistentForeignMilAlert(activeList);
    });

    const handleRowSelect = (el) => {
      const icao = el.dataset.icao;
      const target = activeList.find(x => x.icao24 === icao)
        || allFlightsAll.find(x => x.icao24 === icao)
        || allFlightsRaw.find(x => x.icao24 === icao);
      if (target) selectTarget(target, true);
    };

    stack.querySelectorAll(".fir-alert-row").forEach((row) => {
      row.addEventListener("click", (e) => {
        e.stopPropagation();
        handleRowSelect(row);
      });
      row.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          handleRowSelect(row);
        }
      });
    });
  }

  function sendBrowserForeignMilNotification(flight) {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    try {
      const { id: callsign } = getFlightDisplayId(flight);
      const country = flight.country || "Asing";
      const firName = flight.fir_name || "FIR Indonesia";
      const altTxt = flight.alt_ft != null ? `${Math.round(flight.alt_ft).toLocaleString()} ft` : "N/A";
      const n = new Notification(`ALERT FIR INDONESIA: Militer Asing (${country})`, {
        body: `${callsign} (${flight.desc || flight.type_code || "Military"}) terdeteksi di ${firName} · Alt ${altTxt}`,
        icon: "/favicon.svg",
        tag: `fir-mil-${flight.icao24}`,
        requireInteraction: false
      });
      n.onclick = () => {
        window.focus();
        const liveFlight = allFlightsAll.find(x => x.icao24 === flight.icao24) || flight;
        selectTarget(liveFlight, true);
        n.close();
      };
    } catch (e) {}
  }

  function checkForeignMilFirAlerts(flights) {
    if (!Array.isArray(flights)) return;
    const now = Date.now();
    const currentInFir = new Set();
    const activeForeignList = [];
    const newlyDetected = [];

    for (let i = 0; i < flights.length; i++) {
      const f = flights[i];
      if (!f || !f.icao24) continue;
      const hasForeignDet = Array.isArray(f.detections) && f.detections.some(d => d.type === "foreign_mil_fir");
      const isForeignMilInFir = hasForeignDet || (
        f.is_military && f.in_fir_indonesia && f.country && f.country.toLowerCase() !== "indonesia"
      );
      if (!isForeignMilInFir) continue;

      currentInFir.add(f.icao24);
      activeForeignList.push(f);

      const lastTs = foreignMilFirState.lastNotifiedAt.get(f.icao24) || 0;
      const wasActive = foreignMilFirState.activeSet.has(f.icao24);
      if (!wasActive && (now - lastTs) >= foreignMilFirState.cooldownMs) {
        foreignMilFirState.lastNotifiedAt.set(f.icao24, now);
        newlyDetected.push(f);
      }
    }

    for (const prevIcao of foreignMilFirState.activeSet) {
      if (!currentInFir.has(prevIcao)) {
        foreignMilFirState.lastNotifiedAt.delete(prevIcao);
      }
    }
    foreignMilFirState.activeSet = currentInFir;

    // Keep compact alert HUD continuously active & live-updated while any foreign military is in FIR
    renderPersistentForeignMilAlert(activeForeignList);

    if (newlyDetected.length > 0) {
      SoundFX.playEmergencyAlarm();
      newlyDetected.slice(0, 3).forEach((f) => {
        sendBrowserForeignMilNotification(f);
      });
    }
  }

  const newsState = {
    region: 'id',
    category: 'all',
    query: '',
    page: 1,
    perPage: 12,
    totalPages: 1,
    articles: [],
    tickerIndex: 0,
    hasLoadedOnce: false,
    tickerInterval: null,
    searchDebounce: null
  };

  async function fetchNews(category = newsState.category, query = newsState.query, page = newsState.page, force = false, region = newsState.region) {
    newsState.region = (region === 'intl') ? 'intl' : 'id';
    newsState.category = category;
    newsState.query = query;
    newsState.page = page;

    const cardsContainer = document.getElementById("newsCardsContainer");
    const statusEl = document.getElementById("newsSourceStatus");
    const pageInfoEl = document.getElementById("newsPageInfo");
    const prevBtn = document.getElementById("btnNewsPrevPage");
    const nextBtn = document.getElementById("btnNewsNextPage");
    const curPageEl = document.getElementById("newsCurrentPageNum");
    const isIntl = (newsState.region === "intl");

    if (cardsContainer) {
      cardsContainer.innerHTML = `
        <div class="news-loading-state">
          <div class="news-spinner"></div>
          <span>Memuat siaran berita terbaru ${isIntl ? "Internasional" : "Indonesia"}...</span>
        </div>
      `;
    }

    try {
      const params = new URLSearchParams({
        region: newsState.region,
        category: category,
        query: query,
        page: page,
        per_page: newsState.perPage
      });
      if (force) params.set("force", "1");

      const res = await fetch(`/api/news?${params.toString()}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();

      if (json.status === "success" && json.data) {
        newsState.articles = json.data.articles || [];
        const pag = json.data.pagination || {};
        newsState.totalPages = pag.total_pages || 1;
        newsState.page = pag.current_page || 1;

        if (statusEl) {
          const upd = json.fetched_at_wib ? ` · Update ${json.fetched_at_wib}` : "";
          statusEl.textContent = `Live Berita ${isIntl ? "Internasional" : "Indonesia"}${upd}`;
          statusEl.style.color = isIntl ? "var(--accent-cyan)" : "var(--accent-green)";
        }

        renderNewsCards(newsState.articles);

        if (pageInfoEl) {
          pageInfoEl.textContent = `Menampilkan ${newsState.articles.length} dari ${pag.total || newsState.articles.length} berita`;
        }
        if (curPageEl) {
          curPageEl.textContent = `Hal ${newsState.page} / ${newsState.totalPages}`;
        }
        if (prevBtn) prevBtn.disabled = (newsState.page <= 1);
        if (nextBtn) nextBtn.disabled = (newsState.page >= newsState.totalPages);

        updateNewsTickerHeadlines();
        newsState.hasLoadedOnce = true;
      } else {
        throw new Error(json.message || "Gagal memuat berita");
      }
    } catch (err) {
      console.warn("[NEWS] Fetch error:", err);
      if (cardsContainer) {
        cardsContainer.innerHTML = `
          <div class="news-empty-state">
            <span>⚠️ Terjadi kendala saat memuat berita: ${escapeHtml(err.message)}</span>
            <button class="btn-news-action" onclick="window.skyguardNewsRetry()">Coba Lagi</button>
          </div>
        `;
      }
    }
  }

  function renderNewsCards(articles) {
    const cardsContainer = document.getElementById("newsCardsContainer");
    if (!cardsContainer) return;

    if (!articles || articles.length === 0) {
      cardsContainer.innerHTML = `
        <div class="news-empty-state">
          <span>Tidak ada berita ditemukan untuk kata kunci atau kategori ini.</span>
        </div>
      `;
      return;
    }

    cardsContainer.innerHTML = "";
    articles.forEach((art) => {
      const card = document.createElement("div");
      card.className = "news-card";

      const catBadge = getCategoryBadge(art);
      const timeLabel = art.time_ago || art.published_date || "";
      const recentDot = art.is_recent ? `<span class="news-recent-dot" title="Berita Terkini"></span>` : "";
      const articleUrl = getNewsArticleUrl(art.url);
      let domainHost = "";
      if (articleUrl) {
        try {
          const h = new URL(articleUrl).hostname.replace(/^www\./, "");
          if (h && h !== "news.google.com") domainHost = h;
        } catch (e) {}
      }
      const linkAction = articleUrl
        ? `<a class="btn-card-external" href="${escapeHtml(articleUrl)}" target="_blank" rel="noopener noreferrer" title="Buka artikel resmi di ${escapeHtml(domainHost || "portal berita")}">Buka ↗</a>`
        : "";
      const bodyHtml = (art.summary && art.has_excerpt !== false)
        ? `<p class="news-card-summary">${escapeHtml(art.summary)}</p>`
        : `<div class="news-card-submeta">
             <span>${escapeHtml(art.published_date || "")}</span>
             ${domainHost ? `<span class="news-domain-pill">${escapeHtml(domainHost)}</span>` : ""}
           </div>`;

      const matchedFlights = Array.isArray(art.matched_flights) ? art.matched_flights : [];
      const radarStripHtml = matchedFlights.length > 0
        ? `<div class="news-radar-strip">
             <span class="news-radar-label">📡 Radar Live (${matchedFlights.length}):</span>
             <div class="news-radar-chips">
               ${matchedFlights.slice(0, 2).map((mf, idx) => {
                 const chipCls = mf.category === "drone" ? "is-drone" : (mf.is_military ? "is-mil" : "");
                 const chipTxt = mf.type_code && mf.type_code !== "N/A" ? `${mf.callsign} · ${mf.type_code}` : mf.callsign;
                 return `<button type="button" class="news-radar-chip ${chipCls}" data-mf-idx="${idx}" title="${escapeHtml(mf.reason || "Lacak di radar")}">${escapeHtml(chipTxt)} ↗</button>`;
               }).join("")}
             </div>
           </div>`
        : "";

      card.innerHTML = `
        <div class="news-card-header">
          <span class="news-card-media" title="${escapeHtml(art.media || "Media Indonesia")}">${escapeHtml(art.media || "Media Indonesia")}</span>
          <div class="news-card-meta-right">
            ${recentDot}
            <span class="news-card-date">${escapeHtml(timeLabel)}</span>
          </div>
        </div>
        <h4 class="news-card-title">${escapeHtml(art.title || "Laporan Berita")}</h4>
        ${bodyHtml}
        ${radarStripHtml}
        <div class="news-card-footer">
          ${catBadge}
          <div class="news-card-actions">
            <button class="btn-card-detail" title="Baca rincian di aplikasi">Detail</button>
            ${linkAction}
          </div>
        </div>
      `;

      card.querySelectorAll(".news-radar-chip").forEach((chip) => {
        chip.addEventListener("click", (event) => {
          event.stopPropagation();
          const idx = parseInt(chip.dataset.mfIdx, 10);
          if (matchedFlights[idx]) jumpFromNewsToFlight(matchedFlights[idx]);
        });
      });

      const detailBtn = card.querySelector(".btn-card-detail");
      if (detailBtn) {
        detailBtn.addEventListener("click", (event) => {
          event.stopPropagation();
          openArticleDetail(art);
        });
      }

      const externalBtn = card.querySelector(".btn-card-external");
      if (externalBtn) {
        externalBtn.addEventListener("click", (event) => {
          event.stopPropagation();
        });
      }

      card.addEventListener("click", () => {
        openArticleDetail(art);
      });

      cardsContainer.appendChild(card);
    });
  }

  function getNewsArticleUrl(value) {
    if (typeof value !== "string" || !value.trim()) return null;
    const v = value.trim();
    if (v === "#") return null;

    try {
      const url = new URL(v);
      if (["http:", "https:"].includes(url.protocol)) {
        return url.href;
      }
    } catch (e) {
      if (v.startsWith("http://") || v.startsWith("https://")) {
        return v;
      }
    }
    return null;
  }

  function getCategoryBadge(art) {
    const title = (art.title || "").toLowerCase();
    const summary = (art.summary || "").toLowerCase();
    const blob = `${title} ${summary}`;
    const cat = art.category || "";

    if (cat === "satellite" || blob.includes("satelit") || blob.includes("satellite") || blob.includes("geospasial") || blob.includes("geospatial") || blob.includes("geoint") || blob.includes("antariksa") || blob.includes("penginderaan jauh") || blob.includes("starlink") || blob.includes("gnss") || blob.includes("space launch")) {
      return `<span class="news-category-tag satellite"><span class="news-cat-dot satellite"></span>Satelit &amp; GEOINT</span>`;
    } else if (cat === "helo" || blob.includes("helikopter") || blob.includes("helicopter") || blob.includes("drone") || blob.includes("uav") || blob.includes("nirawak") || blob.includes("unmanned")) {
      return `<span class="news-category-tag helo"><span class="news-cat-dot helo"></span>Heli &amp; Drone</span>`;
    } else if (cat === "plane" || blob.includes("pesawat") || blob.includes("aircraft") || blob.includes("airspace") || blob.includes("fighter") || blob.includes("aviation") || blob.includes("penerbangan") || blob.includes("ruang udara") || blob.includes("bandara") || blob.includes("airnav") || blob.includes("jet tempur")) {
      return `<span class="news-category-tag plane"><span class="news-cat-dot plane"></span>Ruang Udara</span>`;
    } else {
      return `<span class="news-category-tag disaster"><span class="news-cat-dot disaster"></span>Kebencanaan</span>`;
    }
  }

  function renderArticleParagraphs(container, text) {
    if (!container) return;
    container.innerHTML = "";
    const blocks = (text || "").split(/\n{2,}/).map(s => s.trim()).filter(Boolean);
    if (!blocks.length) return;
    blocks.forEach((para) => {
      const p = document.createElement("p");
      p.textContent = para;
      p.style.margin = "0 0 12px 0";
      p.style.lineHeight = "1.7";
      container.appendChild(p);
    });
  }

  let newsDetailSeq = 0;

  async function openArticleDetail(art) {
    const seq = ++newsDetailSeq;
    const backdrop = document.getElementById("newsDetailBackdrop");
    const mediaEl = document.getElementById("modalArticleMedia");
    const dateEl = document.getElementById("modalArticleDate");
    const titleEl = document.getElementById("modalArticleTitle");
    const heroWrap = document.getElementById("modalArticleHeroWrap");
    const heroImg = document.getElementById("modalArticleHeroImg");
    const summaryEl = document.getElementById("modalArticleSummary");
    const contentEl = document.getElementById("modalArticleContent");
    const extLink = document.getElementById("modalArticleExternalLink");
    const sourceBar = document.getElementById("modalArticleSourceBar");
    const directLink = document.getElementById("modalArticleDirectLink");
    const radarBar = document.getElementById("modalMatchedFlightsBar");
    const radarChips = document.getElementById("modalMatchedFlightsChips");
    const articleUrl = getNewsArticleUrl(art.url);

    if (!backdrop) return;

    if (radarBar && radarChips) {
      const mfs = Array.isArray(art.matched_flights) ? art.matched_flights : [];
      if (mfs.length > 0) {
        radarChips.innerHTML = "";
        mfs.forEach((mf) => {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = `news-radar-chip ${mf.category === "drone" ? "is-drone" : (mf.is_military ? "is-mil" : "")}`;
          const lbl = mf.type_code && mf.type_code !== "N/A" ? `${mf.callsign} (${mf.type_code})` : mf.callsign;
          btn.textContent = `${lbl} · ${mf.reason || "Lacak"} ↗`;
          btn.addEventListener("click", () => jumpFromNewsToFlight(mf));
          radarChips.appendChild(btn);
        });
        radarBar.style.display = "flex";
      } else {
        radarBar.style.display = "none";
        radarChips.innerHTML = "";
      }
    }

    const showHeroImage = (imgUrl) => {
      if (!heroWrap || !heroImg) return;
      const safeImg = getNewsArticleUrl(imgUrl);
      if (!safeImg) {
        heroWrap.style.display = "none";
        heroImg.removeAttribute("src");
        heroImg.classList.remove("is-loaded");
        return;
      }
      heroImg.classList.remove("is-loaded");
      heroImg.onload = () => {
        if (seq !== newsDetailSeq) return;
        heroWrap.style.display = "block";
        window.requestAnimationFrame(() => heroImg.classList.add("is-loaded"));
      };
      heroImg.onerror = () => {
        if (seq !== newsDetailSeq) return;
        heroWrap.style.display = "none";
        heroImg.removeAttribute("src");
      };
      heroImg.src = safeImg;
    };

    // Reset previous hero image immediately so no stale photo bleeds across articles
    if (heroWrap && heroImg) {
      heroWrap.style.display = "none";
      heroImg.classList.remove("is-loaded");
      heroImg.removeAttribute("src");
    }
    if (art.image) showHeroImage(art.image);

    if (mediaEl) mediaEl.textContent = art.media || "Media Indonesia";
    if (dateEl) {
      dateEl.textContent = art.time_ago
        ? `${art.time_ago}${art.published_date ? ` · ${art.published_date}` : ""}`
        : (art.published_date || "");
    }
    if (titleEl) titleEl.textContent = art.title || "";
    if (summaryEl) {
      const hasDistinctSummary = art.summary && art.has_excerpt !== false;
      summaryEl.textContent = hasDistinctSummary ? art.summary : "";
      summaryEl.style.display = hasDistinctSummary ? "block" : "none";
    }

    if (sourceBar && directLink) {
      if (articleUrl) {
        directLink.href = articleUrl;
        directLink.textContent = articleUrl;
        sourceBar.style.display = "flex";
      } else {
        sourceBar.style.display = "none";
      }
    }

    if (extLink) {
      if (articleUrl) {
        extLink.href = articleUrl;
        extLink.style.display = "inline-flex";
      } else {
        extLink.style.display = "none";
      }
    }

    if (art.full_content_fetched && art.content) {
      renderArticleParagraphs(contentEl, art.content);
    } else if (contentEl) {
      contentEl.innerHTML = `<div class="news-loading-state" style="padding:20px 0;"><div class="news-spinner"></div><span>Mengambil isi &amp; gambar berita dari portal sumber...</span></div>`;
    }

    backdrop.style.display = "flex";

    // Fetch full article body & cover image on-demand from backend extractor
    if (!art.full_content_fetched && (art.id || articleUrl)) {
      try {
        const params = new URLSearchParams();
        if (art.id) params.set("id", art.id);
        if (articleUrl) params.set("url", articleUrl);
        const res = await fetch(`/api/news/detail?${params.toString()}`);
        if (seq !== newsDetailSeq) return;
        if (res.ok) {
          const json = await res.json();
          if (seq !== newsDetailSeq) return;
          if (json.status === "success" && json.data && json.data.articles && json.data.articles[0]) {
            const fullArt = json.data.articles[0];
            art.full_content_fetched = true;
            if (fullArt.image) {
              art.image = fullArt.image;
              showHeroImage(fullArt.image);
            }
            if (fullArt.url) {
              const resolvedUrl = getNewsArticleUrl(fullArt.url);
              if (resolvedUrl) {
                art.url = resolvedUrl;
                if (directLink) {
                  directLink.href = resolvedUrl;
                  directLink.textContent = resolvedUrl;
                  if (sourceBar) sourceBar.style.display = "flex";
                }
                if (extLink) {
                  extLink.href = resolvedUrl;
                  extLink.style.display = "inline-flex";
                }
              }
            }
            if (fullArt.summary && fullArt.has_excerpt) {
              art.summary = fullArt.summary;
              art.has_excerpt = true;
              if (summaryEl) {
                summaryEl.textContent = fullArt.summary;
                summaryEl.style.display = "block";
              }
            }
            if (fullArt.content) {
              art.content = fullArt.content;
              renderArticleParagraphs(contentEl, fullArt.content);
            }
          }
        }
      } catch (e) {
        console.warn("[NEWS DETAIL] Error:", e);
        renderArticleParagraphs(contentEl, "Gagal memuat isi berita otomatis. Silakan klik 'Buka Sumber Asli' di bawah.");
      }
    }
  }

  function closeArticleDetail() {
    const backdrop = document.getElementById("newsDetailBackdrop");
    if (backdrop) backdrop.style.display = "none";
  }

  function formatNewsTickerItem(art) {
    if (!art) return "Memuat berita terbaru Indonesia...";
    const metaParts = [];
    if (art.media) metaParts.push(art.media);
    if (art.time_ago) metaParts.push(art.time_ago);
    const prefix = metaParts.length ? `[${metaParts.join(" · ")}] ` : "";
    return `${prefix}${art.title || ""}`;
  }

  function updateNewsTickerHeadlines() {
    const tickerEl = document.getElementById("newsTickerHeadline");
    if (!tickerEl || !newsState.articles.length) return;

    newsState.tickerIndex = 0;
    tickerEl.textContent = formatNewsTickerItem(newsState.articles[0]);
    tickerEl.title = formatNewsTickerItem(newsState.articles[0]);

    if (!newsState.tickerInterval) {
      newsState.tickerInterval = setInterval(() => {
        if (!newsState.articles.length) return;
        newsState.tickerIndex = (newsState.tickerIndex + 1) % newsState.articles.length;
        const curArt = newsState.articles[newsState.tickerIndex];
        const text = formatNewsTickerItem(curArt);
        if (tickerEl) {
          tickerEl.style.opacity = 0;
          setTimeout(() => {
            tickerEl.textContent = text;
            tickerEl.title = text;
            tickerEl.style.opacity = 1;
          }, 300);
        }
      }, 7000);
    }
  }

  // =========================================================================
  // Unified API Credentials Modal (OpenSky Network & Pushbuild)
  // =========================================================================
  async function openPushbuildConfigModal() {
    const backdrop = document.getElementById("pushbuildConfigBackdrop");
    const inputOsId = document.getElementById("inputOpenSkyClientId");
    const inputOsSec = document.getElementById("inputOpenSkyClientSecret");
    const osStatusMsg = document.getElementById("openskyStatusMsg");
    const inputKey = document.getElementById("inputPushbuildApiKey");
    const statusMsg = document.getElementById("pushbuildStatusMsg");
    if (!backdrop) return;

    if (inputOsSec) inputOsSec.value = "";
    if (inputKey) inputKey.value = "";

    if (osStatusMsg) {
      osStatusMsg.textContent = "Memeriksa status OpenSky Network...";
      osStatusMsg.className = "config-status-msg";
    }
    if (statusMsg) {
      statusMsg.textContent = "Memeriksa status Pushbuild...";
      statusMsg.className = "config-status-msg";
    }

    backdrop.style.display = "flex";

    try {
      const [osRes, pbRes] = await Promise.all([
        fetch("/api/opensky/config").catch(() => null),
        fetch("/api/pushbuild/config").catch(() => null)
      ]);

      if (osRes && osRes.ok) {
        const osJson = await osRes.json();
        if (inputOsId) inputOsId.value = osJson.client_id || "";
        if (osJson.has_credentials) {
          const tokTxt = osJson.token_active ? "Token OAuth2 Aktif" : "Tersimpan";
          const remTxt = (osJson.opensky_remaining !== null && osJson.opensky_remaining !== undefined)
            ? ` · Sisa kuota: ${osJson.opensky_remaining}` : "";
          if (osStatusMsg) osStatusMsg.textContent = `Status: ${tokTxt} (Secret: ${osJson.masked_secret})${remTxt}`;
          if (inputOsSec) inputOsSec.placeholder = `Tersimpan: ${osJson.masked_secret} (Kosongkan jika tidak diubah)`;
        } else {
          if (osStatusMsg) {
            osStatusMsg.textContent = "Status: Belum diatur. Masukkan Client ID & Client Secret OpenSky.";
            osStatusMsg.className = "config-status-msg error";
          }
        }
      }

      if (pbRes && pbRes.ok) {
        const json = await pbRes.json();
        if (json.has_key) {
          const errPart = json.last_error ? ` · Error: ${json.last_error}` : ` · ${json.last_count || 0} pesawat aktif`;
          if (statusMsg) statusMsg.textContent = `Status: Key Terpasang (${json.masked_key})${errPart}`;
          if (inputKey) inputKey.placeholder = `Tersimpan: ${json.masked_key} (Kosongkan jika tidak diubah)`;
        } else {
          if (statusMsg) {
            statusMsg.textContent = "Status: Key belum diatur. Masukkan X-API-Key Pushbuild Anda.";
            statusMsg.className = "config-status-msg error";
          }
        }
      }
    } catch (e) {
      if (osStatusMsg) osStatusMsg.textContent = "";
      if (statusMsg) statusMsg.textContent = "";
    }
  }

  function closePushbuildConfigModal() {
    const backdrop = document.getElementById("pushbuildConfigBackdrop");
    if (backdrop) backdrop.style.display = "none";
  }

  async function savePushbuildApiKey() {
    const inputOsId = document.getElementById("inputOpenSkyClientId");
    const inputOsSec = document.getElementById("inputOpenSkyClientSecret");
    const osStatusMsg = document.getElementById("openskyStatusMsg");
    const inputKey = document.getElementById("inputPushbuildApiKey");
    const statusMsg = document.getElementById("pushbuildStatusMsg");

    const osIdVal = (inputOsId?.value || "").trim();
    const osSecVal = (inputOsSec?.value || "").trim();
    const pbKeyVal = (inputKey?.value || "").trim();

    let anyUpdated = false;
    let allOk = true;

    if (osIdVal || osSecVal) {
      anyUpdated = true;
      if (osStatusMsg) {
        osStatusMsg.textContent = "Menyimpan & memverifikasi token OAuth2 OpenSky...";
        osStatusMsg.className = "config-status-msg";
      }
      try {
        const res = await fetch("/api/opensky/config", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientId: osIdVal, clientSecret: osSecVal })
        });
        const json = await res.json();
        if (json.status === "success") {
          if (osStatusMsg) {
            osStatusMsg.textContent = `✅ ${json.message || "OpenSky tersimpan."}`;
            osStatusMsg.className = json.token_active ? "config-status-msg" : "config-status-msg error";
          }
        } else {
          allOk = false;
          if (osStatusMsg) {
            osStatusMsg.textContent = `❌ ${json.message || "Gagal menyimpan OpenSky"}`;
            osStatusMsg.className = "config-status-msg error";
          }
        }
      } catch (err) {
        allOk = false;
        if (osStatusMsg) {
          osStatusMsg.textContent = `❌ Error OpenSky: ${err.message}`;
          osStatusMsg.className = "config-status-msg error";
        }
      }
    }

    if (pbKeyVal) {
      anyUpdated = true;
      if (statusMsg) {
        statusMsg.textContent = "Menyimpan & menyinkronkan Pushbuild ke filter Military...";
        statusMsg.className = "config-status-msg";
      }
      try {
        const res = await fetch("/api/pushbuild/config", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ apiKey: pbKeyVal })
        });
        const json = await res.json();
        if (json.status === "success") {
          if (statusMsg) {
            statusMsg.textContent = `✅ Tersimpan! Pushbuild memuat ${json.last_count || 0} pesawat militer.`;
            statusMsg.className = "config-status-msg";
          }
        } else {
          allOk = false;
          if (statusMsg) {
            statusMsg.textContent = `❌ ${json.message || "Gagal menyimpan Pushbuild"}`;
            statusMsg.className = "config-status-msg error";
          }
        }
      } catch (err) {
        allOk = false;
        if (statusMsg) {
          statusMsg.textContent = `❌ Error Pushbuild: ${err.message}`;
          statusMsg.className = "config-status-msg error";
        }
      }
    }

    if (!anyUpdated) {
      if (statusMsg) {
        statusMsg.textContent = "Isi minimal salah satu kolom (OpenSky atau Pushbuild) untuk menyimpan.";
        statusMsg.className = "config-status-msg error";
      }
      return;
    }

    if (allOk) {
      setTimeout(() => {
        closePushbuildConfigModal();
        fetchFlights();
      }, 1200);
    }
  }

  function setupPushbuildEvents() {
    const btnOpen = document.getElementById("btnPushbuildConfig");
    const btnClose = document.getElementById("btnClosePushbuildModal");
    const btnCancel = document.getElementById("btnCancelPushbuildKey");
    const btnSave = document.getElementById("btnSavePushbuildKey");
    const toggleOsVis = document.getElementById("btnToggleOsSecretVis");
    const inputOsSec = document.getElementById("inputOpenSkyClientSecret");
    const toggleVis = document.getElementById("btnTogglePbKeyVis");
    const inputKey = document.getElementById("inputPushbuildApiKey");
    const backdrop = document.getElementById("pushbuildConfigBackdrop");

    if (btnOpen) btnOpen.addEventListener("click", openPushbuildConfigModal);
    if (btnClose) btnClose.addEventListener("click", closePushbuildConfigModal);
    if (btnCancel) btnCancel.addEventListener("click", closePushbuildConfigModal);
    if (btnSave) btnSave.addEventListener("click", savePushbuildApiKey);
    if (toggleOsVis && inputOsSec) {
      toggleOsVis.addEventListener("click", () => {
        inputOsSec.type = (inputOsSec.type === "password") ? "text" : "password";
      });
    }
    if (toggleVis && inputKey) {
      toggleVis.addEventListener("click", () => {
        inputKey.type = (inputKey.type === "password") ? "text" : "password";
      });
    }
    if (backdrop) {
      backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) closePushbuildConfigModal();
      });
    }
  }

  // =========================================================================
  // Global Search Spotlight (Pesawat & Drone, 685 Bandara Indonesia, Berita)
  // =========================================================================
  let globalAirportsCache = null;

  async function ensureGlobalAirportsLoaded() {
    if (Array.isArray(globalAirportsCache)) return globalAirportsCache;
    try {
      const resp = await fetch("/api/airports-indonesia");
      if (resp.ok) {
        const payload = await resp.json();
        globalAirportsCache = Array.isArray(payload) ? payload : (payload.airports || []);
        return globalAirportsCache;
      }
    } catch (e) {}
    globalAirportsCache = [];
    return globalAirportsCache;
  }

  function setupGlobalSearch() {
    const wrap = document.getElementById("globalSearchWrap");
    const box = document.getElementById("globalSearchBox");
    const dropdown = document.getElementById("globalSearchDropdown");
    const input = document.getElementById("globalSearchInput");
    const clearBtn = document.getElementById("btnGlobalSearchClear");
    const kbdHint = document.getElementById("globalSearchKbd");
    const resultsEl = document.getElementById("globalSearchResults");
    const tabBtns = document.querySelectorAll("#globalSearchTabs .gsearch-tab");

    if (!wrap || !dropdown || !input || !resultsEl) return;

    let activeScope = "all";
    let flatItems = [];
    let selectedIdx = 0;
    let isOpen = false;

    function closeSearch() {
      isOpen = false;
      dropdown.style.display = "none";
      if (box) box.classList.remove("is-open");
      if (kbdHint && !input.value) kbdHint.style.display = "";
    }

    async function openSearch() {
      isOpen = true;
      dropdown.style.display = "flex";
      if (box) box.classList.add("is-open");
      if (kbdHint) kbdHint.style.display = "none";
      renderResults();
      if (!Array.isArray(globalAirportsCache)) {
        await ensureGlobalAirportsLoaded();
        if (isOpen) renderResults();
      }
    }

    function selectResultItem(item) {
      if (!item) return;
      closeSearch();
      if (item.kind === "flight") {
        const f = item.data;
        if (flightMode === "military" && !f.is_military) switchFlightMode("all");
        else if (flightMode === "commercial" && f.is_military) switchFlightMode("all");
        selectTarget(f, true);
      } else if (item.kind === "airport") {
        const ap = item.data;
        const lat = Number(ap.latitude ?? ap.lat);
        const lon = Number(ap.longitude ?? ap.lon);
        if (Number.isFinite(lat) && Number.isFinite(lon)) {
          // Turn ON airport layer so user sees the pin clearly
          const btnAp = document.getElementById("btnToggleAirports");
          if (btnAp && !btnAp.classList.contains("active")) btnAp.click();
          if (currentMapView === "3d") {
            window.SkyGuardGlobe3D?.flyTo(lat, lon, 7.5, 0);
          } else if (map) {
            map.flyTo([lat, lon], 10, { duration: 0.9 });
          }
        }
      } else if (item.kind === "news") {
        openArticleDetail(item.data);
      }
    }

    function updateActiveHighlight() {
      const rows = resultsEl.querySelectorAll(".gsearch-item");
      rows.forEach((r, i) => {
        const isAct = i === selectedIdx;
        r.classList.toggle("is-active", isAct);
        if (isAct) r.scrollIntoView({ block: "nearest" });
      });
    }

    function renderResults() {
      const q = (input.value || "").trim().toLowerCase();
      if (clearBtn) clearBtn.style.display = q ? "inline-flex" : "none";

      const poolFlights = (allFlightsAll && allFlightsAll.length) ? allFlightsAll : allFlights;
      const poolAirports = Array.isArray(globalAirportsCache) ? globalAirportsCache : [];
      const poolNews = Array.isArray(newsState.articles) ? newsState.articles : [];

      let matchedFlights = [];
      let matchedAirports = [];
      let matchedNews = [];

      if (activeScope === "all" || activeScope === "flights") {
        if (!q) {
          // Quick suggestions: drones, foreign military in FIR, then highest-priority flights
          matchedFlights = [...poolFlights]
            .sort((a, b) => (
              ((b.category === "drone" ? 1 : 0) - (a.category === "drone" ? 1 : 0)) ||
              ((b.max_severity === "critical" ? 1 : 0) - (a.max_severity === "critical" ? 1 : 0)) ||
              ((b.is_military ? 1 : 0) - (a.is_military ? 1 : 0)) ||
              ((b.in_fir_indonesia ? 1 : 0) - (a.in_fir_indonesia ? 1 : 0))
            ))
            .slice(0, activeScope === "flights" ? 12 : 5);
        } else {
          matchedFlights = poolFlights.filter((f) => {
            const hay = `${f.callsign || ""} ${f.flight_number || ""} ${f.reg || ""} ${f.registration || ""} ${f.icao24 || ""} ${f.type_code || ""} ${f.desc || ""} ${f.operator || ""} ${f.country || ""} ${f.origin || ""} ${f.destination || ""} ${f.fir_name || ""} ${f.category || ""}`.toLowerCase();
            return hay.includes(q);
          }).slice(0, activeScope === "flights" ? 18 : 6);
        }
      }

      if (activeScope === "all" || activeScope === "airports") {
        if (!q) {
          const topCodes = new Set(["CGK", "DPS", "SUB", "UPG", "KNO", "HLP"]);
          matchedAirports = poolAirports.filter(ap => topCodes.has((ap.iata || "").toUpperCase())).slice(0, activeScope === "airports" ? 12 : 4);
        } else {
          matchedAirports = poolAirports.filter((ap) => {
            const hay = `${ap.iata || ""} ${ap.icao || ""} ${ap.ident || ""} ${ap.name || ""} ${ap.municipality || ""} ${ap.city || ""} ${ap.region || ""}`.toLowerCase();
            return hay.includes(q);
          }).slice(0, activeScope === "airports" ? 18 : 5);
        }
      }

      if (activeScope === "all" || activeScope === "news") {
        if (!q) {
          matchedNews = poolNews.slice(0, activeScope === "news" ? 10 : 3);
        } else {
          matchedNews = poolNews.filter((art) => {
            const hay = `${art.title || ""} ${art.media || ""} ${art.summary || ""}`.toLowerCase();
            return hay.includes(q);
          }).slice(0, activeScope === "news" ? 12 : 4);
        }
      }

      flatItems = [];
      let html = "";

      if (matchedFlights.length > 0) {
        html += `<div class="gsearch-section-label">${q ? `Pesawat &amp; Drone (${matchedFlights.length})` : "Target Radar Unggulan"}</div>`;
        matchedFlights.forEach((f) => {
          const idx = flatItems.length;
          flatItems.push({ kind: "flight", data: f });
          const isDrone = (f.category || "").toLowerCase() === "drone";
          const tagCls = isDrone ? "drone" : (f.is_military ? "mil" : "com");
          const tagTxt = isDrone ? "UAV" : (f.is_military ? "MIL" : "COM");
          const primaryId = (f.callsign && f.callsign !== "NO CALL" && f.callsign !== "N/A") ? f.callsign : (f.reg || f.type_code || f.icao24);
          const altTxt = f.alt_ft != null ? `${Math.round(f.alt_ft).toLocaleString()} ft` : "—";
          html += `
            <button type="button" class="gsearch-item" data-idx="${idx}">
              <span class="gsearch-badge ${tagCls}">${tagTxt}</span>
              <div class="gsearch-main">
                <div class="gsearch-title"><strong>${escapeHtml(primaryId)}</strong> ${f.type_code && f.type_code !== "N/A" ? `<span class="gsearch-sub-code">${escapeHtml(f.type_code)}</span>` : ""}</div>
                <div class="gsearch-meta">${escapeHtml(f.operator || f.desc || "Aircraft")} · ${escapeHtml(f.country || "")}</div>
              </div>
              <span class="gsearch-right">${escapeHtml(altTxt)}</span>
            </button>
          `;
        });
      }

      if (matchedAirports.length > 0) {
        html += `<div class="gsearch-section-label">${q ? `Bandara Indonesia (${matchedAirports.length})` : "Bandara Utama Indonesia"}</div>`;
        matchedAirports.forEach((ap) => {
          const idx = flatItems.length;
          flatItems.push({ kind: "airport", data: ap });
          const code = ap.iata || ap.icao || ap.ident || "APT";
          html += `
            <button type="button" class="gsearch-item" data-idx="${idx}">
              <span class="gsearch-badge apt">${escapeHtml(code)}</span>
              <div class="gsearch-main">
                <div class="gsearch-title"><strong>${escapeHtml(ap.name || "Bandara")}</strong></div>
                <div class="gsearch-meta">${escapeHtml(ap.municipality || ap.city || ap.region || "Indonesia")}${ap.icao ? ` · ${escapeHtml(ap.icao)}` : ""}</div>
              </div>
              <span class="gsearch-right">Terbang ↗</span>
            </button>
          `;
        });
      }

      if (matchedNews.length > 0) {
        html += `<div class="gsearch-section-label">${q ? `Berita &amp; OSINT (${matchedNews.length})` : "Berita Terbaru"}</div>`;
        matchedNews.forEach((art) => {
          const idx = flatItems.length;
          flatItems.push({ kind: "news", data: art });
          html += `
            <button type="button" class="gsearch-item" data-idx="${idx}">
              <span class="gsearch-badge news">${art.region === "intl" ? "INTL" : "NEWS"}</span>
              <div class="gsearch-main">
                <div class="gsearch-title">${escapeHtml(art.title || "")}</div>
                <div class="gsearch-meta">${escapeHtml(art.media || "")}${art.time_ago ? ` · ${escapeHtml(art.time_ago)}` : ""}</div>
              </div>
              <span class="gsearch-right">Baca ↗</span>
            </button>
          `;
        });
      }

      if (!flatItems.length) {
        html = `<div class="gsearch-empty">Tidak ditemukan hasil untuk "<strong>${escapeHtml(input.value)}</strong>". Coba callsign, registrasi (PK-...), kode bandara (CGK/DPS), atau kata kunci berita.</div>`;
      }

      resultsEl.innerHTML = html;
      selectedIdx = 0;
      updateActiveHighlight();

      resultsEl.querySelectorAll(".gsearch-item").forEach((btn) => {
        btn.addEventListener("click", () => {
          const idx = parseInt(btn.dataset.idx, 10);
          selectResultItem(flatItems[idx]);
        });
      });
    }

    input.addEventListener("focus", () => {
      openSearch();
    });

    if (clearBtn) {
      clearBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        input.value = "";
        input.focus();
        renderResults();
      });
    }

    // Close dropdown cleanly when clicking outside the search container
    document.addEventListener("pointerdown", (e) => {
      if (isOpen && !wrap.contains(e.target)) {
        closeSearch();
      }
    });

    tabBtns.forEach((tab) => {
      tab.addEventListener("click", (e) => {
        e.stopPropagation();
        tabBtns.forEach((t) => t.classList.remove("active"));
        tab.classList.add("active");
        activeScope = tab.dataset.scope || "all";
        renderResults();
        input.focus();
      });
    });

    input.addEventListener("input", () => {
      if (!isOpen) openSearch();
      else renderResults();
    });

    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (!isOpen) openSearch();
        else if (flatItems.length) {
          selectedIdx = (selectedIdx + 1) % flatItems.length;
          updateActiveHighlight();
        }
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (flatItems.length) {
          selectedIdx = (selectedIdx - 1 + flatItems.length) % flatItems.length;
          updateActiveHighlight();
        }
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (flatItems[selectedIdx]) {
          selectResultItem(flatItems[selectedIdx]);
          input.blur();
        }
      } else if (e.key === "Escape") {
        e.preventDefault();
        closeSearch();
        input.blur();
      }
    });

    // Global keyboard shortcut: Cmd+K / Ctrl+K or '/' focuses top-bar search directly
    document.addEventListener("keydown", (e) => {
      const isCmdK = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k";
      const tag = (document.activeElement?.tagName || "").toLowerCase();
      const inInput = tag === "input" || tag === "textarea" || tag === "select";
      if (isCmdK || (!inInput && e.key === "/" && !isOpen)) {
        e.preventDefault();
        input.focus();
        input.select();
        openSearch();
      } else if (e.key === "Escape" && isOpen) {
        closeSearch();
        input.blur();
      }
    });
  }

  // App Initialization
  document.addEventListener("DOMContentLoaded", () => {
    initMap();
    setupEvents();
    window.addEventListener("resize", refreshMapLayout);
    // On phones the map remains the primary workspace; the flight list is
    // available from its edge handle instead of covering the entire screen.
    if (window.matchMedia("(max-width: 900px)").matches) {
      isSidebarCollapsed = true;
      document.getElementById("sidebarHud").classList.add("collapsed");
      document.getElementById("btnMinimizeSidebar").textContent = "⟨";
    }
    fetchFlights();
  });
})();
