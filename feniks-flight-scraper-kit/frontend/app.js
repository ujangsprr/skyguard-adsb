(() => {
  "use strict";

  const POLL_INTERVAL_SEC = 10;
  const INDONESIA_BBOX = [
    [-11.0, 95.0],
    [6.5, 141.0],
  ];

  const FOCUS_PRESETS = {
    indonesia: { center: [-2.5, 118.0], zoom: 5 },
    papua: { center: [-3.11, 140.14], zoom: 9 },
    jakarta: { center: [-6.125, 106.655], zoom: 8 },
    bali: { center: [-8.748, 115.167], zoom: 8 },
    surabaya: { center: [-7.379, 112.787], zoom: 8 },
    makassar: { center: [-5.061, 119.554], zoom: 7 },
  };

  // Application State
  const state = {
    flights: [],
    filteredFlights: [],
    selectedFlightId: null,
    searchQuery: "",
    statusFilter: "all", // all | airborne | ground
    categoryFilter: "all", // all | military | military_foreign | small | helicopter | commercial
    airlineFilter: "",
    sortBy: "altitude_desc",
    syncMapFilter: true,
    activeTab: "live", // live | military-today
    milTodayOrigin: "all", // all | foreign | domestic
    milTodayData: null,
    pollingPaused: false,
    countdown: POLL_INTERVAL_SEC,
    isFetching: false,
    tileMode: "dark", // dark | osm
    showBbox: true,
    selectedTrail: null, // latest FlightTrailResponse for selectedFlightId
    trailLoadingForId: null,
    airportLayers: {
      large: true,
      medium: false,
      small: false,
      heliport: false,
    },
    airportsLoaded: false,
    firLayers: {
      WIIF: true,
      WAAF: true,
    },
    firLoaded: false,
    appVersion: window.__FENIKS_VERSION__ || null,
    isReloadingForUpdate: false,
  };

  // DOM References
  const el = {
    sidebar: document.getElementById("sidebar"),
    btnOpenSidebar: document.getElementById("btn-open-sidebar"),
    btnCloseSidebar: document.getElementById("btn-close-sidebar"),
    mobileBadge: document.getElementById("mobile-badge"),
    livePill: document.getElementById("live-pill"),
    liveLabel: document.getElementById("live-label"),
    countdownLabel: document.getElementById("countdown-label"),
    btnTogglePoll: document.getElementById("btn-toggle-poll"),
    pollBtnText: document.getElementById("poll-btn-text"),
    btnRefresh: document.getElementById("btn-refresh"),
    warningBanner: document.getElementById("warning-banner"),
    statTotal: document.getElementById("stat-total"),
    statAirborne: document.getElementById("stat-airborne"),
    statMilitary: document.getElementById("stat-military"),
    statMilitaryCard: document.getElementById("stat-military-card"),
    statForeignMil: document.getElementById("stat-foreign-mil"),
    statForeignMilCard: document.getElementById("stat-foreign-mil-card"),
    catMilCount: document.getElementById("cat-mil-count"),
    catForMilCount: document.getElementById("cat-for-mil-count"),
    categoryBtns: document.querySelectorAll(".cat-chip"),
    navTabs: document.querySelectorAll(".nav-tab"),
    tabMilTodayCount: document.getElementById("tab-mil-today-count"),
    tabViewLive: document.getElementById("tab-view-live"),
    tabViewMilToday: document.getElementById("tab-view-military-today"),
    milTodayTotal: document.getElementById("mil-today-total"),
    milTodayDomestic: document.getElementById("mil-today-domestic"),
    milTodayForeign: document.getElementById("mil-today-foreign"),
    milTodayLive: document.getElementById("mil-today-live"),
    milTodayDate: document.getElementById("mil-today-date"),
    milTodayList: document.getElementById("mil-today-list"),
    milOriginBtns: document.querySelectorAll(".mil-origin-btn"),
    btnRefreshMilToday: document.getElementById("btn-refresh-mil-today"),
    searchInput: document.getElementById("search-input"),
    btnClearSearch: document.getElementById("btn-clear-search"),
    statusBtns: document.querySelectorAll(".seg-btn"),
    sortSelect: document.getElementById("sort-select"),
    airlineSelect: document.getElementById("airline-select"),
    syncMapFilter: document.getElementById("sync-map-filter"),
    filteredCount: document.getElementById("filtered-count"),
    lastUpdated: document.getElementById("last-updated"),
    flightList: document.getElementById("flight-list"),
    cacheBadge: document.getElementById("cache-badge"),
    dbStatsBadge: document.getElementById("db-stats-badge"),
    focusBtns: document.querySelectorAll("[data-focus]"),
    btnLayerMenu: document.getElementById("btn-layer-menu"),
    btnToggleFir: document.getElementById("btn-toggle-fir"),
    layerMenuPanel: document.getElementById("layer-menu-panel"),
    firCheckboxes: {
      WIIF: document.getElementById("layer-fir-wiif"),
      WAAF: document.getElementById("layer-fir-waaf"),
    },
    btnAirportsToggleAll: document.getElementById("btn-airports-toggle-all"),
    airportCheckboxes: {
      large: document.getElementById("layer-airport-large"),
      medium: document.getElementById("layer-airport-medium"),
      small: document.getElementById("layer-airport-small"),
      heliport: document.getElementById("layer-airport-heliport"),
    },
    airportCounts: {
      large: document.getElementById("count-airport-large"),
      medium: document.getElementById("count-airport-medium"),
      small: document.getElementById("count-airport-small"),
      heliport: document.getElementById("count-airport-heliport"),
    },
    btnTileMode: document.getElementById("btn-tile-mode"),
    btnToggleBbox: document.getElementById("btn-toggle-bbox"),
  };

  // Initialize Leaflet Map
  const mapEl = document.getElementById("map");
  mapEl.classList.add("dark-tiles");

  const map = L.map("map", {
    center: FOCUS_PRESETS.indonesia.center,
    zoom: FOCUS_PRESETS.indonesia.zoom,
    minZoom: 4,
    maxZoom: 15,
    zoomControl: false,
    preferCanvas: true,
  });

  L.control.zoom({ position: "bottomleft" }).addTo(map);

  // Keyless OpenStreetMap tiles (styled with dark radar CSS filter by default)
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    maxZoom: 19,
  }).addTo(map);

  // Indonesia Monitored Bounding Box Overlay (subtle hairline)
  const bboxLayer = L.rectangle(INDONESIA_BBOX, {
    color: "#52525b",
    weight: 1,
    opacity: 0.65,
    dashArray: "5 5",
    fill: false,
    interactive: false,
  }).addTo(map);

  // Marker Registry (keyed by flight.id for smooth in-place updates)
  const markers = new Map();

  // Selected Flight Route Layer (only visible when an aircraft is clicked)
  const selectedTrailLayer = L.layerGroup().addTo(map);
  let selectedTrailAnchor = null; // { lat, lon, color, dashed }
  let selectedLiveTailLine = null;

  // Indonesia FIR Layer Groups (WIIF Jakarta & WAAF Ujung Pandang)
  const firLayerGroups = {
    WIIF: L.layerGroup().addTo(map),
    WAAF: L.layerGroup().addTo(map),
  };

  // Airport Layer Groups (zIndex below flying aircraft; only large shown by default)
  const airportLayerGroups = {
    large: L.layerGroup().addTo(map),
    medium: L.layerGroup(),
    small: L.layerGroup(),
    heliport: L.layerGroup(),
  };

  function updateMapZoomClass() {
    const z = map.getZoom();
    mapEl.classList.toggle("zoom-far", z <= 5);
    mapEl.classList.toggle("zoom-mid", z >= 6 && z <= 7);
    mapEl.classList.toggle("zoom-near", z >= 8);
  }
  updateMapZoomClass();
  map.on("zoomend", updateMapZoomClass);

  // Helpers
  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function getAircraftColor(flight) {
    if (flight.is_foreign_military) return "#ea580c";
    if (flight.is_military) return "#dc2626";
    if (flight.on_ground || flight.altitude <= 100) return "#71717a";
    return "#f59e0b";
  }

  function haversineKm(lat1, lon1, lat2, lon2) {
    const r = 6371;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * r * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function projectPoint(lat, lon, bearingDeg, distKm) {
    const R = 6371;
    const brng = (bearingDeg * Math.PI) / 180;
    const lat1 = (lat * Math.PI) / 180;
    const lon1 = (lon * Math.PI) / 180;
    const ang = distKm / R;
    const lat2 = Math.asin(
      Math.sin(lat1) * Math.cos(ang) + Math.cos(lat1) * Math.sin(ang) * Math.cos(brng)
    );
    const lon2 =
      lon1 +
      Math.atan2(
        Math.sin(brng) * Math.sin(ang) * Math.cos(lat1),
        Math.cos(ang) - Math.sin(lat1) * Math.sin(lat2)
      );
    return [(lat2 * 180) / Math.PI, (lon2 * 180) / Math.PI];
  }

  function getCompassDirection(deg) {
    const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
    const idx = Math.round(((deg % 360) / 45)) % 8;
    return dirs[idx];
  }

  function formatNumber(num) {
    return Number(num || 0).toLocaleString("id-ID");
  }

  function formatVerticalSpeed(vs) {
    if (!vs) return "Stabil";
    if (vs > 0) return `↑ +${formatNumber(vs)} fpm`;
    return `↓ ${formatNumber(vs)} fpm`;
  }

  const SMALL_PROP_TYPES = new Set([
    "C208", "K100", "PC6", "PC6T", "PC12", "DHC6", "C172", "C182", "C206", "C210",
    "C152", "C150", "P28A", "P28R", "PA31", "PA34", "PA44", "SR20", "SR22", "DA40",
    "DA42", "DA62", "BE20", "BE36", "BE58", "B350", "BN2P", "TBM7", "TBM8", "TBM9",
    "C212", "NC21", "CN35", "L410", "P750", "AT43", "AT45", "AT72", "AT75", "AT76",
    "DH8A", "DH8B", "DH8C", "DH8D", "SF34", "JS32", "ULAC", "GLID", "PARA",
  ]);

  const HELI_TYPES = new Set([
    "B06", "B206", "B212", "B407", "B412", "B429", "EC20", "EC30", "EC35", "EC45",
    "EC55", "EC75", "AS50", "AS55", "AS65", "AS32", "S76", "S92", "AW13", "A139",
    "AW16", "A169", "R22", "R44", "R66", "H125", "H135", "H145", "H160", "BK17",
    "MI8", "MI17", "UH1", "B505", "MD52", "H500",
  ]);

  const FIGHTER_TYPES = new Set([
    "F16", "F15", "F18", "F35", "SU27", "SU30", "T50", "K50", "HAWK", "E314",
    "M346", "L39", "KT1", "PC7", "PC9", "PC21", "ANKA", "MQ9", "RQ4",
  ]);

  function getAircraftIconSvg(aircraftType, color, size) {
    const code = String(aircraftType || "").toUpperCase();
    if (HELI_TYPES.has(code)) {
      return `
        <svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="${color}" stroke="#0b1120" stroke-width="0.8">
          <path d="M12 2L14 6.5V11L19 11.5V13L14 13.5V18L16.5 19.5V21L12 20L7.5 21V19.5L10 18V13.5L5 13V11.5L10 11V6.5L12 2Z"/>
          <line x1="4" y1="6" x2="20" y2="16" stroke="${color}" stroke-width="1.6" stroke-linecap="round"/>
          <line x1="20" y1="6" x2="4" y2="16" stroke="${color}" stroke-width="1.6" stroke-linecap="round"/>
        </svg>
      `;
    }
    if (FIGHTER_TYPES.has(code)) {
      // Delta-wing fighter / tactical jet silhouette
      return `
        <svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="${color}" stroke="#0b1120" stroke-width="0.85">
          <path d="M12 1.5l1.6 6.2 7.4 6.8v2l-7-2.2-.8 5.2 2.8 1.8v1.2L12 21l-4 1.5v-1.2l2.8-1.8-.8-5.2-7 2.2v-2l7.4-6.8L12 1.5z"/>
        </svg>
      `;
    }
    if (SMALL_PROP_TYPES.has(code)) {
      // Straight-wing light / bush / turboprop aircraft silhouette
      return `
        <svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="${color}" stroke="#0b1120" stroke-width="0.85">
          <path d="M12 2.2c.65 0 1.2.6 1.25 1.4l.3 5.2 7.45 1.2v2.1l-7.55-.65-.35 6.4 2.7 1.7v1.45L12 19.9l-3.8 1.1v-1.45l2.7-1.7-.35-6.4L3 12.1V10l7.45-1.2.3-5.2c.05-.8.6-1.4 1.25-1.4z"/>
        </svg>
      `;
    }
    // Standard swept-wing jet silhouette
    return `
      <svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="${color}" stroke="#0b1120" stroke-width="0.9">
        <path d="M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10 2.67 10 3.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5l8 2.5z"/>
      </svg>
    `;
  }

  function normalizeAngleDelta(fromDeg, toDeg) {
    return ((toDeg - fromDeg + 540) % 360) - 180;
  }

  function getMarkerIconKey(f, isSelected) {
    const labelText =
      f.callsign && f.callsign !== "N/A"
        ? f.callsign
        : f.flight_number || f.registration || "";
    return [
      isSelected ? "1" : "0",
      f.is_foreign_military ? "F" : f.is_military ? "M" : "C",
      f.on_ground || f.altitude <= 100 ? "G" : "A",
      f.aircraft_type || "",
      f.airline_iata || "",
      labelText,
    ].join("|");
  }

  function createPlaneIcon(flight, isSelected, headingOverride = null) {
    const color = getAircraftColor(flight);
    const isSmall = SMALL_PROP_TYPES.has(String(flight.aircraft_type || "").toUpperCase());
    const size = isSelected ? 24 : flight.is_military ? 22 : isSmall ? 19 : 20;
    const heading = headingOverride !== null ? headingOverride : Number(flight.heading || 0);
    const frameHtml = isSelected ? '<div class="plane-selection-frame"></div>' : "";
    const svg = getAircraftIconSvg(flight.aircraft_type, color, size);
    const extraCls = [
      isSelected ? "selected" : "",
      flight.is_foreign_military ? "foreign-military" : flight.is_military ? "military" : "",
    ]
      .filter(Boolean)
      .join(" ");
    const labelText =
      flight.callsign && flight.callsign !== "N/A"
        ? flight.callsign
        : flight.flight_number || flight.registration || "";

    let logoHtml = "";
    if (flight.is_foreign_military) {
      logoHtml = '<span class="plane-mil-globe" aria-hidden="true">◆</span>';
    } else if (flight.is_military) {
      logoHtml = '<span class="plane-mil-star" aria-hidden="true">★</span>';
    } else if (flight.airline_iata && /^[A-Z0-9]{2}$/i.test(flight.airline_iata)) {
      const iata = encodeURIComponent(flight.airline_iata.toUpperCase());
      logoHtml = `<img class="plane-airline-logo" src="/api/airline-logo/${iata}" alt="" loading="lazy" onerror="this.remove()" />`;
    }

    const html = `
      <div class="plane-marker-container">
        ${frameHtml}
        <div class="plane-icon ${extraCls}" style="transform: rotate(${heading}deg);">
          ${svg}
        </div>
        ${
          labelText
            ? `<span class="plane-callsign-label ${extraCls}">${logoHtml}<span>${escapeHtml(labelText)}</span></span>`
            : ""
        }
      </div>
    `;

    return L.divIcon({
      className: "plane-marker-wrap",
      html,
      iconSize: [22, 22],
      iconAnchor: [11, 11],
      popupAnchor: [0, -13],
    });
  }

  function buildPopupHtml(f) {
    const altMeters = Math.round((f.altitude || 0) * 0.3048);
    const statusClass = f.on_ground ? "ground" : "airborne";
    const statusText = f.on_ground ? "Di Darat" : "Di Udara";
    const compass = getCompassDirection(f.heading);
    const showCallsign = f.callsign && f.callsign !== f.flight_number;

    const trailMatch =
      state.selectedTrail && state.selectedTrail.flight_id === f.id
        ? state.selectedTrail
        : null;
    const trailInfoHtml = trailMatch
      ? `<div class="popup-trail-bar">
           <span>〰 Rute DB: ${formatNumber(trailMatch.point_count)} titik</span>
           <span>${formatNumber(trailMatch.distance_km)} km</span>
         </div>`
      : state.trailLoadingForId === f.id
      ? `<div class="popup-trail-bar"><span>〰 Memuat rute dari database...</span></div>`
      : "";

    return `
      <div class="popup-card">
        <div class="popup-header">
          <div>
            <div>
              <span class="popup-flight-num">${escapeHtml(f.flight_number)}</span>
              ${showCallsign ? `<span class="popup-callsign">${escapeHtml(f.callsign)}</span>` : ""}
              ${
                f.is_foreign_military
                  ? `<span class="mil-badge foreign" style="margin-left:5px;">🌐 ASING${f.military_country ? " • " + escapeHtml(f.military_country) : ""}</span>`
                  : f.is_military
                  ? `<span class="mil-badge" style="margin-left:5px;">★ MILITER RI</span>`
                  : ""
              }
            </div>
            <div class="popup-airline">${escapeHtml(f.airline)}</div>
          </div>
          <span class="status-chip ${statusClass}">${statusText}</span>
        </div>

        <div class="popup-route">
          <div class="airport-col">
            <span class="airport-iata">${escapeHtml(f.origin)}</span>
            <span class="airport-name" title="${escapeHtml(f.origin_name)}">${escapeHtml(f.origin_name || "Asal")}</span>
          </div>
          <span class="route-plane-icon" aria-hidden="true">✈</span>
          <div class="airport-col right">
            <span class="airport-iata">${escapeHtml(f.destination)}</span>
            <span class="airport-name" title="${escapeHtml(f.destination_name)}">${escapeHtml(f.destination_name || "Tujuan")}</span>
          </div>
        </div>

        <div class="popup-grid">
          <div class="popup-metric">
            <div class="popup-metric-label">Ketinggian</div>
            <div class="popup-metric-val">
              ${formatNumber(f.altitude)} ft
              <div class="popup-metric-sub">${formatNumber(altMeters)} m • ${formatVerticalSpeed(f.vertical_speed)}</div>
            </div>
          </div>

          <div class="popup-metric">
            <div class="popup-metric-label">Kecepatan</div>
            <div class="popup-metric-val">
              ${formatNumber(f.speed)} kt
              <div class="popup-metric-sub">${formatNumber(f.speed_kmh)} km/j</div>
            </div>
          </div>

          <div class="popup-metric">
            <div class="popup-metric-label">Arah (Heading)</div>
            <div class="popup-metric-val">${f.heading}° <span class="popup-metric-sub">${compass}</span></div>
          </div>

          <div class="popup-metric">
            <div class="popup-metric-label">Pesawat / Reg</div>
            <div class="popup-metric-val">
              ${escapeHtml(f.aircraft_type)}
              <span class="popup-metric-sub">${f.registration ? "• " + escapeHtml(f.registration) : ""}</span>
            </div>
          </div>

          <div class="popup-metric popup-metric-wide">
            <div class="popup-metric-label">Estimasi Kapasitas Penumpang</div>
            <div class="popup-metric-val">
              ${escapeHtml(f.seat_capacity || "Tidak diketahui")}
              <span class="popup-metric-sub">• estimasi tipe ${escapeHtml(f.aircraft_type)}</span>
            </div>
          </div>
        </div>

        ${trailInfoHtml}

        <div class="popup-coords">
          <span>Lat ${f.latitude.toFixed(4)}, Lon ${f.longitude.toFixed(4)}</span>
          <span class="source-tag">${escapeHtml(f.data_source || "ADS-B")}${f.squawk ? " • SQK " + escapeHtml(f.squawk) : ""}</span>
        </div>
      </div>
    `;
  }

  // Filter & Sort Pipeline
  function applyFiltersAndRender() {
    const q = state.searchQuery.trim().toLowerCase();

    const filtered = state.flights.filter((f) => {
      if (state.statusFilter === "airborne" && f.on_ground) return false;
      if (state.statusFilter === "ground" && !f.on_ground) return false;
      if (state.categoryFilter === "military" && !f.is_military) return false;
      if (state.categoryFilter === "military_foreign" && !f.is_foreign_military) return false;
      if (
        state.categoryFilter !== "all" &&
        state.categoryFilter !== "military" &&
        state.categoryFilter !== "military_foreign" &&
        f.category !== state.categoryFilter
      ) {
        return false;
      }
      if (state.airlineFilter && f.airline !== state.airlineFilter) return false;

      if (q) {
        const hay = [
          f.flight_number,
          f.callsign,
          f.airline,
          f.airline_iata,
          f.airline_icao,
          f.origin,
          f.origin_name,
          f.destination,
          f.destination_name,
          f.aircraft_type,
          f.registration,
          f.data_source,
          f.category,
          f.military_country,
          f.is_military ? "militer military" : "",
          f.is_foreign_military ? "asing foreign" : "",
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      switch (state.sortBy) {
        case "speed_desc":
          return b.speed - a.speed || b.altitude - a.altitude;
        case "callsign_asc":
          return a.callsign.localeCompare(b.callsign);
        case "airline_asc":
          return a.airline.localeCompare(b.airline) || a.callsign.localeCompare(b.callsign);
        case "altitude_desc":
        default:
          return Number(a.on_ground) - Number(b.on_ground) || b.altitude - a.altitude;
      }
    });

    state.filteredFlights = filtered;
    renderFlightList();
    syncMapMarkers();
  }

  function populateAirlineDropdown() {
    const counts = new Map();
    for (const f of state.flights) {
      counts.set(f.airline, (counts.get(f.airline) || 0) + 1);
    }

    const sortedAirlines = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
    const current = state.airlineFilter;

    const fragment = document.createDocumentFragment();
    const defaultOpt = document.createElement("option");
    defaultOpt.value = "";
    defaultOpt.textContent = `Semua Maskapai (${sortedAirlines.length})`;
    fragment.appendChild(defaultOpt);

    for (const [name, count] of sortedAirlines) {
      const opt = document.createElement("option");
      opt.value = name;
      opt.textContent = `${name} (${count})`;
      if (name === current) opt.selected = true;
      fragment.appendChild(opt);
    }

    el.airlineSelect.innerHTML = "";
    el.airlineSelect.appendChild(fragment);
  }

  function renderStats() {
    const total = state.flights.length;
    const airborne = state.flights.filter((f) => !f.on_ground).length;
    const military = state.flights.filter((f) => f.is_military).length;
    const foreignMil = state.flights.filter((f) => f.is_foreign_military).length;

    el.statTotal.textContent = formatNumber(total);
    el.statAirborne.textContent = formatNumber(airborne);
    el.statMilitary.textContent = formatNumber(military);
    el.statForeignMil.textContent = formatNumber(foreignMil);
    el.catMilCount.textContent = String(military);
    el.catForMilCount.textContent = String(foreignMil);
    el.mobileBadge.textContent = String(total);
  }

  function renderFlightList() {
    const list = state.filteredFlights;
    el.filteredCount.textContent = `Menampilkan ${formatNumber(list.length)} dari ${formatNumber(state.flights.length)} pesawat`;

    if (list.length === 0) {
      el.flightList.innerHTML = `
        <div class="empty-state">
          <p>Tidak ada penerbangan yang cocok dengan filter saat ini.</p>
        </div>
      `;
      return;
    }

    // Render up to 1500 items in dense operational tabular rows
    const visible = list.slice(0, 1500);
    const html = visible
      .map((f) => {
        const isSel = f.id === state.selectedFlightId;
        const statusColor = getAircraftColor(f);
        const showCs = f.callsign && f.callsign !== f.flight_number;
        const itemMilCls = f.is_foreign_military
          ? "foreign-military-item"
          : f.is_military
          ? "military-item"
          : "";
        const milBadgeHtml = f.is_foreign_military
          ? `<span class="mil-badge foreign">ASING${f.military_country ? " · " + escapeHtml(f.military_country) : ""}</span>`
          : f.is_military
          ? `<span class="mil-badge">MIL RI</span>`
          : "";
        const logoImg =
          !f.is_military && f.airline_iata && /^[A-Z0-9]{2}$/i.test(f.airline_iata)
            ? `<img class="row-logo" src="/api/airline-logo/${encodeURIComponent(f.airline_iata.toUpperCase())}" alt="" loading="lazy" onerror="this.remove()" />`
            : `<span class="status-dot-sm" style="background:${statusColor}"></span>`;
        const routeStr =
          f.origin !== "N/A" || f.destination !== "N/A"
            ? `<span class="row-route">${escapeHtml(f.origin)}<span class="row-route-sep">→</span>${escapeHtml(f.destination)}</span>`
            : `<span class="row-route-sep">—</span>`;

        return `
          <div class="flight-row ${isSel ? "selected" : ""} ${itemMilCls}" data-id="${escapeHtml(f.id)}" role="listitem" tabindex="0">
            <div class="row-top">
              <div class="row-ident">
                ${logoImg}
                <span class="row-code">${escapeHtml(f.flight_number)}</span>
                ${showCs ? `<span class="row-subcode">${escapeHtml(f.callsign)}</span>` : ""}
              </div>
              <div class="row-tags">
                ${milBadgeHtml}
                <span class="type-tag">${escapeHtml(f.aircraft_type)}</span>
              </div>
            </div>
            <div class="row-bottom">
              <span class="row-operator">${escapeHtml(f.airline)}${f.seat_capacity && f.seat_capacity !== "Tidak diketahui" ? ` <span class="cap-inline">· ${escapeHtml(f.seat_capacity)}</span>` : ""}</span>
              <span class="row-metrics">
                ${routeStr}
                <span>${formatNumber(f.altitude)}ft</span>
                <span>${formatNumber(f.speed)}kt</span>
              </span>
            </div>
          </div>
        `;
      })
      .join("");

    el.flightList.innerHTML = html;
  }

  function buildFlightTooltipText(f) {
    const id = f.callsign !== "N/A" ? f.callsign : f.flight_number;
    if (f.is_military) {
      const country = f.military_country || (f.is_foreign_military ? "Asing" : "Indonesia");
      return `${id} · ${country}`;
    }
    return `${id} · ${f.airline || "General Aviation"}`;
  }

  function syncMapMarkers() {
    const flightsToPlot = state.syncMapFilter ? state.filteredFlights : state.flights;
    const activeIds = new Set();
    const nowMs = performance.now();

    for (const f of flightsToPlot) {
      activeIds.add(f.id);
      const isSelected = f.id === state.selectedFlightId;
      const iconKey = getMarkerIconKey(f, isSelected);
      const existing = markers.get(f.id);

      if (existing) {
        const m = existing._motion;
        if (m) {
          m.targetLat = f.latitude;
          m.targetLon = f.longitude;
          m.targetHeading = Number(f.heading || 0);
          m.speedKnots = Number(f.speed || 0);
          m.onGround = Boolean(f.on_ground || f.altitude <= 100);
          m.lastRadarTime = nowMs;
          // Snap immediately if position jumped very far (e.g. tab slept)
          if (
            Math.abs(m.targetLat - m.lat) > 1.5 ||
            Math.abs(m.targetLon - m.lon) > 1.5
          ) {
            m.lat = m.targetLat;
            m.lon = m.targetLon;
            m.heading = m.targetHeading;
            existing.setLatLng([m.lat, m.lon]);
          }
        } else {
          existing.setLatLng([f.latitude, f.longitude]);
        }

        // Only rebuild icon DOM if visual appearance changed (eliminates flicker & logo reload)
        if (existing._iconKey !== iconKey) {
          const curHeading = m ? m.heading : Number(f.heading || 0);
          existing.setIcon(createPlaneIcon(f, isSelected, curHeading));
          existing._iconKey = iconKey;
        }
        existing.setZIndexOffset(isSelected ? 1000 : f.on_ground ? 0 : 100);
        existing._flightData = f;
        existing.setTooltipContent(buildFlightTooltipText(f));

        if (existing.isPopupOpen()) {
          existing.setPopupContent(buildPopupHtml(f));
        }
      } else {
        const marker = L.marker([f.latitude, f.longitude], {
          icon: createPlaneIcon(f, isSelected),
          zIndexOffset: isSelected ? 1000 : f.on_ground ? 0 : 100,
        });

        marker._flightData = f;
        marker._iconKey = iconKey;
        marker._motion = {
          lat: f.latitude,
          lon: f.longitude,
          heading: Number(f.heading || 0),
          targetLat: f.latitude,
          targetLon: f.longitude,
          targetHeading: Number(f.heading || 0),
          speedKnots: Number(f.speed || 0),
          onGround: Boolean(f.on_ground || f.altitude <= 100),
          lastRadarTime: nowMs,
        };
        marker.bindTooltip(buildFlightTooltipText(f), {
          direction: "top",
          offset: [0, -14],
          className: "ops-tooltip",
          opacity: 1,
        });
        marker.bindPopup(() => buildPopupHtml(marker._flightData), {
          maxWidth: 320,
          autoPanPaddingTopLeft: [24, 115],
          autoPanPaddingBottomRight: [24, 64],
        });

        marker.on("click", () => {
          selectFlight(f.id, false);
        });

        marker.on("popupclose", () => {
          if (state.selectedFlightId === f.id) {
            state.selectedFlightId = null;
            clearSelectedTrail();
            const curHdg = marker._motion ? marker._motion.heading : Number(marker._flightData.heading || 0);
            marker.setIcon(createPlaneIcon(marker._flightData, false, curHdg));
            marker._iconKey = getMarkerIconKey(marker._flightData, false);
            highlightSelectedListItem();
          }
        });

        marker.addTo(map);
        markers.set(f.id, marker);
      }
    }

    // Remove stale markers no longer in bounding box or filtered out
    for (const [id, marker] of markers.entries()) {
      if (!activeIds.has(id)) {
        map.removeLayer(marker);
        markers.delete(id);
      }
    }
  }

  // Smooth 30-60 FPS Flight Glide & Dead-Reckoning Animation Loop
  let lastFrameMs = performance.now();
  let lastTickRenderMs = 0;

  function animateFlights(nowMs) {
    requestAnimationFrame(animateFlights);

    if (document.hidden || state.pollingPaused) {
      lastFrameMs = nowMs;
      return;
    }

    // Throttle smoothly to ~30 FPS (~33ms) so 450+ planes glide effortlessly with minimal CPU
    if (nowMs - lastTickRenderMs < 32) {
      return;
    }
    const dt = Math.min(0.12, Math.max(0.001, (nowMs - lastFrameMs) / 1000));
    lastFrameMs = nowMs;
    lastTickRenderMs = nowMs;

    const viewBounds = map.getBounds().pad(0.15);
    const alpha = 1 - Math.exp(-dt * 2.6);

    for (const [id, marker] of markers.entries()) {
      const m = marker._motion;
      if (!m) continue;

      const isSelected = id === state.selectedFlightId;
      // Skip DOM updates for off-screen aircraft (except selected aircraft)
      if (!isSelected && !viewBounds.contains([m.lat, m.lon])) {
        // Still advance coordinates cheaply in memory so it's accurate when panned into view
        const elapsedSec = Math.min((nowMs - m.lastRadarTime) / 1000, 14);
        if (!m.onGround && m.speedKnots > 15) {
          const distM = m.speedKnots * 0.514444 * elapsedSec;
          const rad = (m.targetHeading * Math.PI) / 180;
          const cosLat = Math.max(0.2, Math.cos((m.targetLat * Math.PI) / 180));
          m.lat = m.targetLat + (distM * Math.cos(rad)) / 111320;
          m.lon = m.targetLon + (distM * Math.sin(rad)) / (111320 * cosLat);
        } else {
          m.lat = m.targetLat;
          m.lon = m.targetLon;
        }
        m.heading = m.targetHeading;
        continue;
      }

      // Compute expected real-time position using dead-reckoning (capped at 14s past last radar hit)
      const elapsedSec = Math.min((nowMs - m.lastRadarTime) / 1000, 14);
      let expectedLat = m.targetLat;
      let expectedLon = m.targetLon;

      if (!m.onGround && m.speedKnots > 15) {
        const distM = m.speedKnots * 0.514444 * elapsedSec;
        const rad = (m.targetHeading * Math.PI) / 180;
        const cosLat = Math.max(0.2, Math.cos((m.targetLat * Math.PI) / 180));
        expectedLat = m.targetLat + (distM * Math.cos(rad)) / 111320;
        expectedLon = m.targetLon + (distM * Math.sin(rad)) / (111320 * cosLat);
      }

      const dLat = expectedLat - m.lat;
      const dLon = expectedLon - m.lon;
      const dHdg = normalizeAngleDelta(m.heading, m.targetHeading);

      const moved = Math.abs(dLat) > 1e-6 || Math.abs(dLon) > 1e-6;
      const turned = Math.abs(dHdg) > 0.15;

      if (moved) {
        m.lat += dLat * alpha;
        m.lon += dLon * alpha;
        marker.setLatLng([m.lat, m.lon]);

        // Smoothly stretch the selected aircraft's live route tail behind it
        if (isSelected && selectedTrailAnchor && selectedLiveTailLine) {
          selectedLiveTailLine.setLatLngs([
            [selectedTrailAnchor.lat, selectedTrailAnchor.lon],
            [m.lat, m.lon],
          ]);
        }
      }

      if (turned) {
        m.heading = (m.heading + dHdg * alpha + 360) % 360;
        const iconEl = marker.getElement();
        if (iconEl) {
          const planeSvgWrap = iconEl.querySelector(".plane-icon");
          if (planeSvgWrap) {
            planeSvgWrap.style.transform = `rotate(${m.heading.toFixed(1)}deg)`;
          }
        }
      }
    }
  }

  requestAnimationFrame(animateFlights);

  function highlightSelectedListItem() {
    const prev = el.flightList.querySelector(".flight-row.selected");
    if (prev) prev.classList.remove("selected");
    if (!state.selectedFlightId) return;
    const next = el.flightList.querySelector(`.flight-row[data-id="${CSS.escape(state.selectedFlightId)}"]`);
    if (next) {
      next.classList.add("selected");
    }
  }

  // Route Trail Drawing Helpers
  function clearSelectedTrail() {
    selectedTrailLayer.clearLayers();
    selectedTrailAnchor = null;
    selectedLiveTailLine = null;
    state.selectedTrail = null;
    state.trailLoadingForId = null;
  }

  function renderSelectedTrail(trailData, liveFlight, forceForeignMilitary = false) {
    selectedTrailLayer.clearLayers();

    const isForeignMil = Boolean(
      forceForeignMilitary || (liveFlight && liveFlight.is_foreign_military)
    );
    const isMil = Boolean((trailData && trailData.is_military) || (liveFlight && liveFlight.is_military));
    const routeColor = isForeignMil ? "#ea580c" : isMil ? "#dc2626" : "#f59e0b";
    const isEstimatedNow = Boolean(
      liveFlight && String(liveFlight.data_source || "").toLowerCase().includes("estimated")
    );

    const pts =
      trailData && Array.isArray(trailData.points) ? trailData.points.slice() : [];

    // Append current live position so the line reaches the aircraft icon smoothly
    if (liveFlight) {
      const last = pts[pts.length - 1];
      if (
        !last ||
        Math.abs(last.latitude - liveFlight.latitude) > 0.0001 ||
        Math.abs(last.longitude - liveFlight.longitude) > 0.0001
      ) {
        pts.push({
          latitude: liveFlight.latitude,
          longitude: liveFlight.longitude,
          timestamp: liveFlight.timestamp || Math.floor(Date.now() / 1000),
          estimated: isEstimatedNow,
        });
      }
    }

    // If no route points exist yet (< 2 points), draw a subtle dashed estimated heading path
    if (pts.length < 2) {
      if (liveFlight && !liveFlight.on_ground && liveFlight.speed > 30) {
        const backHeading = (Number(liveFlight.heading || 0) + 180) % 360;
        const estOrigin = projectPoint(liveFlight.latitude, liveFlight.longitude, backHeading, 60);
        L.polyline([estOrigin, [liveFlight.latitude, liveFlight.longitude]], {
          color: routeColor,
          weight: 2.6,
          opacity: 0.78,
          dashArray: "7 7",
          lineCap: "round",
          interactive: false,
        }).addTo(selectedTrailLayer);
      }
      return;
    }

    // Split route into single-color solid segments vs dashed gap/estimated segments
    const drawSegment = (coords, dashed) => {
      if (coords.length < 2) return;
      // Subtle dark outline underneath solid segments for clean contrast
      if (!dashed) {
        L.polyline(coords, {
          color: "#020617",
          weight: 5.5,
          opacity: 0.45,
          lineCap: "round",
          lineJoin: "round",
          interactive: false,
        }).addTo(selectedTrailLayer);
      }
      L.polyline(coords, {
        color: routeColor,
        weight: dashed ? 2.5 : 3,
        opacity: dashed ? 0.78 : 0.92,
        dashArray: dashed ? "7 7" : null,
        lineCap: "round",
        lineJoin: "round",
        interactive: false,
      }).addTo(selectedTrailLayer);
    };

    let currentCoords = [[pts[0].latitude, pts[0].longitude]];
    let currentDashed = null;

    for (let i = 1; i < pts.length; i++) {
      const prev = pts[i - 1];
      const curr = pts[i];

      // Skip huge antimeridian jumps (> 15 deg lon)
      if (Math.abs(curr.longitude - prev.longitude) > 15) {
        drawSegment(currentCoords, Boolean(currentDashed));
        currentCoords = [[curr.latitude, curr.longitude]];
        currentDashed = null;
        continue;
      }

      const dt =
        prev.timestamp && curr.timestamp ? Math.abs(curr.timestamp - prev.timestamp) : 0;
      const distKm = haversineKm(prev.latitude, prev.longitude, curr.latitude, curr.longitude);
      const isLastLeg = i === pts.length - 1;

      // Mark segment as dashed when radar signal was lost (gap > 3 min or > 45 km)
      // or when aircraft currently relies on Estimated position without live fix
      const segDashed =
        Boolean(curr.estimated) ||
        (isLastLeg && isEstimatedNow) ||
        dt > 180 ||
        distKm > 45;

      if (currentDashed === null) {
        currentDashed = segDashed;
        currentCoords.push([curr.latitude, curr.longitude]);
      } else if (segDashed === currentDashed) {
        currentCoords.push([curr.latitude, curr.longitude]);
      } else {
        drawSegment(currentCoords, currentDashed);
        currentDashed = segDashed;
        currentCoords = [
          [prev.latitude, prev.longitude],
          [curr.latitude, curr.longitude],
        ];
      }
    }

    drawSegment(currentCoords, Boolean(currentDashed));

    // Add live tail extension polyline that glides smoothly with the selected aircraft
    const anchorPt = pts[pts.length - 1];
    const selMarker = liveFlight ? markers.get(liveFlight.id) : null;
    if (anchorPt && selMarker && selMarker._motion) {
      selectedTrailAnchor = {
        lat: anchorPt.latitude,
        lon: anchorPt.longitude,
        color: routeColor,
        dashed: isEstimatedNow,
      };
      selectedLiveTailLine = L.polyline(
        [
          [anchorPt.latitude, anchorPt.longitude],
          [selMarker._motion.lat, selMarker._motion.lon],
        ],
        {
          color: routeColor,
          weight: isEstimatedNow ? 2.5 : 3,
          opacity: isEstimatedNow ? 0.78 : 0.92,
          dashArray: isEstimatedNow ? "7 7" : null,
          lineCap: "round",
          interactive: false,
        }
      ).addTo(selectedTrailLayer);
    } else {
      selectedTrailAnchor = null;
      selectedLiveTailLine = null;
    }

    // Origin / start recorded marker dot (without altitude)
    const startPt = pts[0];
    const startTimeStr = startPt.timestamp
      ? new Date(startPt.timestamp * 1000).toLocaleTimeString("id-ID", {
          hour: "2-digit",
          minute: "2-digit",
        })
      : "";
    L.circleMarker([startPt.latitude, startPt.longitude], {
      radius: 4.5,
      color: "#ffffff",
      weight: 1.5,
      fillColor: routeColor,
      fillOpacity: 1,
    })
      .bindTooltip(`Awal jejak${startTimeStr ? " (" + startTimeStr + ")" : ""}`, {
        direction: "top",
      })
      .addTo(selectedTrailLayer);
  }

  async function loadSelectedFlightTrail(flightId) {
    state.trailLoadingForId = flightId;
    const marker = markers.get(flightId);
    if (marker && marker.isPopupOpen()) {
      marker.setPopupContent(buildPopupHtml(marker._flightData));
    }

    try {
      const res = await fetch(`/api/flights/${encodeURIComponent(flightId)}/trail`);
      if (!res.ok) return;
      const trailData = await res.json();

      // Guard against race condition if user clicked another plane
      if (state.selectedFlightId !== flightId) return;

      state.selectedTrail = trailData;
      state.trailLoadingForId = null;

      const currentMarker = markers.get(flightId);
      renderSelectedTrail(trailData, currentMarker ? currentMarker._flightData : null);

      if (currentMarker && currentMarker.isPopupOpen()) {
        currentMarker.setPopupContent(buildPopupHtml(currentMarker._flightData));
      }
    } catch (_) {
      if (state.trailLoadingForId === flightId) {
        state.trailLoadingForId = null;
      }
    }
  }

  function selectFlight(flightId, flyToPlane = true) {
    const prevId = state.selectedFlightId;
    state.selectedFlightId = flightId;

    if (prevId && prevId !== flightId) {
      clearSelectedTrail();
      if (markers.has(prevId)) {
        const prevMarker = markers.get(prevId);
        const prevHdg = prevMarker._motion ? prevMarker._motion.heading : Number(prevMarker._flightData.heading || 0);
        prevMarker.setIcon(createPlaneIcon(prevMarker._flightData, false, prevHdg));
        prevMarker._iconKey = getMarkerIconKey(prevMarker._flightData, false);
        prevMarker.setZIndexOffset(prevMarker._flightData.on_ground ? 0 : 100);
      }
    }

    const marker = markers.get(flightId);
    if (marker) {
      const curHdg = marker._motion ? marker._motion.heading : Number(marker._flightData.heading || 0);
      marker.setIcon(createPlaneIcon(marker._flightData, true, curHdg));
      marker._iconKey = getMarkerIconKey(marker._flightData, true);
      marker.setZIndexOffset(1000);

      if (flyToPlane) {
        const targetZoom = Math.max(map.getZoom(), 8);
        map.flyTo(marker.getLatLng(), targetZoom, { duration: 0.75 });
        marker.openPopup();
      }
    }

    highlightSelectedListItem();
    loadSelectedFlightTrail(flightId);

    // Auto-close sidebar on small mobile viewports when jumping to a plane
    if (flyToPlane && window.innerWidth <= 900) {
      setSidebarCollapsed(true);
    }
  }

  function handleAutoUpdateCheck(serverVersion) {
    if (!serverVersion || state.isReloadingForUpdate) return;
    if (!state.appVersion) {
      state.appVersion = serverVersion;
      return;
    }
    if (serverVersion !== state.appVersion) {
      state.isReloadingForUpdate = true;
      if (el.warningBanner) {
        el.warningBanner.textContent = "Pembaruan aplikasi terdeteksi — memuat versi terbaru otomatis...";
        el.warningBanner.classList.remove("hidden");
      }
      setTimeout(() => {
        window.location.reload();
      }, 900);
    }
  }

  // API Polling
  async function fetchFlights(force = false) {
    if (state.isFetching || state.isReloadingForUpdate) return;
    state.isFetching = true;
    el.btnRefresh.disabled = true;

    try {
      const url = force ? "/api/flights?force=true" : "/api/flights";
      const res = await fetch(url, {
        headers: { Accept: "application/json" },
        cache: "no-store",
      });

      const serverVersion = res.headers.get("X-App-Version");
      if (serverVersion) {
        handleAutoUpdateCheck(serverVersion);
        if (state.isReloadingForUpdate) return;
      }

      if (!res.ok) {
        let errDetail = `HTTP ${res.status}`;
        try {
          const errBody = await res.json();
          if (errBody.detail) errDetail = errBody.detail;
        } catch (_) {}
        throw new Error(errDetail);
      }

      const data = await res.json();
      const cacheHeader = res.headers.get("X-Cache") || (data.cached ? "HIT" : "MISS");

      state.flights = Array.isArray(data.flights) ? data.flights : [];

      renderStats();
      populateAirlineDropdown();
      applyFiltersAndRender();

      // Keep selected flight trail live-updated as aircraft moves
      if (state.selectedFlightId && markers.has(state.selectedFlightId)) {
        const selMarker = markers.get(state.selectedFlightId);
        if (state.selectedTrail && state.selectedTrail.flight_id === state.selectedFlightId) {
          renderSelectedTrail(state.selectedTrail, selMarker._flightData);
        }
      }

      // Update timestamps, cache & SQLite DB badges
      const updatedDate = data.updated_at ? new Date(data.updated_at) : new Date();
      el.lastUpdated.textContent = updatedDate.toLocaleTimeString("id-ID", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });

      el.cacheBadge.textContent = `CACHE: ${cacheHeader} (${data.cache_age_seconds ?? 0}s)`;

      if (data.db_stats && el.dbStatsBadge) {
        el.dbStatsBadge.textContent = `DB: ${formatNumber(data.db_stats.total_flights_stored)} pswt • ${formatNumber(data.db_stats.total_positions_stored)} titik`;
        el.dbStatsBadge.title = `SQLite ${data.db_stats.db_size_kb} KB (retensi ${data.db_stats.retention_hours} jam)`;
      }

      // Keep Today's Military tab badge & list fresh
      fetchMilitaryToday();

      if (data.warning) {
        el.warningBanner.textContent = `⚠ ${data.warning}`;
        el.warningBanner.classList.remove("hidden");
      } else {
        el.warningBanner.classList.add("hidden");
      }

      if (!state.pollingPaused) {
        el.livePill.classList.remove("error", "paused");
        el.liveLabel.textContent = data.stale ? "STALE FEED" : "LIVE FEED";
      }
    } catch (err) {
      el.warningBanner.textContent = `⚠ Gagal memuat data penerbangan: ${err.message}`;
      el.warningBanner.classList.remove("hidden");
      el.livePill.classList.add("error");
      el.liveLabel.textContent = "ERROR";
      if (state.flights.length === 0) {
        el.flightList.innerHTML = `
          <div class="empty-state">
            <p>Gagal mengambil data dari server (${escapeHtml(err.message)}).</p>
            <p class="muted">Akan mencoba ulang secara otomatis...</p>
          </div>
        `;
      }
    } finally {
      state.isFetching = false;
      el.btnRefresh.disabled = false;
      state.countdown = POLL_INTERVAL_SEC;
    }
  }

  // Auto-polling loop (10s interval)
  setInterval(() => {
    if (state.pollingPaused || state.isFetching) return;
    state.countdown -= 1;
    if (state.countdown <= 0) {
      fetchFlights(false);
    }
  }, 1000);

  // Indonesia FIR Airspace Layer Loader (WIIF Jakarta & WAAF Ujung Pandang)
  function buildFirPopupHtml(props) {
    return `
      <div class="popup-card">
        <div class="popup-header">
          <div>
            <div class="popup-flight-num">${escapeHtml(props.icao)} · ${escapeHtml(props.name)}</div>
            <div class="popup-airline">${escapeHtml(props.atc_unit || "AirNav Indonesia")}</div>
          </div>
          <span class="airport-type-chip large">FIR</span>
        </div>
        <div class="popup-grid" style="margin-top:9px;">
          <div class="popup-metric popup-metric-wide">
            <div class="popup-metric-label">Cakupan Wilayah</div>
            <div class="popup-metric-val" style="font-family:var(--font-sans);font-size:11px;font-weight:500;">
              ${escapeHtml(props.coverage || "Indonesia")}
            </div>
          </div>
          <div class="popup-metric popup-metric-wide" style="border-top:1px solid var(--border-subtle);">
            <div class="popup-metric-label">Catatan Pembaruan</div>
            <div class="popup-metric-val" style="font-family:var(--font-sans);font-size:10.5px;font-weight:400;color:var(--text-secondary);">
              ${escapeHtml(props.update_note || "Batas FIR resmi ICAO/AIRAC")}
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function syncFirLayerVisibility() {
    for (const [icao, enabled] of Object.entries(state.firLayers)) {
      const group = firLayerGroups[icao];
      if (!group) continue;
      if (enabled) {
        if (!map.hasLayer(group)) group.addTo(map);
      } else {
        if (map.hasLayer(group)) map.removeLayer(group);
      }
      if (el.firCheckboxes[icao]) {
        el.firCheckboxes[icao].checked = enabled;
      }
    }
    const anyFir = Object.values(state.firLayers).some(Boolean);
    if (el.btnToggleFir) {
      el.btnToggleFir.classList.toggle("active", anyFir);
    }
  }

  async function loadFirBoundaries() {
    if (state.firLoaded) return;
    try {
      const res = await fetch("/api/fir");
      if (!res.ok) return;
      const geojson = await res.json();

      for (const feature of geojson.features || []) {
        const props = feature.properties || {};
        const icao = String(props.icao || "").toUpperCase();
        const group = firLayerGroups[icao];
        if (!group) continue;

        const strokeColor = props.color || (icao === "WIIF" ? "#d97706" : "#a1a1aa");

        L.geoJSON(feature, {
          style: {
            color: strokeColor,
            weight: 1.5,
            opacity: 0.78,
            dashArray: "6 5",
            fillColor: strokeColor,
            fillOpacity: 0.03,
          },
          interactive: false,
        }).addTo(group);

        if (typeof props.label_lat === "number" && typeof props.label_lon === "number") {
          const labelMarker = L.marker([props.label_lat, props.label_lon], {
            icon: L.divIcon({
              className: "fir-label-wrap",
              html: `<div class="fir-label-pill ${icao.toLowerCase()}">${escapeHtml(icao)} · ${escapeHtml(String(props.name || "").toUpperCase())}</div>`,
              iconSize: [0, 0],
              iconAnchor: [0, 0],
            }),
            zIndexOffset: -600,
          });

          labelMarker.bindPopup(() => buildFirPopupHtml(props), {
            maxWidth: 320,
            autoPanPaddingTopLeft: [24, 115],
            autoPanPaddingBottomRight: [24, 64],
          });

          labelMarker.addTo(group);
        }
      }

      state.firLoaded = true;
      syncFirLayerVisibility();
    } catch (_) {}
  }

  // Airport Icons & Layer Loader
  const AIRPORT_TYPE_LABELS = {
    large: "Bandara Besar",
    medium: "Bandara Menengah",
    small: "Bandara Kecil / Perintis",
    heliport: "Helipad / Heliport",
  };

  function createAirportIcon(ap) {
    const t = ap.airport_type;
    let innerIcon = "";
    if (t === "heliport") {
      innerIcon = "H";
    } else if (t === "small") {
      // Compact runway/airstrip cross icon
      innerIcon = `
        <svg viewBox="0 0 24 24" width="7" height="7" fill="currentColor">
          <path d="M12 2l2.2 7.5L21 12l-6.8 2.5L12 22l-2.2-7.5L3 12l6.8-2.5L12 2z"/>
        </svg>
      `;
    } else {
      // Compact airport tower / terminal icon
      const px = t === "large" ? 9 : 8;
      innerIcon = `
        <svg viewBox="0 0 24 24" width="${px}" height="${px}" fill="currentColor">
          <path d="M15 3H9l-1 4h8l-1-4zm2 5H7l1 3h8l1-3zm-7 4v7H8v2h8v-2h-2v-7h-4z"/>
        </svg>
      `;
    }

    const shortLabel =
      ap.iata ||
      (t === "small"
        ? (ap.municipality || ap.name.replace(/\s+(Airport|Airstrip|Airfield)$/i, "")).slice(0, 14)
        : ap.icao || ap.ident);

    const html = `
      <div class="airport-pin ${escapeHtml(t)}">
        <span class="airport-badge-icon">${innerIcon}</span>
        ${shortLabel ? `<span class="airport-code-label">${escapeHtml(shortLabel)}</span>` : ""}
      </div>
    `;

    return L.divIcon({
      className: "airport-marker-wrap",
      html,
      iconSize: [0, 0],
      iconAnchor: [0, 0],
      popupAnchor: [0, -12],
    });
  }

  function buildAirportPopupHtml(ap) {
    const typeLabel = AIRPORT_TYPE_LABELS[ap.airport_type] || "Bandara";
    const elevMeters = Math.round((ap.elevation_ft || 0) * 0.3048);
    const codeDisplay = [ap.iata, ap.icao && ap.icao !== ap.iata ? ap.icao : "", !ap.iata && !ap.icao ? ap.ident : ""]
      .filter(Boolean)
      .join(" / ");
    const locationText = [ap.municipality, ap.region].filter(Boolean).join(" • ");

    return `
      <div class="popup-card">
        <div class="popup-header">
          <div>
            <div class="popup-flight-num" style="font-size:0.95rem;">${escapeHtml(ap.name)}</div>
            <div class="popup-airline">${escapeHtml(locationText || "Indonesia")}</div>
          </div>
          <span class="airport-type-chip ${escapeHtml(ap.airport_type)}">${escapeHtml(typeLabel)}</span>
        </div>

        <div class="popup-grid" style="margin-top:10px;">
          <div class="popup-metric">
            <div class="popup-metric-label">Kode Bandara</div>
            <div class="popup-metric-val">${escapeHtml(codeDisplay || ap.ident)}</div>
          </div>
          <div class="popup-metric">
            <div class="popup-metric-label">Elevasi</div>
            <div class="popup-metric-val">
              ${ap.elevation_ft ? formatNumber(ap.elevation_ft) + " ft" : "—"}
              ${ap.elevation_ft ? `<div class="popup-metric-sub">${formatNumber(elevMeters)} m dpl</div>` : ""}
            </div>
          </div>
        </div>

        <div class="popup-coords">
          <span>Lat ${ap.latitude.toFixed(4)}, Lon ${ap.longitude.toFixed(4)}</span>
          <span>ID: ${escapeHtml(ap.ident)}</span>
        </div>

        ${
          ap.iata
            ? `<button type="button" class="popup-airport-action" data-filter-iata="${escapeHtml(ap.iata)}">
                 🔍 Cari pesawat ke/dari ${escapeHtml(ap.iata)}
               </button>`
            : ""
        }
      </div>
    `;
  }

  function updateAirportLayerButtonState() {
    const anyOn = Object.values(state.airportLayers).some(Boolean);
    el.btnLayerMenu.classList.toggle("active", anyOn);
    el.btnAirportsToggleAll.textContent = anyOn ? "Matikan Semua" : "Aktifkan Semua";
  }

  function syncAirportLayerVisibility() {
    for (const [type, enabled] of Object.entries(state.airportLayers)) {
      const group = airportLayerGroups[type];
      if (!group) continue;
      if (enabled) {
        if (!map.hasLayer(group)) group.addTo(map);
      } else {
        if (map.hasLayer(group)) map.removeLayer(group);
      }
      if (el.airportCheckboxes[type]) {
        el.airportCheckboxes[type].checked = enabled;
      }
    }
    updateAirportLayerButtonState();
  }

  async function loadAirports() {
    if (state.airportsLoaded) return;
    try {
      const res = await fetch("/api/airports");
      if (!res.ok) return;
      const data = await res.json();

      if (data.counts) {
        for (const [type, cnt] of Object.entries(data.counts)) {
          if (el.airportCounts[type]) {
            el.airportCounts[type].textContent = formatNumber(cnt);
          }
        }
      }

      const zMap = { large: -200, medium: -300, small: -400, heliport: -450 };

      for (const ap of data.airports || []) {
        const group = airportLayerGroups[ap.airport_type];
        if (!group) continue;

        const marker = L.marker([ap.latitude, ap.longitude], {
          icon: createAirportIcon(ap),
          zIndexOffset: zMap[ap.airport_type] ?? -400,
        });

        marker.bindTooltip(
          `${ap.iata || ap.ident} · ${ap.name}${ap.elevation_ft ? " · " + formatNumber(ap.elevation_ft) + "ft" : ""}`,
          {
            direction: "top",
            offset: [0, -10],
            className: "ops-tooltip",
            opacity: 1,
          }
        );

        marker.bindPopup(() => buildAirportPopupHtml(ap), {
          maxWidth: 310,
          autoPanPaddingTopLeft: [24, 115],
          autoPanPaddingBottomRight: [24, 64],
        });

        marker.addTo(group);
      }

      state.airportsLoaded = true;
      syncAirportLayerVisibility();
    } catch (_) {}
  }

  // Handle "Cari pesawat ke/dari [IATA]" button clicks inside airport popups
  map.on("popupopen", (e) => {
    const popupEl = e.popup.getElement();
    if (!popupEl) return;
    const btn = popupEl.querySelector("[data-filter-iata]");
    if (!btn) return;
    btn.addEventListener("click", () => {
      const iata = btn.getAttribute("data-filter-iata") || "";
      if (!iata) return;
      state.searchQuery = iata;
      el.searchInput.value = iata;
      el.btnClearSearch.classList.remove("hidden");
      applyFiltersAndRender();
      if (window.innerWidth <= 900) {
        setSidebarCollapsed(false);
      }
    });
  });

  if (el.btnToggleFir) {
    el.btnToggleFir.addEventListener("click", () => {
      const anyFir = Object.values(state.firLayers).some(Boolean);
      const next = !anyFir;
      state.firLayers.WIIF = next;
      state.firLayers.WAAF = next;
      syncFirLayerVisibility();
    });
  }

  for (const [icao, checkbox] of Object.entries(el.firCheckboxes)) {
    if (!checkbox) continue;
    checkbox.addEventListener("change", () => {
      state.firLayers[icao] = checkbox.checked;
      syncFirLayerVisibility();
    });
  }

  // Event Listeners
  el.btnLayerMenu.addEventListener("click", (e) => {
    e.stopPropagation();
    el.layerMenuPanel.classList.toggle("hidden");
  });

  document.addEventListener("click", (e) => {
    if (
      !el.layerMenuPanel.classList.contains("hidden") &&
      !el.layerMenuPanel.contains(e.target) &&
      e.target !== el.btnLayerMenu
    ) {
      el.layerMenuPanel.classList.add("hidden");
    }
  });

  for (const [type, checkbox] of Object.entries(el.airportCheckboxes)) {
    if (!checkbox) continue;
    checkbox.addEventListener("change", () => {
      state.airportLayers[type] = checkbox.checked;
      syncAirportLayerVisibility();
    });
  }

  el.btnAirportsToggleAll.addEventListener("click", () => {
    const anyOn = Object.values(state.airportLayers).some(Boolean);
    const nextVal = !anyOn;
    state.airportLayers.large = nextVal;
    state.airportLayers.medium = nextVal;
    state.airportLayers.small = nextVal;
    state.airportLayers.heliport = nextVal;
    syncAirportLayerVisibility();
  });
  el.searchInput.addEventListener("input", (e) => {
    state.searchQuery = e.target.value;
    el.btnClearSearch.classList.toggle("hidden", !state.searchQuery);
    applyFiltersAndRender();
  });

  el.btnClearSearch.addEventListener("click", () => {
    state.searchQuery = "";
    el.searchInput.value = "";
    el.btnClearSearch.classList.add("hidden");
    el.searchInput.focus();
    applyFiltersAndRender();
  });

  // Today's Military Tab Logic
  function formatTimeWib(ts) {
    if (!ts) return "—";
    return new Date(ts * 1000).toLocaleTimeString("id-ID", {
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  async function fetchMilitaryToday() {
    try {
      const res = await fetch("/api/military/today");
      if (!res.ok) return;
      const data = await res.json();
      state.milTodayData = data;

      el.tabMilTodayCount.textContent = String(data.total || 0);
      el.milTodayTotal.textContent = formatNumber(data.total || 0);
      el.milTodayDomestic.textContent = formatNumber(data.domestic_count || 0);
      el.milTodayForeign.textContent = formatNumber(data.foreign_count || 0);
      el.milTodayLive.textContent = formatNumber(data.live_count || 0);
      el.milTodayDate.textContent = `Tanggal: ${data.date} (WIB)`;

      renderMilitaryTodayList();
    } catch (_) {}
  }

  function renderMilitaryTodayList() {
    const data = state.milTodayData;
    if (!data) return;

    let items = data.flights || [];
    if (state.milTodayOrigin === "foreign") {
      items = items.filter((f) => f.is_foreign_military);
    } else if (state.milTodayOrigin === "domestic") {
      items = items.filter((f) => !f.is_foreign_military);
    }

    if (items.length === 0) {
      el.milTodayList.innerHTML = `
        <div class="empty-state">
          <p>Belum ada pesawat militer pada kategori ini yang terdeteksi hari ini.</p>
        </div>
      `;
      return;
    }

    el.milTodayList.innerHTML = items
      .map((f) => {
        const isSel = f.flight_id === state.selectedFlightId;
        const itemCls = f.is_foreign_military ? "foreign-military-item" : "military-item";
        const originBadge = f.is_foreign_military
          ? `<span class="mil-badge foreign">🌐 ASING${f.military_country ? " • " + escapeHtml(f.military_country) : ""}</span>`
          : `<span class="mil-badge">★ MIL RI</span>`;
        const liveBadge = f.is_live
          ? `<span class="live-mini-badge">● LIVE</span>`
          : `<span class="history-mini-badge">RIWAYAT</span>`;
        const timeRange = `${formatTimeWib(f.first_seen)}–${formatTimeWib(f.last_seen)}`;

        return `
          <div class="flight-row ${isSel ? "selected" : ""} ${itemCls}" data-mil-id="${escapeHtml(f.flight_id)}" role="listitem" tabindex="0">
            <div class="row-top">
              <div class="row-ident">
                <span class="status-dot-sm" style="background:${f.is_foreign_military ? "#ea580c" : "#dc2626"}"></span>
                <span class="row-code">${escapeHtml(f.flight_number)}</span>
                ${f.registration ? `<span class="row-subcode">${escapeHtml(f.registration)}</span>` : ""}
              </div>
              <div class="row-tags">
                ${liveBadge}
                <span class="type-tag">${escapeHtml(f.aircraft_type)}</span>
              </div>
            </div>
            <div class="row-bottom">
              <span class="row-operator">${escapeHtml(f.airline)} ${originBadge}</span>
              <span class="row-metrics">
                <span>${timeRange}</span>
                <span>${formatNumber(f.max_altitude)}ft</span>
              </span>
            </div>
          </div>
        `;
      })
      .join("");
  }

  async function focusHistoricalMilitaryFlight(item) {
    state.selectedFlightId = item.flight_id;
    renderMilitaryTodayList();

    // If flight is currently live on the map, use normal live selection
    if (markers.has(item.flight_id)) {
      selectFlight(item.flight_id, true);
      return;
    }

    // Otherwise load its saved route from SQLite and display it on the map
    clearSelectedTrail();
    try {
      const res = await fetch(`/api/flights/${encodeURIComponent(item.flight_id)}/trail`);
      if (!res.ok) return;
      const trailData = await res.json();
      state.selectedTrail = trailData;
      renderSelectedTrail(trailData, null, item.is_foreign_military);

      const lastPt =
        trailData.points && trailData.points.length
          ? trailData.points[trailData.points.length - 1]
          : item.last_latitude != null && item.last_longitude != null
          ? { latitude: item.last_latitude, longitude: item.last_longitude }
          : null;

      if (lastPt) {
        const markerColor = item.is_foreign_military ? "#f97316" : "#ef4444";
        const endDot = L.circleMarker([lastPt.latitude, lastPt.longitude], {
          radius: 7,
          color: "#ffffff",
          weight: 2,
          fillColor: markerColor,
          fillOpacity: 1,
        }).addTo(selectedTrailLayer);

        const badge = item.is_foreign_military
          ? `<span class="mil-badge foreign">🌐 MILITER ASING${item.military_country ? " • " + escapeHtml(item.military_country) : ""}</span>`
          : `<span class="mil-badge">★ MILITER RI</span>`;

        endDot
          .bindPopup(
            `<div class="popup-card">
               <div class="popup-header">
                 <div>
                   <div class="popup-flight-num">${escapeHtml(item.flight_number)}</div>
                   <div class="popup-airline">${escapeHtml(item.airline)}</div>
                 </div>
                 ${badge}
               </div>
               <div class="popup-trail-bar">
                 <span>〰 Rute Tersimpan: ${formatNumber(trailData.point_count)} titik</span>
                 <span>${formatNumber(trailData.distance_km)} km</span>
               </div>
               <div class="popup-coords">
                 <span>Terlihat: ${formatTimeWib(item.first_seen)}–${formatTimeWib(item.last_seen)} WIB</span>
                 <span>${escapeHtml(item.aircraft_type)}${item.registration ? " • " + escapeHtml(item.registration) : ""}</span>
               </div>
             </div>`,
            {
              maxWidth: 320,
              autoPanPaddingTopLeft: [24, 115],
              autoPanPaddingBottomRight: [24, 64],
            }
          )
          .openPopup();

        map.flyTo([lastPt.latitude, lastPt.longitude], Math.max(map.getZoom(), 7), {
          duration: 0.75,
        });
      }

      if (window.innerWidth <= 900) {
        setSidebarCollapsed(true);
      }
    } catch (_) {}
  }

  function switchSidebarTab(tabName) {
    state.activeTab = tabName;
    el.navTabs.forEach((btn) => {
      const isAct = btn.dataset.tab === tabName;
      btn.classList.toggle("active", isAct);
      btn.setAttribute("aria-selected", String(isAct));
    });
    el.tabViewLive.classList.toggle("hidden", tabName !== "live");
    el.tabViewMilToday.classList.toggle("hidden", tabName !== "military-today");
    if (tabName === "military-today") {
      fetchMilitaryToday();
    }
  }

  el.navTabs.forEach((btn) => {
    btn.addEventListener("click", () => {
      switchSidebarTab(btn.dataset.tab || "live");
    });
  });

  el.milOriginBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      el.milOriginBtns.forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.milTodayOrigin = btn.dataset.milOrigin || "all";
      renderMilitaryTodayList();
    });
  });

  el.btnRefreshMilToday.addEventListener("click", () => {
    fetchMilitaryToday();
  });

  el.milTodayList.addEventListener("click", (e) => {
    const card = e.target.closest("[data-mil-id]");
    if (!card || !state.milTodayData) return;
    const fid = card.getAttribute("data-mil-id");
    const item = (state.milTodayData.flights || []).find((x) => x.flight_id === fid);
    if (item) focusHistoricalMilitaryFlight(item);
  });

  function setCategoryFilter(category) {
    state.categoryFilter = category;
    el.categoryBtns.forEach((b) => {
      b.classList.toggle("active", b.dataset.category === category);
    });
    el.statMilitaryCard.classList.toggle("active", category === "military");
    el.statForeignMilCard.classList.toggle("active", category === "military_foreign");
    applyFiltersAndRender();
  }

  el.categoryBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      setCategoryFilter(btn.dataset.category || "all");
    });
  });

  el.statMilitaryCard.addEventListener("click", () => {
    setCategoryFilter(state.categoryFilter === "military" ? "all" : "military");
  });

  el.statForeignMilCard.addEventListener("click", () => {
    setCategoryFilter(state.categoryFilter === "military_foreign" ? "all" : "military_foreign");
  });

  el.statusBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      el.statusBtns.forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.statusFilter = btn.dataset.status || "all";
      applyFiltersAndRender();
    });
  });

  el.sortSelect.addEventListener("change", (e) => {
    state.sortBy = e.target.value;
    applyFiltersAndRender();
  });

  el.airlineSelect.addEventListener("change", (e) => {
    state.airlineFilter = e.target.value;
    applyFiltersAndRender();
  });

  el.syncMapFilter.addEventListener("change", (e) => {
    state.syncMapFilter = e.target.checked;
    syncMapMarkers();
  });

  el.flightList.addEventListener("click", (e) => {
    const item = e.target.closest(".flight-row");
    if (!item) return;
    const id = item.dataset.id;
    if (id) selectFlight(id, true);
  });

  el.flightList.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const item = e.target.closest(".flight-row");
    if (!item) return;
    e.preventDefault();
    const id = item.dataset.id;
    if (id) selectFlight(id, true);
  });

  el.btnTogglePoll.addEventListener("click", () => {
    state.pollingPaused = !state.pollingPaused;
    el.pollBtnText.textContent = state.pollingPaused ? "Lanjut" : "Jeda";
    el.livePill.classList.toggle("paused", state.pollingPaused);
    el.liveLabel.textContent = state.pollingPaused ? "PAUSED" : "LIVE FEED";
  });

  el.btnRefresh.addEventListener("click", () => {
    fetchFlights(true);
  });

  el.focusBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.focus;
      const preset = FOCUS_PRESETS[key];
      if (!preset) return;
      el.focusBtns.forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      map.flyTo(preset.center, preset.zoom, { duration: 0.9 });
    });
  });

  el.btnTileMode.addEventListener("click", () => {
    if (state.tileMode === "dark") {
      mapEl.classList.remove("dark-tiles");
      state.tileMode = "osm";
      el.btnTileMode.textContent = "Map: OSM";
    } else {
      mapEl.classList.add("dark-tiles");
      state.tileMode = "dark";
      el.btnTileMode.textContent = "Map: Gelap";
    }
  });

  el.btnToggleBbox.addEventListener("click", () => {
    state.showBbox = !state.showBbox;
    el.btnToggleBbox.classList.toggle("active", state.showBbox);
    if (state.showBbox) {
      bboxLayer.addTo(map);
    } else {
      map.removeLayer(bboxLayer);
    }
  });

  function setSidebarCollapsed(collapsed) {
    el.sidebar.classList.toggle("collapsed", collapsed);
    el.btnOpenSidebar.classList.toggle("hidden", !collapsed);
    document.body.classList.toggle("sidebar-is-collapsed", collapsed);
  }

  el.btnOpenSidebar.addEventListener("click", () => {
    setSidebarCollapsed(false);
  });

  el.btnCloseSidebar.addEventListener("click", () => {
    setSidebarCollapsed(true);
  });

  // Start collapsed on narrow viewports so full-bleed map is immediately visible
  if (window.innerWidth <= 900) {
    setSidebarCollapsed(true);
  }

  // Initial Load
  fetchFlights(false);
  loadAirports();
  loadFirBoundaries();
})();
