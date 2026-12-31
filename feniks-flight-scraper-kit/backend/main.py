from __future__ import annotations

import asyncio
import hashlib
import logging
import re
import time
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Deque, Dict, Optional, Set

import httpx
from fastapi import FastAPI, HTTPException, Query, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles

from backend.models import (
    AirportData,
    AirportsResponse,
    DbStats,
    FlightsResponse,
    FlightTrailResponse,
    MilitaryTodayResponse,
)
from backend.scraper import FlightRadarService, INDONESIA_BOUNDS

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s | %(levelname)-7s | %(name)s | %(message)s",
)
logger = logging.getLogger("flight_radar.api")

BASE_DIR = Path(__file__).resolve().parent.parent
FRONTEND_DIR = BASE_DIR / "frontend"
FIR_GEOJSON_PATH = BASE_DIR / "data" / "fir_indonesia.geojson"
LOGOS_DIR = BASE_DIR / "data" / "logos"
LOGOS_DIR.mkdir(parents=True, exist_ok=True)
_logo_missing_cache: Set[str] = set()
_logo_locks: Dict[str, asyncio.Lock] = defaultdict(asyncio.Lock)


def get_frontend_version() -> str:
    """Compute a short live hash from frontend asset files for automatic cache-busting & auto-reload."""
    h = hashlib.sha256()
    for name in ("index.html", "styles.css", "app.js"):
        p = FRONTEND_DIR / name
        if p.exists():
            st = p.stat()
            h.update(f"{name}:{st.st_mtime_ns}:{st.st_size};".encode("utf-8"))
    return h.hexdigest()[:12]

# Core scraper service with 8-second TTL cache and 6-second min upstream interval
flight_service = FlightRadarService(
    bounds=INDONESIA_BOUNDS,
    cache_ttl_seconds=8.0,
    min_upstream_interval=6.0,
)


class SlidingWindowRateLimiter:
    """Simple per-IP sliding window rate limiter to prevent client abuse."""

    def __init__(self, max_requests: int = 30, window_seconds: float = 60.0) -> None:
        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self._hits: Dict[str, Deque[float]] = defaultdict(deque)

    def check(self, client_ip: str) -> tuple[bool, int, int]:
        now = time.monotonic()
        bucket = self._hits[client_ip]
        cutoff = now - self.window_seconds
        while bucket and bucket[0] < cutoff:
            bucket.popleft()

        if len(bucket) >= self.max_requests:
            retry_after = max(1, int(self.window_seconds - (now - bucket[0])) + 1)
            return False, 0, retry_after

        bucket.append(now)
        remaining = max(0, self.max_requests - len(bucket))
        return True, remaining, 0


rate_limiter = SlidingWindowRateLimiter(max_requests=30, window_seconds=60.0)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    # Enrich airline lookup table and continuously record flight tracks to SQLite
    ref_task = asyncio.create_task(flight_service.load_reference_data())
    recorder_task = asyncio.create_task(flight_service.run_background_recorder(interval_seconds=12.0))
    yield
    for task in (ref_task, recorder_task):
        if not task.done():
            task.cancel()
    await flight_service.close()


app = FastAPI(
    title="Feniks Flight Radar API",
    description=(
        "REST API publik pemantauan penerbangan *real-time* wilayah udara Indonesia "
        "(`Lat -11.0..6.5`, `Lon 95.0..141.0`) dengan data rute SQLite, klasifikasi "
        "Militer RI vs Militer Asing, estimasi kapasitas penumpang, dan 685 bandara Indonesia.\n\n"
        "**Akses:** Terbuka untuk umum (tanpa API Key).\n\n"
        "**Rate Limit:** 30 request/menit per IP pada `/api/flights` (cache TTL 8 detik; interval polling disarankan 10–15 detik)."
    ),
    version="1.2.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["GET", "OPTIONS"],
    allow_headers=["*"],
    expose_headers=["X-Cache", "X-RateLimit-Remaining", "X-App-Version"],
)


@app.get("/api/version", tags=["System"], summary="Versi build frontend aktif untuk auto-update")
async def get_app_version():
    return {"version": get_frontend_version()}


@app.get("/api/health", tags=["System"], summary="Cek status server, cache, dan database")
async def health_check():
    return flight_service.get_health_status()


@app.get(
    "/api/db/stats",
    response_model=DbStats,
    tags=["System"],
    summary="Statistik database SQLite rute penerbangan",
)
async def get_db_stats():
    return DbStats(**flight_service.db.get_stats())


