"""Central configuration and environment overrides."""

from __future__ import annotations

import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
STATIC_DIR = BASE_DIR / "static"

HOST = os.getenv("SPOOFER_HOST", "0.0.0.0")
PORT = int(os.getenv("SPOOFER_PORT", "8765"))
DB_PATH = Path(os.getenv("SPOOFER_DB_PATH", str(BASE_DIR / "data" / "spoofer.db")))

DEFAULT_LAT = float(os.getenv("SPOOFER_DEFAULT_LAT", "21.028511"))
DEFAULT_LON = float(os.getenv("SPOOFER_DEFAULT_LON", "105.804817"))

DEFAULT_DRIFT_METERS = float(os.getenv("SPOOFER_DRIFT_METERS", "1.8"))
DEFAULT_DRIFT_INTERVAL_S = float(os.getenv("SPOOFER_DRIFT_INTERVAL_S", "2.0"))
DEFAULT_SPEED_MPS = float(os.getenv("SPOOFER_SPEED_MPS", "1.4"))
ROUTE_TICK_S = float(os.getenv("SPOOFER_ROUTE_TICK_S", "0.5"))

TUNNELD_HOST = os.getenv("SPOOFER_TUNNELD_HOST", "127.0.0.1")
TUNNELD_PORT = int(os.getenv("SPOOFER_TUNNELD_PORT", "49151"))

NOMINATIM_URL = os.getenv("SPOOFER_NOMINATIM_URL", "https://nominatim.openstreetmap.org/search")
NOMINATIM_USER_AGENT = os.getenv(
    "SPOOFER_NOMINATIM_UA",
    "ios-location-spoofer/2.0 (local-dev-tool)",
)

