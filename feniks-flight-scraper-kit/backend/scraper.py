from __future__ import annotations

import asyncio
import logging
import re
import time
from datetime import datetime, timezone
from typing import Dict, List, Optional, Set, Tuple

import httpx
from FlightRadarAPI import FlightRadar24API
from FlightRadarAPI.errors import CloudflareError, FlightRadarError
from fr24 import FR24, get_grpc_headers
from fr24.grpc import live_feed
from fr24.proto import parse_data
from fr24.proto.v1_pb2 import (
    DataSource,
    Icon,
    LiveFeedRequest,
    LiveFeedResponse,
    LocationBoundaries,
    RestrictionVisibility,
    Service,
    TrafficType,
    VisibilitySettings,
)
from google.protobuf.field_mask_pb2 import FieldMask

from backend.database import FlightDatabase
from backend.models import (
    BoundingBox,
    DbStats,
    FlightData,
    FlightsResponse,
    FlightTrailResponse,
    MilitaryTodayItem,
    MilitaryTodayResponse,
    TrailPointData,
)

logger = logging.getLogger("flight_radar.scraper")

# Indonesia airspace bounding box (per specification)
INDONESIA_BOUNDS = BoundingBox(
    min_lat=-11.0,
    max_lat=6.5,
    min_lon=95.0,
    max_lon=141.0,
)

# Human-readable labels for FR24 LiveFeed gRPC DataSource enum
DATA_SOURCE_LABELS: Dict[int, str] = {
    DataSource.ADSB: "Terrestrial ADS-B",
    DataSource.MLAT: "MLAT",
    DataSource.FLARM: "FLARM / OGN",
    DataSource.FAA: "FAA",
    DataSource.ESTIMATED: "Estimated",
    DataSource.SATELLITE: "Satellite",
    DataSource.OTHER_DATA_SOURCE: "Other",
    DataSource.UAT: "UAT",
    DataSource.SPIDERTRACKS: "Spidertracks",
    DataSource.AUS: "AUS",
    DataSource.AIERON: "Space-based ADS-B",
}

# Aircraft type classification sets
SMALL_PROP_TYPES: Set[str] = {
    "C208", "K100", "PC6", "PC6T", "PC12", "DHC6", "C172", "C182", "C206", "C210",
    "C152", "C150", "P28A", "P28R", "PA31", "PA34", "PA44", "SR20", "SR22", "DA40",
    "DA42", "DA62", "BE20", "BE36", "BE58", "B350", "BN2P", "TBM7", "TBM8", "TBM9",
    "C212", "NC21", "CN35", "L410", "P750", "AT43", "AT45", "AT72", "AT75", "AT76",
    "DH8A", "DH8B", "DH8C", "DH8D", "SF34", "JS32", "ULAC", "GLID", "PARA",
}

HELI_TYPES: Set[str] = {
    "B06", "B206", "B212", "B407", "B412", "B429", "EC20", "EC30", "EC35", "EC45",
    "EC55", "EC75", "AS50", "AS55", "AS65", "AS32", "S76", "S92", "AW13", "A139",
    "AW16", "A169", "R22", "R44", "R66", "H125", "H135", "H145", "H160", "BK17",
    "MI8", "MI17", "UH1", "B505", "MD52", "H500", "H225", "EC25", "AS3B", "H60",
    "UH60", "H47", "CH47", "H64", "AH64", "S70",
}

MILITARY_AIRCRAFT_TYPES: Set[str] = {
    "C130", "C30J", "C17", "C5M", "A400", "C295", "C27J", "F16", "F15", "F18",
    "F35", "SU27", "SU30", "T50", "K50", "HAWK", "E314", "P8", "P3", "E3CF",
    "E737", "KC10", "KC35", "K35R", "V22", "ANKA", "MQ9", "RQ4", "KT1", "PC7",
    "PC9", "PC21", "M346", "L39", "IL76", "Y20", "AN12", "AN26", "H64", "AH64",
    "H47", "CH47", "UH60", "H60", "MI35", "AS56",
}

MILITARY_CALLSIGN_PREFIXES: Tuple[str, ...] = (
    "IDAF", "TNI", "AURI", "RJWL", "POLRI", "POLAIR", "PENERB",
    "RCH", "CNV", "ASY", "SAF", "RMF", "PAF", "RTAF", "KIW", "RRR",
    "CFC", "GAF", "FAF", "PAT", "SPAR", "SAM", "EVAC", "NAVY", "ARMY",
    "AIRF", "JASDF", "KAF",
)

MILITARY_OPERATOR_KEYWORDS: Tuple[str, ...] = (
    "air force", "navy", "army", "military", "tni ", "tni-", "polri",
    "defense", "defence", "coast guard", "tudm", "penerbad", "puspenerbal",
    "government", "maritime enforcement",
)

MILITARY_REG_PATTERNS: List[Tuple[re.Pattern[str], str]] = [
    (re.compile(r"^(A|AI|T|TT|TL|TS|LD|H)-\d{3,4}$"), "TNI Angkatan Udara (Indonesian Air Force)"),
    (re.compile(r"^HA-\d{3,4}$"), "TNI Angkatan Darat (Penerbad)"),
    (re.compile(r"^(HS|HU|U)-\d{3,4}$"), "TNI Angkatan Laut (Puspenerbal)"),
    (re.compile(r"^P-8\d{3}$"), "TNI Angkatan Laut (Puspenerbal)"),
    (re.compile(r"^P-[1-7]\d{3}$"), "Polri (Poludara)"),
    (re.compile(r"^M\d{2,3}-\d{2}$"), "Royal Malaysian Air Force (TUDM)"),
    (re.compile(r"^A(39|41|47|97)-\d{3}$"), "Royal Australian Air Force (RAAF)"),
]

DOMESTIC_MILITARY_REG_PATTERNS: Tuple[re.Pattern[str], ...] = (
    re.compile(r"^(A|AI|T|TT|TL|TS|LD|H)-\d{3,4}$"),
    re.compile(r"^HA-\d{3,4}$"),
    re.compile(r"^(HS|HU|U)-\d{3,4}$"),
    re.compile(r"^P-[1-8]\d{3}$"),
    re.compile(r"^PK-[A-Z0-9]{3}$"),
)

DOMESTIC_MILITARY_CALLSIGN_PREFIXES: Tuple[str, ...] = (
    "IDAF", "TNI", "TNIAU", "TNIAL", "TNIAD", "AURI", "RJWL",
    "POLRI", "POLAIR", "PENERB", "HA5", "HS7", "P33", "P73", "P4", "P3",
)

FOREIGN_MILITARY_COUNTRY_RULES: List[Tuple[Tuple[str, ...], Tuple[str, ...], str]] = [
    (("CNV", "RCH", "PAT", "SPAR", "SAM", "EVAC", "NAVY", "USAF", "HERKY"), ("united states", "us navy", "us air force", "us army", "usaf"), "Amerika Serikat"),
    (("RMF", "BENZENE", "BISA", "M103", "M54", "M56"), ("malaysian", "tudm", "malaysia"), "Malaysia"),
    (("ASY", "AUSSIE"), ("australian", "raaf", "australia"), "Australia"),
    (("SAF", "RSAF"), ("singapore", "rsaf"), "Singapura"),
    (("PAF",), ("philippine", "philippines"), "Filipina"),
    (("RTAF",), ("thai", "thailand"), "Thailand"),
    (("KIW",), ("new zealand", "rnzaf"), "Selandia Baru"),
    (("RRR", "ASCOT"), ("royal air force", "united kingdom", "raf"), "Inggris"),
    (("FAF", "CTM"), ("french", "france"), "Prancis"),
    (("GAF",), ("german", "germany", "luftwaffe"), "Jerman"),
    (("JASDF", "JAF"), ("japan", "jasdf"), "Jepang"),
    (("KAF",), ("korean", "rokaf"), "Korea Selatan"),
    (("PLAAF",), ("china", "plaaf"), "Tiongkok"),
    (("BRU",), ("brunei",), "Brunei"),
]

