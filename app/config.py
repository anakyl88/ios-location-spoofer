"""Central configuration and environment overrides (frozen-bundle aware)."""

from __future__ import annotations

import os
import sys
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
IS_FROZEN = bool(getattr(sys, "frozen", False))
_MEIPASS = getattr(sys, "_MEIPASS", None)
RESOURCE_DIR = Path(_MEIPASS) if (IS_FROZEN and _MEIPASS) else BASE_DIR

STATIC_DIR = RESOURCE_DIR / "static"
SCRIPTS_DIR = RESOURCE_DIR / "scripts"

HOST = os.getenv("SPOOFER_HOST", "0.0.0.0")
PORT = int(os.getenv("SPOOFER_PORT", "8765"))

if IS_FROZEN:
    _default_db = Path(os.getenv("LOCALAPPDATA", str(Path.home()))) / "iOSLocationSpoofer" / "spoofer.db"
else:
    _default_db = BASE_DIR / "data" / "spoofer.db"
DB_PATH = Path(os.getenv("SPOOFER_DB_PATH", str(_default_db)))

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
OSRM_BASE_URL = os.getenv("SPOOFER_OSRM_URL", "https://router.project-osrm.org")
