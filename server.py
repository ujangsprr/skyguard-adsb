#!/usr/bin/env python3
"""
SkyGuard Sentinel - Military & Commercial Flight Tracker Backend
Features:
- OpenSky Network OAuth2 Authentication & Token Cache
- Tar1090 Military Aircraft Database (23,100+ military airframes)
- Commercial Flight Detection (ICAO airline prefix database)
- FIR Indonesia Airspace Boundary Checker (Jakarta WIIF & Ujung Pandang WAAF)
- Flight Route Engine: Origin (Asal) & Destination (Tujuan) airport resolution
- REST API & Tactical Web App Server
"""

import os
import sys
import re
import gzip
import json
import time
import datetime
import math
import ssl
import urllib.request
import urllib.parse
from http.server import HTTPServer, SimpleHTTPRequestHandler
from socketserver import ThreadingMixIn
import threading
from database import DatabaseManager

# Disable SSL verification globally
ssl._create_default_https_context = ssl._create_unverified_context
_SSL_CTX = ssl._create_unverified_context()

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
CREDENTIALS_FILE = os.path.join(BASE_DIR, "credentials.json")
MILITARY_DB_FILE = os.path.join(BASE_DIR, "data", "military_db.json.gz")
AIRCRAFT_DB_FILE = os.path.join(BASE_DIR, "data", "aircraft_db.json.gz")
AIRPORTS_DB_FILE = os.path.join(BASE_DIR, "data", "airports.json.gz")
SQLITE_DB_FILE = os.path.join(BASE_DIR, "data", "skyguard.db")
FIR_GEOJSON_FILE = os.path.join(BASE_DIR, "fir_indonesia.geojson")
STATIC_DIR = os.path.join(BASE_DIR, "static")

PORT = 8080

# Indonesia FIR Tight Bounding Box (FIR Jakarta WIIF + FIR Ujung Pandang WAAF)
# Only aircraft strictly inside FIR Indonesia boundaries are fetched, processed, stored, or alerted.
INDONESIA_BOX_SOUTH = -12.05
INDONESIA_BOX_NORTH = 6.05
INDONESIA_BOX_WEST = 91.95
INDONESIA_BOX_EAST = 141.05

def is_inside_indonesia_box(lat, lon):
    """Return True if (lat, lon) lies inside the Indonesia Outer Radar Box."""
    if lat is None or lon is None:
        return False
    try:
        lat_f = float(lat)
        lon_f = float(lon)
    except (ValueError, TypeError):
        return False
    return (
        INDONESIA_BOX_SOUTH <= lat_f <= INDONESIA_BOX_NORTH
        and INDONESIA_BOX_WEST <= lon_f <= INDONESIA_BOX_EAST
    )
# OpenSky Daily Quota & Rate Limit Budgeting Engine
# Quota Limit: 4,000 credits/day (OAuth2 Registered API Client)
# Daily Reset Time: 00:00:00 UTC = 07:00:00 WIB (Pagi)
# Cycle: 24 Hours from 07:00 WIB to 07:00 WIB next day
DAILY_QUOTA_LIMIT = 4000
SAFETY_BUFFER = 385  # Reserved headroom for route lookups, manual scans & network retries

WIB_TZ = datetime.timezone(datetime.timedelta(hours=7))

# Operational Windows (Aligned with 07:00 WIB / 00:00 UTC Daily Reset):
# Peak (Siang): 07:00 - 18:00 WIB (11 Jam = 39,600 detik)
#   Interval: 15 detik -> 39,600 / 15 = 2,640 request
# Standby (Malam): 18:00 - 07:00 WIB (13 Jam = 46,800 detik)
#   Interval: 48 detik -> 46,800 / 48 = 975 request
# Total Poller Requests = 2,640 + 975 = 3,615 request/hari
# Sisa Kuota Cadangan = 4,000 - 3,615 = 385 credits (Aman 100% dari HTTP 429!)
PEAK_START_MINUTE = 7 * 60        # 07:00 WIB (Reset Quota)
PEAK_END_MINUTE = 18 * 60         # 18:00 WIB
PEAK_INTERVAL_SECONDS = 15        # 15 detik di jam operasional sibuk
OFFPEAK_INTERVAL_SECONDS = 48     # 48 detik di malam hari
CACHE_TTL_SECONDS = PEAK_INTERVAL_SECONDS

def get_current_poll_schedule(remaining_credits=None):
    """
    Calculate active poll interval, schedule mode, and exact UTC/WIB reset countdown.
    Cycle: Resets daily at 00:00:00 UTC = 07:00:00 WIB.
    """
    now_utc = datetime.datetime.now(datetime.timezone.utc)
    now_wib = now_utc.astimezone(WIB_TZ)

    # Next reset occurs at the upcoming 00:00:00 UTC (07:00:00 WIB)
    today_midnight_utc = now_utc.replace(hour=0, minute=0, second=0, microsecond=0)
    next_reset_utc = today_midnight_utc + datetime.timedelta(days=1)
    next_reset_wib = next_reset_utc.astimezone(WIB_TZ)
    secs_until_reset = max(0, int((next_reset_utc - now_utc).total_seconds()))

    h_rem = secs_until_reset // 3600
    m_rem = (secs_until_reset % 3600) // 60
    s_rem = secs_until_reset % 60
    reset_countdown_str = f"{h_rem:02d}j {m_rem:02d}m {s_rem:02d}s"

    cur_minute_wib = now_wib.hour * 60 + now_wib.minute
    is_peak = (PEAK_START_MINUTE <= cur_minute_wib < PEAK_END_MINUTE)

    # Base interval based on time of day
    if is_peak:
        interval = PEAK_INTERVAL_SECONDS
        mode = "PEAK_WIB"
    else:
        interval = OFFPEAK_INTERVAL_SECONDS
        mode = "STANDBY_WIB"

    # Dynamic Adaptive Pacing: Protect quota if remaining credits drop faster
    if remaining_credits is not None:
        if remaining_credits <= 80:
            interval = 180  # Emergency mode: 3 menit
            mode = "EMERGENCY_PRESERVE"
        elif remaining_credits <= 250:
            interval = 90   # High alert: 1.5 menit
            mode = "QUOTA_SAVING"
        elif remaining_credits <= 600 and is_peak:
            interval = 30   # Conservative peak: 30 detik
            mode = "PEAK_CONSERVATIVE"

    timing_info = {
        "interval_s": interval,
        "schedule_mode": mode,
        "wib_time": now_wib.strftime("%H:%M:%S WIB"),
        "utc_time": now_utc.strftime("%H:%M:%S UTC"),
        "reset_utc": "00:00:00 UTC",
        "reset_wib": "07:00:00 WIB",
        "next_reset_utc": next_reset_utc.strftime("%Y-%m-%d 00:00:00 UTC"),
        "next_reset_wib": next_reset_wib.strftime("%Y-%m-%d 07:00:00 WIB"),
        "seconds_until_reset": secs_until_reset,
        "time_until_reset_str": reset_countdown_str,
        "is_peak": is_peak
    }
    return interval, mode, timing_info

TACTICAL_CALLSIGNS = (
    "RCH", "REACH", "RRR", "FAF", "GAF", "BAF", "IAM", "ASY", "CFC", 
    "ROFAF", "PLF", "THK", "NAVY", "ARMY", "USAF", "JAKE", "TOPCAT", 
    "DOOM", "VIPER", "COBRA", "BONE", "HAWK", "KNIFE", "TEAL", "IDAF", 
    "FORTE", "HOMER", "SNOOP", "SENTRY", "COWBOY", "EVAC", "AIRFORCE", 
    "SWIFT", "SPAR", "TITAN", "TALON", "VALKYRIE", "RAVEN", "GHOST", 
    "REAPER", "PREDTR", "SHADOW", "DRAGON", "RHINO", "SNIPER", "STRIKE"
)

# Major commercial airline ICAO callsign prefixes (3-letter)
# Used for commercial flight identification
AIRLINE_CALLSIGN_PREFIXES = {
    # Indonesian Airlines
    "GIA": "Garuda Indonesia", "BTK": "Batik Air", "LNI": "Lion Air",
    "SJY": "Sriwijaya Air", "AWQ": "Wings Air", "CTV": "Citilink",
    "IDX": "Indonesia AirAsia", "TGX": "TransNusa",
    # Asian Major Airlines
    "SIA": "Singapore Airlines", "MAS": "Malaysia Airlines", "MXD": "Malindo Air",
    "THA": "Thai Airways", "TVJ": "Thai VietJet", "AIQ": "AirAsia",
    "PAL": "Philippine Airlines", "CPA": "Cathay Pacific", "KAL": "Korean Air",
    "AAR": "Asiana Airlines", "JAL": "Japan Airlines", "ANA": "All Nippon Airways",
    "CSN": "China Southern", "CCA": "Air China", "CES": "China Eastern",
    "VNA": "Vietnam Airlines", "VJC": "VietJet Air", "BAV": "Bamboo Airways",
    "HVN": "Vietnam Airlines",
    # Middle East
    "UAE": "Emirates", "QTR": "Qatar Airways", "ETD": "Etihad Airways",
    "SVA": "Saudi Arabian Airlines", "GFA": "Gulf Air", "FLY": "Flydubai",
    "ABY": "Air Arabia", "KAC": "Kuwait Airways", "OMA": "Oman Air",
    # European
    "BAW": "British Airways", "DLH": "Lufthansa", "AFR": "Air France",
    "KLM": "KLM Royal Dutch", "IBE": "Iberia", "AZA": "ITA Airways",
    "SWR": "SWISS", "AUA": "Austrian Airlines", "SAS": "Scandinavian Airlines",
    "FIN": "Finnair", "LOT": "LOT Polish", "CSA": "Czech Airlines",
    "THY": "Turkish Airlines", "VKO": "Vnukovo Airlines", "AFL": "Aeroflot",
    # North America
    "AAL": "American Airlines", "UAL": "United Airlines", "DAL": "Delta Air Lines",
    "SWA": "Southwest Airlines", "SKW": "SkyWest Airlines", "FFT": "Frontier Airlines",
    "JBU": "JetBlue", "ASA": "Alaska Airlines", "ACA": "Air Canada",
    "WJA": "WestJet",
    # Cargo Airlines
    "FDX": "FedEx", "UPS": "UPS Airlines", "CLX": "Cargolux",
    "GTI": "Atlas Air", "CAO": "Air China Cargo", "CKK": "China Cargo Airlines",
    "MPH": "Martinair", "TPA": "Tampa Cargo", "EIN": "Aer Lingus",
    "MSR": "EgyptAir", "ETH": "Ethiopian Airlines", "KQA": "Kenya Airways",
    # Low Cost
    "RYR": "Ryanair", "EZY": "easyJet", "VLG": "Vueling", "NOZ": "Norwegian",
    "WZZ": "Wizz Air", "TOM": "TUI Airways",
    # Pacific / Oceania
    "QFA": "Qantas", "ANZ": "Air New Zealand", "FJI": "Fiji Airways",
}

# Known cargo airline ICAO callsign prefixes
CARGO_CALLSIGNS = {
    "FDX", "UPS", "CLX", "GTI", "CAO", "CKK", "MPH", "TPA", "ABX", "MAS",
    "PAC", "SOO", "KGA", "SHQ", "VRD"
}

def classify_commercial_flight(icao, callsign, country):
    """Classify a non-military flight into commercial categories.
    Returns (is_commercial, flight_type, operator)
    flight_type: 'airline', 'cargo_commercial', 'charter', 'general_aviation'
    """
    if not callsign:
        return False, "general_aviation", None

    cs = callsign.upper().strip()
    prefix3 = cs[:3] if len(cs) >= 3 else ""
    
    # Check if it's a known cargo airline
    if prefix3 in CARGO_CALLSIGNS:
        return True, "cargo_commercial", f"{prefix3} Cargo"
    
    # Check if it's a known passenger airline
    if prefix3 in AIRLINE_CALLSIGN_PREFIXES:
        return True, "airline", AIRLINE_CALLSIGN_PREFIXES[prefix3]
    
    # Callsign looks like airline format: 3 letters + digits (e.g. ABC123)
    import re
    if re.match(r'^[A-Z]{2,3}\d{1,4}[A-Z]{0,2}$', cs) and len(cs) <= 8:
        return True, "airline", f"{prefix3} Operator"

    # Possibly general aviation (short callsign, registration-style)
    return False, "general_aviation", None

def detect_flight_anomalies(squawk, vert_rate_fpm, speed_kts, alt_ft, on_ground, spi, callsign, is_military, country, in_fir_indo):
    """
    Comprehensive flight detection & anomaly evaluator.
    Evaluates:
      1. Transponder Emergency Squawks (7700, 7600, 7500, 7777)
      2. ATC Special Position Identification (SPI Ident)
      3. Airspace Security (Foreign military aircraft within Indonesian FIR)
      4. Kinematic: Emergency Rapid Descent (<= -3500 fpm)
      5. Kinematic: High Climb Rate / Tactical Scramble (>= +3800 fpm)
      6. Kinematic: High Speed / Supersonic / Overspeed (>= 550 kts)
      7. Tactical: Low-Altitude High-Speed Penetration (<5000 ft @ >320 kts)
      8. Reconnaissance: Stratospheric Flight Level (>= 50,000 ft)
      9. Identity: Ghost Transponder / Anonymous Flight (No callsign airborne)
    Returns: (detections_list, max_severity, is_emergency, primary_label)
    """
    detections = []
    
    # 1. Transponder Squawk Emergency Codes
    if squawk == "7700":
        detections.append({
            "type": "squawk_7700",
            "severity": "critical",
            "label": "EMERGENCY 7700",
            "desc": "General emergency / distress declared via transponder"
        })
    elif squawk == "7600":
        detections.append({
            "type": "squawk_7600",
            "severity": "critical",
            "label": "LOST COMMS 7600",
            "desc": "Radio failure / lost two-way ATC communications"
        })
    elif squawk == "7500":
        detections.append({
            "type": "squawk_7500",
            "severity": "critical",
            "label": "HIJACK 7500",
            "desc": "Unlawful interference / aircraft hijacking reported"
        })
    elif squawk == "7777":
        detections.append({
            "type": "squawk_7777",
            "severity": "warning",
            "label": "MIL INTERCEPT 7777",
            "desc": "Military interception / Air defense radar mission"
        })

    # 2. ATC SPI (Special Position Identification) Pulse
    if spi:
        detections.append({
            "type": "spi_ident",
            "severity": "info",
            "label": "SQUAWK IDENT",
            "desc": "Pilot pulsed transponder IDENT on ATC controller request"
        })

    # 3. Airspace Security: Foreign Military inside Indonesian FIR
    if is_military and in_fir_indo and country and country != "Indonesia":
        detections.append({
            "type": "foreign_mil_fir",
            "severity": "critical",
            "label": "FOREIGN MIL IN FIR",
            "desc": f"Foreign military aircraft ({country}) operating within Indonesian FIR"
        })

    # 4. Kinematic: Emergency / Rapid Descent
    if not on_ground and vert_rate_fpm is not None and (alt_ft or 0) > 4000:
        if vert_rate_fpm <= -4500:
            detections.append({
                "type": "rapid_descent",
                "severity": "critical",
                "label": "RAPID DESCENT",
                "desc": f"Extreme sink rate ({vert_rate_fpm:+,} fpm) - Possible depressurization / emergency dive"
            })
        elif vert_rate_fpm <= -3200:
            detections.append({
                "type": "steep_descent",
                "severity": "warning",
                "label": "STEEP DESCENT",
                "desc": f"Steep sink rate ({vert_rate_fpm:+,} fpm)"
            })

    # 5. Kinematic: High Climb Rate / Tactical Scramble
    if not on_ground and vert_rate_fpm is not None:
        if vert_rate_fpm >= 3800:
            detections.append({
                "type": "rapid_climb",
                "severity": "info" if is_military else "warning",
                "label": "HIGH CLIMB RATE",
                "desc": f"Rapid vertical climb ({vert_rate_fpm:+,} fpm)"
            })

    # 6. Kinematic: High Speed / Supersonic / Overspeed
    if speed_kts is not None and not on_ground:
        if speed_kts >= 550:
            detections.append({
                "type": "supersonic",
                "severity": "warning",
                "label": "HIGH SPEED / MACH",
                "desc": f"High ground speed ({speed_kts} kts)"
            })

    # 7. Low-Altitude High-Speed Penetration Profile (Military Tactical Profile)
    if not on_ground and alt_ft is not None and speed_kts is not None:
        if 500 < alt_ft < 5000 and speed_kts >= 320:
            detections.append({
                "type": "low_high_speed",
                "severity": "warning",
                "label": "LOW-ALT FAST",
                "desc": f"Low-altitude high-speed profile ({alt_ft:,} ft @ {speed_kts} kts)"
            })

    # 8. Stratospheric / High-Altitude Reconnaissance (FL500+)
    if not on_ground and alt_ft is not None and alt_ft >= 50000:
        detections.append({
            "type": "stratospheric",
            "severity": "info",
            "label": "STRATOSPHERIC",
            "desc": f"Stratospheric altitude ({alt_ft:,} ft / FL{alt_ft//100})"
        })

    # 9. Ghost / Anonymous Transponder (No Callsign Airborne)
    clean_call = (callsign or "").strip()
    if not on_ground and (not clean_call or clean_call in ("NO CALL", "NONE", "-------")):
        detections.append({
            "type": "ghost_callsign",
            "severity": "warning" if is_military else "info",
            "label": "NO CALLSIGN",
            "desc": "Airborne transponder active with hidden/missing callsign"
        })

    # Determine max severity
    max_severity = None
    for d in detections:
        if d["severity"] == "critical":
            max_severity = "critical"
            break
        elif d["severity"] == "warning" and max_severity != "critical":
            max_severity = "warning"
        elif d["severity"] == "info" and max_severity is None:
            max_severity = "info"

    is_emergency = (max_severity == "critical")
    primary_label = next((d["label"] for d in detections if d["severity"] == "critical"), None)
    if not primary_label and detections:
        primary_label = detections[0]["label"]

    return detections, max_severity, is_emergency, primary_label


class ThreadingHTTPServer(ThreadingMixIn, HTTPServer):
    daemon_threads = True

class OpenSkyAuth:
    def __init__(self, creds_path):
        self.creds_path = creds_path
        self.client_id = None
        self.client_secret = None
        self.access_token = None
        self.token_expiry = 0
        self.lock = threading.Lock()
        self.load_credentials()

    def load_credentials(self):
        if not os.path.exists(self.creds_path):
            print(f"[AUTH ERROR] {self.creds_path} not found!")
            return
        try:
            with open(self.creds_path, "r", encoding="utf-8") as f:
                data = json.load(f)
                self.client_id = data.get("clientId")
                self.client_secret = data.get("clientSecret")
                print(f"[AUTH] Loaded credentials for client: {self.client_id}")
        except Exception as e:
            print(f"[AUTH ERROR] Failed reading credentials: {e}")

    def save_credentials(self, client_id, client_secret):
        """Save OpenSky OAuth2 clientId & clientSecret to credentials.json and refresh token."""
        cid = (client_id or "").strip()
        csec = (client_secret or "").strip()
        with self.lock:
            data = {}
            if os.path.exists(self.creds_path):
                try:
                    with open(self.creds_path, "r", encoding="utf-8") as f:
                        data = json.load(f)
                except Exception:
                    pass
            if cid:
                data["clientId"] = cid
                self.client_id = cid
            if csec:
                data["clientSecret"] = csec
                self.client_secret = csec
            try:
                with open(self.creds_path, "w", encoding="utf-8") as f:
                    json.dump(data, f, indent=4)
                self.access_token = None
                self.token_expiry = 0
                print(f"[AUTH] OpenSky credentials updated for client: {self.client_id}")
            except Exception as e:
                print(f"[AUTH ERROR] Failed saving OpenSky credentials: {e}")
                return False, str(e)

        # Immediately test token acquisition if both are present
        if self.client_id and self.client_secret:
            tok = self.get_token()
            if tok:
                return True, "Token OAuth2 OpenSky berhasil diverifikasi."
            return True, "Kredensial tersimpan, namun gagal mengambil token OAuth2 (periksa Client ID/Secret)."
        return True, "Kredensial OpenSky tersimpan."

    def get_token(self):
        with self.lock:
            now = time.time()
            if self.access_token and now < (self.token_expiry - 60):
                return self.access_token

            print("[AUTH] Requesting new OAuth2 token from OpenSky Network...")
            url = "https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token"
            payload = urllib.parse.urlencode({
                "grant_type": "client_credentials",
                "client_id": self.client_id,
                "client_secret": self.client_secret
            }).encode("utf-8")

            req = urllib.request.Request(
                url,
                data=payload,
                headers={"Content-Type": "application/x-www-form-urlencoded"}
            )

            try:
                with urllib.request.urlopen(req, timeout=20, context=_SSL_CTX) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
                    self.access_token = data["access_token"]
                    expires_in = data.get("expires_in", 1800)
                    self.token_expiry = now + expires_in
                    print(f"[AUTH] Successfully acquired token. Valid for {expires_in}s.")
                    return self.access_token
            except Exception as e:
                print(f"[AUTH ERROR] Failed to fetch token: {e}")
                return self.access_token

