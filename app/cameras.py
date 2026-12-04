"""Public street & traffic camera discovery and live snapshot proxy."""

from __future__ import annotations

import json
import re
import time
from typing import Any, Optional

import httpx

from app.coords import haversine_meters, validate_wgs84

HCMC_CAM_ID_RE = re.compile(r"^[a-f0-9]{24}$", re.IGNORECASE)

HCMC_PORTAL_BASE = "https://giaothong.hochiminhcity.gov.vn"
HCMC_MAP_URL = f"{HCMC_PORTAL_BASE}/map.aspx"
HCMC_AJAXPRO_URL = f"{HCMC_PORTAL_BASE}/ajaxpro/VDMS.Web.Library.AJAX.FolderAjax,VDMS.Web.Library.ashx"
HCMC_IMAGE_URL = f"{HCMC_PORTAL_BASE}/render/ImageHandler.ashx"
HCMC_CAMERA_8007_URL = f"{HCMC_PORTAL_BASE}:8007/Render/CameraHandler.ashx"
HCMC_PLAYER_URL = f"{HCMC_PORTAL_BASE}/expandcameraplayer/"
OVERPASS_API_URL = "https://overpass-api.de/api/interpreter"


def is_in_hcmc_region(lat: float, lon: float) -> bool:
    """Return True if coordinates fall within Greater Ho Chi Minh City bounds."""
    return 10.2 <= lat <= 11.2 and 106.2 <= lon <= 107.2


def detect_image_mime(data: bytes, header_ct: str = "") -> Optional[str]:
    """Identify image MIME type from magic bytes before falling back to Content-Type header."""
    if not data:
        return None
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    clean = header_ct.split(";")[0].strip().lower()
    if clean.startswith("image/"):
        return clean
    return None