# Estimated typical passenger / personnel capacity by ICAO aircraft type: (label, max_seats)
AIRCRAFT_CAPACITY_MAP: Dict[str, Tuple[str, int]] = {
    # Widebody Commercial Jets
    "A388": ("~500–555 kursi", 555),
    "B748": ("~410–467 kursi", 467),
    "B744": ("~360–416 kursi", 416),
    "B77W": ("~350–400 kursi", 400),
    "B772": ("~300–350 kursi", 350),
    "B77L": ("~300–317 kursi", 317),
    "A35K": ("~350–410 kursi", 410),
    "A359": ("~300–350 kursi", 350),
    "B78X": ("~318–336 kursi", 336),
    "B789": ("~280–310 kursi", 310),
    "B788": ("~240–270 kursi", 270),
    "A339": ("~287–377 kursi", 377),
    "A338": ("~250–260 kursi", 260),
    "A333": ("~277–360 kursi", 360),
    "A332": ("~246–293 kursi", 293),
    "A343": ("~250–295 kursi", 295),
    "A346": ("~320–370 kursi", 370),
    "B763": ("~218–269 kursi", 269),
    "B764": ("~245–296 kursi", 296),
    "A306": ("~266 kursi", 266),
    "MD11": ("Kargo (Non-Penumpang)", 0),
    # Narrowbody Commercial Jets
    "B753": ("~243–280 kursi", 280),
    "B752": ("~180–200 kursi", 200),
    "A321": ("~185–230 kursi", 230),
    "A21N": ("~190–240 kursi", 240),
    "B739": ("~180–215 kursi", 215),
    "B39M": ("~178–204 kursi", 204),
    "B738": ("~162–189 kursi", 189),
    "B38M": ("~162–189 kursi", 189),
    "A320": ("~150–180 kursi", 180),
    "A20N": ("~150–186 kursi", 186),
    "C919": ("~158–168 kursi", 168),
    "B737": ("~126–149 kursi", 149),
    "B37M": ("~138–153 kursi", 153),
    "B734": ("~146–168 kursi", 168),
    "B733": ("~126–148 kursi", 148),
    "B735": ("~108–120 kursi", 120),
    "B732": ("~100–118 kursi", 118),
    "A319": ("~124–156 kursi", 156),
    "A19N": ("~140–160 kursi", 160),
    "A318": ("~107–117 kursi", 117),
    "BCS3": ("~130–145 kursi", 145),
    "BCS1": ("~108–120 kursi", 120),
    "E195": ("~116–132 kursi", 132),
    "E295": ("~120–136 kursi", 136),
    "E190": ("~96–114 kursi", 114),
    "E290": ("~97–114 kursi", 114),
    "E175": ("~76–88 kursi", 88),
    "E170": ("~70–78 kursi", 78),
    "CRJX": ("~96–104 kursi", 104),
    "CRJ9": ("~76–90 kursi", 90),
    "CRJ7": ("~66–78 kursi", 78),
    "AJ27": ("~78–90 kursi", 90),
    "F100": ("~97–109 kursi", 109),
    "F70": ("~70–80 kursi", 80),
    # Regional Turboprops
    "DH8D": ("~74–78 kursi", 78),
    "AT76": ("~70–78 kursi", 78),
    "AT75": ("~68–74 kursi", 74),
    "AT72": ("~68–74 kursi", 74),
    "MA60": ("~52–60 kursi", 60),
    "DH8C": ("~50–56 kursi", 56),
    "AT45": ("~46–50 kursi", 50),
    "AT43": ("~42–48 kursi", 48),
    "CN35": ("~38–44 kursi", 44),
    "DH8A": ("~37–39 kursi", 39),
    "SF34": ("~33–36 kursi", 36),
    "C212": ("~20–26 kursi", 26),
    "NC21": ("~20–26 kursi", 26),
    # Pioneer / Bush / General Aviation (Papua & Regional)
    "DHC6": ("~18–19 kursi", 19),
    "L410": ("~17–19 kursi", 19),
    "JS32": ("~18–19 kursi", 19),
    "B350": ("~9–11 kursi", 11),
    "BE20": ("~7–9 kursi", 9),
    "C208": ("~9–14 kursi", 14),
    "K100": ("~8–10 kursi", 10),
    "PC12": ("~6–9 kursi", 9),
    "P750": ("~9 kursi", 9),
    "BN2P": ("~8–9 kursi", 9),
    "PC6": ("~7–10 kursi", 10),
    "PC6T": ("~7–10 kursi", 10),
    "PA31": ("~6–8 kursi", 8),
    "TBM8": ("~4–6 kursi", 6),
    "TBM9": ("~4–6 kursi", 6),
    "C206": ("~5–6 kursi", 6),
    "C210": ("~5–6 kursi", 6),
    "BE58": ("~4–6 kursi", 6),
    "BE36": ("~4–6 kursi", 6),
    "PA34": ("~4–6 kursi", 6),
    "DA62": ("~5–7 kursi", 7),
    "C182": ("~4 kursi", 4),
    "C172": ("~4 kursi", 4),
    "P28A": ("~4 kursi", 4),
    "SR22": ("~4–5 kursi", 5),
    "SR20": ("~4 kursi", 4),
    "DA42": ("~4 kursi", 4),
    "DA40": ("~4 kursi", 4),
    "C152": ("~2 kursi", 2),
    "C150": ("~2 kursi", 2),
    # Business Jets
    "GL7T": ("~14–19 kursi (VIP)", 19),
    "GLF6": ("~13–18 kursi (VIP)", 18),
    "G650": ("~13–18 kursi (VIP)", 18),
    "G550": ("~14–18 kursi (VIP)", 18),
    "GLF5": ("~14–18 kursi (VIP)", 18),
    "GLEX": ("~12–16 kursi (VIP)", 16),
    "GL5T": ("~12–14 kursi (VIP)", 14),
    "FA8X": ("~12–16 kursi (VIP)", 16),
    "FA7X": ("~12–16 kursi (VIP)", 16),
    "CL60": ("~10–12 kursi (VIP)", 12),
    "CL35": ("~8–10 kursi (VIP)", 10),
    "F2TH": ("~8–10 kursi (VIP)", 10),
    "C700": ("~8–12 kursi (VIP)", 12),
    "C680": ("~8–9 kursi (VIP)", 9),
    "C56X": ("~7–9 kursi (VIP)", 9),
    "H25B": ("~7–8 kursi (VIP)", 8),
    "LJ60": ("~7–8 kursi (VIP)", 8),
    "LJ45": ("~7–8 kursi (VIP)", 8),
    "E55P": ("~6–9 kursi (VIP)", 9),
    "C525": ("~5–7 kursi (VIP)", 7),
    # Helicopters
    "MI17": ("~24–30 personel", 30),
    "H225": ("~19–24 kursi", 24),
    "EC25": ("~19–24 kursi", 24),
    "S92": ("~19 kursi", 19),
    "AS32": ("~18–20 kursi", 20),
    "EC75": ("~16–18 kursi", 18),
    "A139": ("~12–15 kursi", 15),
    "AW13": ("~12–15 kursi", 15),
    "B412": ("~12–14 kursi", 14),
    "B212": ("~12–14 kursi", 14),
    "S76": ("~10–12 kursi", 12),
    "A169": ("~8–10 kursi", 10),
    "AW16": ("~8–10 kursi", 10),
    "H145": ("~8–10 kursi", 10),
    "EC45": ("~8–10 kursi", 10),
    "B429": ("~6–7 kursi", 7),
    "H135": ("~6–7 kursi", 7),
    "EC35": ("~6–7 kursi", 7),
    "B407": ("~5–6 kursi", 6),
    "AS50": ("~5–6 kursi", 6),
    "H125": ("~5–6 kursi", 6),
    "EC30": ("~5–6 kursi", 6),
    "B206": ("~4–5 kursi", 5),
    "B505": ("~4 kursi", 4),
    "EC20": ("~4 kursi", 4),
    "R66": ("~4 kursi", 4),
    "R44": ("~3 kursi", 3),
    "R22": ("~1–2 kursi", 2),
    # Military Transport, Fighters & UAV
    "C17": ("~102 personel (Angkut)", 102),
    "A400": ("~116 personel (Angkut)", 116),
    "C30J": ("~92–128 personel (Angkut)", 128),
    "C130": ("~92 personel (Angkut)", 92),
    "C295": ("~71 personel (Angkut)", 71),
    "C27J": ("~60 personel (Angkut)", 60),
    "F16": ("1–2 kru (Tempur)", 2),
    "F15": ("1–2 kru (Tempur)", 2),
    "F18": ("1–2 kru (Tempur)", 2),
    "F35": ("1 kru (Tempur)", 1),
    "SU27": ("1–2 kru (Tempur)", 2),
    "SU30": ("2 kru (Tempur)", 2),
    "T50": ("2 kru (Latih/Tempur)", 2),
    "K50": ("2 kru (Latih/Tempur)", 2),
    "HAWK": ("2 kru (Latih/Tempur)", 2),
    "G12T": ("2 kru (Latih)", 2),
    "KT1": ("2 kru (Latih)", 2),
    "ANKA": ("Tak Berawak (UAV)", 0),
    "MQ9": ("Tak Berawak (UAV)", 0),
    "RQ4": ("Tak Berawak (UAV)", 0),
}

