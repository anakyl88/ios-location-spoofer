"""Coordinate conversions, geodesic math, micro-drift, and GPX parsing."""

from __future__ import annotations

import math
import random
import xml.etree.ElementTree as ET
from typing import Optional

_PI = math.pi
_X_PI = _PI * 3000.0 / 180.0
_EARTH_A = 6378245.0
_EARTH_EE = 0.00669342162296594323
_WGS_RADIUS_M = 6371000.0


def validate_wgs84(lat: float, lon: float) -> tuple[float, float]:
    """Validate latitude/longitude ranges and return floats."""
    lat_f = float(lat)
    lon_f = float(lon)
    if not (math.isfinite(lat_f) and -90.0 <= lat_f <= 90.0):
        raise ValueError(f"Invalid latitude: {lat}")
    if not (math.isfinite(lon_f) and -180.0 <= lon_f <= 180.0):
        raise ValueError(f"Invalid longitude: {lon}")
    return lat_f, lon_f


def _out_of_china(lat: float, lon: float) -> bool:
    return not (72.004 <= lon <= 137.8347 and 0.8293 <= lat <= 55.8271)


def _transform_lat(x: float, y: float) -> float:
    ret = (
        -100.0
        + 2.0 * x
        + 3.0 * y
        + 0.2 * y * y
        + 0.1 * x * y
        + 0.2 * math.sqrt(abs(x))
    )
    ret += (20.0 * math.sin(6.0 * x * _PI) + 20.0 * math.sin(2.0 * x * _PI)) * 2.0 / 3.0
    ret += (20.0 * math.sin(y * _PI) + 40.0 * math.sin(y / 3.0 * _PI)) * 2.0 / 3.0
    ret += (160.0 * math.sin(y / 12.0 * _PI) + 320.0 * math.sin(y * _PI / 30.0)) * 2.0 / 3.0
    return ret


def _transform_lon(x: float, y: float) -> float:
    ret = (
        300.0
        + x
        + 2.0 * y
        + 0.1 * x * x
        + 0.1 * x * y
        + 0.1 * math.sqrt(abs(x))
    )
    ret += (20.0 * math.sin(6.0 * x * _PI) + 20.0 * math.sin(2.0 * x * _PI)) * 2.0 / 3.0
    ret += (20.0 * math.sin(x * _PI) + 40.0 * math.sin(x / 3.0 * _PI)) * 2.0 / 3.0
    ret += (150.0 * math.sin(x / 12.0 * _PI) + 300.0 * math.sin(x / 30.0 * _PI)) * 2.0 / 3.0
    return ret


def _gcj_delta(lat: float, lon: float) -> tuple[float, float]:
    d_lat = _transform_lat(lon - 105.0, lat - 35.0)
    d_lon = _transform_lon(lon - 105.0, lat - 35.0)
    rad_lat = lat / 180.0 * _PI
    magic = math.sin(rad_lat)
    magic = 1.0 - _EARTH_EE * magic * magic
    sqrt_magic = math.sqrt(magic)
    d_lat = (d_lat * 180.0) / ((_EARTH_A * (1.0 - _EARTH_EE)) / (magic * sqrt_magic) * _PI)
    d_lon = (d_lon * 180.0) / (_EARTH_A / sqrt_magic * math.cos(rad_lat) * _PI)
    return d_lat, d_lon


def wgs84_to_gcj02(lat: float, lon: float) -> tuple[float, float]:
    """Convert WGS-84 to GCJ-02 (Mars coordinates)."""
    lat, lon = validate_wgs84(lat, lon)
    if _out_of_china(lat, lon):
        return lat, lon
    d_lat, d_lon = _gcj_delta(lat, lon)
    return lat + d_lat, lon + d_lon


def gcj02_to_wgs84(lat: float, lon: float) -> tuple[float, float]:
    """Convert GCJ-02 to WGS-84 via iterative refinement."""
    lat, lon = validate_wgs84(lat, lon)
    if _out_of_china(lat, lon):
        return lat, lon
    w_lat, w_lon = lat, lon
    for _ in range(4):
        g_lat, g_lon = wgs84_to_gcj02(w_lat, w_lon)
        w_lat += lat - g_lat
        w_lon += lon - g_lon
    return w_lat, w_lon


def gcj02_to_bd09(lat: float, lon: float) -> tuple[float, float]:
    """Convert GCJ-02 to Baidu BD-09."""
    lat, lon = validate_wgs84(lat, lon)
    z = math.sqrt(lon * lon + lat * lat) + 0.00002 * math.sin(lat * _X_PI)
    theta = math.atan2(lat, lon) + 0.000003 * math.cos(lon * _X_PI)
    return z * math.sin(theta) + 0.006, z * math.cos(theta) + 0.0065