@app.get(
    "/api/airline-logo/{iata}",
    tags=["Airports & Assets"],
    summary="Ambil logo maskapai persegi 36x36 PNG (di-cache lokal)",
)
async def get_airline_logo(iata: str):
    code = iata.strip().upper()
    if not re.fullmatch(r"[A-Z0-9]{2}", code):
        raise HTTPException(status_code=400, detail="Kode IATA tidak valid")

    if code in _logo_missing_cache:
        raise HTTPException(status_code=404, detail="Logo tidak ditemukan")

    logo_path = LOGOS_DIR / f"{code}.png"
    if logo_path.exists():
        return FileResponse(
            str(logo_path),
            media_type="image/png",
            headers={"Cache-Control": "public, max-age=604800"},
        )

    async with _logo_locks[code]:
        if logo_path.exists():
            return FileResponse(
                str(logo_path),
                media_type="image/png",
                headers={"Cache-Control": "public, max-age=604800"},
            )
        try:
            url = f"https://pics.avs.io/al_square/36/36/{code}.png"
            async with httpx.AsyncClient(timeout=12.0, follow_redirects=True) as client:
                r = await client.get(url, headers={"User-Agent": "Mozilla/5.0"})
            if r.status_code == 200 and len(r.content) > 200 and "image" in r.headers.get("content-type", ""):
                logo_path.write_bytes(r.content)
                return FileResponse(
                    str(logo_path),
                    media_type="image/png",
                    headers={"Cache-Control": "public, max-age=604800"},
                )
            if r.status_code == 404:
                _logo_missing_cache.add(code)
        except Exception:
            pass

        raise HTTPException(status_code=404, detail="Logo tidak ditemukan")


@app.get(
    "/api/fir",
    tags=["Airports & Assets"],
    summary="GeoJSON batas FIR Indonesia terbaru (WIIF Jakarta & WAAF Ujung Pandang)",
)
async def get_indonesia_fir():
    if not FIR_GEOJSON_PATH.exists():
        raise HTTPException(status_code=404, detail="Data GeoJSON FIR Indonesia tidak ditemukan.")
    return FileResponse(
        str(FIR_GEOJSON_PATH),
        media_type="application/geo+json",
        headers={"Cache-Control": "public, max-age=86400"},
    )


@app.get(
    "/api/airports",
    response_model=AirportsResponse,
    tags=["Airports & Assets"],
    summary="Daftar 685 bandara Indonesia (besar, menengah, perintis/Papua, heliport)",
)
async def get_airports(
    types: Optional[str] = Query(
        default=None,
        description="Comma-separated airport types: large,medium,small,heliport",
    ),
    search: Optional[str] = Query(
        default=None,
        max_length=64,
        description="Search airports by name, IATA, ICAO, municipality, or province",
    ),
):
    type_list = [t.strip().lower() for t in types.split(",") if t.strip()] if types else None
    rows = await asyncio.to_thread(flight_service.db.get_airports, types=type_list, search=search)
    counts: Dict[str, int] = {"large": 0, "medium": 0, "small": 0, "heliport": 0}
    for r in rows:
        t = r["airport_type"]
        counts[t] = counts.get(t, 0) + 1
    return AirportsResponse(
        total=len(rows),
        counts=counts,
        airports=[AirportData(**r) for r in rows],
    )


@app.get(
    "/api/military/today",
    response_model=MilitaryTodayResponse,
    tags=["Military Intelligence"],
    summary="Log pesawat militer yang melintas di Indonesia hari ini (RI vs Asing)",
)
async def get_military_today(
    origin: Optional[str] = Query(
        default=None,
        pattern="^(all|domestic|foreign)$",
        description="Filter today's military aircraft: all, domestic (RI/TNI/Polri), or foreign",
    ),
):
    return await flight_service.get_military_today(origin_filter=origin)


@app.get(
    "/api/flights/{flight_id}/trail",
    response_model=FlightTrailResponse,
    tags=["Routes & History"],
    summary="Rute kronologis & jarak tempuh satu pesawat dari SQLite",
)
async def get_flight_trail(flight_id: str):
    return await flight_service.get_flight_trail(flight_id)


@app.get(
    "/api/trails",
    tags=["Routes & History"],
    summary="Batch rute pesawat terbaru dari SQLite",
)
async def get_recent_trails(
    category: Optional[str] = Query(
        default=None,
        pattern="^(all|military|commercial|small|helicopter)$",
    ),
    ids: Optional[str] = Query(
        default=None,
        description="Optional comma-separated flight IDs to fetch trails for",
    ),
    limit: int = Query(default=200, ge=1, le=500),
):
    flight_ids = [x.strip().lower() for x in ids.split(",") if x.strip()] if ids else None
    trails = await flight_service.get_recent_trails(
        flight_ids=flight_ids,
        category=category,
        limit=limit,
    )
    return {"count": len(trails), "trails": trails}