CARGO_OPERATOR_KEYWORDS: Tuple[str, ...] = (
    "cargo", "freight", "fedex", "ups ", "cargolux", "my indo", "tri-mg",
    "raya airways", "jayawijaya dirgantara", "cardig", "dhl", "atlas air",
    "kalitta", "polar air", "nippon cargo",
)

# Built-in instant lookup for major Indonesian, Papua bush-aviation, military, & regional airlines
DEFAULT_AIRLINES_ICAO: Dict[str, str] = {
    "GIA": "Garuda Indonesia",
    "LNI": "Lion Air",
    "BTK": "Batik Air",
    "CTV": "Citilink",
    "SJV": "Super Air Jet",
    "WON": "Wings Air",
    "SJY": "Sriwijaya Air",
    "LKN": "NAM Air",
    "PAS": "Pelita Air",
    "TNU": "TransNusa",
    "AWQ": "Indonesia AirAsia",
    "TGN": "Trigana Air",
    "SQS": "Susi Air",
    "RMY": "Raya Airways",
    "TMG": "Tri-MG Intra Asia Airlines",
    "MYU": "My Indo Airlines",
    "BBN": "BBN Airlines Indonesia",
    "JDE": "Express Cargo Airlines",
    "JWD": "Jayawijaya Dirgantara",
    "MAF": "Mission Aviation Fellowship",
    "SNI": "Smart Aviation",
    "SMM": "Smart Cakrawala Aviation",
    "DIM": "Dimonim Air",
    # Military & Government
    "IDAF": "TNI Angkatan Udara (Indonesian Air Force)",
    "CNV": "United States Navy",
    "RCH": "United States Air Force",
    "ASY": "Royal Australian Air Force",
    "SAF": "Republic of Singapore Air Force",
    "RMF": "Royal Malaysian Air Force (TUDM)",
    "PAF": "Philippine Air Force",
    "RTAF": "Royal Thai Air Force",
    "KIW": "Royal New Zealand Air Force",
    "RRR": "Royal Air Force",
    # Regional & International
    "SIA": "Singapore Airlines",
    "TGW": "Scoot",
    "MAS": "Malaysia Airlines",
    "AXM": "AirAsia",
    "XAX": "AirAsia X",
    "MXD": "Batik Air Malaysia",
    "FFM": "Firefly",
    "RBA": "Royal Brunei Airlines",
    "QFA": "Qantas",
    "JST": "Jetstar",
    "VOZ": "Virgin Australia",
    "ANG": "Air Niugini",
    "PAL": "Philippine Airlines",
    "CEB": "Cebu Pacific",
    "CPA": "Cathay Pacific",
    "EVA": "EVA Air",
    "CAL": "China Airlines",
    "CSN": "China Southern Airlines",
    "CES": "China Eastern Airlines",
    "CCA": "Air China",
    "ANA": "All Nippon Airways",
    "JAL": "Japan Airlines",
    "KAL": "Korean Air",
    "AAR": "Asiana Airlines",
    "UAE": "Emirates",
    "QTR": "Qatar Airways",
    "ETD": "Etihad Airways",
    "THY": "Turkish Airlines",
    "KLM": "KLM Royal Dutch Airlines",
    "THA": "Thai Airways",
    "HVN": "Vietnam Airlines",
    "VJC": "VietJet Air",
    "FDX": "FedEx Express",
    "UPS": "UPS Airlines",
    "CLX": "Cargolux",
}

DEFAULT_ICAO_TO_IATA: Dict[str, str] = {
    "GIA": "GA", "LNI": "JT", "BTK": "ID", "CTV": "QG", "SJV": "IU",
    "WON": "IW", "SJY": "SJ", "LKN": "IN", "PAS": "IP", "TNU": "8B",
    "AWQ": "QZ", "TGN": "IL", "SQS": "SI", "SIA": "SQ", "TGW": "TR",
    "MAS": "MH", "AXM": "AK", "XAX": "D7", "MXD": "OD", "FFM": "FY",
    "RBA": "BI", "QFA": "QF", "JST": "JQ", "VOZ": "VA", "ANG": "PX",
    "PAL": "PR", "CEB": "5J", "CPA": "CX", "EVA": "BR", "CAL": "CI",
    "CSN": "CZ", "CES": "MU", "CCA": "CA", "ANA": "NH", "JAL": "JL",
    "KAL": "KE", "AAR": "OZ", "UAE": "EK", "QTR": "QR", "ETD": "EY",
    "THY": "TK", "KLM": "KL", "THA": "TG", "HVN": "VN", "VJC": "VJ",
    "FDX": "FX", "UPS": "5X", "CLX": "CV", "CRK": "HX", "AIC": "AI",
    "IGO": "6E", "ANZ": "NZ", "SLK": "MI", "SWR": "LX", "DLH": "LH",
    "AFR": "AF", "BAW": "BA", "SVA": "SV", "OMA": "WY", "ALK": "UL",
}