def bd09_to_gcj02(lat: float, lon: float) -> tuple[float, float]:
    """Convert Baidu BD-09 to GCJ-02."""
    lat, lon = validate_wgs84(lat, lon)
    x = lon - 0.0065
    y = lat - 0.006
    z = math.sqrt(x * x + y * y) - 0.00002 * math.sin(y * _X_PI)
    theta = math.atan2(y, x) - 0.000003 * math.cos(x * _X_PI)
    return z * math.sin(theta), z * math.cos(theta)


def bd09_to_wgs84(lat: float, lon: float) -> tuple[float, float]:
    """Convert Baidu BD-09 to WGS-84."""
    g_lat, g_lon = bd09_to_gcj02(lat, lon)
    return gcj02_to_wgs84(g_lat, g_lon)


def normalize_to_wgs84(lat: float, lon: float, coord_system: str = "wgs84") -> tuple[float, float]:
    """Normalize input coordinates from wgs84/gcj02/bd09 to WGS-84."""
    cs = (coord_system or "wgs84").strip().lower()
    if cs == "wgs84":
        return validate_wgs84(lat, lon)
    if cs == "gcj02":
        return gcj02_to_wgs84(lat, lon)
    if cs == "bd09":
        return bd09_to_wgs84(lat, lon)
    raise ValueError(f"Unsupported coord_system: {coord_system}")


def haversine_meters(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance between two WGS-84 points in meters."""
    p1 = math.radians(lat1)
    p2 = math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2.0) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2.0) ** 2
    return 2.0 * _WGS_RADIUS_M * math.asin(min(1.0, math.sqrt(a)))


def offset_lat_lon(lat: float, lon: float, dx_east_m: float, dy_north_m: float) -> tuple[float, float]:
    """Offset a WGS-84 coordinate by east/north meters."""
    lat, lon = validate_wgs84(lat, lon)
    d_lat = (float(dy_north_m) / _WGS_RADIUS_M) * (180.0 / _PI)
    cos_lat = max(0.01, math.cos(math.radians(lat)))
    d_lon = (float(dx_east_m) / (_WGS_RADIUS_M * cos_lat)) * (180.0 / _PI)
    new_lat = max(-90.0, min(90.0, lat + d_lat))
    new_lon = ((lon + d_lon + 180.0) % 360.0) - 180.0
    return new_lat, new_lon


def apply_random_drift(lat: float, lon: float, radius_meters: float) -> tuple[float, float]:
    """Sample a uniformly distributed random point within radius_meters of (lat, lon)."""
    radius = max(0.0, float(radius_meters))
    if radius == 0.0:
        return validate_wgs84(lat, lon)
    angle = random.uniform(0.0, 2.0 * _PI)
    dist = radius * math.sqrt(random.uniform(0.0, 1.0))
    return offset_lat_lon(lat, lon, dist * math.cos(angle), dist * math.sin(angle))


def interpolate_point(
    lat1: float,
    lon1: float,
    lat2: float,
    lon2: float,
    fraction: float,
) -> tuple[float, float]:
    """Linearly interpolate between two coordinates with clamped fraction [0, 1]."""
    t = max(0.0, min(1.0, float(fraction)))
    return lat1 + (lat2 - lat1) * t, lon1 + (lon2 - lon1) * t


def _strip_ns(tag: str) -> str:
    return tag.rpartition("}")[2] if "}" in tag else tag


def parse_gpx_bytes(data: bytes) -> list[dict[str, Optional[float | str]]]:
    """Parse GPX track/route/waypoint elements ignoring XML namespaces."""
    root = ET.fromstring(data)
    points: list[dict[str, Optional[float | str]]] = []
    # Prefer trkpt; fall back to rtept, then wpt so mixed files keep track order cleanly.
    for target_tag in ("trkpt", "rtept", "wpt"):
        matched = [el for el in root.iter() if _strip_ns(el.tag) == target_tag]
        if not matched:
            continue
        for el in matched:
            lat_raw = el.attrib.get("lat")
            lon_raw = el.attrib.get("lon")
            if lat_raw is None or lon_raw is None:
                continue
            lat, lon = validate_wgs84(float(lat_raw), float(lon_raw))
            time_val: Optional[str] = None
            for child in el:
                if _strip_ns(child.tag) == "time" and child.text:
                    time_val = child.text.strip()
                    break
            points.append({"lat": lat, "lon": lon, "time": time_val})
        if points:
            break
    if not points:
        raise ValueError("No valid <trkpt>, <rtept>, or <wpt> coordinates found in GPX")
    return points