class FIRChecker:
    """Checks if a point (lat, lon) is within Indonesian Flight Information Regions (FIR)"""
    def __init__(self, geojson_path):
        self.geojson_path = geojson_path
        self.fir_features = []
        self.load_fir()

    def load_fir(self):
        if not os.path.exists(self.geojson_path):
            print(f"[FIR WARN] {self.geojson_path} not found!")
            return
        try:
            with open(self.geojson_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            
            for feat in data.get("features", []):
                name = feat.get("properties", {}).get("name", "FIR Indonesia")
                coords = feat.get("geometry", {}).get("coordinates", [])
                rings = []
                for ring in coords:
                    if len(ring) > 20: # keep meaningful polygons
                        min_x = min(p[0] for p in ring)
                        max_x = max(p[0] for p in ring)
                        min_y = min(p[1] for p in ring)
                        max_y = max(p[1] for p in ring)
                        rings.append({
                            "bbox": (min_x, max_x, min_y, max_y),
                            "points": ring
                        })
                self.fir_features.append({
                    "name": name,
                    "rings": rings
                })
            print(f"[FIR] Loaded {len(self.fir_features)} FIR boundaries (Jakarta & Ujung Pandang).")
        except Exception as e:
            print(f"[FIR ERROR] Failed loading FIR: {e}")

    def check_point(self, lat, lon):
        if lat is None or lon is None or not self.fir_features:
            return False, None

        for fir in self.fir_features:
            for ring in fir["rings"]:
                min_x, max_x, min_y, max_y = ring["bbox"]
                if not (min_x <= lon <= max_x and min_y <= lat <= max_y):
                    continue
                if self._point_in_poly(lon, lat, ring["points"]):
                    return True, fir["name"]
        return False, None

    @staticmethod
    def _point_in_poly(x, y, poly):
        inside = False
        n = len(poly)
        p1x, p1y = poly[0]
        for i in range(1, n + 1):
            p2x, p2y = poly[i % n]
            if y > min(p1y, p2y):
                if y <= max(p1y, p2y):
                    if x <= max(p1x, p2x):
                        if p1y != p2y:
                            xints = (y - p1y) * (p2x - p1x) / (p2y - p1y) + p1x
                        if p1x == p2x or x <= xints:
                            inside = not inside
            p1x, p1y = p2x, p2y
        return inside

class AirportService:
    """Manages 29,000+ airports/airbases and resolves origin/destination"""
    def __init__(self, airports_file):
        self.airports_file = airports_file
        self.airports = {}
        self.load_airports()

    def load_airports(self):
        if not os.path.exists(self.airports_file):
            print(f"[AIRPORT WARN] {self.airports_file} not found!")
            return
        try:
            with gzip.open(self.airports_file, "rt", encoding="utf-8") as f:
                self.airports = json.load(f)
            print(f"[AIRPORT] Loaded {len(self.airports)} airports & airbases.")
        except Exception as e:
            print(f"[AIRPORT ERROR] Failed loading airports: {e}")

    def get_airport(self, code):
        if not code:
            return None
        c = code.upper().strip()
        data = self.airports.get(c)
        if data:
            return {
                "icao": c,
                "name": data[0],
                "city": data[1],
                "country": data[2],
                "lat": data[3],
                "lon": data[4]
            }
        return {"icao": c, "name": c, "city": "", "country": "", "lat": None, "lon": None}

    def find_nearest(self, lat, lon, max_km=80):
        if lat is None or lon is None:
            return None
        closest = None
        min_dist = float("inf")
        # Rough filter within 1 degree first
        for icao, data in self.airports.items():
            alat, alon = data[3], data[4]
            if abs(alat - lat) > 1.0 or abs(alon - lon) > 1.0:
                continue
            dist = self.haversine_km(lat, lon, alat, alon)
            if dist < min_dist and dist <= max_km:
                min_dist = dist
                closest = {
                    "icao": icao,
                    "name": data[0],
                    "city": data[1],
                    "country": data[2],
                    "distance_km": round(min_dist, 1)
                }
        return closest

    @staticmethod
    def haversine_km(lat1, lon1, lat2, lon2):
        R = 6371.0
        dlat = math.radians(lat2 - lat1)
        dlon = math.radians(lon2 - lon1)
        a = math.sin(dlat / 2)**2 + math.cos(math.radians(lat1)) * math.cos(math.radians(lat2)) * math.sin(dlon / 2)**2
        return 2 * R * math.asin(math.sqrt(a))

class PushbuildMilitarySource:
    """
    Secondary Military Aircraft Data Source (Pushbuild Military Aircraft Tracker API).
    Endpoint: POST https://api.pushbuild.com/military-aircraft-tracker/run
    Merged directly into the Military filter alongside OpenSky Network.
    """
    API_URL = "https://api.pushbuild.com/military-aircraft-tracker/run"
    POLL_INTERVAL_SECONDS = 60

    def __init__(self, creds_path):
        self.creds_path = creds_path
        self.api_key = os.environ.get("PUSHBUILD_API_KEY", "").strip()
        self.cached_items = []
        self.last_fetch_time = 0
        self.last_error = None
        self.last_count = 0
        self.lock = threading.Lock()
        self.load_key_from_creds()

    def load_key_from_creds(self):
        if not self.api_key and os.path.exists(self.creds_path):
            try:
                with open(self.creds_path, "r", encoding="utf-8") as f:
                    data = json.load(f)
                    self.api_key = (data.get("pushbuildApiKey") or "").strip()
                    if self.api_key:
                        print("[PUSHBUILD] API key loaded from credentials.json (Source 2 Active)")
            except Exception as e:
                print(f"[PUSHBUILD WARN] Could not read pushbuildApiKey: {e}")

    def save_api_key(self, new_key):
        with self.lock:
            self.api_key = (new_key or "").strip()
            data = {}
            if os.path.exists(self.creds_path):
                try:
                    with open(self.creds_path, "r", encoding="utf-8") as f:
                        data = json.load(f)
                except Exception:
                    pass
            data["pushbuildApiKey"] = self.api_key
            try:
                with open(self.creds_path, "w", encoding="utf-8") as f:
                    json.dump(data, f, indent=4)
                self.last_fetch_time = 0
                self.last_error = None
                if not self.api_key:
                    self.cached_items = []
                    self.last_count = 0
                print(f"[PUSHBUILD] API key updated (Key length: {len(self.api_key)})")
                return True
            except Exception as e:
                print(f"[PUSHBUILD ERROR] Failed to save pushbuildApiKey: {e}")
                return False

    def _extract_items(self, payload):
        if isinstance(payload, list):
            return payload
        if isinstance(payload, dict):
            for key in ("items", "data", "results", "aircraft", "ac", "flights", "records"):
                val = payload.get(key)
                if isinstance(val, list):
                    return val
                if isinstance(val, dict):
                    nested = self._extract_items(val)
                    if nested:
                        return nested
        return []

    def fetch_aircraft(self, max_items=100, force=False):
        """Fetch military aircraft from Pushbuild API with 60s caching."""
        with self.lock:
            if not self.api_key:
                return []

            now = time.time()
            if not force and self.last_fetch_time > 0 and (now - self.last_fetch_time) < self.POLL_INTERVAL_SECONDS:
                return self.cached_items

            body = json.dumps({"maxItems": int(max_items)}).encode("utf-8")
            req = urllib.request.Request(
                self.API_URL,
                data=body,
                method="POST",
                headers={
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                    "X-API-Key": self.api_key,
                    "User-Agent": "SkyGuard-Military-Radar/2.0"
                }
            )

            try:
                with urllib.request.urlopen(req, timeout=25, context=_SSL_CTX) as resp:
                    raw = json.loads(resp.read().decode("utf-8"))
                items = self._extract_items(raw)
                self.cached_items = items
                self.last_fetch_time = now
                self.last_count = len(items)
                self.last_error = None
                print(f"[PUSHBUILD] Source 2 fetched {len(items)} military aircraft.")
                return self.cached_items
            except urllib.error.HTTPError as he:
                self.last_fetch_time = now
                self.last_error = f"HTTP {he.code}: {he.reason}"
                print(f"[PUSHBUILD WARN] HTTP {he.code} error: {he.reason}. Serving cached Source 2 data.")
                return self.cached_items
            except Exception as e:
                self.last_fetch_time = now
                self.last_error = str(e)
                print(f"[PUSHBUILD WARN] Fetch error ({e}). Serving cached Source 2 data.")
                return self.cached_items


class AdsbLolSource:
    """
    Open Community ADS-B Data Source (api.adsb.lol - No API key required).
    Ingests ALL raw feeds exposed by api.adsb.lol in parallel:
      - Global feeds: /v2/mil (military), /v2/ladd (restricted/govt), /v2/pia (privacy)
      - Regional 250nm feeds: 12 overlapping zones covering all of Indonesia + adjacent FIR corridors
    Raw aircraft are deduplicated by ICAO hex before downstream OpenSky-equivalent filtering.
    """
    GLOBAL_FEEDS = (
        ("mil", "https://api.adsb.lol/v2/mil"),
    )
    REGIONAL_POINTS = (
        ("Sumatera-Utara", "https://api.adsb.lol/v2/point/3.6/98.7/250"),
        ("Malaka-KL", "https://api.adsb.lol/v2/point/4.5/101.0/250"),
        ("Sumatera-Selatan", "https://api.adsb.lol/v2/point/-1.6/103.6/250"),
        ("Jakarta-Jabar", "https://api.adsb.lol/v2/point/-6.2/106.8/250"),
        ("Jatim-Bali", "https://api.adsb.lol/v2/point/-8.1/114.4/250"),
        ("Kalbar-Kalteng", "https://api.adsb.lol/v2/point/-0.5/111.5/250"),
        ("Kaltim-Kaltara", "https://api.adsb.lol/v2/point/1.2/117.5/250"),
        ("Sulsel-NTT", "https://api.adsb.lol/v2/point/-6.5/121.0/250"),
        ("Sulut-Malut", "https://api.adsb.lol/v2/point/1.5/125.0/250"),
        ("Maluku-PapuaBarat", "https://api.adsb.lol/v2/point/-3.5/131.5/250"),
        ("Papua-Timur", "https://api.adsb.lol/v2/point/-4.2/138.5/250"),
        ("TimorSea-Darwin", "https://api.adsb.lol/v2/point/-12.4/130.8/250"),
    )
    POLL_INTERVAL_SECONDS = 45

    def __init__(self):
        self.cached_raw_items = []
        self.cached_mil_items = []
        self.cached_indo_items = []
        self.last_fetch_time = 0
        self.last_error = None
        self.last_raw_count = 0
        self.last_mil_count = 0
        self.last_indo_count = 0
        self.lock = threading.Lock()

    def _get_json(self, url):
        req = urllib.request.Request(
            url,
            headers={
                "Accept": "application/json",
                "User-Agent": "SkyGuard-Military-Radar/2.0"
            }
        )
        with urllib.request.urlopen(req, timeout=12, context=_SSL_CTX) as resp:
            return json.loads(resp.read().decode("utf-8"))

    @staticmethod
    def _has_position(ac):
        if ac.get("lat") is not None and ac.get("lon") is not None:
            return True
        lp = ac.get("lastPosition")
        return isinstance(lp, dict) and lp.get("lat") is not None and lp.get("lon") is not None

    def fetch_aircraft(self, force=False):
        """Fetch ALL raw aircraft from api.adsb.lol (global mil/ladd/pia + 12 regional 250nm zones)."""
        import concurrent.futures

        with self.lock:
            now = time.time()
            if not force and self.last_fetch_time > 0 and (now - self.last_fetch_time) < self.POLL_INTERVAL_SECONDS:
                return self.cached_mil_items, self.cached_indo_items

            errors = []
            raw_by_hex = {}
            mil_by_hex = {}
            regional_by_hex = {}
            any_ok = False

            def _fetch_one(kind, tag, url):
                return kind, tag, self._get_json(url)

            tasks = [("global", tag, url) for tag, url in self.GLOBAL_FEEDS] + \
                    [("regional", tag, url) for tag, url in self.REGIONAL_POINTS]

            with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
                fut_map = {ex.submit(_fetch_one, kind, tag, url): (kind, tag) for kind, tag, url in tasks}
                for fut in concurrent.futures.as_completed(fut_map):
                    kind, tag = fut_map[fut]
                    try:
                        _, _, payload = fut.result()
                        acs = payload.get("ac", []) if isinstance(payload, dict) else []
                        any_ok = True
                        for ac in acs:
                            h = str(ac.get("hex") or "").strip().lower()
                            if not h:
                                continue
                            ac_lat = ac.get("lat")
                            ac_lon = ac.get("lon")
                            if (ac_lat is None or ac_lon is None) and isinstance(ac.get("lastPosition"), dict):
                                ac_lat = ac["lastPosition"].get("lat")
                                ac_lon = ac["lastPosition"].get("lon")
                            if not is_inside_indonesia_box(ac_lat, ac_lon):
                                continue
                            existing = raw_by_hex.get(h)
                            if existing is None or (self._has_position(ac) and not self._has_position(existing)):
                                raw_by_hex[h] = ac
                            if kind == "global" and tag == "mil":
                                mil_by_hex[h] = raw_by_hex[h]
                            elif kind == "regional":
                                regional_by_hex[h] = raw_by_hex[h]
                    except Exception as e:
                        errors.append(f"{tag}: {e}")

            if any_ok:
                self.cached_raw_items = list(raw_by_hex.values())
                self.cached_mil_items = list(mil_by_hex.values())
                self.cached_indo_items = [ac for h, ac in regional_by_hex.items() if h not in mil_by_hex]
                self.last_raw_count = len(self.cached_raw_items)
                self.last_mil_count = len(self.cached_mil_items)
                self.last_indo_count = len(self.cached_indo_items)

            self.last_fetch_time = now
            self.last_error = "; ".join(errors) if errors else None
            if errors:
                print(f"[ADSB.LOL WARN] Partial/error ({self.last_error}). Raw: {self.last_raw_count} (Mil: {self.last_mil_count}, Other: {self.last_indo_count})")
            else:
                print(f"[ADSB.LOL] Ingested {self.last_raw_count} raw aircraft (Mil: {self.last_mil_count}, LADD/PIA/Regional: {self.last_indo_count}).")
            return self.cached_mil_items, self.cached_indo_items


class FeniksFr24Source:
    """
    Microservice Bridge to Feniks Flight Scraper Kit (FR24 gRPC LiveFeed + 11 radar sub-sources).
    Polls local/remote Feniks FastAPI server (default http://127.0.0.1:8000/api/flights)
    gracefully without blocking SkyGuard if Feniks is offline.
    """
    POLL_INTERVAL_SECONDS = 15

    def __init__(self, base_url=None):
        self.base_url = (base_url or os.environ.get("FENIKS_API_URL", "http://127.0.0.1:8000")).rstrip("/")
        self.cached_items = []
        self.last_fetch_time = 0
        self.last_error = None
        self.last_count = 0
        self.is_online = False
        self.lock = threading.Lock()

    def fetch_aircraft(self, force=False):
        with self.lock:
            now = time.time()
            if not force and self.last_fetch_time > 0 and (now - self.last_fetch_time) < self.POLL_INTERVAL_SECONDS:
                return self.cached_items

            url = f"{self.base_url}/api/flights"
            req = urllib.request.Request(
                url,
                headers={"Accept": "application/json", "User-Agent": "SkyGuard-Feniks-Bridge/1.0"}
            )
            try:
                with urllib.request.urlopen(req, timeout=5) as resp:
                    payload = json.loads(resp.read().decode("utf-8"))
                items = payload.get("flights", []) if isinstance(payload, dict) else []
                self.cached_items = items
                self.last_count = len(items)
                self.is_online = True
                self.last_error = None
                self.last_fetch_time = now
                print(f"[FENIKS/FR24] Fetched {self.last_count} Indonesia flights from {self.base_url}")
            except Exception as e:
                self.is_online = False
                self.last_error = str(e)
                self.last_fetch_time = now
                if not self.cached_items:
                    # Keep quiet on expected offline state unless previously online
                    pass
            return self.cached_items


class MilitaryFlightService:
    def __init__(self, auth: OpenSkyAuth, fir_checker: FIRChecker, airport_service: AirportService, db: DatabaseManager = None):
        self.auth = auth
        self.fir_checker = fir_checker
        self.airport_service = airport_service
        self.db = db
        self.pushbuild = PushbuildMilitarySource(CREDENTIALS_FILE)
        self.adsblol = AdsbLolSource()
        self.feniks = FeniksFr24Source()
        self.mil_db = {}
        self.full_db = {}   # all aircraft (military + civilian) from aircraft_db.json.gz
        self.cached_flights = []       # military only
        self.cached_all_flights = []   # military + commercial
        self.cached_stats = {}
        self.cached_all_stats = {}
        self.last_fetch_time = 0
        self.lock = threading.Lock()
        self.trails = {}  # icao24 -> list of [lat, lon, alt_ft, timestamp]
        self.route_cache = {}  # icao24 -> route info dict
        self.photo_cache = {}  # icao24 -> aircraft photo dict
        self.daily_requests_count = 0
        self.opensky_remaining = None
        self.opensky_returned_header = False
        self.quota_day = time.strftime("%Y-%m-%d", time.gmtime())
        self.rate_limited_until = 0
        self.source_stats = {
            "opensky_military": 0,
            "pushbuild_military": 0,
            "pushbuild_added": 0,
            "pushbuild_merged": 0,
            "adsblol_military": 0,
            "adsblol_added": 0,
            "adsblol_merged": 0,
            "adsblol_indonesia": 0,
            "adsblol_com_added": 0
        }
        self.poller_running = False
        self.poller_thread = None
        self.load_military_db()
        self.load_full_aircraft_db()

    def load_military_db(self):
        if not os.path.exists(MILITARY_DB_FILE):
            print("[DB] Military database not found locally. Running builder...")
            try:
                import build_db
                build_db.build()
            except Exception as e:
                print(f"[DB ERROR] Failed to build database: {e}")

        if os.path.exists(MILITARY_DB_FILE):
            try:
                t0 = time.time()
                with gzip.open(MILITARY_DB_FILE, "rt", encoding="utf-8") as f:
                    self.mil_db = json.load(f)
                print(f"[DB] Loaded {len(self.mil_db)} military aircraft in {time.time() - t0:.2f}s.")
            except Exception as e:
                print(f"[DB ERROR] Failed to read database: {e}")

    def load_full_aircraft_db(self):
        """Load the full aircraft DB (all airframes including civilian) if available."""
        if os.path.exists(AIRCRAFT_DB_FILE):
            try:
                t0 = time.time()
                with gzip.open(AIRCRAFT_DB_FILE, "rt", encoding="utf-8") as f:
                    self.full_db = json.load(f)
                print(f"[DB] Loaded {len(self.full_db)} total aircraft (full DB) in {time.time() - t0:.2f}s.")
            except Exception as e:
                print(f"[DB WARN] Full aircraft DB not ready: {e}")
        else:
            print("[DB] Full aircraft DB not found, will use callsign-based commercial classification.")

    def _process_states(self, states, server_time, now, include_commercial=False):
        """Process OpenSky state vectors and return (flights, stats). 
        If include_commercial=True, include all flights (military + commercial)."""
        mil_flights = []
        com_flights = []
        country_counts = {}
        cat_counts = {}
        com_cat_counts = {}
        emergency_count = 0
        fir_indo_count = 0

        for s in states:
            icao = (s[0] or "").strip().lower()
            callsign = (s[1] or "").strip()
            country = s[2] or "Unknown"
            lon = s[5]
            lat = s[6]
            if not is_inside_indonesia_box(lat, lon):
                continue
            in_fir_indo, fir_name = self.fir_checker.check_point(lat, lon)
            if not in_fir_indo:
                continue
            baro_alt = s[7]
            on_ground = bool(s[8])
            velocity = s[9]
            heading = s[10]
            vert_rate = s[11]
            squawk = (s[14] or "").strip()
            spi = bool(s[15]) if len(s) > 15 and s[15] is not None else False

            # Classify military
            is_military = False
            db_entry = self.mil_db.get(icao)
            reg, type_code, desc, operator, category = "", "", "", "", "military_general"

            if db_entry:
                is_military = True
                reg, type_code, desc, operator, category = db_entry
            else:
                if callsign and callsign.upper().startswith(TACTICAL_CALLSIGNS):
                    is_military = True
                    desc = "Tactical Military Callsign"
                    operator = f"{country} Armed Forces"
                    category = self._infer_category_from_callsign(callsign)
                elif icao.startswith(("ae", "af")):
                    is_military = True
                    desc = "US DoD Allocation"
                    operator = "United States Armed Forces"
                    category = "military_general"

            # Units conversion
            alt_ft = int(baro_alt * 3.28084) if baro_alt is not None else None
            speed_kts = int(velocity * 1.94384) if velocity is not None else None
            vert_rate_fpm = int(vert_rate * 196.85) if vert_rate is not None else None

            # Comprehensive Flight Anomalies & Emergency Detection
            detections, max_severity, is_emergency, emergency_type = detect_flight_anomalies(
                squawk=squawk,
                vert_rate_fpm=vert_rate_fpm,
                speed_kts=speed_kts,
                alt_ft=alt_ft,
                on_ground=on_ground,
                spi=spi,
                callsign=callsign,
                is_military=is_military,
                country=country,
                in_fir_indo=in_fir_indo
            )

            if is_emergency:
                emergency_count += 1

            # Route lookup (cached or basic)
            route_info = self.route_cache.get(icao)

            if is_military:
                if in_fir_indo:
                    fir_indo_count += 1

                origin_str = route_info.get("origin_display", "Classified Sortie") if route_info else "Classified Sortie"
                dest_str = route_info.get("dest_display", "In Flight") if route_info else "In Flight"

                flight_obj = {
                    "icao24": icao.upper(),
                    "callsign": callsign if callsign else "NO CALL",
                    "reg": reg,
                    "type_code": type_code,
                    "desc": desc,
                    "operator": operator if operator else f"{country} Armed Forces",
                    "category": category,
                    "flight_type": "military",
                    "is_military": True,
                    "is_commercial": False,
                    "country": country,
                    "lat": lat, "lon": lon,
                    "alt_m": baro_alt, "alt_ft": alt_ft,
                    "speed_kts": speed_kts, "heading": heading,
                    "vert_rate_fpm": vert_rate_fpm,
                    "on_ground": on_ground,
                    "squawk": squawk,
                    "spi": spi,
                    "is_emergency": is_emergency, "emergency_type": emergency_type,
                    "detections": detections,
                    "has_detection": len(detections) > 0,
                    "max_severity": max_severity,
                    "in_fir_indonesia": in_fir_indo, "fir_name": fir_name,
                    "origin": origin_str, "destination": dest_str,
                    "last_contact": s[4],
                    "data_source": "opensky"
                }
                mil_flights.append(flight_obj)
                country_counts[country] = country_counts.get(country, 0) + 1
                cat_counts[category] = cat_counts.get(category, 0) + 1

                # Update flight trails
                if lat is not None and lon is not None:
                    if icao not in self.trails:
                        self.trails[icao] = []
                    if not self.trails[icao] or (self.trails[icao][-1][0] != lat or self.trails[icao][-1][1] != lon):
                        self.trails[icao].append([lat, lon, alt_ft, int(now)])
                        if len(self.trails[icao]) > 120:
                            self.trails[icao].pop(0)

            elif include_commercial:
                # Try to enrich from full aircraft DB first
                full_entry = self.full_db.get(icao)
                db_reg, db_type, db_desc, db_op, db_cat, db_is_mil = "", "", "", "", "", False
                if full_entry and len(full_entry) >= 6:
                    db_reg, db_type, db_desc, db_op, db_cat, db_is_mil = full_entry
                elif full_entry and len(full_entry) >= 5:
                    db_reg, db_type, db_desc, db_op, db_cat = full_entry

                # Use callsign-based classification as fallback
                is_com, flight_type, com_operator = classify_commercial_flight(icao, callsign, country)

                # If we have DB entry, use its category (unless military)
                if full_entry and not db_is_mil:
                    # If identified as cargo flight, preserve cargo_commercial category
                    if flight_type == "cargo_commercial":
                        category_final = "cargo_commercial"
                    else:
                        category_final = db_cat if db_cat else flight_type
                    reg_final = db_reg or ""
                    type_final = db_type or ""
                    desc_final = db_desc or com_operator or f"{country} Commercial"
                    op_final = db_op or com_operator or f"{country} Commercial"
                    # It's commercial if DB category is not military_general or empty
                    is_com = category_final not in ("military_general", "")
                else:
                    category_final = flight_type
                    reg_final = ""
                    type_final = ""
                    desc_final = com_operator or f"{country} Commercial"
                    op_final = com_operator or f"{country} Commercial"

                if not is_com:
                    continue  # Skip unclassified general aviation

                if in_fir_indo:
                    fir_indo_count += 1

                origin_str = route_info.get("origin_display", "Commercial Route") if route_info else "Commercial Route"
                dest_str = route_info.get("dest_display", "En Route") if route_info else "En Route"

                flight_obj = {
                    "icao24": icao.upper(),
                    "callsign": callsign if callsign else "NO CALL",
                    "reg": reg_final,
                    "type_code": type_final,
                    "desc": desc_final,
                    "operator": op_final,
                    "category": category_final,
                    "flight_type": category_final,
                    "is_military": False,
                    "is_commercial": True,
                    "country": country,
                    "lat": lat, "lon": lon,
                    "alt_m": baro_alt, "alt_ft": alt_ft,
                    "speed_kts": speed_kts, "heading": heading,
                    "vert_rate_fpm": vert_rate_fpm,
                    "on_ground": on_ground,
                    "squawk": squawk,
                    "spi": spi,
                    "is_emergency": is_emergency, "emergency_type": emergency_type,
                    "detections": detections,
                    "has_detection": len(detections) > 0,
                    "max_severity": max_severity,
                    "in_fir_indonesia": in_fir_indo, "fir_name": fir_name,
                    "origin": origin_str, "destination": dest_str,
                    "last_contact": s[4],
                    "data_source": "opensky"
                }
                com_flights.append(flight_obj)
                com_cat_counts[category_final] = com_cat_counts.get(category_final, 0) + 1

                # Update flight trails for commercial
                if lat is not None and lon is not None:
                    if icao not in self.trails:
                        self.trails[icao] = []
                    if not self.trails[icao] or (self.trails[icao][-1][0] != lat or self.trails[icao][-1][1] != lon):
                        self.trails[icao].append([lat, lon, alt_ft, int(now)])
                        if len(self.trails[icao]) > 120:
                            self.trails[icao].pop(0)

        return mil_flights, com_flights, country_counts, cat_counts, com_cat_counts, emergency_count, fir_indo_count


    def _check_and_increment_quota(self):
        """
        Track daily OpenSky API requests against 4,000 requests/day limit.
        Synchronizes strictly with 00:00:00 UTC (07:00:00 WIB) reset cycle.
        """
        now = time.time()
        if now < self.rate_limited_until:
            return False

        # Reset day based on UTC date (00:00:00 UTC = 07:00:00 WIB)
        current_day = time.strftime("%Y-%m-%d", time.gmtime())
        if current_day != self.quota_day:
            self.quota_day = current_day
            self.daily_requests_count = 0
            self.opensky_remaining = DAILY_QUOTA_LIMIT
            self.rate_limited_until = 0
            print(f"[QUOTA RESET] 00:00:00 UTC (07:00:00 WIB) reached! Reset daily quota to {DAILY_QUOTA_LIMIT} credits for UTC day {current_day}.")

        # Check effective remaining credits
        effective_rem = self.opensky_remaining if self.opensky_remaining is not None else (DAILY_QUOTA_LIMIT - self.daily_requests_count)
        if effective_rem <= 5:
            print(f"[QUOTA ALERT] Daily allowance exhausted ({effective_rem}/{DAILY_QUOTA_LIMIT} remaining). Suspending API calls until reset.")
            return False

        self.daily_requests_count += 1
        if self.opensky_remaining is not None and self.opensky_remaining > 0:
            self.opensky_remaining -= 1
        return True

    def fetch_from_opensky(self):
        """Centralized Multi-Source Ingestor: Fetches OpenSky (when quota allows) + always merges Pushbuild, ADSB.lol & Feniks/FR24."""
        with self.lock:
            now = time.time()
            t0 = time.time()
            states = []
            server_time = int(now)
            opensky_ok = False

            if self._check_and_increment_quota():
                token = self.auth.get_token()
                headers = {
                    "User-Agent": "SkyGuard-Military-Radar/1.0",
                    "Accept-Encoding": "gzip, deflate"
                }
                if token:
                    headers["Authorization"] = f"Bearer {token}"

                url = (
                    f"https://opensky-network.org/api/states/all"
                    f"?lamin={INDONESIA_BOX_SOUTH}&lomin={INDONESIA_BOX_WEST}"
                    f"&lamax={INDONESIA_BOX_NORTH}&lomax={INDONESIA_BOX_EAST}"
                )
                req = urllib.request.Request(url, headers=headers)

                try:
                    with urllib.request.urlopen(req, timeout=30, context=_SSL_CTX) as resp:
                        raw_bytes = resp.read()
                        encoding = resp.info().get("Content-Encoding", "").lower()

                        rem_hdr = resp.info().get("X-Rate-Limit-Remaining")
                        if rem_hdr is not None:
                            try:
                                opensky_rem = int(rem_hdr)
                                self.opensky_remaining = opensky_rem
                                self.opensky_returned_header = True
                                self.daily_requests_count = max(0, DAILY_QUOTA_LIMIT - opensky_rem)
                            except (ValueError, TypeError):
                                pass

                        if encoding == "gzip":
                            raw_text = gzip.decompress(raw_bytes).decode("utf-8")
                        elif encoding == "deflate":
                            import zlib
                            raw_text = zlib.decompress(raw_bytes).decode("utf-8")
                        else:
                            raw_text = raw_bytes.decode("utf-8")

                        raw_data = json.loads(raw_text)
                        states = raw_data.get("states", [])
                        server_time = raw_data.get("time", int(now))
                        opensky_ok = True

                except urllib.error.HTTPError as e:
                    is_429 = (e.code == 429)
                    retry_after = 180
                    try:
                        retry_hdr = e.headers.get("X-Rate-Limit-Retry-After-Seconds") or e.headers.get("Retry-After")
                        if retry_hdr:
                            retry_after = max(30, int(retry_hdr))
                    except Exception:
                        pass

                    if is_429:
                        self.rate_limited_until = now + retry_after
                        print(f"[API WARN 429] OpenSky rate limited ({retry_after}s). Continuing with Pushbuild + ADSB.lol + Feniks/FR24.")
                    else:
                        print(f"[API WARN] OpenSky HTTP {e.code} error: {e}. Continuing with secondary sources.")
                except Exception as e:
                    print(f"[API WARN] OpenSky fetch timeout/error ({e}). Continuing with secondary sources.")

            try:
                mil_flights, com_flights, country_counts, cat_counts, com_cat_counts, emergency_count, fir_indo_count = \
                    self._process_states(states, server_time, now, include_commercial=True)

                opensky_mil_count = len(mil_flights)
                pb_added, pb_merged, pb_total = self._merge_pushbuild_into_military(
                    mil_flights, country_counts, cat_counts, now
                )
                lol_mil_added, lol_mil_merged, lol_mil_total, lol_indo_total, lol_com_added = self._merge_adsblol(
                    mil_flights, com_flights, country_counts, cat_counts, com_cat_counts, now
                )
                fn_added, fn_merged, fn_total = self._merge_feniks(
                    mil_flights, com_flights, country_counts, cat_counts, com_cat_counts, now
                )
                self.source_stats = {
                    "opensky_military": opensky_mil_count,
                    "pushbuild_military": pb_total,
                    "pushbuild_added": pb_added,
                    "pushbuild_merged": pb_merged,
                    "adsblol_military": lol_mil_total,
                    "adsblol_added": lol_mil_added,
                    "adsblol_merged": lol_mil_merged,
                    "adsblol_indonesia": lol_indo_total,
                    "adsblol_com_added": lol_com_added,
                    "feniks_total": fn_total,
                    "feniks_added": fn_added,
                    "feniks_merged": fn_merged,
                    "feniks_online": self.feniks.is_online
                }

                # Sort military: FIR first, airborne, altitude desc
                mil_flights.sort(key=lambda x: (x["in_fir_indonesia"], not x["on_ground"], x["alt_ft"] or 0), reverse=True)
                com_flights.sort(key=lambda x: (x["in_fir_indonesia"], not x["on_ground"], x["alt_ft"] or 0), reverse=True)

                all_flights = mil_flights + com_flights

                # Summarize detections & anomalies
                def summarize_detections(flight_list):
                    total_detections = 0
                    critical_count = 0
                    warning_count = 0
                    breakdown = {}
                    alerts = []

                    for f in flight_list:
                        if f.get("has_detection"):
                            total_detections += 1
                            sev = f.get("max_severity")
                            if sev == "critical":
                                critical_count += 1
                            elif sev == "warning":
                                warning_count += 1

                            for d in f.get("detections", []):
                                dtype = d["type"]
                                breakdown[dtype] = breakdown.get(dtype, 0) + 1

                            if sev in ("critical", "warning"):
                                alerts.append({
                                    "icao24": f["icao24"],
                                    "callsign": f["callsign"],
                                    "country": f["country"],
                                    "flight_type": f["flight_type"],
                                    "is_military": f["is_military"],
                                    "severity": sev,
                                    "label": f.get("emergency_type") or (f["detections"][0]["label"] if f["detections"] else "ALERT"),
                                    "desc": f["detections"][0]["desc"] if f["detections"] else "",
                                    "lat": f["lat"],
                                    "lon": f["lon"],
                                    "alt_ft": f["alt_ft"],
                                    "speed_kts": f["speed_kts"],
                                    "squawk": f["squawk"]
                                })

                    alerts.sort(key=lambda x: (x["severity"] == "critical"), reverse=True)
                    return total_detections, critical_count, warning_count, breakdown, alerts[:25]

                mil_det_total, mil_det_crit, mil_det_warn, mil_det_breakdown, mil_alerts = summarize_detections(mil_flights)
                all_det_total, all_det_crit, all_det_warn, all_det_breakdown, all_alerts = summarize_detections(all_flights)

                interval_s, mode_tag, timing_info = get_current_poll_schedule(self.opensky_remaining)
                effective_rem = self.opensky_remaining if self.opensky_remaining is not None else max(0, DAILY_QUOTA_LIMIT - self.daily_requests_count)

                # Quota stats (truth from OpenSky headers + reset countdown)
                quota_info = {
                    "daily_limit": DAILY_QUOTA_LIMIT,
                    "used_today": max(0, DAILY_QUOTA_LIMIT - effective_rem),
                    "remaining": effective_rem,
                    "opensky_remaining": self.opensky_remaining,
                    "quota_source": "OpenSky Header (X-Rate-Limit-Remaining)" if self.opensky_returned_header else "Local Ingestor Tracker",
                    "rate_limited": (now < self.rate_limited_until),
                    "poll_interval_s": interval_s,
                    "schedule_mode": mode_tag,
                    "wib_time": timing_info["wib_time"],
                    "utc_time": timing_info["utc_time"],
                    "reset_utc": timing_info["reset_utc"],
                    "reset_wib": timing_info["reset_wib"],
                    "next_reset_utc": timing_info["next_reset_utc"],
                    "next_reset_wib": timing_info["next_reset_wib"],
                    "seconds_until_reset": timing_info["seconds_until_reset"],
                    "time_until_reset_str": timing_info["time_until_reset_str"],
                    "peak_window": "07:00 - 18:00 WIB (15s)",
                    "standby_window": "18:00 - 07:00 WIB (48s)",
                    "quota_day": self.quota_day
                }

                sources_info = {
                    "opensky_military": self.source_stats["opensky_military"],
                    "pushbuild_military": self.source_stats["pushbuild_military"],
                    "pushbuild_added": self.source_stats["pushbuild_added"],
                    "pushbuild_merged": self.source_stats["pushbuild_merged"],
                    "pushbuild_configured": bool(self.pushbuild.api_key),
                    "pushbuild_last_error": self.pushbuild.last_error,
                    "adsblol_military": self.source_stats["adsblol_military"],
                    "adsblol_added": self.source_stats["adsblol_added"],
                    "adsblol_merged": self.source_stats["adsblol_merged"],
                    "adsblol_indonesia": self.source_stats["adsblol_indonesia"],
                    "adsblol_com_added": self.source_stats["adsblol_com_added"],
                    "adsblol_last_error": self.adsblol.last_error
                }

                # Military stats
                stats = {
                    "total_military": len(mil_flights),
                    "airborne": sum(1 for f in mil_flights if not f["on_ground"]),
                    "on_ground": sum(1 for f in mil_flights if f["on_ground"]),
                    "in_fir_indonesia": sum(1 for f in mil_flights if f["in_fir_indonesia"]),
                    "emergencies": mil_det_crit,
                    "detections_count": mil_det_total,
                    "detections_critical": mil_det_crit,
                    "detections_warning": mil_det_warn,
                    "detections_breakdown": mil_det_breakdown,
                    "alerts": mil_alerts,
                    "top_countries": sorted(country_counts.items(), key=lambda x: x[1], reverse=True)[:8],
                    "categories": cat_counts,
                    "server_time": server_time,
                    "fetch_duration_s": round(time.time() - t0, 2),
                    "cached_at": int(now),
                    "next_update": int(now) + interval_s,
                    "quota": quota_info,
                    "sources": sources_info
                }

                # All flights stats
                all_country_counts = {}
                for f in all_flights:
                    all_country_counts[f["country"]] = all_country_counts.get(f["country"], 0) + 1

                all_stats = {
                    "total_military": len(mil_flights),
                    "total_commercial": len(com_flights),
                    "total_all": len(all_flights),
                    "airborne": sum(1 for f in all_flights if not f["on_ground"]),
                    "on_ground": sum(1 for f in all_flights if f["on_ground"]),
                    "in_fir_indonesia": sum(1 for f in all_flights if f["in_fir_indonesia"]),
                    "emergencies": all_det_crit,
                    "detections_count": all_det_total,
                    "detections_critical": all_det_crit,
                    "detections_warning": all_det_warn,
                    "detections_breakdown": all_det_breakdown,
                    "alerts": all_alerts,
                    "top_countries": sorted(all_country_counts.items(), key=lambda x: x[1], reverse=True)[:8],
                    "military_categories": cat_counts,
                    "commercial_categories": com_cat_counts,
                    "server_time": server_time,
                    "fetch_duration_s": round(time.time() - t0, 2),
                    "cached_at": int(now),
                    "next_update": int(now) + interval_s,
                    "quota": quota_info,
                    "sources": sources_info
                }

                self.cached_flights = mil_flights
                self.cached_all_flights = all_flights
                self.cached_stats = stats
                self.cached_all_stats = all_stats
                self.last_fetch_time = now

                # Persist tactical & emergency alerts into SQLite (debounced)
                if self.db:
                    for a in all_alerts:
                        self.db.log_alert(a)

                    # Option A: Persist high-priority flight positions (Military + Indonesian FIR + Alerts)
                    self.db.log_flight_positions(all_flights)

                # Clean up old trails
                active_icaos = {f["icao24"].lower() for f in all_flights}
                for old_icao in list(self.trails.keys()):
                    if old_icao not in active_icaos:
                        del self.trails[old_icao]

                print(f"[INGESTOR 1-PINTU] Updated: {len(mil_flights)} mil + {len(com_flights)} com (OpenSky={'OK' if opensky_ok else 'OFF'}, FR24={fn_total}) | Mode: {mode_tag} ({interval_s}s) | WIB: {timing_info['wib_time']}")

                return self.cached_flights, self.cached_stats

            except Exception as e:
                self.last_fetch_time = now - CACHE_TTL_SECONDS + 20
                print(f"[INGESTOR ERROR] Unexpected merge error ({e}). Serving cached data.")
                return self.cached_flights, self.cached_stats

    def fetch_live_flights(self, force=False):
        """Web client endpoint: strictly reads RAM cache with 0 network latency."""
        if not self.cached_flights and self.last_fetch_time == 0:
            return self.fetch_from_opensky()
        return self.cached_flights, self.cached_stats

    def fetch_all_flights(self, force=False):
        """Web client endpoint: strictly reads RAM cache with 0 network latency."""
        if not self.cached_all_flights and self.last_fetch_time == 0:
            return self.fetch_from_opensky()
        return self.cached_all_flights, self.cached_all_stats

    def _infer_category_from_type(self, type_code, desc=""):
        t = (type_code or "").upper().strip()
        d = (desc or "").upper()
        if any(k in t for k in ("F16", "F15", "F18", "F22", "F35", "SU27", "SU30", "SU35", "MIG", "EF2K", "EUFI", "RAFA", "J10", "T50", "F5", "A10")) or "FIGHTER" in d:
            return "fighter"
        if any(k in t for k in ("KC135", "KC10", "KC46", "A332", "MRTT", "IL78")) or "TANKER" in d:
            return "tanker"
        if any(k in t for k in ("C17", "C130", "C5", "C295", "CN35", "A400", "IL76", "AN12", "AN124", "C40", "C32", "C37")) or "TRANSPORT" in d:
            return "transport"
        if any(k in t for k in ("H60", "UH60", "CH47", "AH64", "EC725", "H225", "AS332", "B412", "MI8", "MI17", "V22", "NH90")) or "HELICOPTER" in d or "ROTORCRAFT" in d:
            return "helicopter"
        if any(k in t for k in ("E3", "E8", "P8", "P3", "RC135", "U2", "E2", "EP3", "C12")) or "RECON" in d or "AWACS" in d or "PATROL" in d:
            return "recon"
        if any(k in t for k in ("RQ4", "MQ9", "MQ1", "MQ4", "UAV", "DRONE")) or "DRONE" in d or "UNMANNED" in d:
            return "drone"
        if any(k in t for k in ("B52", "B1", "B2", "TU95", "TU160")) or "BOMBER" in d:
            return "bomber"
        if any(k in t for k in ("T38", "T6", "T45", "HAWK", "KT1", "PC21", "PC7")) or "TRAINER" in d:
            return "trainer"
        return "military_general"

    def _normalize_adsbx_flight(self, item, now, source_tag="pushbuild", force_military=True):
        """Normalize an ADSBx v2 / readsb / Pushbuild / ADSB.lol record into SkyGuard's flight object schema."""
        if not isinstance(item, dict):
            return None

        icao = str(item.get("hex") or item.get("icao24") or item.get("icao") or "").strip().lower()
        if not icao:
            return None

        callsign = str(item.get("callsign") or item.get("flight") or "").strip()
        reg = str(item.get("registration") or item.get("r") or item.get("reg") or "").strip()
        type_code = str(item.get("aircraft_type") or item.get("t") or item.get("type_code") or "").strip()
        desc = str(item.get("desc") or item.get("description") or item.get("model") or "").strip()
        operator = str(item.get("operator") or item.get("ownOp") or item.get("mil_operator") or "").strip()
        country = str(item.get("country") or item.get("country_name") or "").strip()

        # Coordinates (with lastPosition fallback for ADSB.lol / readsb)
        lat_raw = item.get("latitude") if item.get("latitude") is not None else item.get("lat")
        lon_raw = item.get("longitude") if item.get("longitude") is not None else item.get("lon")
        if (lat_raw is None or lon_raw is None) and isinstance(item.get("lastPosition"), dict):
            lp = item["lastPosition"]
            if lat_raw is None:
                lat_raw = lp.get("lat")
            if lon_raw is None:
                lon_raw = lp.get("lon")
        try:
            lat = float(lat_raw) if lat_raw is not None else None
            lon = float(lon_raw) if lon_raw is not None else None
        except (ValueError, TypeError):
            lat, lon = None, None

        # Strictly ignore aircraft without valid coordinates or outside Indonesia Outer Box
        if not is_inside_indonesia_box(lat, lon):
            return None

        # Altitude (feet) & on_ground
        alt_raw = item.get("altitude")
        if alt_raw is None:
            alt_raw = item.get("alt_baro") if item.get("alt_baro") is not None else item.get("alt_geom")
        if alt_raw is None:
            alt_raw = item.get("alt_ft")

        on_ground = bool(item.get("on_ground", False))
        alt_ft = None
        if isinstance(alt_raw, str) and alt_raw.strip().lower() == "ground":
            on_ground = True
            alt_ft = 0
        elif alt_raw is not None:
            try:
                alt_ft = int(float(alt_raw))
                if alt_ft <= 0:
                    on_ground = True
            except (ValueError, TypeError):
                alt_ft = None

        alt_m = round(alt_ft / 3.28084, 1) if alt_ft is not None else None

        # Speed (knots)
        spd_raw = item.get("ground_speed")
        if spd_raw is None:
            spd_raw = item.get("gs") if item.get("gs") is not None else item.get("speed_kts")
        try:
            speed_kts = int(float(spd_raw)) if spd_raw is not None else None
        except (ValueError, TypeError):
            speed_kts = None

        # Track / heading (degrees)
        trk_raw = item.get("track") if item.get("track") is not None else item.get("heading")
        try:
            heading = float(trk_raw) if trk_raw is not None else None
        except (ValueError, TypeError):
            heading = None

        # Vertical rate (fpm)
        vr_raw = item.get("vert_rate_fpm")
        if vr_raw is None:
            vr_raw = item.get("baro_rate") if item.get("baro_rate") is not None else item.get("geom_rate")
        if vr_raw is None:
            vr_raw = item.get("vert_rate")
        try:
            vert_rate_fpm = int(float(vr_raw)) if vr_raw is not None else None
        except (ValueError, TypeError):
            vert_rate_fpm = None

        squawk = str(item.get("squawk") or "").strip()
        db_flags = int(item.get("dbFlags") or 0) if str(item.get("dbFlags") or "").isdigit() else 0

        # Determine military vs commercial
        db_entry = self.mil_db.get(icao)
        is_military = bool(force_military or db_entry or (db_flags & 1) or (callsign and callsign.upper().startswith(TACTICAL_CALLSIGNS)) or icao.startswith(("ae", "af")))

        if not country:
            if icao.startswith(("ae", "af")):
                country = "United States"
            elif icao.startswith("8a"):
                country = "Indonesia"
            else:
                country = "Military" if is_military else "Unknown"

        if is_military:
            category = "military_general"
            if db_entry:
                db_reg, db_type, db_desc, db_op, db_cat = db_entry
                reg = reg or db_reg
                type_code = type_code or db_type
                desc = desc or db_desc
                operator = operator or db_op
                category = db_cat or category
            else:
                category = self._infer_category_from_type(type_code, desc)
                if category == "military_general" and callsign:
                    category = self._infer_category_from_callsign(callsign)

            if not operator:
                operator = f"{country} Armed Forces" if country != "Military" else "Military Forces"
            if not desc:
                desc = type_code or f"Military Aircraft ({source_tag.upper()})"
            flight_type = "military"
            origin_default, dest_default = "Classified Sortie", "In Flight"
        else:
            full_entry = self.full_db.get(icao)
            is_com, com_type, com_op = classify_commercial_flight(icao, callsign, country)
            if full_entry and len(full_entry) >= 5:
                db_reg, db_type, db_desc, db_op, db_cat = full_entry[:5]
                reg = reg or db_reg
                type_code = type_code or db_type
                desc = desc or db_desc
                operator = operator or db_op or com_op
                category = "cargo_commercial" if com_type == "cargo_commercial" else (db_cat or com_type)
            else:
                if not is_com:
                    return None
                category = com_type
                operator = operator or com_op or f"{country} Commercial"
                desc = desc or type_code or operator
            flight_type = category
            origin_default, dest_default = "Commercial Route", "En Route"

        in_fir_indo, fir_name = self.fir_checker.check_point(lat, lon)
        if not in_fir_indo:
            return None

        detections, max_severity, is_emergency, emergency_type = detect_flight_anomalies(
            squawk=squawk,
            vert_rate_fpm=vert_rate_fpm,
            speed_kts=speed_kts,
            alt_ft=alt_ft,
            on_ground=on_ground,
            spi=False,
            callsign=callsign,
            is_military=is_military,
            country=country,
            in_fir_indo=in_fir_indo
        )

        pb_emerg = str(item.get("emergency") or "").strip().lower()
        if pb_emerg and pb_emerg not in ("none", "false", "0", ""):
            is_emergency = True
            if not emergency_type:
                emergency_type = f"{source_tag.upper()} {pb_emerg.upper()}"
                max_severity = "critical"

        route_info = self.route_cache.get(icao)
        origin_str = route_info.get("origin_display", origin_default) if route_info else origin_default
        dest_str = route_info.get("dest_display", dest_default) if route_info else dest_default

        return {
            "icao24": icao.upper(),
            "callsign": callsign if callsign else "NO CALL",
            "reg": reg,
            "type_code": type_code,
            "desc": desc,
            "operator": operator,
            "category": category,
            "flight_type": flight_type,
            "is_military": is_military,
            "is_commercial": not is_military,
            "country": country,
            "lat": lat, "lon": lon,
            "alt_m": alt_m, "alt_ft": alt_ft,
            "speed_kts": speed_kts, "heading": heading,
            "vert_rate_fpm": vert_rate_fpm,
            "on_ground": on_ground,
            "squawk": squawk,
            "spi": False,
            "is_emergency": is_emergency, "emergency_type": emergency_type,
            "detections": detections,
            "has_detection": len(detections) > 0,
            "max_severity": max_severity,
            "in_fir_indonesia": in_fir_indo, "fir_name": fir_name,
            "origin": origin_str, "destination": dest_str,
            "last_contact": int(now),
            "data_source": source_tag
        }

    def _normalize_pushbuild_flight(self, item, now):
        return self._normalize_adsbx_flight(item, now, source_tag="pushbuild", force_military=True)

    def _merge_external_list(self, raw_items, target_list, country_counts, cat_counts, now, source_tag, force_military=True):
        """Merge normalized external ADS-B records into target_list with deduplication."""
        if not raw_items:
            return 0, 0

        item_map = {f["icao24"].lower(): f for f in target_list}
        added_count = 0
        merged_count = 0

        for item in raw_items:
            ext_flight = self._normalize_adsbx_flight(item, now, source_tag=source_tag, force_military=force_military)
            if not ext_flight:
                continue

            icao_low = ext_flight["icao24"].lower()
            existing = item_map.get(icao_low)
            if existing:
                if not existing.get("reg") and ext_flight.get("reg"):
                    existing["reg"] = ext_flight["reg"]
                if not existing.get("type_code") and ext_flight.get("type_code"):
                    existing["type_code"] = ext_flight["type_code"]
                if (not existing.get("desc") or existing["desc"] in ("Tactical Military Callsign", "US DoD Allocation")) and ext_flight.get("desc"):
                    existing["desc"] = ext_flight["desc"]
                if not existing.get("squawk") and ext_flight.get("squawk"):
                    existing["squawk"] = ext_flight["squawk"]
                if existing.get("lat") is None and ext_flight.get("lat") is not None:
                    existing["lat"] = ext_flight["lat"]
                    existing["lon"] = ext_flight["lon"]
                if source_tag not in (existing.get("data_source") or ""):
                    existing["data_source"] = f"{existing.get('data_source', 'opensky')}+{source_tag}"
                merged_count += 1
            else:
                target_list.append(ext_flight)
                item_map[icao_low] = ext_flight
                c = ext_flight["country"]
                cat = ext_flight["category"]
                if country_counts is not None:
                    country_counts[c] = country_counts.get(c, 0) + 1
                if cat_counts is not None:
                    cat_counts[cat] = cat_counts.get(cat, 0) + 1
                added_count += 1

                if ext_flight["lat"] is not None and ext_flight["lon"] is not None:
                    if icao_low not in self.trails:
                        self.trails[icao_low] = []
                    if not self.trails[icao_low] or (self.trails[icao_low][-1][0] != ext_flight["lat"] or self.trails[icao_low][-1][1] != ext_flight["lon"]):
                        self.trails[icao_low].append([ext_flight["lat"], ext_flight["lon"], ext_flight["alt_ft"], int(now)])
                        if len(self.trails[icao_low]) > 120:
                            self.trails[icao_low].pop(0)

        return added_count, merged_count

    def _merge_pushbuild_into_military(self, mil_flights, country_counts, cat_counts, now, force_pushbuild=False):
        """Merge Pushbuild Military Aircraft Tracker (Source 2) into the Military list."""
        raw_items = self.pushbuild.fetch_aircraft(max_items=100, force=force_pushbuild)
        if not raw_items:
            return 0, 0, 0
        added, merged = self._merge_external_list(
            raw_items, mil_flights, country_counts, cat_counts, now, source_tag="pushbuild", force_military=True
        )
        return added, merged, len(raw_items)

    def _merge_adsblol(self, mil_flights, com_flights, country_counts, cat_counts, com_cat_counts, now, force_adsblol=False):
        """Ingest ALL raw ADSB.lol aircraft, then classify/filter identically to OpenSky (Military vs Commercial)."""
        mil_items, other_items = self.adsblol.fetch_aircraft(force=force_adsblol)
        mil_added, mil_merged = self._merge_external_list(
            mil_items, mil_flights, country_counts, cat_counts, now, source_tag="adsb.lol", force_military=True
        )

        # Apply OpenSky-equivalent Military vs Commercial classification to all remaining raw ADSB.lol items
        mil_icaos = {f["icao24"].lower() for f in mil_flights}
        classified_com = []
        classified_mil = []
        for item in other_items:
            h = str(item.get("hex") or "").strip().lower()
            if not h:
                continue
            db_flags = int(item.get("dbFlags") or 0) if str(item.get("dbFlags") or "").isdigit() else 0
            if h in mil_icaos or h in self.mil_db or (db_flags & 1):
                classified_mil.append(item)
            else:
                classified_com.append(item)

        if classified_mil:
            r_add, r_mrg = self._merge_external_list(
                classified_mil, mil_flights, country_counts, cat_counts, now, source_tag="adsb.lol", force_military=True
            )
            mil_added += r_add
            mil_merged += r_mrg

        com_added, _ = self._merge_external_list(
            classified_com, com_flights, None, com_cat_counts, now, source_tag="adsb.lol", force_military=False
        )
        return mil_added, mil_merged, len(mil_items), len(other_items), com_added

    def _merge_feniks(self, mil_flights, com_flights, country_counts, cat_counts, com_cat_counts, now, force_feniks=False):
        """
        Fuse live Feniks/FR24 Indonesia flights into SkyGuard Military & Commercial lists.
        - Enriches existing OpenSky/ADSB.lol flights with real Origin/Destination, Airline IATA logo,
          Registration, Seat Capacity, and FR24 sub-source (Space-based ADS-B, Spidertracks, MLAT).
        - Adds FR24-exclusive flights (e.g. Papua pioneer aircraft & satellite-tracked flights).
        """
        raw_items = self.feniks.fetch_aircraft(force=force_feniks)
        if not raw_items:
            return 0, 0, 0

        # Build fast lookup maps on existing flights
        all_existing = mil_flights + com_flights
        by_cs = {}
        by_reg = {}
        for f in all_existing:
            cs = str(f.get("callsign") or "").strip().upper()
            if cs and cs != "NO CALL":
                by_cs[cs] = f
            reg = str(f.get("registration") or "").strip().upper()
            if reg:
                by_reg[reg] = f

        added = 0
        merged = 0
        for item in raw_items:
            lat = item.get("latitude")
            lon = item.get("longitude")
            if lat is None or lon is None:
                continue
            try:
                lat = float(lat)
                lon = float(lon)
            except (TypeError, ValueError):
                continue
            if not is_inside_indonesia_box(lat, lon):
                continue
            in_fir_indo, fir_name = self.fir_checker.check_point(lat, lon)
            if not in_fir_indo:
                continue

            cs = str(item.get("callsign") or item.get("flight_number") or "").strip().upper()
            reg = str(item.get("registration") or "").strip().upper()
            fid = str(item.get("id") or "").strip()
            alt_ft = int(item.get("altitude") or 0)
            spd_kts = int(item.get("speed") or 0)
            hdg = int(item.get("heading") or 0)
            vrate = int(item.get("vertical_speed") or 0)
            on_ground = bool(item.get("on_ground"))
            squawk = str(item.get("squawk") or "").strip()
            ac_type = str(item.get("aircraft_type") or "").strip().upper()
            airline = str(item.get("airline") or "").strip()
            airline_iata = str(item.get("airline_iata") or "").strip().upper()
            seat_cap = str(item.get("seat_capacity") or "").strip()
            seat_max = int(item.get("seat_capacity_max") or 0)
            sub_src = str(item.get("data_source") or "FR24").strip()
            orig_code = str(item.get("origin") or "").strip().upper()
            orig_name = str(item.get("origin_name") or "").strip()
            dest_code = str(item.get("destination") or "").strip().upper()
            dest_name = str(item.get("destination_name") or "").strip()

            orig_disp = f"[{orig_code}] {orig_name}".strip() if (orig_code and orig_code != "N/A") else ""
            dest_disp = f"[{dest_code}] {dest_name}".strip() if (dest_code and dest_code != "N/A") else ""

            # Try matching existing aircraft (callsign -> registration -> tight proximity)
            existing = (by_cs.get(cs) if cs else None) or (by_reg.get(reg) if reg else None)
            if existing is None:
                for ef in all_existing:
                    elat, elon = ef.get("lat"), ef.get("lon")
                    if elat is not None and elon is not None:
                        if abs(elat - lat) < 0.035 and abs(elon - lon) < 0.035:
                            ealt = ef.get("alt_ft") or 0
                            if abs(ealt - alt_ft) < 1500:
                                existing = ef
                                break

            if existing is not None:
                if "fr24" not in (existing.get("data_source") or "").lower():
                    existing["data_source"] = f"{existing.get('data_source', 'opensky')}+fr24"
                if airline_iata and not existing.get("airline_iata"):
                    existing["airline_iata"] = airline_iata
                if seat_cap and not existing.get("seat_capacity"):
                    existing["seat_capacity"] = seat_cap
                    existing["seat_capacity_max"] = seat_max
                if reg:
                    if not existing.get("registration"):
                        existing["registration"] = reg
                    if not existing.get("reg"):
                        existing["reg"] = reg
                if sub_src:
                    existing["fr24_sub_source"] = sub_src
                if orig_disp and ("Unknown" in (existing.get("origin") or "") or not existing.get("origin")):
                    existing["origin"] = orig_disp
                if dest_disp and ("In Flight" in (existing.get("destination") or "") or "Sortie" in (existing.get("destination") or "") or not existing.get("destination")):
                    existing["destination"] = dest_disp
                if airline and airline != "Unknown Airline" and ("Operator" in (existing.get("operator") or "") or not existing.get("operator")):
                    existing["operator"] = airline
                merged += 1
                continue

            # Brand-new aircraft exclusively from Feniks/FR24
            is_mil = bool(item.get("is_military"))
            fn_cat = str(item.get("category") or "commercial").lower()
            if fn_cat == "helicopter":
                sg_cat = "helicopter"
            elif is_mil:
                if ac_type in ("F16", "F15", "F18", "F35", "SU27", "SU30", "T50", "HAWK"):
                    sg_cat = "fighter"
                elif ac_type in ("C130", "C30J", "C17", "A400", "C295", "CN35", "C212"):
                    sg_cat = "transport"
                elif ac_type in ("ANKA", "MQ9", "RQ4"):
                    sg_cat = "drone"
                else:
                    sg_cat = "military_general"
            elif fn_cat == "small":
                sg_cat = "turboprop" if ac_type in ("AT72", "AT75", "AT76", "DH8D", "DHC6", "C208", "K100") else "light_aircraft"
            else:
                if ac_type in ("A388", "B748", "B744", "B77W", "B772", "A359", "A35K", "B788", "B789", "A332", "A333", "A339"):
                    sg_cat = "heavy"
                else:
                    sg_cat = "airline"

            country = str(item.get("military_country") or "").strip() or ("Indonesia" if reg.startswith("PK-") or in_fir_indo else "International")
            detections, max_sev, is_emg, emg_type = detect_flight_anomalies(
                squawk=squawk, vert_rate_fpm=vrate, speed_kts=spd_kts, alt_ft=alt_ft,
                on_ground=on_ground, spi=False, callsign=cs, is_military=is_mil,
                country=country, in_fir_indo=in_fir_indo
            )

            icao_key = f"fr24_{fid}" if fid else f"fr24_{cs or added}"
            flight_obj = {
                "icao24": icao_key.lower(),
                "callsign": cs or reg or "NO CALL",
                "flight_number": str(item.get("flight_number") or "").strip(),
                "country": country,
                "lat": round(lat, 5),
                "lon": round(lon, 5),
                "alt_ft": alt_ft,
                "speed_kts": spd_kts,
                "heading": hdg,
                "vert_rate_fpm": vrate,
                "on_ground": on_ground,
                "squawk": squawk or "---",
                "registration": reg,
                "reg": reg,
                "type_code": ac_type or "N/A",
                "desc": f"{ac_type} ({airline})" if (ac_type and airline and airline != "Unknown Airline") else (ac_type or "Aircraft"),
                "operator": airline if (airline and airline != "Unknown Airline") else f"{country} Operator",
                "airline_iata": airline_iata,
                "seat_capacity": seat_cap,
                "seat_capacity_max": seat_max,
                "fr24_sub_source": sub_src,
                "category": sg_cat,
                "is_military": is_mil,
                "is_commercial": not is_mil,
                "flight_type": "military" if is_mil else "commercial",
                "in_fir_indonesia": in_fir_indo,
                "fir_name": fir_name,
                "origin": orig_disp or "Unknown Origin",
                "destination": dest_disp or "In Flight",
                "has_detection": len(detections) > 0,
                "detections": detections,
                "max_severity": max_sev,
                "is_emergency": is_emg,
                "emergency_type": emg_type,
                "data_source": "fr24"
            }

            if is_mil:
                mil_flights.append(flight_obj)
                if country_counts is not None:
                    country_counts[country] = country_counts.get(country, 0) + 1
                if cat_counts is not None:
                    cat_counts[sg_cat] = cat_counts.get(sg_cat, 0) + 1
            else:
                com_flights.append(flight_obj)
                if com_cat_counts is not None:
                    com_cat_counts[sg_cat] = com_cat_counts.get(sg_cat, 0) + 1
            added += 1

        return added, merged, len(raw_items)

    def refresh_pushbuild_only(self, force=True):
        """Force refresh secondary sources (Pushbuild + ADSB.lol + Feniks/FR24) and merge into cached flights."""
        with self.lock:
            now = time.time()
            mil_flights = [f for f in self.cached_flights if f.get("data_source") not in ("pushbuild", "adsb.lol", "pushbuild+adsb.lol", "fr24")]
            for f in mil_flights:
                f["data_source"] = "opensky"

            com_flights = [f for f in self.cached_all_flights if not f.get("is_military") and f.get("data_source") not in ("adsb.lol", "fr24")]
            for f in com_flights:
                f["data_source"] = "opensky"

            country_counts = {}
            cat_counts = {}
            for f in mil_flights:
                country_counts[f["country"]] = country_counts.get(f["country"], 0) + 1
                cat_counts[f["category"]] = cat_counts.get(f["category"], 0) + 1

            com_cat_counts = {}
            for f in com_flights:
                com_cat_counts[f["category"]] = com_cat_counts.get(f["category"], 0) + 1

            opensky_mil_count = len(mil_flights)
            pb_added, pb_merged, pb_total = self._merge_pushbuild_into_military(
                mil_flights, country_counts, cat_counts, now, force_pushbuild=force
            )
            lol_mil_added, lol_mil_merged, lol_mil_total, lol_indo_total, lol_com_added = self._merge_adsblol(
                mil_flights, com_flights, country_counts, cat_counts, com_cat_counts, now, force_adsblol=force
            )
            fn_added, fn_merged, fn_total = self._merge_feniks(
                mil_flights, com_flights, country_counts, cat_counts, com_cat_counts, now, force_feniks=force
            )
            self.source_stats = {
                "opensky_military": opensky_mil_count,
                "pushbuild_military": pb_total,
                "pushbuild_added": pb_added,
                "pushbuild_merged": pb_merged,
                "adsblol_military": lol_mil_total,
                "adsblol_added": lol_mil_added,
                "adsblol_merged": lol_mil_merged,
                "adsblol_indonesia": lol_indo_total,
                "adsblol_com_added": lol_com_added,
                "feniks_total": fn_total,
                "feniks_added": fn_added,
                "feniks_merged": fn_merged,
                "feniks_online": self.feniks.is_online
            }

            mil_flights.sort(key=lambda x: (x["in_fir_indonesia"], not x["on_ground"], x["alt_ft"] or 0), reverse=True)
            com_flights.sort(key=lambda x: (x["in_fir_indonesia"], not x["on_ground"], x["alt_ft"] or 0), reverse=True)
            all_flights = mil_flights + com_flights

            self.cached_flights = mil_flights
            self.cached_all_flights = all_flights

            sources_info = {
                "opensky_military": opensky_mil_count,
                "pushbuild_military": pb_total,
                "pushbuild_added": pb_added,
                "pushbuild_merged": pb_merged,
                "pushbuild_configured": bool(self.pushbuild.api_key),
                "pushbuild_last_error": self.pushbuild.last_error,
                "adsblol_military": lol_mil_total,
                "adsblol_added": lol_mil_added,
                "adsblol_merged": lol_mil_merged,
                "adsblol_indonesia": lol_indo_total,
                "adsblol_com_added": lol_com_added,
                "adsblol_last_error": self.adsblol.last_error
            }
            if self.cached_stats:
                self.cached_stats["total_military"] = len(mil_flights)
                self.cached_stats["airborne"] = sum(1 for f in mil_flights if not f["on_ground"])
                self.cached_stats["on_ground"] = sum(1 for f in mil_flights if f["on_ground"])
                self.cached_stats["in_fir_indonesia"] = sum(1 for f in mil_flights if f["in_fir_indonesia"])
                self.cached_stats["categories"] = cat_counts
                self.cached_stats["top_countries"] = sorted(country_counts.items(), key=lambda x: x[1], reverse=True)[:8]
                self.cached_stats["sources"] = sources_info
            if self.cached_all_stats:
                self.cached_all_stats["total_military"] = len(mil_flights)
                self.cached_all_stats["total_commercial"] = len(com_flights)
                self.cached_all_stats["total_all"] = len(all_flights)
                self.cached_all_stats["military_categories"] = cat_counts
                self.cached_all_stats["commercial_categories"] = com_cat_counts
                self.cached_all_stats["sources"] = sources_info

            return self.cached_flights, self.cached_stats

    def start_background_poller(self):
        """Starts the dedicated 1-door background worker thread."""
        if self.poller_running:
            return
        self.poller_running = True
        self.poller_thread = threading.Thread(target=self._background_poller_loop, name="SkyGuard-Poller", daemon=True)
        self.poller_thread.start()
        cur_int, cur_mode, cur_timing = get_current_poll_schedule(self.opensky_remaining)
        print(f"[INGESTOR] Centralized 1-pintu background poller started ({cur_mode}: {cur_int}s, WIB: {cur_timing['wib_time']}, Reset: 07:00 WIB in {cur_timing['time_until_reset_str']}).")

    def _background_poller_loop(self):
        # Initial cold-start fetch
        try:
            self.fetch_from_opensky()
        except Exception as e:
            print(f"[INGESTOR ERROR] Initial cold-start fetch failed: {e}")

        while self.poller_running:
            try:
                now = time.time()
                elapsed = now - self.last_fetch_time
                active_interval, _, _ = get_current_poll_schedule(self.opensky_remaining)
                if elapsed >= active_interval:
                    self.fetch_from_opensky()
                elif (now - self.adsblol.last_fetch_time) >= self.adsblol.POLL_INTERVAL_SECONDS or (
                    self.pushbuild.api_key and (now - self.pushbuild.last_fetch_time) >= self.pushbuild.POLL_INTERVAL_SECONDS
                ):
                    self.refresh_pushbuild_only(force=False)
            except Exception as e:
                print(f"[INGESTOR ERROR] Background loop error: {e}")
            time.sleep(1)

    def fetch_route_for_aircraft(self, icao):
        """Fetch historical flight schedule/airports for origin and destination with quota protection"""
        icao_clean = icao.lower().strip()
        now = int(time.time())

        # 1. Check in-memory cache (RAM)
        cached = self.route_cache.get(icao_clean)
        if cached and (now - cached.get("cached_time", 0)) < 7200:
            return cached

        # 2. Check persistent SQLite cache (preserves route across server restarts)
        if self.db:
            db_route = self.db.get_route(icao_clean)
            if db_route and (now - db_route.get("cached_time", 0)) < 86400:
                self.route_cache[icao_clean] = db_route
                return db_route

        origin_airport = None
        dest_airport = None
        origin_display = "Tactical / Unknown Origin"
        dest_display = "Tactical Sortie / In Flight"

        # Check quota headroom before querying OpenSky for routes
        if self.daily_requests_count < (DAILY_QUOTA_LIMIT - 50) and self._check_and_increment_quota():
            token = self.auth.get_token()
            headers = {"User-Agent": "SkyGuard-Military-Radar/1.0"}
            if token:
                headers["Authorization"] = f"Bearer {token}"

            begin = now - 86400  # past 24h
            url = f"https://opensky-network.org/api/flights/aircraft?icao24={icao_clean}&begin={begin}&end={now}"
            req = urllib.request.Request(url, headers=headers)

            try:
                with urllib.request.urlopen(req, timeout=10, context=_SSL_CTX) as resp:
                    flights_history = json.loads(resp.read().decode("utf-8"))
                    if flights_history:
                        # Pick latest flight
                        latest = flights_history[-1]
                        dep_code = latest.get("estDepartureAirport")
                        arr_code = latest.get("estArrivalAirport")

                        if dep_code:
                            origin_airport = self.airport_service.get_airport(dep_code)
                            origin_display = f"[{dep_code}] {origin_airport['name']} ({origin_airport['city'] or origin_airport['country']})"
                        if arr_code:
                            dest_airport = self.airport_service.get_airport(arr_code)
                            dest_display = f"[{arr_code}] {dest_airport['name']} ({dest_airport['city'] or dest_airport['country']})"
            except Exception as e:
                print(f"[ROUTE WARN] OpenSky flight history lookup failed for {icao_clean}: {e}")

        # If origin still unknown, estimate from initial trail point using local 29,311 airport DB
        trail = self.trails.get(icao_clean, [])
        if not origin_airport and trail:
            init_lat, init_lon = trail[0][0], trail[0][1]
            nearest = self.airport_service.find_nearest(init_lat, init_lon, max_km=80)
            if nearest:
                origin_airport = nearest
                origin_display = f"Near [{nearest['icao']}] {nearest['name']} (~{nearest['distance_km']}km)"

        route_result = {
            "status": "success",
            "icao24": icao.upper(),
            "has_route": bool(origin_airport or dest_airport),
            "origin": origin_airport,
            "origin_display": origin_display,
            "destination": dest_airport,
            "dest_display": dest_display,
            "cached_time": now
        }

        self.route_cache[icao_clean] = route_result
        if self.db:
            self.db.save_route(icao_clean, route_result)

        # Update in cached_flights and cached_all_flights if present
        for f in self.cached_flights:
            if f["icao24"].lower() == icao_clean:
                f["origin"] = origin_display
                f["destination"] = dest_display
                break
        for f in self.cached_all_flights:
            if f["icao24"].lower() == icao_clean:
                f["origin"] = origin_display
                f["destination"] = dest_display
                break

        return route_result

    def _infer_category_from_callsign(self, callsign):
        cs = callsign.upper()
        if cs.startswith(("RCH", "REACH", "CFC", "ASY")):
            return "transport"
        if cs.startswith(("VIPER", "COBRA", "HAWK", "TOPCAT", "BONE", "DOOM")):
            return "fighter"
        if cs.startswith(("FORTE", "SENTRY", "SNOOP", "HOMER")):
            return "recon"
        if cs.startswith(("REAPER", "PREDTR")):
            return "drone"
        return "military_general"

    def get_trail(self, icao):
        return self.trails.get(icao.lower(), [])

    # Comprehensive ICAO Aircraft Type Code -> Wikipedia Article mapping for guaranteed reference photos
    ICAO_TYPE_WIKI_MAP = {
        # Commercial Narrowbody
        "A318": "Airbus A318", "A319": "Airbus A319", "A320": "Airbus A320 family",
        "A321": "Airbus A321", "A19N": "Airbus A320neo family", "A20N": "Airbus A320neo family",
        "A21N": "Airbus A321neo", "BCS1": "Airbus A220", "BCS3": "Airbus A220",
        "B732": "Boeing 737", "B733": "Boeing 737 Classic", "B734": "Boeing 737 Classic",
        "B735": "Boeing 737 Classic", "B736": "Boeing 737 Next Generation",
        "B737": "Boeing 737 Next Generation", "B738": "Boeing 737 Next Generation",
        "B739": "Boeing 737 Next Generation", "B37M": "Boeing 737 MAX",
        "B38M": "Boeing 737 MAX", "B39M": "Boeing 737 MAX", "B3XM": "Boeing 737 MAX",
        "B752": "Boeing 757", "B753": "Boeing 757",
        "C919": "Comac C919", "AJ27": "Comac C909", "ARJ2": "Comac C909",
        # Commercial Widebody & Freighters
        "A306": "Airbus A300", "A310": "Airbus A310", "A332": "Airbus A330",
        "A333": "Airbus A330", "A338": "Airbus A330neo", "A339": "Airbus A330neo",
        "A343": "Airbus A340", "A346": "Airbus A340", "A359": "Airbus A350",
        "A35K": "Airbus A350", "A388": "Airbus A380",
        "B744": "Boeing 747-400", "B748": "Boeing 747-8", "B762": "Boeing 767",
        "B763": "Boeing 767", "B764": "Boeing 767", "B772": "Boeing 777",
        "B773": "Boeing 777", "B77L": "Boeing 777", "B77W": "Boeing 777",
        "B788": "Boeing 787 Dreamliner", "B789": "Boeing 787 Dreamliner", "B78X": "Boeing 787 Dreamliner",
        "MD11": "McDonnell Douglas MD-11", "DC10": "McDonnell Douglas DC-10",
        # Regional Turboprops & Jets (Heavy in Indonesia)
        "AT43": "ATR 42", "AT45": "ATR 42", "AT46": "ATR 42",
        "AT72": "ATR 72", "AT75": "ATR 72", "AT76": "ATR 72",
        "DH8A": "De Havilland Canada Dash 8", "DH8B": "De Havilland Canada Dash 8",
        "DH8C": "De Havilland Canada Dash 8", "DH8D": "De Havilland Canada Dash 8",
        "DHC6": "De Havilland Canada DHC-6 Twin Otter", "DHC7": "De Havilland Canada Dash 7",
        "CRJ2": "Bombardier CRJ100/200", "CRJ7": "Bombardier CRJ700 series",
        "CRJ9": "Bombardier CRJ700 series", "CRJX": "Bombardier CRJ700 series",
        "E170": "Embraer E-Jet family", "E175": "Embraer E-Jet family",
        "E190": "Embraer E-Jet family", "E195": "Embraer E-Jet family",
        "E290": "Embraer E-Jet E2 family", "E295": "Embraer E-Jet E2 family",
        "F50": "Fokker 50", "F70": "Fokker 70", "F100": "Fokker 100",
        "SF34": "Saab 340", "SB20": "Saab 2000", "JS32": "British Aerospace Jetstream",
        "B190": "Beechcraft 1900", "BE20": "Beechcraft Super King Air", "B350": "Beechcraft Super King Air",
        "C208": "Cessna 208 Caravan", "K100": "Daher Kodiak", "PC6T": "Pilatus PC-6 Porter",
        "PC12": "Pilatus PC-12", "PC24": "Pilatus PC-24", "L410": "Let L-410 Turbolet",
        # Business Jets & VIP / Government
        "C700": "Cessna Citation Longitude", "C68A": "Cessna Citation Latitude",
        "C680": "Cessna Citation Sovereign", "C56X": "Cessna Citation Excel",
        "C560": "Cessna Citation V", "C550": "Cessna Citation II", "C525": "Cessna CitationJet",
        "C25A": "Cessna CitationJet", "C25B": "Cessna CitationJet", "C25C": "Cessna CitationJet",
        "C750": "Cessna Citation X", "CL30": "Bombardier Challenger 300", "CL35": "Bombardier Challenger 300",
        "CL60": "Bombardier Challenger 600 series", "GLEX": "Bombardier Global Express",
        "GL5T": "Bombardier Global Express", "GL7T": "Bombardier Global 7500",
        "GLF4": "Gulfstream IV", "GLF5": "Gulfstream V", "GLF6": "Gulfstream G650",
        "G280": "Gulfstream G280", "GA5C": "Gulfstream G500/G600", "GA6C": "Gulfstream G500/G600",
        "GA7C": "Gulfstream G700", "F900": "Dassault Falcon 900", "FA7X": "Dassault Falcon 7X",
        "FA8X": "Dassault Falcon 8X", "F2TH": "Dassault Falcon 2000", "E35L": "Embraer Legacy 600",
        "E55P": "Embraer Phenom 300", "E50P": "Embraer Phenom 100", "E550": "Embraer Legacy 450/500",
        "LJ45": "Learjet 45", "LJ60": "Learjet 60", "LJ75": "Learjet 70/75",
        "H25B": "British Aerospace 125", "HA4T": "Hawker 4000", "HDJT": "Honda HA-420 HondaJet",
        # Military Fighters, Trainers & Bombers
        "F16": "General Dynamics F-16 Fighting Falcon", "F15": "McDonnell Douglas F-15 Eagle",
        "F18": "McDonnell Douglas F/A-18 Hornet", "F18S": "Boeing F/A-18E/F Super Hornet",
        "F22": "Lockheed Martin F-22 Raptor", "F35": "Lockheed Martin F-35 Lightning II",
        "SU27": "Sukhoi Su-27", "SU30": "Sukhoi Su-30", "SU35": "Sukhoi Su-35",
        "RFAL": "Dassault Rafale", "EUFI": "Eurofighter Typhoon", "GRIP": "Saab JAS 39 Gripen",
        "T50": "KAI T-50 Golden Eagle", "HAWK": "BAE Systems Hawk", "EMB3": "Embraer EMB 314 Super Tucano",
        "E314": "Embraer EMB 314 Super Tucano", "KT1": "KAI KT-1 Woongbi", "G120": "Grob G 120TP",
        "B52": "Boeing B-52 Stratofortress", "B1": "Rockwell B-1 Lancer", "B2": "Northrop B-2 Spirit",
        # Military Transport, Tanker & Recon/Maritime Patrol
        "C130": "Lockheed C-130 Hercules", "C30J": "Lockheed Martin C-130J Super Hercules",
        "A400": "Airbus A400M Atlas", "C17": "Boeing C-17 Globemaster III",
        "C5M": "Lockheed C-5 Galaxy", "C2": "Grumman C-2 Greyhound",
        "C295": "Airbus C295", "CN35": "CASA/IPTN CN-235", "C212": "CASA C-212 Aviocar",
        "NC21": "CASA C-212 Aviocar", "A330": "Airbus A330 MRTT", "K35R": "Boeing KC-135 Stratotanker",
        "KC46": "Boeing KC-46 Pegasus", "KC10": "McDonnell Douglas KC-10 Extender",
        "P8": "Boeing P-8 Poseidon", "P3": "Lockheed P-3 Orion", "E3TF": "Boeing E-3 Sentry",
        "E737": "Boeing E-7 Wedgetail", "R135": "Boeing RC-135", "U2": "Lockheed U-2",
        "RQ4": "Northrop Grumman RQ-4 Global Hawk", "MQ9": "General Atomics MQ-9 Reaper",
        "ANKA": "TAI Anka", "V22": "Bell Boeing V-22 Osprey", "IL76": "Ilyushin Il-76",
        "AN12": "Antonov An-12", "AN26": "Antonov An-26", "Y20": "Xi'an Y-20",
        # Helicopters (Military & Civil)
        "H225": "Eurocopter EC225 Super Puma", "EC25": "Eurocopter EC225 Super Puma",
        "AS32": "Eurocopter AS332 Super Puma", "AS65": "Eurocopter AS365 Dauphin",
        "AS50": "Eurocopter AS350 Écureuil", "AS55": "Eurocopter AS355 Écureuil 2",
        "EC35": "Eurocopter EC135", "EC45": "Eurocopter EC145", "EC55": "Eurocopter EC155",
        "EC75": "Airbus Helicopters H175", "B412": "Bell 412", "B212": "Bell 212",
        "B407": "Bell 407", "B429": "Bell 429 GlobalRanger", "B06": "Bell 206", "UH1": "Bell UH-1 Iroquois",
        "S70": "Sikorsky UH-60 Black Hawk", "H60": "Sikorsky UH-60 Black Hawk",
        "S76": "Sikorsky S-76", "S92": "Sikorsky S-92", "AW39": "AgustaWestland AW139",
        "A139": "AgustaWestland AW139", "A169": "AgustaWestland AW169", "A189": "AgustaWestland AW189",
        "H47": "Boeing CH-47 Chinook", "H64": "Boeing AH-64 Apache", "MI8": "Mil Mi-8",
        "MI17": "Mil Mi-17", "MI35": "Mil Mi-24", "BO05": "MBB Bo 105", "BK17": "MBB/Kawasaki BK 117",
        "R44": "Robinson R44", "R66": "Robinson R66",
        # General Aviation / Light
        "C172": "Cessna 172", "C152": "Cessna 152", "C182": "Cessna 182 Skylane",
        "PA28": "Piper PA-28 Cherokee", "PA34": "Piper PA-34 Seneca", "DA40": "Diamond DA40 Diamond Star",
        "DA42": "Diamond DA42 Twin Star", "SR22": "Cirrus SR22", "P06T": "Tecnam P2006T",
    }

    CATEGORY_WIKI_MAP = {
        "fighter": "General Dynamics F-16 Fighting Falcon",
        "bomber": "Boeing B-52 Stratofortress",
        "transport": "Lockheed C-130 Hercules",
        "cargo_tanker": "Lockheed C-130 Hercules",
        "tanker": "Airbus A330 MRTT",
        "helicopter": "Eurocopter EC225 Super Puma",
        "recon": "Boeing P-8 Poseidon",
        "drone": "General Atomics MQ-9 Reaper",
        "military_general": "Airbus C295",
        "heavy": "Boeing 777",
        "airline": "Boeing 737 Next Generation",
        "commercial": "Airbus A320 family",
        "turboprop": "ATR 72",
        "business_jet": "Cessna Citation Longitude",
        "light_aircraft": "Cessna 208 Caravan",
    }

    def _http_get_json(self, url, timeout=5):
        headers = {
            "User-Agent": "SkyGuard-Flight-Tracker/2.0 (https://github.com/ujangsprr/skyguard-adsb)",
            "Accept": "application/json",
        }
        req = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(req, timeout=timeout, context=_SSL_CTX) as resp:
            return json.loads(resp.read().decode("utf-8", errors="ignore"))

    def _fetch_planespotters(self, icao_hex="", reg=""):
        if icao_hex:
            try:
                data = self._http_get_json(f"https://api.planespotters.net/pub/photos/hex/{icao_hex}", timeout=5)
                photos = data.get("photos") or []
                if photos:
                    p = photos[0]
                    lg = p.get("thumbnail_large", {}).get("src") or p.get("thumbnail", {}).get("src")
                    if lg:
                        return {
                            "status": "success", "has_photo": True,
                            "thumbnail": p.get("thumbnail", {}).get("src") or lg,
                            "large": lg,
                            "photographer": p.get("photographer", "Planespotters"),
                            "source": "Planespotters",
                            "match_type": "exact",
                            "link": p.get("link") or lg,
                        }
            except Exception:
                pass

        if reg:
            try:
                data = self._http_get_json(
                    f"https://api.planespotters.net/pub/photos/reg/{urllib.parse.quote(reg)}", timeout=5
                )
                photos = data.get("photos") or []
                if photos:
                    p = photos[0]
                    lg = p.get("thumbnail_large", {}).get("src") or p.get("thumbnail", {}).get("src")
                    if lg:
                        return {
                            "status": "success", "has_photo": True,
                            "thumbnail": p.get("thumbnail", {}).get("src") or lg,
                            "large": lg,
                            "photographer": p.get("photographer", "Planespotters"),
                            "source": "Planespotters",
                            "match_type": "exact",
                            "link": p.get("link") or lg,
                        }
            except Exception:
                pass
        return None

    def _fetch_airport_data(self, icao_hex="", reg=""):
        queries = []
        if icao_hex:
            queries.append(f"https://airport-data.com/api/ac_thumb.json?m={urllib.parse.quote(icao_hex)}&n=1")
        if reg:
            queries.append(f"https://airport-data.com/api/ac_thumb.json?r={urllib.parse.quote(reg)}&n=1")
        for url in queries:
            try:
                data = self._http_get_json(url, timeout=5)
                items = data.get("data") or []
                if items and items[0].get("image"):
                    img = items[0]["image"]
                    # Upgrade small /thumbnails/ path to larger version if available, keep thumb as fallback
                    large = img.replace("/thumbnails/", "/small/") if "/thumbnails/" in img else img
                    return {
                        "status": "success", "has_photo": True,
                        "thumbnail": img,
                        "large": large,
                        "photographer": items[0].get("photographer") or "Airport-Data",
                        "source": "Airport-Data",
                        "match_type": "exact",
                        "link": items[0].get("link") or large,
                    }
            except Exception:
                pass
        return None

    def _fetch_wikimedia_commons(self, query_text, match_type="exact"):
        if not query_text:
            return None
        try:
            q = urllib.parse.quote(query_text)
            url = (
                f"https://commons.wikimedia.org/w/api.php?action=query&generator=search"
                f"&gsrsearch={q}&gsrnamespace=6&gsrlimit=4"
                f"&prop=imageinfo&iiprop=url|mime|extmetadata&iiurlwidth=800&format=json"
            )
            data = self._http_get_json(url, timeout=5)
            pages = (data.get("query") or {}).get("pages") or {}
            for page in pages.values():
                infos = page.get("imageinfo") or []
                if not infos:
                    continue
                info = infos[0]
                mime = (info.get("mime") or "").lower()
                if mime not in ("image/jpeg", "image/png", "image/webp"):
                    continue
                thumb = info.get("thumburl") or info.get("url")
                if not thumb:
                    continue
                artist_html = ((info.get("extmetadata") or {}).get("Artist") or {}).get("value", "")
                artist = re.sub(r"<[^>]+>", "", artist_html).strip()[:40] or "Wikimedia Commons"
                return {
                    "status": "success", "has_photo": True,
                    "thumbnail": thumb,
                    "large": thumb,
                    "photographer": artist,
                    "source": "Wikimedia Commons",
                    "match_type": match_type,
                    "link": info.get("descriptionurl") or thumb,
                }
        except Exception:
            pass
        return None

    def _fetch_wikipedia_page_photo(self, title, match_type="model"):
        if not title:
            return None
        try:
            slug = urllib.parse.quote(title.replace(" ", "_"))
            url = f"https://en.wikipedia.org/api/rest_v1/page/summary/{slug}"
            data = self._http_get_json(url, timeout=5)
            thumb = (data.get("thumbnail") or {}).get("source")
            orig = (data.get("originalimage") or {}).get("source")
            # Prefer a reasonable ~800px thumbnail for fast loading
            if thumb and "/px-" not in thumb:
                img_url = re.sub(r"/\d+px-", "/800px-", thumb)
            else:
                img_url = thumb or orig
            if img_url and not img_url.lower().endswith(".svg"):
                page_url = ((data.get("content_urls") or {}).get("desktop") or {}).get("page") or img_url
                return {
                    "status": "success", "has_photo": True,
                    "thumbnail": thumb or img_url,
                    "large": img_url,
                    "photographer": data.get("title") or title,
                    "source": "Wikipedia",
                    "match_type": match_type,
                    "link": page_url,
                }
        except Exception:
            pass
        return None

    def _fetch_wikipedia_search_photo(self, search_query, match_type="model"):
        if not search_query:
            return None
        try:
            q = urllib.parse.quote(f"{search_query} aircraft")
            url = (
                f"https://en.wikipedia.org/w/api.php?action=query&generator=search"
                f"&gsrsearch={q}&gsrlimit=3&prop=pageimages|info&inprop=url"
                f"&pithumbsize=800&format=json"
            )
            data = self._http_get_json(url, timeout=5)
            pages = (data.get("query") or {}).get("pages") or {}
            # Sort by search index so best match wins
            for page in sorted(pages.values(), key=lambda x: x.get("index", 99)):
                thumb = (page.get("thumbnail") or {}).get("source")
                if thumb and not thumb.lower().endswith(".svg"):
                    return {
                        "status": "success", "has_photo": True,
                        "thumbnail": thumb,
                        "large": thumb,
                        "photographer": page.get("title") or search_query,
                        "source": "Wikipedia",
                        "match_type": match_type,
                        "link": page.get("fullurl") or thumb,
                    }
        except Exception:
            pass
        return None

    def fetch_aircraft_photo(self, icao, reg="", type_code="", model="", category=""):
        """
        Multi-provider aircraft photo resolver (6 providers):
          Tier 1 (Exact Airframe): Planespotters -> Airport-Data -> HexDB enrichment -> Wikimedia Commons (reg)
          Tier 2 (Exact Model):    Wikipedia ICAO Type Map -> Wikipedia Dynamic Search -> Wikimedia Commons (model)
          Tier 3 (Category):       Wikipedia Category Reference Photo (ensures virtually 100% coverage)
        """
        icao_clean = (icao or "").lower().strip()
        reg_clean = (reg or "").strip().upper()
        type_clean = (type_code or "").strip().upper()
        model_clean = (model or "").strip()
        cat_clean = (category or "").strip().lower()

        # Validate real 6-hex ICAO24 (exclude synthetic fr24_*, pb_*, etc.)
        is_valid_hex = bool(re.fullmatch(r"[0-9a-f]{6}", icao_clean))
        hex_arg = icao_clean if is_valid_hex else ""

        if reg_clean in ("N/A", "NONE", "UNKNOWN", "---"):
            reg_clean = ""
        if type_clean in ("N/A", "NONE", "UNKNOWN", "---", "AIRCRAFT"):
            type_clean = ""

        cache_key = f"{icao_clean}|{reg_clean}|{type_clean}|{cat_clean}"
        if cache_key in self.photo_cache:
            return self.photo_cache[cache_key]

        # ---- TIER 1: Exact Airframe Photo (Planespotters + Airport-Data + HexDB + Wikimedia Reg) ----
        res = self._fetch_planespotters(hex_arg, reg_clean)
        if res:
            self.photo_cache[cache_key] = res
            return res

        res = self._fetch_airport_data(hex_arg, reg_clean)
        if res:
            self.photo_cache[cache_key] = res
            return res

        # Enrich missing reg/type from HexDB.io if we have a real 6-hex ICAO
        if hex_arg and (not reg_clean or not type_clean):
            try:
                hdb = self._http_get_json(f"https://hexdb.io/api/v1/aircraft/{hex_arg}", timeout=4)
                if isinstance(hdb, dict):
                    if not reg_clean and hdb.get("Registration"):
                        reg_clean = str(hdb["Registration"]).strip().upper()
                    if not type_clean and hdb.get("ICAOTypeCode"):
                        type_clean = str(hdb["ICAOTypeCode"]).strip().upper()
                    if not model_clean and hdb.get("Type"):
                        model_clean = str(hdb["Type"]).strip()
                    if reg_clean:
                        res = self._fetch_planespotters("", reg_clean) or self._fetch_airport_data("", reg_clean)
                        if res:
                            self.photo_cache[cache_key] = res
                            return res
            except Exception:
                pass

        # Wikimedia Commons exact registration lookup (great for TNI AU, Polri, regional carriers)
        if reg_clean and len(reg_clean) >= 4:
            res = self._fetch_wikimedia_commons(f'"{reg_clean}" aircraft', match_type="exact")
            if res:
                self.photo_cache[cache_key] = res
                return res

        # ---- TIER 2: Exact Aircraft Type / Model Reference Photo (cached per type_code) ----
        if type_clean:
            type_cache_key = f"__type__|{type_clean}"
            if type_cache_key in self.photo_cache:
                res = self.photo_cache[type_cache_key]
                self.photo_cache[cache_key] = res
                return res

            wiki_title = self.ICAO_TYPE_WIKI_MAP.get(type_clean)
            if wiki_title:
                res = self._fetch_wikipedia_page_photo(wiki_title, match_type="model")
                if res:
                    self.photo_cache[type_cache_key] = res
                    self.photo_cache[cache_key] = res
                    return res

        # Clean model name (strip parenthetical airline/military tags like "C700 (Military / Government)")
        clean_model = re.sub(r"\s*\([^)]*\)", "", model_clean).strip()
        if clean_model and clean_model.lower() not in ("aircraft", "military", "commercial", "unknown", "n/a"):
            model_cache_key = f"__model__|{clean_model.lower()}"
            if model_cache_key in self.photo_cache:
                res = self.photo_cache[model_cache_key]
                self.photo_cache[cache_key] = res
                return res

            res = (
                self._fetch_wikipedia_search_photo(clean_model, match_type="model")
                or self._fetch_wikimedia_commons(f"{clean_model} aircraft", match_type="model")
            )
            if res:
                self.photo_cache[model_cache_key] = res
                self.photo_cache[cache_key] = res
                return res

        if type_clean:
            res = (
                self._fetch_wikipedia_search_photo(type_clean, match_type="model")
                or self._fetch_wikimedia_commons(f"{type_clean} aircraft", match_type="model")
            )
            if res:
                self.photo_cache[f"__type__|{type_clean}"] = res
                self.photo_cache[cache_key] = res
                return res

        # ---- TIER 3: Category Reference Photo (ensures no aircraft is left without a photo) ----
        cat_title = self.CATEGORY_WIKI_MAP.get(cat_clean) or "Airbus A320 family"
        cat_cache_key = f"__cat__|{cat_title}"
        if cat_cache_key in self.photo_cache:
            res = self.photo_cache[cat_cache_key]
            self.photo_cache[cache_key] = res
            return res

        res = self._fetch_wikipedia_page_photo(cat_title, match_type="category")
        if res:
            self.photo_cache[cat_cache_key] = res
            self.photo_cache[cache_key] = res
            return res

        result = {"status": "success", "has_photo": False}
        self.photo_cache[cache_key] = result
        return result

def apply_flight_query_filters(flights, query_params):
    """Filter flight list based on query parameters."""
    if not query_params:
        return flights

    cat = query_params.get("category", [None])[0]
    mode = query_params.get("mode", [None])[0]
    in_fir = query_params.get("in_fir", [None])[0]
    emergency = query_params.get("emergency", [None])[0]
    country = query_params.get("country", [None])[0]
    source = query_params.get("source", [None])[0]
    q = query_params.get("q", query_params.get("search", [None]))[0]
    airborne = query_params.get("airborne", [None])[0]
    limit_str = query_params.get("limit", [None])[0]

    filtered = flights
    if mode == "military":
        filtered = [f for f in filtered if f.get("is_military")]
    elif mode == "commercial":
        filtered = [f for f in filtered if f.get("is_commercial")]

    if source:
        s_low = source.lower().strip()
        if s_low == "multi":
            filtered = [f for f in filtered if "+" in (f.get("data_source") or "")]
        elif s_low in ("opensky", "pushbuild", "adsb.lol"):
            filtered = [f for f in filtered if s_low in (f.get("data_source") or "opensky").lower()]

    if cat:
        c_low = cat.lower().strip()
        filtered = [f for f in filtered if (f.get("category") or "").lower() == c_low]

    if in_fir in ("true", "1", "yes"):
        filtered = [f for f in filtered if f.get("in_fir_indonesia")]

    if emergency in ("true", "1", "yes"):
        filtered = [f for f in filtered if f.get("is_emergency") or f.get("max_severity") in ("critical", "warning")]

    if country:
        c_low = country.lower().strip()
        filtered = [f for f in filtered if (f.get("country") or "").lower() == c_low]

    if airborne in ("true", "1"):
        filtered = [f for f in filtered if not f.get("on_ground")]
    elif airborne in ("false", "0"):
        filtered = [f for f in filtered if f.get("on_ground")]

    if q:
        q_low = q.lower().strip()
        filtered = [f for f in filtered if (
            q_low in (f.get("callsign") or "").lower() or
            q_low in (f.get("icao24") or "").lower() or
            q_low in (f.get("type_code") or "").lower() or
            q_low in (f.get("reg") or "").lower() or
            q_low in (f.get("operator") or "").lower() or
            q_low in (f.get("desc") or "").lower()
        )]

    if limit_str and limit_str.isdigit():
        filtered = filtered[:int(limit_str)]

    return filtered

class IndonesianNewsService:
    """
    Indonesian Aviation & Disaster News Service.
    Fetches live Indonesian news via Google News Indonesia RSS and resolves
    redirect links directly to original publisher URLs with in-memory caching.
    """

    DEFAULT_QUERIES = {
        "all": "(ruang udara OR pesawat OR helikopter OR drone OR satelit OR geospasial OR gempa bumi OR bencana alam) Indonesia when:14d",
        "plane": "(ruang udara OR FIR OR AirNav OR TNI AU OR jet tempur OR pesawat OR bandara OR radar penerbangan OR KNKT) Indonesia when:14d",
        "helo": "(helikopter OR drone OR UAV OR UCAV OR anti-drone OR pesawat nirawak OR Basarnas) Indonesia when:21d",
        "satellite": "(satelit OR geospasial OR penginderaan jauh OR citra satelit OR BRIN OR antariksa OR pemetaan GIS OR GNSS OR Starlink OR radar cuaca) Indonesia when:30d",
        "disaster": "(BMKG gempa OR tsunami OR erupsi gunung OR PVMBG OR BNPB banjir bandang OR tanah longsor OR karhutla OR cuaca ekstrem) Indonesia when:7d"
    }

    INTL_QUERIES = {
        "all": "(airspace OR military aircraft OR fighter jet OR helicopter OR UAV drone OR satellite OR geospatial OR earthquake OR volcanic eruption) when:7d",
        "plane": "(military aircraft OR fighter jet OR airspace interception OR aviation incident OR air traffic control OR radar surveillance) when:14d",
        "helo": "(military helicopter OR UAV OR combat drone OR counter-drone OR unmanned aerial vehicle OR eVTOL) when:14d",
        "satellite": "(reconnaissance satellite OR geospatial intelligence OR GEOINT OR Earth observation OR space launch OR Starlink OR GNSS) when:21d",
        "disaster": "(earthquake OR tsunami warning OR volcanic eruption OR typhoon OR cyclone OR severe storm aviation) when:7d"
    }

    INDONESIA_KEYWORDS = (
        "indonesia", "jakarta", "papua", "bali", "jawa", "sumatera", "sumatra", "kalimantan",
        "sulawesi", "ntt", "ntb", "maluku", "aceh", "riau", "jambi", "lampung", "banten",
        "yogyakarta", "jogja", "diy", "surabaya", "bandung", "medan", "makassar", "manado",
        "palembang", "semarang", "solo", "malang", "bogor", "depok", "bekasi", "tangerang",
        "lombok", "flores", "kupang", "ambon", "jayapura", "timika", "merauke", "sorong",
        "manokwari", "balikpapan", "samarinda", "banjarmasin", "pontianak", "pekanbaru",
        "padang", "bengkulu", "gorontalo", "kendari", "palu", "mataram", "denpasar",
        "knkt", "bmkg", "bnpb", "bpbd", "basarnas", "airnav", "pvmbg", "tni", "polri",
        "brin", "lapan", "geospasial", "satria", "komdigi", "kemenhub", "kemenhan", "koopsud",
        "garuda", "lion air", "batik air", "citilink", "susi air", "smart air", "pelita air",
        "wings air", "trigana", "super air jet", "soekarno-hatta", "ngurah rai", "juanda",
        "kualanamu", "hasanuddin", "halim", "semeru", "merapi", "lewotobi", "marapi", "ibu",
        "sinabung", "dukono", "lokon", "karangetang", "agung", "rinjani", "krakatau", "nusantara"
    )

    FOREIGN_EXCLUDE_KEYWORDS = (
        "nigeria", "arizona", "tucson", "havana", "trump", "himalaya", "nepal",
        "amerika serikat", " di as", "jet f-16 as", "rusia", "ukraina", "iran", "israel",
        "gaza", "lebanon", "suriah", "yaman", "india", "pakistan", "china", "tiongkok",
        "jepang", "korea selatan", "korea utara", "brasil", "brazil", "kanada", "inggris",
        "prancis", "jerman", "spanyol", "italia", "australia", "filipina", "thailand",
        "vietnam", "myanmar", "kuba", "meksiko", "turki", "sudan", "mesir", "maroko",
        "kenya", "afrika", "texas", "california", "florida", "washington", "new york",
        "london", "paris", "moskow", "tokyo", "delta air lines"
    )

    def __init__(self, creds_path=None):
        self.creds_path = creds_path
        self.cache = {}
        self.detail_cache = {}
        self.resolved_url_cache = {}
        self.cache_ttl = 600  # 10 minutes cache
        self.lock = threading.Lock()

    def _resolve_google_news_url(self, url, region="id"):
        """Resolve a news.google.com/rss/articles/... redirect link directly to the original publisher URL (ID & International)."""
        if not url or "news.google.com" not in url:
            return url

        with self.lock:
            cached = self.resolved_url_cache.get(url)
            if cached:
                return cached

        import base64
        import re

        m = re.search(r"/(?:articles|read)/([^?]+)", url)
        if not m:
            return url
        tok = m.group(1)

        # Fast path: legacy base64-embedded URL inside token
        try:
            pad = tok + "=" * (-len(tok) % 4)
            raw = base64.urlsafe_b64decode(pad)
            b64_urls = re.findall(rb"https?://[^\x00-\x20\x7f-\xff\"<>]+", raw)
            for u in b64_urls:
                decoded = u.decode("utf-8", "ignore")
                if "news.google.com" not in decoded:
                    with self.lock:
                        self.resolved_url_cache[url] = decoded
                    return decoded
        except Exception:
            pass

        # Choose locale matching region first, with automatic fallback to alternate edition
        locales = (
            [("en-US", "US", "US:en"), ("id", "ID", "ID:id")]
            if region == "intl"
            else [("id", "ID", "ID:id"), ("en-US", "US", "US:en")]
        )

        # Modern path: Google News DotsSplashUi batchexecute (Fbv4je)
        for attempt, (hl, gl, ceid) in enumerate(locales):
            try:
                page_prefix = "rss/articles" if attempt == 0 else "articles"
                req_page = urllib.request.Request(
                    f"https://news.google.com/{page_prefix}/{tok}?hl={hl}&gl={gl}&ceid={urllib.parse.quote(ceid)}",
                    headers={
                        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
                        "Accept-Language": "en-US,en;q=0.9" if hl == "en-US" else "id-ID,id;q=0.9,en-US;q=0.8",
                    }
                )
                with urllib.request.urlopen(req_page, timeout=8, context=_SSL_CTX) as resp:
                    art_page = resp.read().decode("utf-8", "ignore")
                sg = re.search(r'data-n-a-sg="([^"]+)"', art_page)
                ts = re.search(r'data-n-a-ts="([^"]+)"', art_page)
                if sg and ts:
                    inner = json.dumps([
                        "garturlreq",
                        [
                            ["X", "X", ["X", "X"], None, None, 1, 1, ceid, None, 1, None, None, None, None, None, 0, 1],
                            "X", "X", 1, [1, 1, 1], 1, 1, None, 0, 0, None, 0
                        ],
                        tok, int(ts.group(1)), sg.group(1)
                    ])
                    payload = [[["Fbv4je", inner, None, "generic"]]]
                    body = urllib.parse.urlencode({"f.req": json.dumps(payload)}).encode("utf-8")
                    req_rpc = urllib.request.Request(
                        "https://news.google.com/_/DotsSplashUi/data/batchexecute",
                        data=body,
                        headers={
                            "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
                            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
                        }
                    )
                    with urllib.request.urlopen(req_rpc, timeout=8, context=_SSL_CTX) as resp_rpc:
                        rpc_text = resp_rpc.read().decode("utf-8", "ignore")
                    um = re.search(r'"garturlres","(https?://[^"\\]+)"', rpc_text.replace('\\"', '"'))
                    if um:
                        resolved = um.group(1)
                        with self.lock:
                            if len(self.resolved_url_cache) > 1500:
                                self.resolved_url_cache.clear()
                            self.resolved_url_cache[url] = resolved
                        return resolved
            except Exception:
                if attempt == 0:
                    time.sleep(0.2)
                    continue
                break

        return url

    def _fetch_google_news_rss_items(self, search_query, category="all", region="id"):
        """Fetch and parse raw RSS items for Google News Indonesia or International."""
        import xml.etree.ElementTree as ET
        import email.utils
        import hashlib
        import html
        import re

        is_intl = (region == "intl")
        rss_params = (
            {"q": search_query, "hl": "en-US", "gl": "US", "ceid": "US:en"}
            if is_intl
            else {"q": search_query, "hl": "id", "gl": "ID", "ceid": "ID:id"}
        )
        rss_url = f"https://news.google.com/rss/search?{urllib.parse.urlencode(rss_params)}"
        req = urllib.request.Request(
            rss_url,
            headers={
                "User-Agent": "Mozilla/5.0 (compatible; SkyGuardRadar/2.0)",
                "Accept": "application/rss+xml, application/xml, text/xml"
            }
        )
        with urllib.request.urlopen(req, timeout=12, context=_SSL_CTX) as resp:
            xml_bytes = resp.read()

        root = ET.fromstring(xml_bytes)
        items = root.findall(".//item")
        now_dt = datetime.datetime.now(datetime.timezone.utc)
        parsed = []
        default_media = "International Media" if is_intl else "Berita Indonesia"

        for it in items:
            raw_title = html.unescape((it.findtext("title") or "").strip())
            link = (it.findtext("link") or "").strip()
            pub_raw = (it.findtext("pubDate") or "").strip()
            desc_raw = html.unescape((it.findtext("description") or "").strip())
            src_el = it.find("source")
            media = (src_el.text or "").strip() if src_el is not None else default_media

            # Clean trailing " - MediaName" or " - domain.id" from Google News titles
            title = raw_title
            if media and title.endswith(f" - {media}"):
                title = title[: -(len(media) + 3)].strip()
            else:
                parts = title.rsplit(" - ", 1)
                if len(parts) == 2 and len(parts[1]) <= 32:
                    if not media or media == default_media:
                        media = parts[1].strip()
                    title = parts[0].strip()

            # Strip HTML tags from description; avoid duplicating title in summary
            clean_desc = re.sub(r"<[^>]+>", " ", desc_raw)
            clean_desc = re.sub(r"\s+", " ", clean_desc).strip()
            norm_title = re.sub(r"\W+", "", title.lower())
            norm_desc = re.sub(r"\W+", "", clean_desc.lower())
            if not clean_desc or (norm_title and norm_desc.startswith(norm_title[:40])):
                clean_desc = ""

            ts_sort = 0
            pub_wib_str = pub_raw
            pub_iso = ""
            time_ago = ""
            is_recent = False
            try:
                dt_utc = email.utils.parsedate_to_datetime(pub_raw)
                if dt_utc.tzinfo is None:
                    dt_utc = dt_utc.replace(tzinfo=datetime.timezone.utc)
                ts_sort = int(dt_utc.timestamp())
                dt_wib = dt_utc.astimezone(WIB_TZ)
                pub_wib_str = dt_wib.strftime("%d %b %Y %H:%M WIB")
                pub_iso = dt_utc.astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
                age_sec = max(0, int((now_dt - dt_utc).total_seconds()))
                is_recent = age_sec <= 172800  # 48h
                if age_sec < 3600:
                    time_ago = f"{max(1, age_sec // 60)} menit lalu"
                elif age_sec < 86400:
                    time_ago = f"{age_sec // 3600} jam lalu"
                else:
                    time_ago = f"{age_sec // 86400} hari lalu"
            except Exception:
                pass

            art_id = f"rss-{region}-" + hashlib.md5((link or title).encode("utf-8")).hexdigest()[:12]
            inferred_cat = category
            if inferred_cat == "all":
                low = f"{title} {clean_desc}".lower()
                if any(k in low for k in ("satelit", "satellite", "geospasial", "geospatial", "geoint", "penginderaan jauh", "antariksa", "space", "gnss", "starlink", "gis", "pemetaan", "brin", "orbit")):
                    inferred_cat = "satellite"
                elif any(k in low for k in ("helikopter", "helicopter", "heli ", "drone", "uav", "ucav", "nirawak", "unmanned", "evtol")):
                    inferred_cat = "helo"
                elif any(k in low for k in ("pesawat", "aircraft", "airspace", "fighter", "jet", "penerbangan", "aviation", "bandara", "airport", "maskapai", "ruang udara", "airnav", "tni au", "radar", "flight")):
                    inferred_cat = "plane"
                else:
                    inferred_cat = "disaster"

            display_summary = clean_desc if clean_desc else f"Laporan terkini {media} ({pub_wib_str}). Klik 'Buka' untuk membaca liputan lengkap di sumber resmi."

            art_obj = {
                "id": art_id,
                "region": region,
                "category": inferred_cat,
                "title": title,
                "summary": display_summary,
                "has_excerpt": bool(clean_desc),
                "content": f"{display_summary}\n\nMedia Sumber: {media}\nWaktu Publikasi: {pub_wib_str}",
                "published_date": pub_wib_str,
                "published_date_utc": pub_iso,
                "time_ago": time_ago,
                "media": media,
                "url": link,
                "is_recent": is_recent,
                "_ts": ts_sort
            }
            parsed.append(art_obj)

        return parsed

    def _fetch_google_news_rss(self, search_query, category="all", page=1, per_page=12, region="id"):
        """Fetch live Indonesian or International news via Google News RSS (free, real-time, direct publisher URLs)."""
        import concurrent.futures
        import re

        query_map = self.INTL_QUERIES if region == "intl" else self.DEFAULT_QUERIES
        parsed = []
        if category == "all" and search_query == query_map["all"]:
            sub_feeds = [
                ("plane", query_map["plane"]),
                ("helo", query_map["helo"]),
                ("satellite", query_map["satellite"]),
                ("disaster", query_map["disaster"]),
            ]
            with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
                futs = [ex.submit(self._fetch_google_news_rss_items, q, cat, region) for cat, q in sub_feeds]
                for fut in concurrent.futures.as_completed(futs):
                    try:
                        parsed.extend(fut.result())
                    except Exception as e:
                        print(f"[NEWS RSS SUB-FEED WARN] {e}")
        else:
            parsed = self._fetch_google_news_rss_items(search_query, category=category, region=region)
            if not parsed and "when:" in search_query:
                relaxed_q = re.sub(r"\s*when:\S+", "", search_query).strip()
                if relaxed_q:
                    parsed = self._fetch_google_news_rss_items(relaxed_q, category=category, region=region)

        # Deduplicate by normalized title; apply strict Indonesia filter only when region == "id"
        seen_keys = set()
        deduped = []
        parsed.sort(key=lambda x: x["_ts"], reverse=True)
        for a in parsed:
            k = re.sub(r"\W+", "", (a.get("title") or "").lower())[:64] or a["id"]
            if k in seen_keys:
                continue
            if region == "id":
                excerpt_only = (a.get("summary") or "") if a.get("has_excerpt") else ""
                text_low = f" {(a.get('title') or '').lower()} {excerpt_only.lower()} "
                has_indo = any(kw in text_low for kw in self.INDONESIA_KEYWORDS)
                has_foreign = any(kw in text_low for kw in self.FOREIGN_EXCLUDE_KEYWORDS)
                if has_foreign and not has_indo:
                    continue
            seen_keys.add(k)
            deduped.append(a)
        parsed = deduped if deduped else parsed[:30]

        total = len(parsed)
        start_idx = max(0, (page - 1) * per_page)
        end_idx = start_idx + per_page
        sliced = [{k: v for k, v in a.items() if k != "_ts"} for a in parsed[start_idx:end_idx]]
        total_pages = max(1, math.ceil(total / per_page)) if per_page > 0 else 1

        # Resolve Google News redirect links on the current page to direct publisher URLs in parallel
        if sliced:
            with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
                fut_map = {ex.submit(self._resolve_google_news_url, a.get("url", ""), region): a for a in sliced}
                for fut in concurrent.futures.as_completed(fut_map):
                    art = fut_map[fut]
                    try:
                        resolved_url = fut.result()
                        if resolved_url:
                            art["url"] = resolved_url
                    except Exception:
                        pass

        # Store in detail cache for instant modal open (with resolved URLs for current page)
        now = time.time()
        with self.lock:
            for a in parsed[:60]:
                clean_a = {k: v for k, v in a.items() if k != "_ts"}
                self.detail_cache[clean_a["id"]] = (now, {
                    "status": "success",
                    "is_fallback": False,
                    "source": "google_news_rss",
                    "data": {"articles": [clean_a]}
                })
            for a in sliced:
                self.detail_cache[a["id"]] = (now, {
                    "status": "success",
                    "is_fallback": False,
                    "source": "google_news_rss",
                    "data": {"articles": [a]}
                })

        return {
            "status": "success",
            "is_fallback": False,
            "region": region,
            "source": "google_news_rss",
            "fetched_at_wib": datetime.datetime.now(WIB_TZ).strftime("%H:%M WIB"),
            "api_key_configured": True,
            "data": {
                "articles": sliced,
                "pagination": {
                    "current_page": page,
                    "per_page": per_page,
                    "total": total,
                    "total_pages": total_pages,
                    "has_more": (page < total_pages)
                }
            }
        }

    def search_news(self, query=None, category="all", page=1, per_page=12, force=False, region="id"):
        region = "intl" if str(region or "").lower() in ("intl", "international", "global") else "id"
        query_map = self.INTL_QUERIES if region == "intl" else self.DEFAULT_QUERIES
        category = category if category in query_map else "all"
        if not query or not query.strip():
            search_query = query_map[category]
        else:
            search_query = query.strip()

        cache_key = f"{region}:{category}:{search_query}:{page}:{per_page}"
        now = time.time()
        if not force:
            with self.lock:
                if cache_key in self.cache:
                    ts, cached_data = self.cache[cache_key]
                    if (now - ts) < self.cache_ttl:
                        return cached_data

        # Live Engine: Google News RSS (Indonesia & International, Real-Time, Direct Publisher URLs)
        try:
            rss_data = self._fetch_google_news_rss(
                search_query, category=category, page=page, per_page=per_page, region=region
            )
            if rss_data.get("data", {}).get("articles"):
                with self.lock:
                    self.cache[cache_key] = (now, rss_data)
                return rss_data
        except Exception as e:
            print(f"[NEWS RSS WARN] Google News RSS fetch error ({region}: {e}).")

        # Return stale live cache if available rather than failing hard
        with self.lock:
            if cache_key in self.cache:
                return self.cache[cache_key][1]

        return {
            "status": "success",
            "is_fallback": False,
            "source": "google_news_rss",
            "fetched_at_wib": datetime.datetime.now(WIB_TZ).strftime("%H:%M WIB"),
            "data": {
                "articles": [],
                "pagination": {
                    "current_page": page,
                    "per_page": per_page,
                    "total": 0,
                    "total_pages": 1,
                    "has_more": False
                }
            }
        }

    def _extract_article_body(self, url, region="id"):
        """Fetch publisher article HTML and extract clean summary & readable paragraphs."""
        import html
        import re

        resolved = self._resolve_google_news_url(url, region=region)
        if not resolved or "news.google.com" in resolved:
            return {"url": resolved or url, "summary": "", "paragraphs": []}

        req = urllib.request.Request(
            resolved,
            headers={
                "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
                "Accept-Encoding": "gzip, deflate"
            }
        )
        with urllib.request.urlopen(req, timeout=8, context=_SSL_CTX) as resp:
            raw = resp.read()
            final_url = resp.geturl() or resolved
            enc = (resp.info().get("Content-Encoding") or "").lower()
            if enc == "gzip":
                raw = gzip.decompress(raw)
            elif enc == "deflate":
                import zlib
                raw = zlib.decompress(raw)
            page_html = raw.decode("utf-8", "ignore")

        # Extract meta description / og:description for lead summary
        summary = ""
        for pat in (
            r'(?is)<meta[^>]+property=["\']og:description["\'][^>]+content=["\']([^"\']+)["\']',
            r'(?is)<meta[^>]+content=["\']([^"\']+)["\'][^>]+property=["\']og:description["\']',
            r'(?is)<meta[^>]+name=["\']description["\'][^>]+content=["\']([^"\']+)["\']',
            r'(?is)<meta[^>]+content=["\']([^"\']+)["\'][^>]+name=["\']description["\']',
        ):
            m = re.search(pat, page_html)
            if m:
                cand = re.sub(r"\s+", " ", html.unescape(m.group(1))).strip()
                if len(cand) >= 35:
                    summary = cand
                    break

        # Extract hero / cover image (og:image -> twitter:image -> first article <img>)
        hero_image = ""
        img_patterns = (
            r'(?is)<meta[^>]+property=["\']og:image(?::secure_url)?["\'][^>]+content=["\']([^"\']+)["\']',
            r'(?is)<meta[^>]+content=["\']([^"\']+)["\'][^>]+property=["\']og:image(?::secure_url)?["\']',
            r'(?is)<meta[^>]+name=["\']twitter:image(?::src)?["\'][^>]+content=["\']([^"\']+)["\']',
            r'(?is)<meta[^>]+content=["\']([^"\']+)["\'][^>]+name=["\']twitter:image(?::src)?["\']',
            r'(?is)<link[^>]+rel=["\']image_src["\'][^>]+href=["\']([^"\']+)["\']',
        )
        for pat in img_patterns:
            im = re.search(pat, page_html)
            if im:
                cand_img = html.unescape(im.group(1)).strip()
                if cand_img and not cand_img.lower().startswith("data:") and not cand_img.lower().endswith(".svg"):
                    hero_image = urllib.parse.urljoin(final_url, cand_img)
                    break

        # Strip noisy blocks before extracting paragraphs
        cleaned = re.sub(
            r"(?is)<(script|style|noscript|nav|footer|aside|header|form|svg|iframe|figcaption|button)[^>]*>.*?</\1>",
            " ",
            page_html
        )
        art_m = re.search(r"(?is)<article[^>]*>(.*?)</article>", cleaned)
        main_m = re.search(r"(?is)<main[^>]*>(.*?)</main>", cleaned) if not art_m else None
        scope = art_m.group(1) if art_m else (main_m.group(1) if main_m else cleaned)

        if not hero_image:
            for im_src in re.findall(r'(?is)<img[^>]+(?:src|data-src)=["\']([^"\']+)["\']', scope):
                cand_img = html.unescape(im_src).strip()
                low_img = cand_img.lower()
                if not cand_img or low_img.startswith("data:") or low_img.endswith(".svg"):
                    continue
                if any(bad in low_img for bad in ("logo", "icon", "avatar", "favicon", "sprite", "pixel", "1x1")):
                    continue
                hero_image = urllib.parse.urljoin(final_url, cand_img)
                break

        boilerplate_re = re.compile(
            r"(?i)^(baca juga|simak juga|lihat juga|berita terkait|artikel terkait|copyright|hak cipta|"
            r"ikuti kami|follow us|advertisement|iklan|download aplikasi|scroll to continue|halaman selanjutnya|"
            r"reporter:|editor:|penulis:|sumber:|tag:|bagikan:|share:|komentar)"
        )
        paragraphs = []
        seen_p = set()
        for pm in re.findall(r"(?is)<p[^>]*>(.*?)</p>", scope):
            p = html.unescape(re.sub(r"<[^>]+>", " ", pm))
            p = re.sub(r"\s+", " ", p).strip()
            if len(p) < 50 or boilerplate_re.search(p):
                continue
            key = re.sub(r"\W+", "", p.lower())[:60]
            if key in seen_p:
                continue
            seen_p.add(key)
            paragraphs.append(p)
            if len(paragraphs) >= 12:
                break

        return {
            "url": final_url,
            "summary": summary,
            "image": hero_image,
            "paragraphs": paragraphs
        }

    def get_article_detail(self, article_id, url=None):
        if not article_id and not url:
            return {"status": "error", "message": "ID or URL is required"}

        now = time.time()
        cached_art = None
        with self.lock:
            if article_id and article_id in self.detail_cache:
                ts, cached_data = self.detail_cache[article_id]
                if (now - ts) < 3600:
                    arts = cached_data.get("data", {}).get("articles", [])
                    if arts:
                        cached_art = dict(arts[0])
                        if cached_art.get("full_content_fetched"):
                            return cached_data

        target_url = (cached_art.get("url") if cached_art else None) or url or ""
        art_region = (cached_art.get("region") if cached_art else None) or ("intl" if str(article_id or "").startswith("rss-intl-") else "id")
        extracted = {"url": target_url, "summary": "", "paragraphs": []}
        if target_url:
            try:
                extracted = self._extract_article_body(target_url, region=art_region)
            except Exception as e:
                print(f"[NEWS DETAIL WARN] Failed extracting body from {target_url[:70]}: {e}")

        art_out = dict(cached_art) if cached_art else {
            "id": article_id or "detail",
            "title": "",
            "media": "Media Indonesia",
            "published_date": "",
            "url": target_url
        }

        if extracted.get("url"):
            art_out["url"] = extracted["url"]
        if extracted.get("image"):
            art_out["image"] = extracted["image"]
        if extracted.get("summary"):
            art_out["summary"] = extracted["summary"]
            art_out["has_excerpt"] = True

        paras = extracted.get("paragraphs") or []
        if paras:
            art_out["content"] = "\n\n".join(paras)
            art_out["has_full_body"] = True
        elif extracted.get("summary"):
            art_out["content"] = extracted["summary"]
            art_out["has_full_body"] = True
        else:
            art_out["content"] = (
                "Portal sumber membatasi pembacaan otomatis dari server ini. "
                "Silakan klik tombol 'Buka Sumber Asli' di bawah untuk membaca artikel lengkap langsung di situs media."
            )
            art_out["has_full_body"] = False

        art_out["full_content_fetched"] = True
        result = {
            "status": "success",
            "is_fallback": False,
            "source": "google_news_rss",
            "data": {"articles": [art_out]}
        }

        if article_id:
            with self.lock:
                self.detail_cache[article_id] = (now, result)

        return result

    def get_cached_articles_pool(self, max_items=120):
        """Return deduplicated live articles from both Indonesia & International caches for OSINT-Radar fusion."""
        pool = []
        seen = set()
        with self.lock:
            for _key, (_ts, payload) in self.cache.items():
                arts = (payload.get("data") or {}).get("articles") or []
                for a in arts:
                    aid = a.get("id") or a.get("title")
                    if aid and aid not in seen:
                        seen.add(aid)
                        pool.append(a)
            for _aid, (_ts, payload) in self.detail_cache.items():
                arts = (payload.get("data") or {}).get("articles") or []
                for a in arts:
                    aid = a.get("id") or a.get("title")
                    if aid and aid not in seen:
                        seen.add(aid)
                        pool.append(a)
        return pool[:max_items]


class OsintRadarFusion:
    """
    Bidirectional Rule-Based OSINT-Radar Fusion Engine (Opsi A).
    Correlates live ADS-B flights/drones with live Indonesia & International news articles
    across 3 confidence tiers:
      - Tier 1 (Exact, 95+): Registration / Callsign / Flight Number
      - Tier 2 (Asset, 62-88): Drone/UAV, Aircraft Model + Operator/Military Branch
      - Tier 3 (Geo-Corridor, 60): Airport / City / Volcano / FIR proximity & route match
    """

    MODEL_ALIASES = {
        "A400": ("a400m", "a400"), "C130": ("c-130", "c130", "hercules"),
        "C30J": ("c-130j", "c-130", "super hercules", "hercules"),
        "C295": ("c-295", "c295", "cn295"), "CN35": ("cn-235", "cn235"),
        "C212": ("nc-212", "c-212", "nc212"), "NC21": ("nc-212", "nc212"),
        "F16": ("f-16", "f16", "fighting falcon"), "F15": ("f-15", "f15"),
        "F18": ("f-18", "f/a-18", "hornet"), "F35": ("f-35", "f35"),
        "SU27": ("su-27", "sukhoi"), "SU30": ("su-30", "sukhoi"),
        "RFAL": ("rafale",), "T50": ("t-50", "t50i", "golden eagle"),
        "HAWK": ("hawk 109", "hawk 209", "bae hawk"),
        "E314": ("super tucano", "emb-314"), "EMB3": ("super tucano",),
        "ANKA": ("anka", "tai anka", "drone", "uav"),
        "MQ9": ("mq-9", "reaper", "drone", "uav"),
        "RQ4": ("rq-4", "global hawk", "drone", "uav"),
        "P8": ("p-8", "poseidon"), "K35R": ("kc-135", "stratotanker"),
        "C17": ("c-17", "globemaster"),
        "H225": ("super puma", "h225", "ec225", "caracal"),
        "EC25": ("super puma", "ec225", "h225"), "AS32": ("super puma", "as332"),
        "AS65": ("dauphin", "as365"), "B412": ("bell 412", "bell-412"),
        "S70": ("black hawk", "uh-60", "s-70"), "H60": ("black hawk", "uh-60"),
        "MI17": ("mi-17", "mi17"), "MI8": ("mi-8",),
        "B738": ("boeing 737", "b737", "737-800"), "B739": ("boeing 737", "737-900"),
        "B38M": ("737 max", "boeing 737 max"), "B39M": ("737 max", "boeing 737 max"),
        "A320": ("airbus a320", "a320"), "A20N": ("a320neo", "airbus a320"),
        "A321": ("airbus a321", "a321"), "A21N": ("a321neo", "airbus a321"),
        "A332": ("airbus a330", "a330"), "A333": ("airbus a330", "a330"),
        "A339": ("a330neo", "airbus a330"), "A359": ("airbus a350", "a350"),
        "A388": ("airbus a380", "a380"),
        "B744": ("boeing 747", "747-400"), "B748": ("boeing 747", "747-8"),
        "B77W": ("boeing 777", "777-300"), "B788": ("boeing 787", "dreamliner"),
        "B789": ("boeing 787", "dreamliner"),
        "AT72": ("atr 72", "atr-72"), "AT75": ("atr 72", "atr-72"), "AT76": ("atr 72", "atr-72"),
        "C208": ("caravan", "cessna caravan", "cessna 208"),
        "DHC6": ("twin otter", "dhc-6"), "P06T": ("tecnam", "p2006t"),
        "C700": ("citation longitude", "cessna citation"),
    }

    RARE_MIL_TYPES = {
        "A400", "C130", "C30J", "C295", "CN35", "F16", "F15", "F18", "F35",
        "SU27", "SU30", "RFAL", "T50", "E314", "EMB3", "ANKA", "MQ9", "RQ4",
        "P8", "K35R", "C17", "H225", "EC25", "AS32", "AS65", "B412", "S70", "H60",
    }

    OPERATOR_KEYWORDS = (
        ("garuda", "Garuda Indonesia", ("garuda indonesia", "garuda")),
        ("lion", "Lion Air", ("lion air",)),
        ("batik", "Batik Air", ("batik air",)),
        ("citilink", "Citilink", ("citilink",)),
        ("susi", "Susi Air", ("susi air",)),
        ("smart", "Smart Air", ("smart air",)),
        ("pelita", "Pelita Air", ("pelita air",)),
        ("wings", "Wings Air", ("wings air",)),
        ("super air", "Super Air Jet", ("super air jet",)),
        ("trigana", "Trigana Air", ("trigana",)),
        ("airasia", "AirAsia", ("airasia", "air asia")),
        ("singapore", "Singapore Airlines", ("singapore airlines",)),
        ("malaysia", "Malaysia Airlines", ("malaysia airlines",)),
        ("qantas", "Qantas", ("qantas",)),
        ("tni", "TNI AU", ("tni au", "tni ad", "tni al", "tni", "koopsud", "lanud")),
        ("indonesia", "TNI AU", ("tni au", "tni", "basarnas", "polri", "bnpb")),
        ("basarnas", "Basarnas", ("basarnas", "sar udara")),
        ("polri", "Polri", ("polri", "poludara")),
        ("united states", "US Military", ("us air force", "us navy", "usaf", "pentagon", "amerika serikat")),
        ("australia", "RAAF", ("raaf", "royal australian air force")),
        ("malaysia", "RMAF", ("rmaf", "tudm")),
    )

    GEO_ZONES = (
        ("Soekarno-Hatta (CGK)", ("soekarno-hatta", "soetta", "cengkareng", "cgk"), ("CGK", "WIII"), -6.1256, 106.6559, 90),
        ("Halim (HLP)", ("halim perdanakusuma", "lanud halim"), ("HLP", "WIHH"), -6.2666, 106.8910, 70),
        ("Ngurah Rai / Bali", ("ngurah rai", "denpasar", "bandara bali"), ("DPS", "WADD"), -8.7482, 115.1672, 110),
        ("Juanda / Surabaya", ("juanda", "bandara surabaya"), ("SUB", "WARR"), -7.3798, 112.7868, 100),
        ("Kualanamu / Medan", ("kualanamu", "bandara medan"), ("KNO", "WIMM"), 3.6422, 98.8853, 120),
        ("Hasanuddin / Makassar", ("hasanuddin", "makassar", "fir ujung pandang"), ("UPG", "WAAA"), -5.0616, 119.5540, 140),
        ("Papua", ("papua", "jayapura", "timika", "ilaga", "merauke", "wamena", "sentani", "sorong", "manokwari"), ("DJJ", "TIM", "MKQ", "WMX", "SOQ", "MKW"), -4.0, 137.5, 420),
        ("Lewotobi / NTT", ("lewotobi", "maumere", "frans seda", "flores", "kupang", "komodo", "labuan bajo"), ("MOF", "KOE", "LBJ"), -8.54, 122.77, 260),
        ("Natuna", ("natuna", "ranai", "laut natuna"), ("NTX", "WION"), 3.91, 108.38, 220),
        ("Kalimantan / IKN", ("balikpapan", "sepinggan", "samarinda", "pontianak", "banjarmasin", "tarakan", "malinau", "nusantara"), ("BPN", "PNK", "BDJ", "TRK"), -0.8, 115.5, 320),
        ("Maluku / Ambon", ("ambon", "pattimura", "ternate", "halmahera", "gunung ibu", "dukono"), ("AMQ", "TTE"), -2.0, 128.0, 320),
        ("Sumatera Barat / Marapi", ("minangkabau", "gunung marapi", "padang"), ("PDG", "WIEE"), -0.78, 100.28, 150),
        ("Riau / Pekanbaru", ("pekanbaru", "sultan syarif kasim", "karhutla riau"), ("PKU", "WIBB"), 0.46, 101.44, 160),
        ("Aceh", ("banda aceh", "sultan iskandar muda", "sabang"), ("BTJ", "WITT"), 5.52, 95.42, 180),
        ("Manado / Sulut", ("sam ratulangi", "manado", "ruang", "karangetang"), ("MDC", "WAMM"), 1.55, 124.92, 180),
    )

    DRONE_KWS = ("drone", "uav", "ucav", "nirawak", "unmanned", "anti-drone", "counter-drone", "evtol")
    HELO_KWS = ("helikopter", "helicopter", "heli ", "basarnas")

    @staticmethod
    def _haversine_km(lat1, lon1, lat2, lon2):
        r = 6371.0
        p1, p2 = math.radians(lat1), math.radians(lat2)
        dp = math.radians(lat2 - lat1)
        dl = math.radians(lon2 - lon1)
        a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
        return 2 * r * math.asin(min(1.0, math.sqrt(a)))

    @classmethod
    def score_pair(cls, flight, article):
        """Return (score, reason_str) for how strongly a live flight correlates with a news article."""
        title = (article.get("title") or "").lower()
        summary = (article.get("summary") or "").lower() if article.get("has_excerpt") else ""
        text = f" {title} {summary} "
        art_cat = (article.get("category") or "all").lower()

        cs = (flight.get("callsign") or "").strip().upper()
        reg = (flight.get("reg") or flight.get("registration") or "").strip().upper()
        fno = (flight.get("flight_number") or "").strip().upper()
        tc = (flight.get("type_code") or "").strip().upper()
        op = (flight.get("operator") or "").strip().lower()
        cat = (flight.get("category") or "").strip().lower()
        is_mil = bool(flight.get("is_military"))
        orig_dest = f"{flight.get('origin') or ''} {flight.get('destination') or ''}".upper()

        best_score = 0
        best_reason = ""

        # ---- TIER 1: Exact Callsign / Registration / Flight Number ----
        for tok, lbl in ((reg, "Reg"), (cs, "Callsign"), (fno, "Flight")):
            if tok and len(tok) >= 4 and tok not in ("NO CALL", "N/A", "UNKNOWN", "NONE"):
                if re.search(rf"(?<![a-z0-9]){re.escape(tok.lower())}(?![a-z0-9])", text):
                    return 98, f"Exact {lbl}: {tok}"

        # ---- TIER 2a: Drone / UAV Live Detection ----
        if cat == "drone" and any(k in text for k in cls.DRONE_KWS):
            best_score = 78
            best_reason = "UAV / Drone Aktif"

        # ---- TIER 2b: Aircraft Model + Operator ----
        model_hit = False
        aliases = cls.MODEL_ALIASES.get(tc, ())
        if aliases and any(al in text for al in aliases):
            model_hit = True

        op_hit_label = ""
        for op_key, op_label, kws in cls.OPERATOR_KEYWORDS:
            if op_key in op or (is_mil and op_key in (flight.get("country") or "").lower()):
                if any(kw in text for kw in kws):
                    op_hit_label = op_label
                    break

        if model_hit and op_hit_label:
            if 86 > best_score:
                best_score = 86
                best_reason = f"Model & Operator: {tc} · {op_hit_label}"
        elif model_hit and tc in cls.RARE_MIL_TYPES:
            if 72 > best_score:
                best_score = 72
                best_reason = f"Tipe Pesawat: {tc}"
        elif model_hit and art_cat in ("plane", "helo"):
            if 64 > best_score:
                best_score = 64
                best_reason = f"Tipe Pesawat: {tc}"
        elif op_hit_label and art_cat in ("plane", "helo"):
            sc = 68 if (is_mil or op_hit_label in ("Garuda Indonesia", "Lion Air", "Batik Air", "Citilink", "Susi Air", "Smart Air", "Pelita Air", "TNI AU", "Basarnas", "Polri")) else 60
            if sc > best_score:
                best_score = sc
                best_reason = f"Operator: {op_hit_label}"

        # Helicopter contextual boost
        if cat == "helicopter" and any(k in text for k in cls.HELO_KWS):
            if 66 > best_score:
                best_score = 66
                best_reason = "Helikopter Aktif"

        # ---- TIER 3: Geo-Corridor / Airport / Disaster Zone ----
        if best_score < 62 and art_cat in ("plane", "helo", "disaster"):
            flat = flight.get("lat")
            flon = flight.get("lon")
            for z_label, z_kws, z_codes, zlat, zlon, zrad in cls.GEO_ZONES:
                if any(zk in text for zk in z_kws):
                    route_hit = any(f"[{zc}]" in orig_dest or f" {zc} " in f" {orig_dest} " for zc in z_codes)
                    near_hit = (
                        flat is not None and flon is not None
                        and cls._haversine_km(flat, flon, zlat, zlon) <= zrad
                    )
                    if route_hit:
                        best_score = 64
                        best_reason = f"Rute: {z_label}"
                        break
                    elif near_hit and (is_mil or cat in ("helicopter", "drone") or art_cat == "disaster"):
                        best_score = 61
                        best_reason = f"Koridor: {z_label}"
                        break

        return best_score, best_reason

    @classmethod
    def match_flights_for_article(cls, article, flights, limit=3):
        if not flights or not article:
            return []
        matches = []
        for f in flights:
            sc, reason = cls.score_pair(f, article)
            if sc >= 60:
                cs = f.get("callsign") or f.get("reg") or f.get("type_code") or f.get("icao24")
                matches.append({
                    "icao24": f.get("icao24"),
                    "callsign": cs,
                    "type_code": f.get("type_code") or "",
                    "operator": f.get("operator") or "",
                    "category": f.get("category") or "",
                    "is_military": bool(f.get("is_military")),
                    "lat": f.get("lat"),
                    "lon": f.get("lon"),
                    "score": sc,
                    "reason": reason,
                })
        matches.sort(key=lambda x: (x["score"], x["is_military"], x["category"] == "drone"), reverse=True)
        return matches[:limit]

    @classmethod
    def match_articles_for_flight(cls, flight, articles, limit=4):
        if not flight or not articles:
            return []
        matches = []
        for art in articles:
            sc, reason = cls.score_pair(flight, art)
            if sc >= 60:
                item = dict(art)
                item["match_score"] = sc
                item["match_reason"] = reason
                matches.append(item)
        matches.sort(key=lambda x: x["match_score"], reverse=True)
        return matches[:limit]

class MilitaryRadarHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=STATIC_DIR, **kwargs)

    def handle(self):
        try:
            super().handle()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def finish(self):
        try:
            super().finish()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        # Interactive API Documentation Portal
        if path in ("/docs", "/api/docs"):
            docs_path = os.path.join(STATIC_DIR, "docs.html")
            if os.path.exists(docs_path):
                with open(docs_path, "rb") as f:
                    content = f.read()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Access-Control-Allow-Origin", "*")
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)
                return

        if path == "/api/military-flights":
            flights, stats = flight_service.fetch_live_flights()
            query_params = urllib.parse.parse_qs(parsed.query)
            if query_params:
                flights = apply_flight_query_filters(flights, query_params)
            self._send_json({
                "status": "success",
                "stats": stats,
                "count": len(flights),
                "flights": flights
            })
            return

        elif path in ("/api/all-flights", "/api/flights"):
            flights, stats = flight_service.fetch_all_flights()
            query_params = urllib.parse.parse_qs(parsed.query)
            if query_params:
                flights = apply_flight_query_filters(flights, query_params)
            self._send_json({
                "status": "success",
                "stats": stats,
                "count": len(flights),
                "flights": flights
            })
            return

        elif path.startswith("/api/flight-route/"):
            icao = path.split("/api/flight-route/")[-1]
            route = flight_service.fetch_route_for_aircraft(icao)
            self._send_json(route)
            return

        elif path.startswith("/api/aircraft-photo/"):
            icao = path.split("/api/aircraft-photo/")[-1]
            query_params = urllib.parse.parse_qs(parsed.query)
            reg = query_params.get("reg", [""])[0]
            type_code = query_params.get("type", [""])[0]
            model = query_params.get("model", [""])[0]
            category = query_params.get("cat", [""])[0]
            photo = flight_service.fetch_aircraft_photo(icao, reg, type_code, model, category)
            self._send_json(photo)
            return

        elif path.startswith("/api/track/"):
            icao = path.split("/api/track/")[-1]
            trail = flight_service.get_trail(icao)
            self._send_json({"icao24": icao, "trail": trail})
            return

        elif path == "/api/fir/indonesia":
            if os.path.exists(FIR_GEOJSON_FILE):
                with open(FIR_GEOJSON_FILE, "r", encoding="utf-8") as f:
                    data = json.load(f)
                self._send_json(data)
                return
            self.send_error(404, "FIR GeoJSON not found")
            return

        elif path == "/api/stats":
            _, stats = flight_service.fetch_live_flights()
            self._send_json(stats)
            return

        elif path == "/api/status":
            interval_s, mode_tag, timing_info = get_current_poll_schedule(flight_service.opensky_remaining)
            effective_rem = flight_service.opensky_remaining if flight_service.opensky_remaining is not None else max(0, DAILY_QUOTA_LIMIT - flight_service.daily_requests_count)
            self._send_json({
                "status": "online",
                "client_id": auth.client_id,
                "token_active": bool(auth.access_token and time.time() < auth.token_expiry),
                "token_expires_in": max(0, int(auth.token_expiry - time.time())),
                "cached_flights_count": len(flight_service.cached_flights),
                "military_db_size": len(flight_service.mil_db),
                "airports_db_size": len(airport_service.airports),
                "fir_loaded": len(fir_checker.fir_features) > 0,
                "ingestor": {
                    "mode": "1-door-centralized",
                    "schedule_mode": mode_tag,
                    "poll_interval_s": interval_s,
                    "wib_time": timing_info["wib_time"],
                    "utc_time": timing_info["utc_time"],
                    "reset_utc": timing_info["reset_utc"],
                    "reset_wib": timing_info["reset_wib"],
                    "next_reset_utc": timing_info["next_reset_utc"],
                    "next_reset_wib": timing_info["next_reset_wib"],
                    "seconds_until_reset": timing_info["seconds_until_reset"],
                    "time_until_reset": timing_info["time_until_reset_str"],
                    "daily_quota_limit": DAILY_QUOTA_LIMIT,
                    "daily_requests_used": max(0, DAILY_QUOTA_LIMIT - effective_rem),
                    "daily_requests_remaining": effective_rem,
                    "opensky_returned_remaining": flight_service.opensky_remaining,
                    "quota_source": "OpenSky Header (X-Rate-Limit-Remaining)" if flight_service.opensky_returned_header else "Local Ingestor Tracker",
                    "schedule": "07:00 - 18:00 WIB (15s Peak) | 18:00 - 07:00 WIB (48s Standby)",
                    "quota_day_utc": flight_service.quota_day
                },
                "sources": {
                    "primary": "OpenSky Network",
                    "secondary": "Pushbuild Military Aircraft Tracker",
                    "tertiary_open": "ADSB.lol (v2/mil + Indonesia Regional)",
                    "opensky_military": flight_service.source_stats["opensky_military"],
                    "pushbuild_configured": bool(flight_service.pushbuild.api_key),
                    "pushbuild_military": flight_service.source_stats["pushbuild_military"],
                    "pushbuild_added": flight_service.source_stats["pushbuild_added"],
                    "pushbuild_merged": flight_service.source_stats["pushbuild_merged"],
                    "pushbuild_last_error": flight_service.pushbuild.last_error,
                    "adsblol_military": flight_service.source_stats["adsblol_military"],
                    "adsblol_added": flight_service.source_stats["adsblol_added"],
                    "adsblol_merged": flight_service.source_stats["adsblol_merged"],
                    "adsblol_indonesia": flight_service.source_stats["adsblol_indonesia"],
                    "adsblol_com_added": flight_service.source_stats["adsblol_com_added"],
                    "adsblol_last_error": flight_service.adsblol.last_error
                },
                "sqlite": {
                    "enabled": True,
                    "db_file": "data/skyguard.db",
                    "mode": "Tiered Retention (Indonesia FIR/Route/Asset: 3 Days | Outside Indonesia: 1 Day Max)",
                    "stats": db_manager.get_database_stats()
                }
            })
            return

        elif path == "/api/history/alerts":
            query_params = urllib.parse.parse_qs(parsed.query)
            limit = int(query_params.get("limit", ["50"])[0])
            severity = query_params.get("severity", [None])[0]
            icao = query_params.get("icao", [None])[0]
            alerts = db_manager.get_recent_alerts(limit=limit, severity=severity, icao24=icao)
            self._send_json({"status": "success", "count": len(alerts), "alerts": alerts})
            return

        elif path == "/api/history/positions":
            query_params = urllib.parse.parse_qs(parsed.query)
            limit = int(query_params.get("limit", ["100"])[0])
            icao = query_params.get("icao", [None])[0]
            start_time = query_params.get("start", [None])[0]
            end_time = query_params.get("end", [None])[0]
            is_mil = query_params.get("military", [None])[0]
            is_mil_val = bool(int(is_mil)) if is_mil in ("0", "1") else None
            in_fir = query_params.get("in_fir", [None])[0]
            in_fir_val = bool(int(in_fir)) if in_fir in ("0", "1") else None

            if icao:
                history = db_manager.get_flight_history(icao, limit=limit, start_time=start_time, end_time=end_time)
            else:
                history = db_manager.get_recent_flight_logs(limit=limit, is_military=is_mil_val, in_fir=in_fir_val)

            self._send_json({"status": "success", "count": len(history), "positions": history})
            return

        elif path == "/api/history/stats":
            hstats = db_manager.get_database_stats()
            self._send_json({"status": "success", "stats": hstats})
            return

        elif path == "/api/custom-aircraft":
            query_params = urllib.parse.parse_qs(parsed.query)
            icao = query_params.get("icao", [None])[0]
            custom = db_manager.get_custom_aircraft(icao24=icao)
            self._send_json({"status": "success", "data": custom})
            return

        elif path == "/api/news":
            query_params = urllib.parse.parse_qs(parsed.query)
            cat = query_params.get("category", ["all"])[0]
            q = query_params.get("query", [""])[0]
            region = query_params.get("region", ["id"])[0]
            try:
                page = int(query_params.get("page", ["1"])[0])
            except ValueError:
                page = 1
            try:
                per_page = int(query_params.get("per_page", ["12"])[0])
            except ValueError:
                per_page = 12

            force_refresh = query_params.get("force", ["0"])[0] in ("1", "true", "yes")
            result = news_service.search_news(query=q, category=cat, page=page, per_page=per_page, force=force_refresh, region=region)
            # OSINT-Radar Fusion (Direction 2: News -> Live Radar Targets)
            try:
                live_flights = flight_service.cached_all_flights or flight_service.cached_flights or []
                arts = (result.get("data") or {}).get("articles") or []
                if live_flights and arts:
                    enriched = []
                    for a in arts:
                        a_copy = dict(a)
                        a_copy["matched_flights"] = OsintRadarFusion.match_flights_for_article(a_copy, live_flights, limit=3)
                        enriched.append(a_copy)
                    result = dict(result)
                    result["data"] = dict(result["data"])
                    result["data"]["articles"] = enriched
            except Exception as e:
                print(f"[FUSION WARN] News->Radar enrichment error: {e}")
            self._send_json(result)
            return

        elif path.startswith("/api/flight-news/"):
            # OSINT-Radar Fusion (Direction 1: Live Radar Target -> Related News)
            icao = urllib.parse.unquote(path.split("/api/flight-news/")[-1]).strip().lower()
            live_flights = flight_service.cached_all_flights or flight_service.cached_flights or []
            target_flight = next((f for f in live_flights if (f.get("icao24") or "").lower() == icao), None)
            if not target_flight:
                self._send_json({"status": "success", "count": 0, "articles": []})
                return
            pool = news_service.get_cached_articles_pool(max_items=120)
            if not pool:
                try:
                    news_service.search_news(category="all", page=1, per_page=12, region="id")
                    pool = news_service.get_cached_articles_pool(max_items=120)
                except Exception:
                    pool = []
            matched = OsintRadarFusion.match_articles_for_flight(target_flight, pool, limit=4)
            self._send_json({"status": "success", "count": len(matched), "articles": matched})
            return

        elif path == "/api/news/detail":
            query_params = urllib.parse.parse_qs(parsed.query)
            article_id = query_params.get("id", [""])[0]
            article_url = query_params.get("url", [""])[0]
            result = news_service.get_article_detail(article_id, url=article_url)
            self._send_json(result)
            return

        elif path == "/api/airports-indonesia":
            ap_path = os.path.join(BASE_DIR, "feniks-flight-scraper-kit", "data", "airports_indonesia.json")
            if os.path.exists(ap_path):
                with open(ap_path, "rb") as f:
                    data = f.read()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "public, max-age=86400")
                self.end_headers()
                self.wfile.write(data)
            else:
                self._send_json({"total": 0, "airports": []})
            return

        elif path.startswith("/api/airline-logo/"):
            code = path.split("/api/airline-logo/", 1)[1].strip().upper().replace(".PNG", "")
            if len(code) == 2 and code.isalnum():
                logo_path = os.path.join(BASE_DIR, "feniks-flight-scraper-kit", "data", "logos", f"{code}.png")
                if os.path.exists(logo_path):
                    with open(logo_path, "rb") as f:
                        data = f.read()
                    self.send_response(200)
                    self.send_header("Content-Type", "image/png")
                    self.send_header("Content-Length", str(len(data)))
                    self.send_header("Cache-Control", "public, max-age=604800")
                    self.end_headers()
                    self.wfile.write(data)
                    return
            self.send_response(404)
            self.end_headers()
            return

        elif path == "/api/opensky/config":
            cid = auth.client_id or ""
            csec = auth.client_secret or ""
            masked_sec = f"{csec[:4]}...{csec[-4:]}" if len(csec) > 8 else ("Active" if csec else "")
            self._send_json({
                "status": "success",
                "has_credentials": bool(cid and csec),
                "client_id": cid,
                "masked_secret": masked_sec,
                "token_active": bool(auth.access_token and time.time() < auth.token_expiry),
                "opensky_remaining": flight_service.opensky_remaining
            })
            return

        elif path == "/api/pushbuild/config":
            pb = flight_service.pushbuild
            self._send_json({
                "status": "success",
                "has_key": bool(pb.api_key),
                "masked_key": f"{pb.api_key[:4]}...{pb.api_key[-4:]}" if len(pb.api_key) > 8 else ("Active" if pb.api_key else ""),
                "last_fetch_time": int(pb.last_fetch_time),
                "last_count": pb.last_count,
                "last_error": pb.last_error,
                "poll_interval_s": pb.POLL_INTERVAL_SECONDS
            })
            return

        elif path == "/favicon.ico":
            fav_path = os.path.join(STATIC_DIR, "favicon.svg")
            if os.path.exists(fav_path):
                with open(fav_path, "rb") as f:
                    data = f.read()
                self.send_response(200)
                self.send_header("Content-Type", "image/svg+xml")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "public, max-age=86400")
                self.end_headers()
                self.wfile.write(data)
            else:
                self.send_response(204)
                self.end_headers()
            return

        # Serve static files
        return super().do_GET()

    def do_POST(self):
        now = time.time()
        if self.path == "/api/refresh":
            effective_rem = flight_service.opensky_remaining if flight_service.opensky_remaining is not None else (DAILY_QUOTA_LIMIT - flight_service.daily_requests_count)
            if (now - flight_service.last_fetch_time) >= 12 and effective_rem > 50:
                flight_service.fetch_from_opensky()
            flights, stats = flight_service.fetch_live_flights()
            self._send_json({
                "status": "refreshed",
                "stats": stats,
                "flights": flights
            })
            return
        elif self.path == "/api/refresh-all":
            effective_rem = flight_service.opensky_remaining if flight_service.opensky_remaining is not None else (DAILY_QUOTA_LIMIT - flight_service.daily_requests_count)
            if (now - flight_service.last_fetch_time) >= 12 and effective_rem > 50:
                flight_service.fetch_from_opensky()
            flights, stats = flight_service.fetch_all_flights()
            self._send_json({
                "status": "refreshed",
                "stats": stats,
                "flights": flights
            })
            return
        elif self.path == "/api/custom-aircraft":
            try:
                content_length = int(self.headers.get("Content-Length", 0))
                body = self.rfile.read(content_length)
                payload = json.loads(body.decode("utf-8"))
                icao = payload.get("icao24", "")
                priority = payload.get("priority", "normal")
                tag = payload.get("tag", "")
                notes = payload.get("notes", "")
                ok = db_manager.set_custom_aircraft(icao, priority=priority, tag=tag, notes=notes)
                self._send_json({"status": "success" if ok else "error", "icao24": icao})
            except Exception as e:
                self._send_json({"status": "error", "message": str(e)}, 400)
            return
        elif self.path == "/api/opensky/config":
            try:
                content_length = int(self.headers.get("Content-Length", 0))
                body = self.rfile.read(content_length)
                payload = json.loads(body.decode("utf-8")) if body else {}
                new_cid = payload.get("clientId", "")
                new_csec = payload.get("clientSecret", "")
                ok, msg = auth.save_credentials(new_cid, new_csec)
                token_ok = bool(auth.access_token and time.time() < auth.token_expiry)
                if ok and token_ok:
                    threading.Thread(target=flight_service.fetch_from_opensky, daemon=True).start()
                self._send_json({
                    "status": "success" if ok else "error",
                    "has_credentials": bool(auth.client_id and auth.client_secret),
                    "client_id": auth.client_id or "",
                    "token_active": token_ok,
                    "message": msg
                })
            except Exception as e:
                self._send_json({"status": "error", "message": str(e)}, 400)
            return
        elif self.path == "/api/pushbuild/config":
            try:
                content_length = int(self.headers.get("Content-Length", 0))
                body = self.rfile.read(content_length)
                payload = json.loads(body.decode("utf-8")) if body else {}
                new_key = payload.get("apiKey", "")
                ok = flight_service.pushbuild.save_api_key(new_key)
                if ok and new_key.strip():
                    flight_service.refresh_pushbuild_only(force=True)
                self._send_json({
                    "status": "success" if ok else "error",
                    "has_key": bool(flight_service.pushbuild.api_key),
                    "last_count": flight_service.pushbuild.last_count,
                    "last_error": flight_service.pushbuild.last_error,
                    "message": "Pushbuild API key berhasil disimpan & disinkronkan ke filter Military." if ok else "Gagal menyimpan Pushbuild API key."
                })
            except Exception as e:
                self._send_json({"status": "error", "message": str(e)}, 400)
            return
        elif self.path == "/api/pushbuild/refresh":
            flights, stats = flight_service.refresh_pushbuild_only(force=True)
            self._send_json({
                "status": "success",
                "stats": stats,
                "count": len(flights),
                "pushbuild_count": flight_service.pushbuild.last_count,
                "pushbuild_error": flight_service.pushbuild.last_error
            })
            return
        self.send_error(404, "Endpoint not found")

    def _send_json(self, data, status_code=200):
        try:
            body = json.dumps(data).encode("utf-8")
            accept_encoding = self.headers.get("Accept-Encoding", "") if self.headers else ""
            use_gzip = "gzip" in accept_encoding and len(body) > 1024

            if use_gzip:
                body = gzip.compress(body, compresslevel=5)

            self.send_response(status_code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
            if use_gzip:
                self.send_header("Content-Encoding", "gzip")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            # Client closed connection before response was completely transferred (e.g. reload/tab close)
            pass

    def log_message(self, format, *args):
        if args and isinstance(args[0], str) and "/api/" in args[0]:
            sys.stderr.write(f"[HTTP] {args[0]} - {args[1] if len(args) > 1 else ''}\n")

db_manager = DatabaseManager(SQLITE_DB_FILE)
auth = OpenSkyAuth(CREDENTIALS_FILE)
news_service = IndonesianNewsService(CREDENTIALS_FILE)
fir_checker = FIRChecker(FIR_GEOJSON_FILE)
airport_service = AirportService(AIRPORTS_DB_FILE)
flight_service = MilitaryFlightService(auth, fir_checker, airport_service, db=db_manager)

def run_server():
    server_address = ("", PORT)
    httpd = ThreadingHTTPServer(server_address, MilitaryRadarHandler)
    print(f"\n=======================================================")
    print(f"  SKYGUARD MILITARY RADAR - ADSB TRACKER")
    print(f"  Local Radar Server running on: http://localhost:{PORT}")
    print(f"=======================================================\n")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down SkyGuard radar server...")
        httpd.server_close()

if __name__ == "__main__":
    # Start 1-door centralized background poller (22s interval, max 4,000 req/day quota)
    flight_service.start_background_poller()
    run_server()