DEFAULT_AIRLINES_IATA: Dict[str, str] = {
    "GA": "Garuda Indonesia",
    "JT": "Lion Air",
    "ID": "Batik Air",
    "QG": "Citilink",
    "IU": "Super Air Jet",
    "IW": "Wings Air",
    "SJ": "Sriwijaya Air",
    "IN": "NAM Air",
    "IP": "Pelita Air",
    "8B": "TransNusa",
    "QZ": "Indonesia AirAsia",
    "IL": "Trigana Air",
    "SI": "Susi Air",
    "SQ": "Singapore Airlines",
    "TR": "Scoot",
    "MH": "Malaysia Airlines",
    "AK": "AirAsia",
    "D7": "AirAsia X",
    "OD": "Batik Air Malaysia",
    "BI": "Royal Brunei Airlines",
    "QF": "Qantas",
    "JQ": "Jetstar",
    "VA": "Virgin Australia",
    "PX": "Air Niugini",
    "PR": "Philippine Airlines",
    "5J": "Cebu Pacific",
    "CX": "Cathay Pacific",
    "BR": "EVA Air",
    "CI": "China Airlines",
    "CZ": "China Southern Airlines",
    "MU": "China Eastern Airlines",
    "NH": "All Nippon Airways",
    "JL": "Japan Airlines",
    "KE": "Korean Air",
    "EK": "Emirates",
    "QR": "Qatar Airways",
    "EY": "Etihad Airways",
    "TK": "Turkish Airlines",
    "KL": "KLM Royal Dutch Airlines",
    "TG": "Thai Airways",
    "VN": "Vietnam Airlines",
    "VJ": "VietJet Air",
}

# Common Indonesian general/bush aviation registration prefixes (e.g., Papua operators)
REG_PREFIX_OPERATORS: List[Tuple[str, str]] = [
    ("PK-MA", "Mission Aviation Fellowship (MAF)"),
    ("PK-SN", "Smart Aviation"),
    ("PK-SC", "Smart Aviation"),
    ("PK-SM", "Smart Aviation"),
    ("PK-BV", "Susi Air"),
    ("PK-VV", "Susi Air"),
    ("PK-UC", "Yajasi Aviation"),
    ("PK-SD", "Adventist Aviation Indonesia"),
    ("PK-NG", "Nasional Global Aviasi"),
    ("PK-JR", "Jayawijaya Dirgantara"),
    ("PK-YS", "Trigana Air"),
    ("PK-YR", "Trigana Air"),
    ("PK-DL", "Dimonim Air"),
    ("PK-HV", "Helivida"),
    ("PK-EC", "Express Cargo Airlines"),
]

# Built-in instant lookup for major Indonesian, Papua, & regional airports
DEFAULT_AIRPORTS_IATA: Dict[str, str] = {
    "CGK": "Jakarta (Soekarno-Hatta)",
    "HLP": "Jakarta (Halim Perdanakusuma)",
    "SUB": "Surabaya (Juanda)",
    "DPS": "Bali / Denpasar (Ngurah Rai)",
    "UPG": "Makassar (Sultan Hasanuddin)",
    "KNO": "Medan (Kualanamu)",
    "BPN": "Balikpapan (Sepinggan)",
    "YIA": "Yogyakarta (YIA)",
    "JOG": "Yogyakarta (Adisutjipto)",
    "SOC": "Solo (Adi Soemarmo)",
    "SRG": "Semarang (Ahmad Yani)",
    "BDO": "Bandung (Husein Sastranegara)",
    "KJT": "Majalengka (Kertajati)",
    "PLM": "Palembang (SMB II)",
    "PKU": "Pekanbaru (SSK II)",
    "PDG": "Padang (Minangkabau)",
    "BTH": "Batam (Hang Nadim)",
    "BTJ": "Banda Aceh (Sultan Iskandar Muda)",
    "TKG": "Bandar Lampung (Radin Inten II)",
    "PNK": "Pontianak (Supadio)",
    "BDJ": "Banjarmasin (Syamsudin Noor)",
    "PKY": "Palangka Raya (Tjilik Riwut)",
    "AAP": "Samarinda (APT Pranoto)",
    "TRK": "Tarakan (Juwata)",
    "MDC": "Manado (Sam Ratulangi)",
    "PLW": "Palu (Mutiara SIS Al-Jufrie)",
    "KDI": "Kendari (Haluoleo)",
    "GTO": "Gorontalo (Djalaluddin)",
    "AMQ": "Ambon (Pattimura)",
    "TTE": "Ternate (Sultan Babullah)",
    "DJJ": "Jayapura (Sentani)",
    "TIM": "Timika (Mozes Kilangin)",
    "SOQ": "Sorong (Domine Eduard Osok)",
    "MKW": "Manokwari (Rendani)",
    "BIK": "Biak (Frans Kaisiepo)",
    "MKQ": "Merauke (Mopah)",
    "WMX": "Wamena",
    "NBX": "Nabire",
    "OKL": "Oksibil",
    "ILA": "Ilaga",
    "TMH": "Tanah Merah",
    "NTI": "Bintuni",
    "FKQ": "Fakfak",
    "KNG": "Kaimana",
    "EWI": "Enarotali",
    "MDP": "Mindiptana",
    "ZRI": "Serui",
    "DEX": "Dekai (Nop Goliat)",
    "LII": "Mulia",
    "LOP": "Lombok (Zainuddin Abdul Madjid)",
    "KOE": "Kupang (El Tari)",
    "LBJ": "Labuan Bajo (Komodo)",
    "SIN": "Singapore (Changi)",
    "KUL": "Kuala Lumpur (KLIA)",
    "SZB": "Kuala Lumpur (Subang)",
    "PEN": "Penang",
    "BKI": "Kota Kinabalu",
    "KCH": "Kuching",
    "BWN": "Bandar Seri Begawan",
    "DIL": "Dili",
    "POM": "Port Moresby",
    "PER": "Perth",
    "SYD": "Sydney",
    "MEL": "Melbourne",
    "BNE": "Brisbane",
    "DRW": "Darwin",
    "MNL": "Manila",
    "HKG": "Hong Kong",
    "TPE": "Taipei (Taoyuan)",
    "BKK": "Bangkok (Suvarnabhumi)",
    "DMK": "Bangkok (Don Mueang)",
    "SGN": "Ho Chi Minh City",
    "DXB": "Dubai",
    "DOH": "Doha",
    "ICN": "Seoul (Incheon)",
    "NRT": "Tokyo (Narita)",
    "HND": "Tokyo (Haneda)",
    "PVG": "Shanghai (Pudong)",
    "CAN": "Guangzhou",
    "AMS": "Amsterdam",
    "IST": "Istanbul",
}