def _extract_props_map(props: list[dict[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for prop in props or []:
        name = prop.get("Name")
        if name:
            out[str(name)] = prop.get("Value")
    return out


def parse_hcmc_ajaxpro_cameras(
    raw_text: str,
    origin_lat: float,
    origin_lon: float,
    only_online: bool = True,
) -> list[dict[str, Any]]:
    """Parse NodeInfo camera objects from HCMC AjaxPro SearchQueryWithGeoJson response."""
    cam_marker = raw_text.find('"CamId"')
    if cam_marker < 0:
        return []
    arr_start = raw_text.rfind('[{"__type":"VDMS.Sense.Helper.Model.NodeInfo', 0, cam_marker)
    if arr_start < 0:
        arr_start = raw_text.rfind("[", 0, cam_marker)
    if arr_start < 0:
        return []

    decoder = json.JSONDecoder()
    try:
        items, _ = decoder.raw_decode(raw_text, arr_start)
    except json.JSONDecodeError:
        return []

    if not isinstance(items, list):
        return []

    cameras: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for node in items:
        if not isinstance(node, dict):
            continue
        props = _extract_props_map(node.get("Properties") or [])
        cam_id = str(props.get("CamId") or "").strip()
        if not HCMC_CAM_ID_RE.match(cam_id) or cam_id in seen_ids:
            continue

        status = str(props.get("CamStatus") or "ONLINE").strip().upper()
        is_online = status != "NOT_IMAGE"
        if only_online and not is_online:
            continue

        geom_raw = props.get("LocationSolarGeometry")
        if not geom_raw:
            continue
        try:
            geom = json.loads(geom_raw) if isinstance(geom_raw, str) else geom_raw
            coords = geom.get("coordinates") or []
            lon = float(coords[0])
            lat = float(coords[1])
            validate_wgs84(lat, lon)
        except (ValueError, TypeError, KeyError, IndexError, json.JSONDecodeError):
            continue

        seen_ids.add(cam_id)
        name = str(props.get("DisplayName") or node.get("Title") or props.get("Code") or cam_id).strip()
        angle_raw = props.get("Angle")
        angle: Optional[float] = None
        if angle_raw not in (None, ""):
            try:
                angle = float(angle_raw)
            except (TypeError, ValueError):
                angle = None

        dist_m = round(haversine_meters(origin_lat, origin_lon, lat, lon), 1)
        cameras.append(
            {
                "id": cam_id,
                "name": name,
                "lat": lat,
                "lon": lon,
                "distance_m": dist_m,
                "angle": angle,
                "status": status,
                "online": is_online,
                "source": "hcmc_traffic",
                "stream_type": "snapshot",
                "snapshot_url": f"/api/cameras/hcmc/{cam_id}/frame",
                "external_url": f"{HCMC_PLAYER_URL}?p={cam_id}",
                "refresh_ms": 2500,
            }
        )

    cameras.sort(key=lambda c: c["distance_m"])
    return cameras


def parse_overpass_webcams(
    data: dict[str, Any],
    origin_lat: float,
    origin_lon: float,
) -> list[dict[str, Any]]:
    """Parse public OSM webcam / surveillance URLs from an Overpass JSON response."""
    elements = data.get("elements") or []
    cameras: list[dict[str, Any]] = []
    seen_urls: set[str] = set()

    for el in elements:
        tags = el.get("tags") or {}
        url = str(tags.get("contact:webcam") or tags.get("url") or "").strip()
        if not (url.startswith("http://") or url.startswith("https://")):
            continue
        if url in seen_urls:
            continue

        lat_val = el.get("lat")
        lon_val = el.get("lon")
        if lat_val is None or lon_val is None:
            center = el.get("center") or {}
            lat_val = center.get("lat")
            lon_val = center.get("lon")
        if lat_val is None or lon_val is None:
            continue

        try:
            lat, lon = validate_wgs84(float(lat_val), float(lon_val))
        except (TypeError, ValueError):
            continue

        seen_urls.add(url)
        name = str(tags.get("name") or tags.get("description") or f"Public Webcam #{el.get('id', '')}").strip()
        cameras.append(
            {
                "id": f"osm-{el.get('type', 'node')}-{el.get('id', len(cameras))}",
                "name": name,
                "lat": lat,
                "lon": lon,
                "distance_m": round(haversine_meters(origin_lat, origin_lon, lat, lon), 1),
                "angle": None,
                "status": "PUBLIC",
                "online": True,
                "source": "osm_webcam",
                "stream_type": "external",
                "snapshot_url": None,
                "external_url": url,
                "refresh_ms": 0,
            }
        )

    cameras.sort(key=lambda c: c["distance_m"])
    return cameras


class TrafficCameraService:
    """Async scanner & snapshot fetcher for public traffic cameras."""

    _BROWSER_UA = (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    )

    def __init__(self) -> None:
        self._hcmc_cookies: Optional[httpx.Cookies] = None
        self._hcmc_cookie_ts: float = 0.0

    async def _ensure_hcmc_cookies(self, client: httpx.AsyncClient) -> httpx.Cookies:
        if self._hcmc_cookies is not None and (time.monotonic() - self._hcmc_cookie_ts) < 600.0:
            return self._hcmc_cookies
        resp = await client.get(
            HCMC_MAP_URL,
            headers={"User-Agent": self._BROWSER_UA, "Accept": "text/html,*/*"},
        )
        resp.raise_for_status()
        self._hcmc_cookies = resp.cookies
        self._hcmc_cookie_ts = time.monotonic()
        return self._hcmc_cookies

    async def _scan_hcmc(
        self,
        lat: float,
        lon: float,
        radius_m: int,
        limit: int,
        only_online: bool = True,
    ) -> list[dict[str, Any]]:
        upstream_limit = min(200, max(limit * 4, 80)) if only_online else limit
        payload = {
            "path": "/root",
            "isInTree": True,
            "searchKey": "",
            "layer": ["CAMERA"],
            "geoJson": json.dumps({"type": "Point", "coordinates": [lon, lat]}),
            "distance": radius_m,
            "detail": True,
            "page": 1,
            "limit": upstream_limit,
            "filterQuery": [],
            "sortby": None,
            "returnFields": ["*"],
        }
        async with httpx.AsyncClient(timeout=15.0, follow_redirects=True) as client:
            cookies = await self._ensure_hcmc_cookies(client)
            resp = await client.post(
                HCMC_AJAXPRO_URL,
                content=json.dumps(payload),
                cookies=cookies,
                headers={
                    "Content-Type": "text/plain; charset=utf-8",
                    "X-AjaxPro-Method": "SearchQueryWithGeoJson",
                    "Referer": HCMC_MAP_URL,
                    "Accept": "*/*",
                    "User-Agent": self._BROWSER_UA,
                },
            )
            resp.raise_for_status()
            return parse_hcmc_ajaxpro_cameras(resp.text, lat, lon, only_online=only_online)

    async def _scan_overpass(
        self,
        lat: float,
        lon: float,
        radius_m: int,
    ) -> list[dict[str, Any]]:
        query = (
            f"[out:json][timeout:6];"
            f"(node(around:{radius_m},{lat},{lon})[\"contact:webcam\"];"
            f"node(around:{radius_m},{lat},{lon})[\"man_made\"=\"surveillance\"][\"url\"];);"
            f"out body;"
        )
        async with httpx.AsyncClient(timeout=7.0) as client:
            resp = await client.post(
                OVERPASS_API_URL,
                data={"data": query},
                headers={"User-Agent": "ios-location-spoofer/2.0"},
            )
            resp.raise_for_status()
            return parse_overpass_webcams(resp.json(), lat, lon)

    async def scan_nearby(
        self,
        lat: float,
        lon: float,
        radius_m: int = 3000,
        limit: int = 30,
        only_online: bool = True,
    ) -> dict[str, Any]:
        """Scan public traffic cameras around (lat, lon) within radius_m."""
        lat_f, lon_f = validate_wgs84(lat, lon)
        safe_radius = max(200, min(15000, int(radius_m)))
        safe_limit = max(1, min(60, int(limit)))

        cameras: list[dict[str, Any]] = []
        sources: list[str] = []
        warnings: list[str] = []

        if is_in_hcmc_region(lat_f, lon_f):
            try:
                hcmc_cams = await self._scan_hcmc(
                    lat_f,
                    lon_f,
                    safe_radius,
                    safe_limit,
                    only_online=only_online,
                )
                cameras.extend(hcmc_cams)
                sources.append("hcmc_traffic")
            except Exception as exc:
                warnings.append(f"HCMC portal: {exc}")

        if len(cameras) < safe_limit:
            try:
                osm_cams = await self._scan_overpass(lat_f, lon_f, safe_radius)
                cameras.extend(osm_cams)
                if osm_cams:
                    sources.append("osm_webcam")
            except Exception as exc:
                warnings.append(f"OSM Overpass: {exc}")

        cameras.sort(key=lambda c: c["distance_m"])
        trimmed = cameras[:safe_limit]
        return {
            "origin": {"lat": lat_f, "lon": lon_f},
            "radius_m": safe_radius,
            "count": len(trimmed),
            "sources": sources,
            "warnings": warnings,
            "cameras": trimmed,
        }

    async def fetch_hcmc_frame(self, cam_id: str) -> tuple[bytes, str]:
        """Fetch the latest live snapshot for a validated 24-hex HCMC CamId."""
        clean_id = str(cam_id or "").strip()
        if not HCMC_CAM_ID_RE.match(clean_id):
            raise ValueError(f"Invalid HCMC camera id: {cam_id}")

        ts = int(time.time() * 1000)
        async with httpx.AsyncClient(timeout=10.0, follow_redirects=True) as client:
            cookies = await self._ensure_hcmc_cookies(client)
            headers = {
                "Referer": HCMC_MAP_URL,
                "User-Agent": self._BROWSER_UA,
                "Cache-Control": "no-cache",
                "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
            }
            candidates = [
                (HCMC_IMAGE_URL, {"id": clean_id, "t": str(ts)}),
                (
                    HCMC_CAMERA_8007_URL,
                    {"id": clean_id, "bg": "black", "w": "640", "h": "400", "t": str(ts)},
                ),
            ]
            for url, params in candidates:
                try:
                    resp = await client.get(url, params=params, cookies=cookies, headers=headers)
                    if resp.status_code != 200:
                        continue
                    mime = detect_image_mime(resp.content, resp.headers.get("content-type", ""))
                    if mime:
                        return resp.content, mime
                except httpx.HTTPError:
                    continue

        raise RuntimeError("Upstream camera did not return a valid image")