@app.get(
    "/api/flights",
    response_model=FlightsResponse,
    tags=["Live Flights"],
    summary="Data pesawat live di wilayah udara Indonesia",
)
async def get_flights(
    request: Request,
    response: Response,
    search: Optional[str] = Query(
        default=None,
        max_length=64,
        description="Optional filter by flight number, callsign, airline, origin, destination, or registration",
    ),
    status: Optional[str] = Query(
        default=None,
        pattern="^(all|airborne|ground)$",
        description="Optional filter: all, airborne, or ground",
    ),
    category: Optional[str] = Query(
        default=None,
        pattern="^(all|military|military_domestic|military_foreign|commercial|small|helicopter)$",
        description="Optional category filter: all, military, military_domestic, military_foreign, commercial, small, or helicopter",
    ),
    force: bool = Query(
        default=False,
        description="Request fresh fetch (still guarded by minimum upstream cooldown)",
    ),
):
    client_ip = request.client.host if request.client else "unknown"
    allowed, remaining, retry_after = rate_limiter.check(client_ip)
    if not allowed:
        raise HTTPException(
            status_code=429,
            detail=f"Terlalu banyak permintaan. Coba lagi dalam {retry_after} detik.",
            headers={"Retry-After": str(retry_after)},
        )

    try:
        data, cache_status = await flight_service.get_flights(force_refresh=force)
    except Exception as exc:
        raise HTTPException(
            status_code=503,
            detail=f"Layanan data penerbangan sedang tidak tersedia: {exc}",
        ) from exc

    flights = data.flights

    if status == "airborne":
        flights = [f for f in flights if not f.on_ground]
    elif status == "ground":
        flights = [f for f in flights if f.on_ground]

    if category and category != "all":
        if category == "military":
            flights = [f for f in flights if f.is_military]
        elif category == "military_foreign":
            flights = [f for f in flights if f.is_foreign_military]
        elif category == "military_domestic":
            flights = [f for f in flights if f.is_military and not f.is_foreign_military]
        else:
            flights = [f for f in flights if f.category == category]

    if search:
        q = search.strip().lower()
        if q:
            flights = [
                f
                for f in flights
                if q in f.flight_number.lower()
                or q in f.callsign.lower()
                or q in f.airline.lower()
                or q in f.airline_iata.lower()
                or q in f.airline_icao.lower()
                or q in f.origin.lower()
                or q in f.destination.lower()
                or q in f.origin_name.lower()
                or q in f.destination_name.lower()
                or q in f.aircraft_type.lower()
                or q in f.registration.lower()
            ]

    response.headers["X-Cache"] = cache_status
    response.headers["X-RateLimit-Remaining"] = str(remaining)
    response.headers["X-App-Version"] = get_frontend_version()
    response.headers["Cache-Control"] = "no-cache"

    if flights is not data.flights:
        airborne_count = sum(1 for f in flights if not f.on_ground)
        military_count = sum(1 for f in flights if f.is_military)
        foreign_military_count = sum(1 for f in flights if f.is_foreign_military)
        return data.model_copy(
            update={
                "flights": flights,
                "total": len(flights),
                "airborne_count": airborne_count,
                "ground_count": len(flights) - airborne_count,
                "military_count": military_count,
                "foreign_military_count": foreign_military_count,
            }
        )

    return data


# Serve static frontend files
if FRONTEND_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(FRONTEND_DIR)), name="static")


@app.get("/", include_in_schema=False)
async def serve_index():
    index_file = FRONTEND_DIR / "index.html"
    if not index_file.exists():
        raise HTTPException(status_code=404, detail="Frontend index.html tidak ditemukan.")

    version = get_frontend_version()
    html = index_file.read_text(encoding="utf-8")
    # Inject cache-busting query string & active frontend version automatically
    html = html.replace('href="/static/styles.css"', f'href="/static/styles.css?v={version}"')
    html = html.replace('src="/static/app.js"', f'src="/static/app.js?v={version}"')
    html = html.replace(
        "</head>",
        f'  <script>window.__FENIKS_VERSION__ = "{version}";</script>\n</head>',
    )

    return HTMLResponse(
        content=html,
        headers={
            "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
            "Pragma": "no-cache",
            "X-App-Version": version,
        },
    )