class FlightRadarService:
    """Thread-safe, cached, rate-limit-aware FlightRadar24 LiveFeed gRPC scraper.

    Uses FlightRadar24's modern gRPC-Web LiveFeed endpoint (`data-feed.flightradar24.com`)
    with all 11 data sources enabled plus a parallel `MILITARY_AND_GOVERNMENT` service query
    so military, government, and small general aviation aircraft are accurately detected.
    """

    def __init__(
        self,
        bounds: BoundingBox = INDONESIA_BOUNDS,
        cache_ttl_seconds: float = 8.0,
        min_upstream_interval: float = 6.0,
    ) -> None:
        self.bounds = bounds
        self.cache_ttl_seconds = cache_ttl_seconds
        self.min_upstream_interval = min_upstream_interval

        self._legacy_api = FlightRadar24API()
        self._http_client: Optional[httpx.AsyncClient] = None
        self._lock = asyncio.Lock()
        self._trail_lock = asyncio.Lock()
        self.db = FlightDatabase()

        # Cached flight payload
        self._cached_flights: List[FlightData] = []
        self._last_fetch_mono: float = 0.0
        self._last_updated_iso: str = ""
        self._active_feed_name: str = "FlightRadar24 LiveFeed gRPC"

        # Backoff state to prevent IP bans on transient errors / 429s
        self._consecutive_errors: int = 0
        self._backoff_until_mono: float = 0.0
        self._last_error_msg: Optional[str] = None

        # Lookup caches (pre-seeded with Indonesian/regional defaults + SQLite airports)
        self._airlines_icao: Dict[str, str] = dict(DEFAULT_AIRLINES_ICAO)
        self._airlines_iata: Dict[str, str] = dict(DEFAULT_AIRLINES_IATA)
        self._icao_to_iata: Dict[str, str] = dict(DEFAULT_ICAO_TO_IATA)
        self._airports_iata: Dict[str, str] = {**self.db.get_airport_iata_map(), **DEFAULT_AIRPORTS_IATA}
        self._reference_loaded: bool = False
        self._backfill_existing_military_origin()

    @property
    def bounds_str(self) -> str:
        """Legacy FR24 format: tl_y,br_y,tl_x,br_x -> max_lat,min_lat,min_lon,max_lon."""
        return (
            f"{self.bounds.max_lat},{self.bounds.min_lat},"
            f"{self.bounds.min_lon},{self.bounds.max_lon}"
        )

    def _get_http_client(self) -> httpx.AsyncClient:
        if self._http_client is None or self._http_client.is_closed:
            self._http_client = httpx.AsyncClient(
                timeout=httpx.Timeout(20.0, connect=10.0),
                follow_redirects=True,
            )
        return self._http_client

    async def close(self) -> None:
        if self._http_client is not None and not self._http_client.is_closed:
            await self._http_client.aclose()
        self.db.close()

    async def load_reference_data(self) -> None:
        """Asynchronously enrich airline lookup table from FR24 once at startup."""
        if self._reference_loaded:
            return
        try:
            airlines = await asyncio.to_thread(self._legacy_api.get_airlines)
            if isinstance(airlines, list):
                for entry in airlines:
                    name = (entry.get("Name") or "").strip()
                    icao = (entry.get("ICAO") or "").strip().upper()
                    iata = (entry.get("IATA") or "").strip().upper()
                    if not name:
                        continue
                    if icao and icao not in self._airlines_icao:
                        self._airlines_icao[icao] = name
                    if iata and iata not in self._airlines_iata:
                        self._airlines_iata[iata] = name
                    if icao and iata and icao not in self._icao_to_iata:
                        self._icao_to_iata[icao] = iata
            self._reference_loaded = True
            logger.info(
                "Loaded airline lookup table: %d ICAO / %d IATA entries",
                len(self._airlines_icao),
                len(self._airlines_iata),
            )
        except Exception as exc:
            logger.warning("Could not load FR24 airline directory (using built-in map): %s", exc)

    def _backfill_existing_military_origin(self) -> None:
        """Ensure military rows already stored in SQLite today have accurate foreign/domestic flags."""
        try:
            _, rows = self.db.get_military_flights_today()
            updates = []
            for r in rows:
                is_foreign, country = self._classify_military_origin(
                    is_military=True,
                    registration=r.get("registration", ""),
                    callsign=r.get("callsign", ""),
                    airline_name=r.get("airline", ""),
                )
                updates.append((1 if is_foreign else 0, country, r["flight_id"]))
            if updates:
                self.db.update_military_classifications(updates)
        except Exception as exc:
            logger.warning("Could not backfill existing military origin flags: %s", exc)

    def _classify_military_origin(
        self,
        *,
        is_military: bool,
        registration: str,
        callsign: str,
        airline_name: str,
    ) -> Tuple[bool, str]:
        """Classify a military aircraft as Domestic (Indonesia) vs Foreign Military + country label."""
        if not is_military:
            return False, ""

        reg = (registration or "").strip().upper()
        cs = (callsign or "").strip().upper()
        al = (airline_name or "").strip().lower()

        # Explicit foreign registration prefixes first (e.g., M54-02 Malaysia, A97- Australia)
        if re.match(r"^M\d{2,3}-\d{2}$", reg):
            return True, "Malaysia"
        if re.match(r"^A(39|41|47|97)-\d{3}$", reg):
            return True, "Australia"

        # Check domestic Indonesian military / police indicators
        if any(kw in al for kw in ("tni", "indonesian air force", "polri", "indonesia", "penerbad", "puspenerbal")):
            return False, "Indonesia"
        if reg and any(pat.match(reg) for pat in DOMESTIC_MILITARY_REG_PATTERNS):
            return False, "Indonesia"
        if cs and any(cs.startswith(pref) for pref in DOMESTIC_MILITARY_CALLSIGN_PREFIXES):
            return False, "Indonesia"

        # Match known foreign military country/force
        for cs_prefixes, al_keywords, country_label in FOREIGN_MILITARY_COUNTRY_RULES:
            if any(cs.startswith(p) for p in cs_prefixes) or any(kw in al for kw in al_keywords):
                return True, country_label

        # US Navy / USAF pure numeric or YY-NNNN serials (e.g. 165830, 08-8601)
        if re.match(r"^(\d{6}|\d{2}-\d{4,5})$", reg):
            return True, "Amerika Serikat"

        return True, "Asing"

    def _match_military_operator(self, registration: str, callsign: str) -> Optional[str]:
        reg = (registration or "").strip().upper()
        cs = (callsign or "").strip().upper()

        for pattern, operator in MILITARY_REG_PATTERNS:
            if reg and pattern.match(reg):
                return operator

        if cs.startswith(("RJWL", "IDAF", "TNIAU", "AURI")):
            return "TNI Angkatan Udara (Indonesian Air Force)"
        if cs.startswith(("TNIAD", "PENERBAD")):
            return "TNI Angkatan Darat (Penerbad)"
        if cs.startswith(("TNIAL", "PENERBAL")):
            return "TNI Angkatan Laut (Puspenerbal)"
        if cs.startswith(("POLRI", "POLAIR")):
            return "Polri (Poludara)"

        return None

    def _classify_aircraft(
        self,
        *,
        is_fr24_military: bool,
        icon_id: Optional[int],
        aircraft_code: str,
        callsign: str,
        registration: str,
        airline_name: str,
    ) -> Tuple[bool, str]:
        code = (aircraft_code or "").strip().upper()
        cs = (callsign or "").strip().upper()
        reg = (registration or "").strip().upper()
        airline_l = (airline_name or "").lower()

        is_mil = is_fr24_military
        if not is_mil and icon_id == Icon.FGTR:
            is_mil = True
        if not is_mil and code in MILITARY_AIRCRAFT_TYPES:
            is_mil = True
        if not is_mil and any(cs.startswith(pref) for pref in MILITARY_CALLSIGN_PREFIXES):
            is_mil = True
        if not is_mil and any(kw in airline_l for kw in MILITARY_OPERATOR_KEYWORDS):
            is_mil = True
        if not is_mil and self._match_military_operator(reg, cs) is not None:
            is_mil = True

        if is_mil:
            return True, "military"
        if code in HELI_TYPES or icon_id == Icon.EC:
            return False, "helicopter"
        if code in SMALL_PROP_TYPES or icon_id in (Icon.C206, Icon.C303, Icon.ASW20, Icon.DRON):
            return False, "small"
        return False, "commercial"

    def _resolve_airline(
        self,
        icao: str,
        iata: str,
        callsign: str,
        flight_number: str = "",
        registration: str = "",
        is_military_hint: bool = False,
    ) -> Tuple[str, str, str]:
        """Resolve airline/operator full name and infer missing IATA/ICAO codes."""
        icao_u = (icao or "").strip().upper()
        iata_u = (iata or "").strip().upper()
        cs = (callsign or "").strip().upper()
        fn = (flight_number or "").strip().upper()
        reg = (registration or "").strip().upper()

        # Check explicit Indonesian/regional military registration & callsign patterns first
        mil_op = self._match_military_operator(reg, cs)
        if mil_op:
            return mil_op, iata_u, icao_u

        # Infer ICAO from 3-letter callsign prefix followed by digit (e.g., GIA402, CNV8430)
        if not icao_u and len(cs) >= 4 and cs[:3].isalpha() and cs[3].isdigit():
            if cs[:3] in self._airlines_icao:
                icao_u = cs[:3]

        # Infer IATA from 2-char flight number prefix (e.g., GA402, 8B123, 5J759)
        if not iata_u and len(fn) >= 3 and fn[:2] in self._airlines_iata:
            iata_u = fn[:2]

        # Backfill IATA from ICAO -> IATA directory so airline logos resolve reliably
        if not iata_u and icao_u in self._icao_to_iata:
            iata_u = self._icao_to_iata[icao_u]

        if icao_u in self._airlines_icao:
            return self._airlines_icao[icao_u], iata_u, icao_u
        if iata_u in self._airlines_iata:
            return self._airlines_iata[iata_u], iata_u, icao_u

        # Check Indonesian bush/general aviation operator registration prefixes
        for prefix, operator in REG_PREFIX_OPERATORS:
            if reg.startswith(prefix):
                return operator, iata_u, icao_u

        if icao_u:
            return icao_u, iata_u, icao_u
        if iata_u:
            return iata_u, iata_u, icao_u
        if is_military_hint:
            return "Military / Government", "", ""
        return "General Aviation / Private", "", ""

    def _estimate_capacity(self, aircraft_code: str, airline_name: str, is_military: bool) -> Tuple[str, int]:
        code = (aircraft_code or "").strip().upper()
        al = (airline_name or "").strip().lower()

        if code in ("ANKA", "MQ9", "RQ4", "DRON"):
            return "Tak Berawak (UAV)", 0

        if any(kw in al for kw in CARGO_OPERATOR_KEYWORDS):
            return "Kargo (Non-Penumpang)", 0

        if code in AIRCRAFT_CAPACITY_MAP:
            return AIRCRAFT_CAPACITY_MAP[code]

        if is_military:
            return "Militer / Khusus", 0
        if code in HELI_TYPES:
            return "~4–12 kursi (Heli)", 12
        if code in SMALL_PROP_TYPES:
            return "~4–19 kursi", 19
        return "Tidak diketahui", 0

    def _resolve_airport(self, iata: str) -> str:
        code = (iata or "").strip().upper()
        if not code:
            return ""
        return self._airports_iata.get(code, "")

    async def _query_grpc_live_feed(self, services: List[int]) -> LiveFeedResponse:
        client = self._get_http_client()
        req = LiveFeedRequest(
            bounds=LocationBoundaries(
                north=self.bounds.max_lat,
                south=self.bounds.min_lat,
                west=self.bounds.min_lon,
                east=self.bounds.max_lon,
            ),
            settings=VisibilitySettings(
                sources_list=list(range(11)),
                services_list=services,
                traffic_type=TrafficType.ALL,
                only_restricted=False,
            ),
            field_mask=FieldMask(paths=["flight", "reg", "route", "type"]),
            highlight_mode=False,
            stats=True,
            limit=1500,
            maxage=14400,
            restriction_mode=RestrictionVisibility.NOT_VISIBLE,
        )

        resp = await live_feed(client, req, get_grpc_headers(auth=None))
        if resp.status_code != 200:
            raise RuntimeError(f"FR24 gRPC LiveFeed HTTP {resp.status_code}")

        return parse_data(resp.content, LiveFeedResponse).unwrap()

    async def _fetch_grpc_live_feed(self) -> List[FlightData]:
        """Fetch all live flights + official MILITARY_AND_GOVERNMENT flight IDs in parallel."""
        all_task = self._query_grpc_live_feed(list(range(12)))
        mil_task = self._query_grpc_live_feed([Service.MILITARY_AND_GOVERNMENT])

        results = await asyncio.gather(all_task, mil_task, return_exceptions=True)
        if isinstance(results[0], Exception):
            raise results[0]

        all_resp: LiveFeedResponse = results[0]
        mil_ids: Set[int] = set()
        merged_flights = {f.flightid: f for f in all_resp.flights_list}

        if not isinstance(results[1], Exception):
            mil_resp: LiveFeedResponse = results[1]
            for mf in mil_resp.flights_list:
                mil_ids.add(mf.flightid)
                merged_flights.setdefault(mf.flightid, mf)
        else:
            logger.warning("Military service sub-query failed (using local heuristics): %s", results[1])

        parsed: List[FlightData] = []

        for f in merged_flights.values():
            lat = float(f.lat)
            lon = float(f.lon)

            if not (
                self.bounds.min_lat <= lat <= self.bounds.max_lat
                and self.bounds.min_lon <= lon <= self.bounds.max_lon
            ):
                continue

            flight_id = f"{f.flightid:x}"
            ei = f.extra_info

            callsign = (f.callsign or "").strip().upper()
            flight_num = (ei.flight or "").strip().upper()
            registration = (ei.reg or "").strip().upper()
            aircraft_code = (ei.type or "").strip().upper() or "N/A"
            is_fr24_mil = f.flightid in mil_ids

            origin = ""
            destination = ""
            if ei.HasField("route"):
                origin = (getattr(ei.route, "from", "") or "").strip().upper()
                destination = (ei.route.to or "").strip().upper()
            origin = origin or "N/A"
            destination = destination or "N/A"

            altitude = int(f.alt or 0)
            ground_speed = int(f.speed or 0)
            speed_kmh = int(round(ground_speed * 1.852))
            heading = int(f.track or 0) % 360
            vertical_speed = int(ei.vspeed or 0)
            on_ground = bool(f.on_ground)
            squawk = f"{ei.squawk:04d}" if ei.squawk else ""
            timestamp = int((f.timestamp_ms or 0) // 1000)
            data_source = DATA_SOURCE_LABELS.get(int(f.source), "ADS-B")

            airline_name, airline_iata, airline_icao = self._resolve_airline(
                icao="",
                iata="",
                callsign=callsign,
                flight_number=flight_num,
                registration=registration,
                is_military_hint=is_fr24_mil,
            )

            is_military, category = self._classify_aircraft(
                is_fr24_military=is_fr24_mil,
                icon_id=int(f.icon),
                aircraft_code=aircraft_code,
                callsign=callsign,
                registration=registration,
                airline_name=airline_name,
            )
            is_foreign_military, military_country = self._classify_military_origin(
                is_military=is_military,
                registration=registration,
                callsign=callsign,
                airline_name=airline_name,
            )

            seat_capacity, seat_capacity_max = self._estimate_capacity(
                aircraft_code, airline_name, is_military
            )

            display_flight = flight_num or callsign or registration or f"ID-{flight_id}"
            display_callsign = callsign or registration or flight_num or "N/A"

            parsed.append(
                FlightData(
                    id=flight_id,
                    flight_number=display_flight,
                    callsign=display_callsign,
                    airline=airline_name,
                    airline_iata=airline_iata,
                    airline_icao=airline_icao,
                    aircraft_type=aircraft_code,
                    seat_capacity=seat_capacity,
                    seat_capacity_max=seat_capacity_max,
                    registration=registration,
                    origin=origin,
                    origin_name=self._resolve_airport(origin),
                    destination=destination,
                    destination_name=self._resolve_airport(destination),
                    latitude=round(lat, 5),
                    longitude=round(lon, 5),
                    altitude=altitude,
                    speed=ground_speed,
                    speed_kmh=speed_kmh,
                    heading=heading,
                    vertical_speed=vertical_speed,
                    on_ground=on_ground,
                    squawk=squawk,
                    data_source=data_source,
                    is_military=is_military,
                    is_foreign_military=is_foreign_military,
                    military_country=military_country,
                    category=category,
                    timestamp=timestamp,
                )
            )

        parsed.sort(key=lambda item: (item.on_ground, -item.altitude, item.callsign))
        self._active_feed_name = "FlightRadar24 LiveFeed gRPC"
        return parsed

    def _fetch_legacy_flights_sync(self) -> List[FlightData]:
        """Fallback fetcher using legacy FlightRadarAPI (`feed.js`)."""
        raw_flights = self._legacy_api.get_flights(bounds=self.bounds_str)
        parsed: List[FlightData] = []

        for f in raw_flights:
            try:
                lat = float(getattr(f, "latitude", 0.0))
                lon = float(getattr(f, "longitude", 0.0))
            except (TypeError, ValueError):
                continue

            if not (
                self.bounds.min_lat <= lat <= self.bounds.max_lat
                and self.bounds.min_lon <= lon <= self.bounds.max_lon
            ):
                continue

            flight_id = str(getattr(f, "id", "") or "").strip()
            if not flight_id:
                continue

            number = str(getattr(f, "number", "") or "").strip().upper()
            callsign = str(getattr(f, "callsign", "") or "").strip().upper()
            airline_icao = str(getattr(f, "airline_icao", "") or "").strip().upper()
            airline_iata = str(getattr(f, "airline_iata", "") or "").strip().upper()
            aircraft_code = str(getattr(f, "aircraft_code", "") or "").strip().upper() or "N/A"
            registration = str(getattr(f, "registration", "") or "").strip().upper()
            origin = str(getattr(f, "origin_airport_iata", "") or "").strip().upper() or "N/A"
            destination = str(getattr(f, "destination_airport_iata", "") or "").strip().upper() or "N/A"

            altitude = int(getattr(f, "altitude", 0) or 0)
            ground_speed = int(getattr(f, "ground_speed", 0) or 0)
            speed_kmh = int(round(ground_speed * 1.852))
            heading = int(getattr(f, "heading", 0) or 0) % 360
            vertical_speed = int(getattr(f, "vertical_speed", 0) or 0)
            on_ground = bool(getattr(f, "on_ground", 0))
            squawk = str(getattr(f, "squawk", "") or "").strip()
            timestamp = int(getattr(f, "time", 0) or 0)

            airline_name, resolved_iata, resolved_icao = self._resolve_airline(
                airline_icao, airline_iata, callsign, number, registration
            )
            is_military, category = self._classify_aircraft(
                is_fr24_military=False,
                icon_id=None,
                aircraft_code=aircraft_code,
                callsign=callsign,
                registration=registration,
                airline_name=airline_name,
            )
            is_foreign_military, military_country = self._classify_military_origin(
                is_military=is_military,
                registration=registration,
                callsign=callsign,
                airline_name=airline_name,
            )

            seat_capacity, seat_capacity_max = self._estimate_capacity(
                aircraft_code, airline_name, is_military
            )

            parsed.append(
                FlightData(
                    id=flight_id,
                    flight_number=number or callsign or registration or "N/A",
                    callsign=callsign or registration or number or "N/A",
                    airline=airline_name,
                    airline_iata=resolved_iata,
                    airline_icao=resolved_icao,
                    aircraft_type=aircraft_code,
                    seat_capacity=seat_capacity,
                    seat_capacity_max=seat_capacity_max,
                    registration=registration,
                    origin=origin,
                    origin_name=self._resolve_airport(origin),
                    destination=destination,
                    destination_name=self._resolve_airport(destination),
                    latitude=round(lat, 5),
                    longitude=round(lon, 5),
                    altitude=altitude,
                    speed=ground_speed,
                    speed_kmh=speed_kmh,
                    heading=heading,
                    vertical_speed=vertical_speed,
                    on_ground=on_ground,
                    squawk=squawk,
                    data_source="ADS-B (Legacy Feed)",
                    is_military=is_military,
                    is_foreign_military=is_foreign_military,
                    military_country=military_country,
                    category=category,
                    timestamp=timestamp,
                )
            )

        parsed.sort(key=lambda item: (item.on_ground, -item.altitude, item.callsign))
        self._active_feed_name = "FlightRadar24 Legacy Feed"
        return parsed

    def _build_response(
        self,
        flights: List[FlightData],
        cached: bool,
        stale: bool = False,
        warning: Optional[str] = None,
    ) -> FlightsResponse:
        now_mono = time.monotonic()
        age = max(0.0, round(now_mono - self._last_fetch_mono, 2)) if self._last_fetch_mono else 0.0
        airborne_count = sum(1 for f in flights if not f.on_ground)
        ground_count = len(flights) - airborne_count
        military_count = sum(1 for f in flights if f.is_military)
        foreign_military_count = sum(1 for f in flights if f.is_foreign_military)

        return FlightsResponse(
            source=self._active_feed_name,
            bounds=self.bounds,
            total=len(flights),
            airborne_count=airborne_count,
            ground_count=ground_count,
            military_count=military_count,
            foreign_military_count=foreign_military_count,
            cached=cached,
            stale=stale,
            cache_age_seconds=age,
            cache_ttl_seconds=self.cache_ttl_seconds,
            updated_at=self._last_updated_iso or datetime.now(timezone.utc).isoformat(),
            warning=warning,
            db_stats=DbStats(**self.db.get_stats()),
            flights=flights,
        )

    async def get_flights(self, force_refresh: bool = False) -> Tuple[FlightsResponse, str]:
        """Return Indonesian airspace flights with TTL cache, single-flight lock, and error backoff."""
        now = time.monotonic()
        has_cache = bool(self._cached_flights) and self._last_fetch_mono > 0

        if has_cache and not force_refresh and (now - self._last_fetch_mono) < self.cache_ttl_seconds:
            return self._build_response(self._cached_flights, cached=True), "HIT"

        async with self._lock:
            now = time.monotonic()
            has_cache = bool(self._cached_flights) and self._last_fetch_mono > 0
            elapsed = now - self._last_fetch_mono

            if has_cache and not force_refresh and elapsed < self.cache_ttl_seconds:
                return self._build_response(self._cached_flights, cached=True), "HIT"

            if has_cache and elapsed < self.min_upstream_interval:
                return (
                    self._build_response(
                        self._cached_flights,
                        cached=True,
                        warning=f"Menampilkan data cache ({elapsed:.1f} dtk lalu) untuk menjaga batas request.",
                    ),
                    "HIT",
                )

            if now < self._backoff_until_mono:
                wait_left = round(self._backoff_until_mono - now, 1)
                warn = (
                    f"Upstream FlightRadar24 sedang cooldown ({wait_left}s). "
                    f"Menampilkan data terakhir. ({self._last_error_msg or 'rate limit'})"
                )
                if has_cache:
                    return self._build_response(self._cached_flights, cached=True, stale=True, warning=warn), "STALE"
                raise RuntimeError(warn)

            try:
                try:
                    flights = await self._fetch_grpc_live_feed()
                except Exception as grpc_exc:
                    logger.warning("gRPC LiveFeed failed (%s), falling back to legacy feed.js", grpc_exc)
                    flights = await asyncio.to_thread(self._fetch_legacy_flights_sync)

                self._cached_flights = flights
                self._last_fetch_mono = time.monotonic()
                self._last_updated_iso = datetime.now(timezone.utc).isoformat()
                self._consecutive_errors = 0
                self._backoff_until_mono = 0.0
                self._last_error_msg = None

                # Persist active aircraft & track points into SQLite
                try:
                    saved_pts = await asyncio.to_thread(self.db.save_flights_batch, flights)
                    logger.info(
                        "Fetched %d live flights via %s (+%d DB track points)",
                        len(flights),
                        self._active_feed_name,
                        saved_pts,
                    )
                except Exception as db_exc:
                    logger.warning("Failed to persist flights batch to SQLite: %s", db_exc)

                return self._build_response(flights, cached=False), "MISS"

            except (CloudflareError, FlightRadarError) as exc:
                self._consecutive_errors += 1
                backoff = min(60.0, 5.0 * (2 ** (self._consecutive_errors - 1)))
                self._backoff_until_mono = time.monotonic() + backoff
                self._last_error_msg = f"FlightRadar24 error: {exc}"
                logger.error("FR24 error (backoff %.1fs): %s", backoff, exc)
                if has_cache:
                    return (
                        self._build_response(
                            self._cached_flights,
                            cached=True,
                            stale=True,
                            warning=f"Gagal menyegarkan data FR24 ({exc}). Menampilkan data cache terakhir.",
                        ),
                        "STALE",
                    )
                raise

            except Exception as exc:
                self._consecutive_errors += 1
                backoff = min(60.0, 5.0 * (2 ** (self._consecutive_errors - 1)))
                self._backoff_until_mono = time.monotonic() + backoff
                self._last_error_msg = str(exc)
                logger.exception("Unexpected error fetching FR24 data (backoff %.1fs)", backoff)
                if has_cache:
                    return (
                        self._build_response(
                            self._cached_flights,
                            cached=True,
                            stale=True,
                            warning="Koneksi ke FlightRadar24 terganggu sementara. Menampilkan data terakhir.",
                        ),
                        "STALE",
                    )
                raise

    async def _backfill_flight_trail(self, flight_id: str) -> int:
        """Fetch historical trail points from FR24 flight_details gRPC and persist into SQLite."""
        try:
            fid_int = int(flight_id, 16)
        except ValueError:
            return 0

        try:
            async with FR24(client=self._get_http_client()) as fr24_client:
                details = await fr24_client.flight_details.fetch(fid_int)
                proto = details.to_proto()
                trail_pts = []
                for tp in proto.flight_trail_list:
                    if tp.lat == 0.0 and tp.lon == 0.0:
                        continue
                    trail_pts.append(
                        {
                            "latitude": float(tp.lat),
                            "longitude": float(tp.lon),
                            "altitude": int(tp.altitude or 0),
                            "speed": int(tp.spd or 0),
                            "heading": int(tp.heading or 0) % 360,
                            "on_ground": int(tp.altitude or 0) <= 50 and int(tp.spd or 0) < 40,
                            "timestamp": int(tp.snapshot_id or 0),
                        }
                    )
                return await asyncio.to_thread(self.db.save_trail_points, flight_id, trail_pts, True)
        except Exception as exc:
            logger.warning("Could not backfill trail for %s from FR24: %s", flight_id, exc)
            return 0

    async def get_flight_trail(self, flight_id: str) -> FlightTrailResponse:
        """Return chronological flight route from SQLite, backfilling once on first click."""
        fid = flight_id.strip().lower()
        backfilled_now = False

        already_backfilled = await asyncio.to_thread(self.db.is_backfilled, fid)
        if not already_backfilled:
            async with self._trail_lock:
                already_backfilled = await asyncio.to_thread(self.db.is_backfilled, fid)
                if not already_backfilled:
                    inserted = await self._backfill_flight_trail(fid)
                    backfilled_now = inserted > 0

        meta, raw_points, distance_km = await asyncio.to_thread(self.db.get_flight_trail, fid)

        # Fallback to live cache if flight wasn't in DB metadata yet
        cached_match = next((f for f in self._cached_flights if f.id.lower() == fid), None)
        if cached_match and not raw_points:
            raw_points = [
                {
                    "latitude": cached_match.latitude,
                    "longitude": cached_match.longitude,
                    "altitude": cached_match.altitude,
                    "speed": cached_match.speed,
                    "heading": cached_match.heading,
                    "on_ground": cached_match.on_ground,
                    "timestamp": cached_match.timestamp or int(time.time()),
                    "source": "live",
                }
            ]

        points = [TrailPointData(**pt) for pt in raw_points]
        return FlightTrailResponse(
            flight_id=fid,
            flight_number=(meta["flight_number"] if meta else (cached_match.flight_number if cached_match else "N/A")),
            airline=(meta["airline"] if meta else (cached_match.airline if cached_match else "")),
            aircraft_type=(meta["aircraft_type"] if meta else (cached_match.aircraft_type if cached_match else "N/A")),
            registration=(meta["registration"] if meta else (cached_match.registration if cached_match else "")),
            origin=(meta["origin"] if meta else (cached_match.origin if cached_match else "N/A")),
            destination=(meta["destination"] if meta else (cached_match.destination if cached_match else "N/A")),
            is_military=bool(meta["is_military"]) if meta else bool(cached_match and cached_match.is_military),
            point_count=len(points),
            distance_km=distance_km,
            backfilled=backfilled_now or already_backfilled,
            points=points,
        )

    async def get_military_today(self, origin_filter: Optional[str] = None) -> MilitaryTodayResponse:
        live_ids = {f.id for f in self._cached_flights if f.is_military}
        date_str, all_rows = await asyncio.to_thread(
            self.db.get_military_flights_today,
            live_ids=live_ids,
            origin_filter=None,
        )
        foreign_total = sum(1 for r in all_rows if r["is_foreign_military"])
        domestic_total = len(all_rows) - foreign_total
        live_total = sum(1 for r in all_rows if r["is_live"])

        if origin_filter == "foreign":
            filtered_rows = [r for r in all_rows if r["is_foreign_military"]]
        elif origin_filter == "domestic":
            filtered_rows = [r for r in all_rows if not r["is_foreign_military"]]
        else:
            filtered_rows = all_rows

        return MilitaryTodayResponse(
            date=date_str,
            total=len(all_rows),
            domestic_count=domestic_total,
            foreign_count=foreign_total,
            live_count=live_total,
            flights=[MilitaryTodayItem(**r) for r in filtered_rows],
        )

    async def get_recent_trails(
        self,
        flight_ids: Optional[List[str]] = None,
        category: Optional[str] = None,
        limit: int = 200,
    ) -> Dict[str, dict]:
        return await asyncio.to_thread(
            self.db.get_recent_trails,
            flight_ids=flight_ids,
            category=category,
            limit_flights=limit,
        )

    async def run_background_recorder(self, interval_seconds: float = 12.0) -> None:
        """Continuously record active Indonesian aircraft tracks into SQLite."""
        last_cleanup = time.monotonic()
        while True:
            try:
                await self.get_flights(force_refresh=False)
                if time.monotonic() - last_cleanup >= 3600:
                    await asyncio.to_thread(self.db.cleanup_old_records)
                    last_cleanup = time.monotonic()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning("Background flight recorder cycle skipped: %s", exc)
            await asyncio.sleep(interval_seconds)

    def get_health_status(self) -> Dict[str, object]:
        now = time.monotonic()
        return {
            "status": "degraded" if self._consecutive_errors > 0 else "ok",
            "feed": self._active_feed_name,
            "bounds": self.bounds.model_dump(),
            "cached_flights": len(self._cached_flights),
            "military_flights": sum(1 for f in self._cached_flights if f.is_military),
            "cache_age_seconds": round(now - self._last_fetch_mono, 2) if self._last_fetch_mono else None,
            "cache_ttl_seconds": self.cache_ttl_seconds,
            "reference_airlines_loaded": len(self._airlines_icao),
            "consecutive_errors": self._consecutive_errors,
            "backoff_remaining_seconds": max(0.0, round(self._backoff_until_mono - now, 1)),
            "updated_at": self._last_updated_iso or None,
            "database": self.db.get_stats(),
        }
