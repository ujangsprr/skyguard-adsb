from __future__ import annotations

import json
import logging
import math
import sqlite3
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Set, Tuple

from backend.models import FlightData

logger = logging.getLogger("flight_radar.database")

WIB_TZ = timezone(timedelta(hours=7))

DEFAULT_DB_PATH = Path(__file__).resolve().parent.parent / "data" / "flights.db"
DEFAULT_AIRPORTS_JSON = Path(__file__).resolve().parent.parent / "data" / "airports_indonesia.json"


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Compute great-circle distance in kilometers between two WGS84 points."""
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(a)))


class FlightDatabase:
    """SQLite persistence layer for flight metadata and chronological route trails."""

    def __init__(self, db_path: Path = DEFAULT_DB_PATH, retention_hours: int = 24) -> None:
        self.db_path = Path(db_path)
        self.retention_hours = retention_hours
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()

        # In-memory last recorded point per flight_id to avoid redundant stationary writes
        # Maps flight_id -> (lat, lon, altitude, recorded_at)
        self._last_point: Dict[str, Tuple[float, float, int, int]] = {}

        self._conn = sqlite3.connect(
            str(self.db_path),
            check_same_thread=False,
            timeout=15.0,
        )
        self._conn.row_factory = sqlite3.Row
        self._init_schema()

    def _init_schema(self) -> None:
        with self._lock:
            cur = self._conn.cursor()
            cur.execute("PRAGMA journal_mode=WAL;")
            cur.execute("PRAGMA synchronous=NORMAL;")
            cur.execute("PRAGMA temp_store=MEMORY;")

            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS flights (
                    flight_id TEXT PRIMARY KEY,
                    flight_number TEXT NOT NULL,
                    callsign TEXT NOT NULL,
                    airline TEXT NOT NULL,
                    aircraft_type TEXT NOT NULL,
                    registration TEXT NOT NULL,
                    origin TEXT NOT NULL,
                    destination TEXT NOT NULL,
                    is_military INTEGER NOT NULL DEFAULT 0,
                    is_foreign_military INTEGER NOT NULL DEFAULT 0,
                    military_country TEXT NOT NULL DEFAULT '',
                    category TEXT NOT NULL DEFAULT 'commercial',
                    first_seen INTEGER NOT NULL,
                    last_seen INTEGER NOT NULL,
                    max_altitude INTEGER NOT NULL DEFAULT 0,
                    max_speed INTEGER NOT NULL DEFAULT 0,
                    backfilled_at INTEGER
                );
                """
            )

            # Safe schema migration for existing SQLite databases
            existing_cols = {
                row["name"] for row in cur.execute("PRAGMA table_info(flights);").fetchall()
            }
            if "is_foreign_military" not in existing_cols:
                cur.execute(
                    "ALTER TABLE flights ADD COLUMN is_foreign_military INTEGER NOT NULL DEFAULT 0;"
                )
            if "military_country" not in existing_cols:
                cur.execute(
                    "ALTER TABLE flights ADD COLUMN military_country TEXT NOT NULL DEFAULT '';"
                )

            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS flight_positions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    flight_id TEXT NOT NULL,
                    latitude REAL NOT NULL,
                    longitude REAL NOT NULL,
                    altitude INTEGER NOT NULL,
                    speed INTEGER NOT NULL,
                    heading INTEGER NOT NULL,
                    on_ground INTEGER NOT NULL DEFAULT 0,
                    recorded_at INTEGER NOT NULL,
                    source TEXT NOT NULL DEFAULT 'live',
                    UNIQUE(flight_id, recorded_at)
                );
                """
            )

            cur.execute(
                """
                CREATE INDEX IF NOT EXISTS idx_positions_flight_time
                ON flight_positions(flight_id, recorded_at);
                """
            )
            cur.execute(
                """
                CREATE INDEX IF NOT EXISTS idx_positions_recorded_at
                ON flight_positions(recorded_at);
                """
            )
            cur.execute(
                """
                CREATE INDEX IF NOT EXISTS idx_flights_last_seen
                ON flights(last_seen);
                """
            )

            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS airports (
                    ident TEXT PRIMARY KEY,
                    iata TEXT NOT NULL DEFAULT '',
                    icao TEXT NOT NULL DEFAULT '',
                    name TEXT NOT NULL,
                    airport_type TEXT NOT NULL,
                    municipality TEXT NOT NULL DEFAULT '',
                    region TEXT NOT NULL DEFAULT '',
                    latitude REAL NOT NULL,
                    longitude REAL NOT NULL,
                    elevation_ft INTEGER NOT NULL DEFAULT 0
                );
                """
            )
            cur.execute(
                """
                CREATE INDEX IF NOT EXISTS idx_airports_type
                ON airports(airport_type);
                """
            )
            self._conn.commit()
        self._seed_airports_if_needed()
        logger.info("SQLite flight database initialized at %s", self.db_path)

    def _seed_airports_if_needed(self) -> None:
        if not DEFAULT_AIRPORTS_JSON.exists():
            return
        with self._lock:
            existing = self._conn.execute("SELECT COUNT(*) FROM airports;").fetchone()[0]
            if existing > 0:
                return
            try:
                airports = json.loads(DEFAULT_AIRPORTS_JSON.read_text(encoding="utf-8"))
                rows = [
                    (
                        a["ident"],
                        a.get("iata", ""),
                        a.get("icao", ""),
                        a["name"],
                        a["airport_type"],
                        a.get("municipality", ""),
                        a.get("region", ""),
                        float(a["latitude"]),
                        float(a["longitude"]),
                        int(a.get("elevation_ft", 0) or 0),
                    )
                    for a in airports
                ]
                self._conn.executemany(
                    """
                    INSERT OR REPLACE INTO airports (
                        ident, iata, icao, name, airport_type,
                        municipality, region, latitude, longitude, elevation_ft
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
                    """,
                    rows,
                )
                self._conn.commit()
                logger.info("Seeded %d Indonesian airports into SQLite", len(rows))
            except Exception as exc:
                logger.warning("Failed to seed Indonesian airports into SQLite: %s", exc)

    def get_airports(
        self,
        types: Optional[List[str]] = None,
        search: Optional[str] = None,
    ) -> List[dict]:
        query = "SELECT * FROM airports WHERE 1=1"
        params: list = []

        if types:
            clean_types = [t.strip().lower() for t in types if t.strip()]
            if clean_types:
                placeholders = ",".join("?" for _ in clean_types)
                query += f" AND airport_type IN ({placeholders})"
                params.extend(clean_types)

        if search and search.strip():
            like = f"%{search.strip().lower()}%"
            query += (
                " AND (LOWER(name) LIKE ? OR LOWER(iata) LIKE ? OR LOWER(icao) LIKE ? "
                "OR LOWER(ident) LIKE ? OR LOWER(municipality) LIKE ? OR LOWER(region) LIKE ?)"
            )
            params.extend([like] * 6)

        query += (
            " ORDER BY CASE airport_type "
            "WHEN 'large' THEN 0 WHEN 'medium' THEN 1 WHEN 'small' THEN 2 ELSE 3 END, name ASC;"
        )

        with self._lock:
            rows = self._conn.execute(query, params).fetchall()
        return [dict(r) for r in rows]

    def get_airport_iata_map(self) -> Dict[str, str]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT iata, name, municipality FROM airports WHERE iata != '';"
            ).fetchall()
        result: Dict[str, str] = {}
        for r in rows:
            code = str(r["iata"]).strip().upper()
            muni = str(r["municipality"] or "").strip()
            name = str(r["name"] or "").strip()
            if code:
                result[code] = f"{muni} ({name})" if muni and muni.lower() not in name.lower() else name
        return result

    def close(self) -> None:
        with self._lock:
            try:
                self._conn.close()
            except Exception:
                pass

    def save_flights_batch(self, flights: Iterable[FlightData]) -> int:
        """Persist active flights and deduplicated GPS track points in a single transaction."""
        now_ts = int(time.time())
        flight_rows = []
        position_rows = []

        for f in flights:
            ts = f.timestamp if f.timestamp and f.timestamp > 1_000_000_000 else now_ts
            flight_rows.append(
                (
                    f.id,
                    f.flight_number,
                    f.callsign,
                    f.airline,
                    f.aircraft_type,
                    f.registration,
                    f.origin,
                    f.destination,
                    1 if f.is_military else 0,
                    1 if f.is_foreign_military else 0,
                    f.military_country or "",
                    f.category,
                    ts,
                    ts,
                    f.altitude,
                    f.speed,
                )
            )

            prev = self._last_point.get(f.id)
            should_insert = False
            if prev is None:
                should_insert = True
            else:
                p_lat, p_lon, p_alt, p_ts = prev
                if ts > p_ts and (
                    abs(f.latitude - p_lat) >= 0.00025
                    or abs(f.longitude - p_lon) >= 0.00025
                    or abs(f.altitude - p_alt) >= 100
                    or (ts - p_ts) >= 60
                ):
                    should_insert = True

            if should_insert:
                position_rows.append(
                    (
                        f.id,
                        f.latitude,
                        f.longitude,
                        f.altitude,
                        f.speed,
                        f.heading,
                        1 if f.on_ground else 0,
                        ts,
                        "live",
                    )
                )
                self._last_point[f.id] = (f.latitude, f.longitude, f.altitude, ts)

        if not flight_rows:
            return 0

        with self._lock:
            cur = self._conn.cursor()
            cur.executemany(
                """
                INSERT INTO flights (
                    flight_id, flight_number, callsign, airline, aircraft_type,
                    registration, origin, destination, is_military, is_foreign_military,
                    military_country, category, first_seen, last_seen, max_altitude, max_speed
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(flight_id) DO UPDATE SET
                    flight_number = CASE WHEN excluded.flight_number != 'N/A' THEN excluded.flight_number ELSE flights.flight_number END,
                    callsign = CASE WHEN excluded.callsign != 'N/A' THEN excluded.callsign ELSE flights.callsign END,
                    airline = excluded.airline,
                    aircraft_type = CASE WHEN excluded.aircraft_type != 'N/A' THEN excluded.aircraft_type ELSE flights.aircraft_type END,
                    registration = CASE WHEN excluded.registration != '' THEN excluded.registration ELSE flights.registration END,
                    origin = CASE WHEN excluded.origin != 'N/A' THEN excluded.origin ELSE flights.origin END,
                    destination = CASE WHEN excluded.destination != 'N/A' THEN excluded.destination ELSE flights.destination END,
                    is_military = MAX(flights.is_military, excluded.is_military),
                    is_foreign_military = CASE WHEN excluded.is_military = 1 THEN excluded.is_foreign_military ELSE flights.is_foreign_military END,
                    military_country = CASE WHEN excluded.military_country != '' THEN excluded.military_country ELSE flights.military_country END,
                    category = CASE WHEN excluded.is_military = 1 THEN 'military' ELSE excluded.category END,
                    first_seen = MIN(flights.first_seen, excluded.first_seen),
                    last_seen = MAX(flights.last_seen, excluded.last_seen),
                    max_altitude = MAX(flights.max_altitude, excluded.max_altitude),
                    max_speed = MAX(flights.max_speed, excluded.max_speed);
                """,
                flight_rows,
            )

            if position_rows:
                cur.executemany(
                    """
                    INSERT OR IGNORE INTO flight_positions (
                        flight_id, latitude, longitude, altitude, speed,
                        heading, on_ground, recorded_at, source
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);
                    """,
                    position_rows,
                )
            self._conn.commit()

        return len(position_rows)

    def save_trail_points(self, flight_id: str, points: List[dict], mark_backfilled: bool = True) -> int:
        """Insert backfilled historical trail points for a flight into SQLite."""
        now_ts = int(time.time())
        rows = []
        for pt in points:
            ts = int(pt.get("timestamp") or 0)
            if ts <= 0:
                continue
            rows.append(
                (
                    flight_id,
                    round(float(pt["latitude"]), 5),
                    round(float(pt["longitude"]), 5),
                    int(pt.get("altitude") or 0),
                    int(pt.get("speed") or 0),
                    int(pt.get("heading") or 0) % 360,
                    1 if pt.get("on_ground") else 0,
                    ts,
                    "backfill",
                )
            )

        with self._lock:
            cur = self._conn.cursor()
            inserted = 0
            if rows:
                before = self._conn.total_changes
                cur.executemany(
                    """
                    INSERT OR IGNORE INTO flight_positions (
                        flight_id, latitude, longitude, altitude, speed,
                        heading, on_ground, recorded_at, source
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);
                    """,
                    rows,
                )
                inserted = self._conn.total_changes - before

            if mark_backfilled:
                cur.execute(
                    "UPDATE flights SET backfilled_at = ? WHERE flight_id = ?;",
                    (now_ts, flight_id),
                )
            self._conn.commit()

        return inserted

    def is_backfilled(self, flight_id: str) -> bool:
        with self._lock:
            row = self._conn.execute(
                "SELECT backfilled_at FROM flights WHERE flight_id = ?;",
                (flight_id,),
            ).fetchone()
            return bool(row and row["backfilled_at"])

    def get_flight_trail(self, flight_id: str) -> Tuple[Optional[dict], List[dict], float]:
        """Return (flight_meta, ordered_points, total_distance_km) from SQLite."""
        with self._lock:
            meta_row = self._conn.execute(
                "SELECT * FROM flights WHERE flight_id = ?;",
                (flight_id,),
            ).fetchone()
            pos_rows = self._conn.execute(
                """
                SELECT latitude, longitude, altitude, speed, heading, on_ground, recorded_at, source
                FROM flight_positions
                WHERE flight_id = ?
                ORDER BY recorded_at ASC;
                """,
                (flight_id,),
            ).fetchall()

        meta = dict(meta_row) if meta_row else None
        points: List[dict] = []
        total_km = 0.0
        prev_lat: Optional[float] = None
        prev_lon: Optional[float] = None

        for r in pos_rows:
            lat = float(r["latitude"])
            lon = float(r["longitude"])
            if prev_lat is not None and prev_lon is not None:
                # Ignore impossible antimeridian jump artifacts
                seg = haversine_km(prev_lat, prev_lon, lat, lon)
                if seg < 2500:
                    total_km += seg
            prev_lat, prev_lon = lat, lon

            points.append(
                {
                    "latitude": lat,
                    "longitude": lon,
                    "altitude": int(r["altitude"]),
                    "speed": int(r["speed"]),
                    "heading": int(r["heading"]),
                    "on_ground": bool(r["on_ground"]),
                    "timestamp": int(r["recorded_at"]),
                    "source": str(r["source"]),
                }
            )

        return meta, points, round(total_km, 1)

    def get_recent_trails(
        self,
        flight_ids: Optional[List[str]] = None,
        category: Optional[str] = None,
        min_points: int = 2,
        max_age_seconds: int = 3600,
        limit_flights: int = 200,
        max_points_per_flight: int = 80,
    ) -> Dict[str, dict]:
        """Return compact recorded routes for active flights to render map-wide trails."""
        cutoff = int(time.time()) - max_age_seconds

        with self._lock:
            if flight_ids:
                placeholders = ",".join("?" for _ in flight_ids[:limit_flights])
                meta_rows = self._conn.execute(
                    f"""
                    SELECT flight_id, flight_number, is_military, category
                    FROM flights
                    WHERE flight_id IN ({placeholders})
                    ORDER BY last_seen DESC;
                    """,
                    flight_ids[:limit_flights],
                ).fetchall()
            else:
                where_extra = ""
                params: list = [cutoff]
                if category and category != "all":
                    if category == "military":
                        where_extra = " AND is_military = 1"
                    else:
                        where_extra = " AND category = ?"
                        params.append(category)
                params.append(limit_flights)
                meta_rows = self._conn.execute(
                    f"""
                    SELECT flight_id, flight_number, is_military, category
                    FROM flights
                    WHERE last_seen >= ? {where_extra}
                    ORDER BY is_military DESC, last_seen DESC
                    LIMIT ?;
                    """,
                    params,
                ).fetchall()

            if not meta_rows:
                return {}

            selected_ids = [r["flight_id"] for r in meta_rows]
            meta_map = {r["flight_id"]: dict(r) for r in meta_rows}
            placeholders = ",".join("?" for _ in selected_ids)

            pos_rows = self._conn.execute(
                f"""
                SELECT flight_id, latitude, longitude, altitude, recorded_at
                FROM flight_positions
                WHERE flight_id IN ({placeholders}) AND recorded_at >= ?
                ORDER BY flight_id, recorded_at ASC;
                """,
                [*selected_ids, cutoff],
            ).fetchall()

        grouped: Dict[str, List[List[float]]] = {}
        for r in pos_rows:
            fid = r["flight_id"]
            grouped.setdefault(fid, []).append(
                [round(float(r["latitude"]), 4), round(float(r["longitude"]), 4), int(r["altitude"])]
            )

        output: Dict[str, dict] = {}
        for fid, pts in grouped.items():
            if len(pts) < min_points:
                continue
            # Downsample evenly if very long while preserving first and last point
            if len(pts) > max_points_per_flight:
                step = (len(pts) - 1) / (max_points_per_flight - 1)
                pts = [pts[int(round(i * step))] for i in range(max_points_per_flight)]
            meta = meta_map[fid]
            output[fid] = {
                "flight_number": meta["flight_number"],
                "is_military": bool(meta["is_military"]),
                "category": meta["category"],
                "points": pts,  # [lat, lon, alt]
            }

        return output

    def cleanup_old_records(self) -> int:
        """Delete route positions and inactive flights older than retention_hours."""
        cutoff = int(time.time()) - (self.retention_hours * 3600)
        with self._lock:
            cur = self._conn.cursor()
            cur.execute("DELETE FROM flight_positions WHERE recorded_at < ?;", (cutoff,))
            deleted_pos = cur.rowcount
            cur.execute("DELETE FROM flights WHERE last_seen < ?;", (cutoff,))
            self._conn.commit()
            # Prune in-memory dedup cache
            stale_keys = [k for k, v in self._last_point.items() if v[3] < cutoff]
            for k in stale_keys:
                self._last_point.pop(k, None)
        if deleted_pos > 0:
            logger.info("Cleaned up %d old flight_positions rows (>%dh)", deleted_pos, self.retention_hours)
        return deleted_pos

    def get_military_flights_today(
        self,
        live_ids: Optional[Set[str]] = None,
        origin_filter: Optional[str] = None,
    ) -> Tuple[str, List[dict]]:
        """Return all military aircraft observed over Indonesia today (WIB UTC+7)."""
        now_wib = datetime.now(WIB_TZ)
        start_of_day = now_wib.replace(hour=0, minute=0, second=0, microsecond=0)
        start_ts = int(start_of_day.timestamp())
        date_str = now_wib.strftime("%Y-%m-%d")

        where_extra = ""
        if origin_filter == "foreign":
            where_extra = " AND f.is_foreign_military = 1"
        elif origin_filter == "domestic":
            where_extra = " AND f.is_foreign_military = 0"

        with self._lock:
            rows = self._conn.execute(
                f"""
                SELECT
                    f.flight_id,
                    f.flight_number,
                    f.callsign,
                    f.airline,
                    f.aircraft_type,
                    f.registration,
                    f.origin,
                    f.destination,
                    f.is_military,
                    f.is_foreign_military,
                    f.military_country,
                    f.first_seen,
                    f.last_seen,
                    f.max_altitude,
                    f.max_speed,
                    (SELECT COUNT(*) FROM flight_positions p WHERE p.flight_id = f.flight_id) AS point_count,
                    (SELECT p.latitude FROM flight_positions p WHERE p.flight_id = f.flight_id ORDER BY p.recorded_at DESC LIMIT 1) AS last_latitude,
                    (SELECT p.longitude FROM flight_positions p WHERE p.flight_id = f.flight_id ORDER BY p.recorded_at DESC LIMIT 1) AS last_longitude
                FROM flights f
                WHERE f.is_military = 1 AND f.last_seen >= ? {where_extra}
                ORDER BY f.last_seen DESC;
                """,
                (start_ts,),
            ).fetchall()

        live_set = live_ids or set()
        items: List[dict] = []
        for r in rows:
            item = dict(r)
            item["is_military"] = bool(item["is_military"])
            item["is_foreign_military"] = bool(item["is_foreign_military"])
            item["is_live"] = item["flight_id"] in live_set
            items.append(item)

        # Put currently LIVE military flights first, then most recently seen
        items.sort(key=lambda x: (not x["is_live"], -x["last_seen"]))
        return date_str, items

    def update_military_classifications(self, updates: List[Tuple[int, str, str]]) -> None:
        """Backfill (is_foreign_military, military_country, flight_id) for existing DB rows."""
        if not updates:
            return
        with self._lock:
            self._conn.executemany(
                "UPDATE flights SET is_foreign_military = ?, military_country = ? WHERE flight_id = ?;",
                updates,
            )
            self._conn.commit()

    def get_stats(self) -> dict:
        with self._lock:
            flights_count = self._conn.execute("SELECT COUNT(*) FROM flights;").fetchone()[0]
            positions_count = self._conn.execute("SELECT COUNT(*) FROM flight_positions;").fetchone()[0]
            military_stored = self._conn.execute(
                "SELECT COUNT(*) FROM flights WHERE is_military = 1;"
            ).fetchone()[0]

        size_bytes = self.db_path.stat().st_size if self.db_path.exists() else 0
        return {
            "db_path": str(self.db_path),
            "total_flights_stored": int(flights_count),
            "total_positions_stored": int(positions_count),
            "military_flights_stored": int(military_stored),
            "db_size_kb": round(size_bytes / 1024.0, 1),
            "retention_hours": self.retention_hours,
        }
