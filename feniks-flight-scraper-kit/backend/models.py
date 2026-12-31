from __future__ import annotations

from typing import List, Optional
from pydantic import BaseModel, Field


class BoundingBox(BaseModel):
    min_lat: float = Field(default=-11.0, description="Southern latitude boundary")
    max_lat: float = Field(default=6.5, description="Northern latitude boundary")
    min_lon: float = Field(default=95.0, description="Western longitude boundary")
    max_lon: float = Field(default=141.0, description="Eastern longitude boundary")


class FlightData(BaseModel):
    id: str = Field(..., description="Unique FlightRadar24 flight ID")
    flight_number: str = Field(default="", description="Commercial flight number (e.g. GA402)")
    callsign: str = Field(default="", description="ATC callsign (e.g. GIA402)")
    airline: str = Field(default="Unknown Airline", description="Full airline name")
    airline_iata: str = Field(default="", description="2-letter airline IATA code")
    airline_icao: str = Field(default="", description="3-letter airline ICAO code")
    aircraft_type: str = Field(default="N/A", description="Aircraft ICAO type code (e.g. B738, A320)")
    seat_capacity: str = Field(default="", description="Estimated typical passenger/personnel capacity by aircraft type")
    seat_capacity_max: int = Field(default=0, description="Estimated max capacity (0 for cargo/UAV/unknown)")
    registration: str = Field(default="", description="Aircraft tail registration (e.g. PK-GNA)")
    origin: str = Field(default="N/A", description="Origin airport IATA code")
    origin_name: str = Field(default="", description="Origin airport name/city if known")
    destination: str = Field(default="N/A", description="Destination airport IATA code")
    destination_name: str = Field(default="", description="Destination airport name/city if known")
    latitude: float = Field(..., description="Current latitude in decimal degrees")
    longitude: float = Field(..., description="Current longitude in decimal degrees")
    altitude: int = Field(default=0, description="Altitude in feet")
    speed: int = Field(default=0, description="Ground speed in knots")
    speed_kmh: int = Field(default=0, description="Ground speed in km/h")
    heading: int = Field(default=0, description="True track / heading in degrees (0-359)")
    vertical_speed: int = Field(default=0, description="Vertical speed in feet/min")
    on_ground: bool = Field(default=False, description="Whether aircraft is currently on ground")
    squawk: str = Field(default="", description="Transponder squawk code")
    data_source: str = Field(default="ADS-B", description="Tracking source (ADS-B, Space-based ADS-B, Estimated, MLAT, Spidertracks, etc.)")
    is_military: bool = Field(default=False, description="Whether aircraft is military or government")
    is_foreign_military: bool = Field(default=False, description="Whether military aircraft is foreign (non-Indonesian)")
    military_country: str = Field(default="", description="Country/force label for military aircraft")
    category: str = Field(default="commercial", description="Aircraft category: military, helicopter, small, commercial")
    timestamp: int = Field(default=0, description="Unix timestamp of latest position")


class AirportData(BaseModel):
    ident: str
    iata: str = ""
    icao: str = ""
    name: str
    airport_type: str  # large | medium | small | heliport
    municipality: str = ""
    region: str = ""
    latitude: float
    longitude: float
    elevation_ft: int = 0


class AirportsResponse(BaseModel):
    total: int
    counts: dict[str, int]
    airports: List[AirportData]


class DbStats(BaseModel):
    db_path: str
    total_flights_stored: int
    total_positions_stored: int
    military_flights_stored: int
    db_size_kb: float
    retention_hours: int


class TrailPointData(BaseModel):
    latitude: float
    longitude: float
    altitude: int = 0
    speed: int = 0
    heading: int = 0
    on_ground: bool = False
    timestamp: int = 0
    source: str = "live"


class FlightTrailResponse(BaseModel):
    flight_id: str
    flight_number: str = "N/A"
    airline: str = ""
    aircraft_type: str = "N/A"
    registration: str = ""
    origin: str = "N/A"
    destination: str = "N/A"
    is_military: bool = False
    point_count: int
    distance_km: float
    backfilled: bool = False
    points: List[TrailPointData]


class MilitaryTodayItem(BaseModel):
    flight_id: str
    flight_number: str
    callsign: str
    airline: str
    aircraft_type: str
    registration: str
    origin: str
    destination: str
    is_military: bool = True
    is_foreign_military: bool = False
    military_country: str = ""
    is_live: bool = False
    first_seen: int
    last_seen: int
    max_altitude: int = 0
    max_speed: int = 0
    point_count: int = 0
    last_latitude: Optional[float] = None
    last_longitude: Optional[float] = None


class MilitaryTodayResponse(BaseModel):
    date: str
    total: int
    domestic_count: int
    foreign_count: int
    live_count: int
    flights: List[MilitaryTodayItem]


class FlightsResponse(BaseModel):
    source: str = Field(default="FlightRadar24")
    bounds: BoundingBox
    total: int
    airborne_count: int
    ground_count: int
    military_count: int = 0
    foreign_military_count: int = 0
    cached: bool
    stale: bool = False
    cache_age_seconds: float
    cache_ttl_seconds: float
    updated_at: str
    warning: Optional[str] = None
    db_stats: Optional[DbStats] = None
    flights: List[FlightData]
