"""FastAPI web server and REST API for iOS Location Spoofer."""

from __future__ import annotations

import os
import subprocess
from contextlib import asynccontextmanager
from typing import Any, Optional

import httpx
from fastapi import FastAPI, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app.cameras import TrafficCameraService
from app.config import (
    DB_PATH,
    DEFAULT_DRIFT_INTERVAL_S,
    DEFAULT_SPEED_MPS,
    NOMINATIM_URL,
    NOMINATIM_USER_AGENT,
    OSRM_BASE_URL,
    SCRIPTS_DIR,
    STATIC_DIR,
)
from app.coords import normalize_to_wgs84, parse_gpx_bytes
from app.device_manager import DeviceActionError, DeviceManager
from app.storage import SpooferStore


class ConnectRequest(BaseModel):
    udid: Optional[str] = None
    mode: str = "auto"
    remotepairing_host: Optional[str] = None
    remotepairing_port: Optional[int] = None
    skip_mount: bool = False


class DisconnectRequest(BaseModel):
    clear: bool = True


class LocationRequest(BaseModel):
    lat: float
    lon: float
    coord_system: str = "wgs84"
    drift_meters: float = Field(default=0.0, ge=0.0, le=50.0)
    drift_interval_s: float = Field(default=DEFAULT_DRIFT_INTERVAL_S, ge=0.5, le=60.0)
    label: str = ""


class NudgeRequest(BaseModel):
    dx_meters: float = Field(ge=-5000.0, le=5000.0)
    dy_meters: float = Field(ge=-5000.0, le=5000.0)


class Waypoint(BaseModel):
    lat: float
    lon: float


class RouteStartRequest(BaseModel):
    points: list[Waypoint]
    coord_system: str = "wgs84"
    speed_mps: float = Field(default=DEFAULT_SPEED_MPS, gt=0.1, le=200.0)
    loop: bool = False
    drift_meters: float = Field(default=0.0, ge=0.0, le=20.0)


class RoutePauseRequest(BaseModel):
    paused: bool


class FavoriteRequest(BaseModel):
    name: str
    lat: float
    lon: float
    coord_system: str = "wgs84"
    note: str = ""


class DeveloperModeRequest(BaseModel):
    udid: Optional[str] = None
    auto_enable: bool = True


def create_app(
    manager: Optional[Any] = None,
    store: Optional[SpooferStore] = None,
    camera_service: Optional[Any] = None,
) -> FastAPI:
    """Create a FastAPI instance with injectable manager, SQLite store, and camera service."""
    device_manager = manager or DeviceManager()
    spoofer_store = store or SpooferStore(DB_PATH)
    cam_service = camera_service or TrafficCameraService()

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        yield
        await device_manager.disconnect(clear_before_close=True)

    app = FastAPI(title="iOS Location Spoofer", version="2.0.0", lifespan=lifespan)

    @app.get("/api/health")
    async def health() -> dict[str, Any]:
        return {"ok": True, "connected": device_manager.is_connected}

    @app.get("/api/devices")
    async def list_devices() -> dict[str, Any]:
        try:
            devices = await device_manager.list_devices()
            return {"devices": devices, "usbmuxd_ok": True, "error": None}
        except DeviceActionError as exc:
            return {"devices": [], "usbmuxd_ok": False, "error": str(exc)}
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc

    @app.get("/api/diagnostics")
    async def diagnostics(udid: Optional[str] = Query(default=None)) -> dict[str, Any]:
        return await device_manager.check_environment(udid=udid)

    @app.post("/api/developer-mode")
    async def developer_mode(req: Optional[DeveloperModeRequest] = None) -> dict[str, Any]:
        payload = req or DeveloperModeRequest()
        try:
            return await device_manager.enable_or_reveal_developer_mode(
                udid=payload.udid,
                auto_enable=payload.auto_enable,
            )
        except DeviceActionError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/driver/install")
    async def install_apple_driver() -> dict[str, Any]:
        script_path = SCRIPTS_DIR / "install_apple_driver.ps1"
        if os.name == "nt" and script_path.is_file():
            escaped = str(script_path).replace("'", "''")
            ps_cmd = (
                "Start-Process powershell -Verb RunAs "
                f"-ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','{escaped}'"
            )
            try:
                subprocess.Popen(
                    ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps_cmd]
                )
                return {
                    "started": True,
                    "method": "elevated_script",
                    "message": "Đã mở trình cài đặt Apple USB Driver (xác nhận UAC trên Windows).",
                }
            except OSError as exc:
                raise HTTPException(status_code=500, detail=f"Không mở được trình cài driver: {exc}") from exc
        return {
            "started": False,
            "method": "manual_url",
            "url": "https://www.apple.com/itunes/download/win64",
            "message": "Tải và cài iTunes 64-bit để có Apple Mobile Device Service (usbmuxd).",
        }

    @app.get("/api/route/osrm")
    async def route_osrm(
        start_lat: float = Query(...),
        start_lon: float = Query(...),
        end_lat: float = Query(...),
        end_lon: float = Query(...),
        profile: str = Query(default="foot"),
    ) -> dict[str, Any]:
        clean_profile = profile if profile in {"foot", "bike", "driving"} else "foot"
        url = (
            f"{OSRM_BASE_URL.rstrip('/')}/route/v1/{clean_profile}/"
            f"{start_lon},{start_lat};{end_lon},{end_lat}"
        )
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                resp = await client.get(url, params={"overview": "full", "geometries": "geojson"})
                resp.raise_for_status()
                data = resp.json()
        except httpx.HTTPError as exc:
            raise HTTPException(status_code=502, detail=f"OSRM routing error: {exc}") from exc

        routes = data.get("routes") or []
        if not routes:
            raise HTTPException(status_code=404, detail="Không tìm thấy tuyến đường giữa 2 điểm.")
        coords = routes[0].get("geometry", {}).get("coordinates") or []
        return {
            "points": [{"lat": float(pt[1]), "lon": float(pt[0])} for pt in coords],
            "distance_m": float(routes[0].get("distance", 0.0)),
            "duration_s": float(routes[0].get("duration", 0.0)),
        }

    @app.get("/api/status")
    async def get_status() -> dict[str, Any]:
        return device_manager.status()

    @app.post("/api/connect")
    async def connect(req: ConnectRequest) -> dict[str, Any]:
        try:
            return await device_manager.connect(
                udid=req.udid,
                mode=req.mode,
                remotepairing_host=req.remotepairing_host,
                remotepairing_port=req.remotepairing_port,
                skip_mount=req.skip_mount,
            )
        except DeviceActionError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/disconnect")
    async def disconnect(req: Optional[DisconnectRequest] = None) -> dict[str, Any]:
        clear = req.clear if req is not None else True
        return await device_manager.disconnect(clear_before_close=clear)

    @app.post("/api/location")
    async def set_location(req: LocationRequest) -> dict[str, Any]:
        try:
            lat, lon = normalize_to_wgs84(req.lat, req.lon, req.coord_system)
            state = await device_manager.set_location(
                lat=lat,
                lon=lon,
                drift_meters=req.drift_meters,
                drift_interval_s=req.drift_interval_s,
            )
            spoofer_store.add_history(lat=lat, lon=lon, label=req.label)
            return state
        except (ValueError, DeviceActionError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/location/nudge")
    async def nudge_location(req: NudgeRequest) -> dict[str, Any]:
        try:
            return await device_manager.nudge(req.dx_meters, req.dy_meters)
        except (ValueError, DeviceActionError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/location/clear")
    async def clear_location() -> dict[str, Any]:
        try:
            return await device_manager.clear_location()
        except DeviceActionError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/route/start")
    async def route_start(req: RouteStartRequest) -> dict[str, Any]:
        try:
            wgs_points = [
                normalize_to_wgs84(pt.lat, pt.lon, req.coord_system)
                for pt in req.points
            ]
            return await device_manager.start_route(
                points=wgs_points,
                speed_mps=req.speed_mps,
                loop=req.loop,
                drift_meters=req.drift_meters,
            )
        except (ValueError, DeviceActionError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/route/gpx")
    async def route_gpx(
        file: UploadFile = File(...),
        speed_mps: float = Form(default=DEFAULT_SPEED_MPS),
        loop: bool = Form(default=False),
        drift_meters: float = Form(default=0.0),
    ) -> dict[str, Any]:
        try:
            raw = await file.read()
            parsed = parse_gpx_bytes(raw)
            pts = [(float(p["lat"]), float(p["lon"])) for p in parsed]
            if len(pts) == 1:
                state = await device_manager.set_location(
                    lat=pts[0][0],
                    lon=pts[0][1],
                    drift_meters=drift_meters,
                )
            else:
                state = await device_manager.start_route(
                    points=pts,
                    speed_mps=speed_mps,
                    loop=loop,
                    drift_meters=drift_meters,
                )
            return {**state, "waypoints": parsed}
        except (ValueError, DeviceActionError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid GPX file: {exc}") from exc

    @app.post("/api/route/pause")
    async def route_pause(req: RoutePauseRequest) -> dict[str, Any]:
        try:
            return await device_manager.pause_route(req.paused)
        except DeviceActionError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/route/stop")
    async def route_stop() -> dict[str, Any]:
        return await device_manager.stop_route()

    @app.get("/api/favorites")
    async def get_favorites() -> dict[str, Any]:
        return {"favorites": spoofer_store.list_favorites()}

    @app.post("/api/favorites")
    async def create_favorite(req: FavoriteRequest) -> dict[str, Any]:
        try:
            lat, lon = normalize_to_wgs84(req.lat, req.lon, req.coord_system)
            fav = spoofer_store.add_favorite(req.name, lat, lon, req.note)
            return {"favorite": fav}
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.delete("/api/favorites/{fav_id}")
    async def remove_favorite(fav_id: int) -> dict[str, Any]:
        deleted = spoofer_store.delete_favorite(fav_id)
        if not deleted:
            raise HTTPException(status_code=404, detail="Favorite not found")
        return {"deleted": True, "id": fav_id}

    @app.get("/api/history")
    async def get_history(limit: int = Query(default=30, ge=1, le=200)) -> dict[str, Any]:
        return {"history": spoofer_store.list_history(limit=limit)}

    @app.get("/api/search")
    async def search_address(q: str = Query(min_length=2, max_length=200)) -> dict[str, Any]:
        params = {"q": q, "format": "jsonv2", "limit": "6"}
        headers = {"User-Agent": NOMINATIM_USER_AGENT}
        try:
            async with httpx.AsyncClient(timeout=8.0) as client:
                resp = await client.get(NOMINATIM_URL, params=params, headers=headers)
                resp.raise_for_status()
                items = resp.json()
        except httpx.HTTPError as exc:
            raise HTTPException(status_code=502, detail=f"Geocoding error: {exc}") from exc

        results = [
            {
                "display_name": item.get("display_name", ""),
                "lat": float(item["lat"]),
                "lon": float(item["lon"]),
            }
            for item in items
            if "lat" in item and "lon" in item
        ]
        return {"results": results}

    @app.get("/api/cameras/scan")
    async def scan_cameras(
        lat: float = Query(...),
        lon: float = Query(...),
        radius_m: int = Query(default=3000, ge=200, le=15000),
        limit: int = Query(default=30, ge=1, le=60),
        only_online: bool = Query(default=True),
    ) -> dict[str, Any]:
        try:
            return await cam_service.scan_nearby(
                lat=lat,
                lon=lon,
                radius_m=radius_m,
                limit=limit,
                only_online=only_online,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.get("/api/cameras/hcmc/{cam_id}/frame")
    async def hcmc_camera_frame(cam_id: str) -> Response:
        try:
            img_bytes, media_type = await cam_service.fetch_hcmc_frame(cam_id)
            return Response(
                content=img_bytes,
                media_type=media_type,
                headers={"Cache-Control": "no-store, max-age=0"},
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Camera snapshot unavailable: {exc}") from exc

    if STATIC_DIR.is_dir():
        app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

        @app.get("/", include_in_schema=False)
        async def root_index() -> FileResponse:
            return FileResponse(STATIC_DIR / "index.html")

    return app


app = create_app()

