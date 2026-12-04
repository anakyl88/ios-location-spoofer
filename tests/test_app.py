"""Automated unit, API, and pymobiledevice3 import smoke tests."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any, Optional

import pytest
from fastapi.testclient import TestClient

from app.cameras import detect_image_mime, parse_hcmc_ajaxpro_cameras, parse_overpass_webcams
from app.coords import (
    apply_random_drift,
    bd09_to_wgs84,
    gcj02_to_bd09,
    gcj02_to_wgs84,
    haversine_meters,
    normalize_to_wgs84,
    offset_lat_lon,
    parse_gpx_bytes,
    wgs84_to_gcj02,
)
from app.device_manager import DeviceActionError
from app.server import create_app
from app.storage import SpooferStore


class FakeDeviceManager:
    """In-memory DeviceManager stub for FastAPI endpoint tests."""

    def __init__(self) -> None:
        self.connected = False
        self.usbmuxd_ok = True
        self.dev_mode = False
        self.current: Optional[tuple[float, float]] = None
        self.calls: list[tuple[str, Any]] = []
        self.route_state = {
            "active": False,
            "paused": False,
            "index": 0,
            "total": 0,
            "speed_mps": 1.4,
            "loop": False,
        }

    @property
    def is_connected(self) -> bool:
        return self.connected

    async def list_devices(self) -> list[dict[str, Any]]:
        if not self.usbmuxd_ok:
            raise DeviceActionError("usbmuxd not running")
        return [
            {
                "udid": "00008130-TESTDEVICE",
                "connection_types": ["USB"],
                "preferred_connection": "USB",
                "name": "iPhone Test",
                "ios_version": "18.3",
                "product_type": "iPhone17,1",
                "paired": True,
                "developer_mode": self.dev_mode,
                "error": None,
            }
        ]

    async def check_environment(self, udid: Optional[str] = None) -> dict[str, Any]:
        try:
            devices = await self.list_devices()
        except DeviceActionError:
            return {
                "usbmuxd_ok": False,
                "device_connected": False,
                "paired": False,
                "developer_mode": None,
                "keep_on_unplug_supported": False,
                "devices": [],
                "device": None,
                "hint": "Missing usbmuxd",
            }
        return {
            "usbmuxd_ok": True,
            "device_connected": True,
            "paired": True,
            "developer_mode": self.dev_mode,
            "keep_on_unplug_supported": False,
            "devices": devices,
            "device": devices[0],
            "hint": "Ready" if self.dev_mode else "Enable Developer Mode",
        }

    async def enable_or_reveal_developer_mode(
        self,
        udid: Optional[str] = None,
        auto_enable: bool = True,
    ) -> dict[str, Any]:
        if not self.usbmuxd_ok:
            raise DeviceActionError("usbmuxd not running")
        self.calls.append(("developer_mode", (udid, auto_enable)))
        return {"status": "revealed", "developer_mode": self.dev_mode, "message": "Revealed in UI"}

    async def connect(self, udid: Optional[str] = None, mode: str = "auto", **_kwargs: Any) -> dict[str, Any]:
        self.connected = True
        self.calls.append(("connect", (udid, mode)))
        return self.status()

    async def set_location(
        self,
        lat: float,
        lon: float,
        drift_meters: float = 0.0,
        drift_interval_s: float = 2.0,
    ) -> dict[str, Any]:
        if not self.connected:
            raise DeviceActionError("Not connected")
        self.current = (lat, lon)
        self.calls.append(("set_location", (lat, lon, drift_meters, drift_interval_s)))
        return self.status()

    async def nudge(self, dx_east_m: float, dy_north_m: float) -> dict[str, Any]:
        if not self.connected or self.current is None:
            raise DeviceActionError("No active coordinate")
        self.current = offset_lat_lon(self.current[0], self.current[1], dx_east_m, dy_north_m)
        self.calls.append(("nudge", (dx_east_m, dy_north_m)))
        return self.status()

    async def start_route(
        self,
        points: list[tuple[float, float]],
        speed_mps: float = 1.4,
        loop: bool = False,
        drift_meters: float = 0.0,
    ) -> dict[str, Any]:
        if not self.connected:
            raise DeviceActionError("Not connected")
        if len(points) < 2:
            raise ValueError("Need >= 2 points")
        self.current = points[0]
        self.route_state = {
            "active": True,
            "paused": False,
            "index": 1,
            "total": len(points),
            "speed_mps": speed_mps,
            "loop": loop,
        }
        self.calls.append(("start_route", (len(points), speed_mps, loop, drift_meters)))
        return self.status()

    async def pause_route(self, paused: bool) -> dict[str, Any]:
        if not self.route_state["active"]:
            raise DeviceActionError("No active route")
        self.route_state["paused"] = paused
        return self.status()

    async def stop_route(self) -> dict[str, Any]:
        self.route_state["active"] = False
        self.route_state["paused"] = False
        return self.status()

    async def clear_location(self) -> dict[str, Any]:
        if not self.connected:
            raise DeviceActionError("Not connected")
        self.current = None
        self.route_state["active"] = False
        self.calls.append(("clear_location", None))
        return self.status()

    async def disconnect(self, clear_before_close: bool = True) -> dict[str, Any]:
        self.connected = False
        if clear_before_close:
            self.current = None
        self.route_state["active"] = False
        self.calls.append(("disconnect", clear_before_close))
        return self.status()

    def status(self) -> dict[str, Any]:
        return {
            "connected": self.connected,
            "engine": "dvt-userspace-rsd" if self.connected else None,
            "device": (
                {
                    "udid": "00008130-TESTDEVICE",
                    "name": "iPhone Test",
                    "ios_version": "18.3",
                    "product_type": "iPhone17,1",
                    "mode": "auto",
                }
                if self.connected
                else None
            ),
            "current": {"lat": self.current[0], "lon": self.current[1]} if self.current else None,
            "anchor": {"lat": self.current[0], "lon": self.current[1]} if self.current else None,
            "drift": {"enabled": False, "meters": 0.0, "interval_s": 2.0},
            "route": dict(self.route_state),
        }


def test_coordinate_conversions_and_drift() -> None:
    # Beijing coordinate inside China bounding box exercises GCJ-02 / BD-09 transform.
    w_lat, w_lon = 39.9042, 116.4074
    g_lat, g_lon = wgs84_to_gcj02(w_lat, w_lon)
    assert abs(g_lat - w_lat) > 0.0001
    rw_lat, rw_lon = gcj02_to_wgs84(g_lat, g_lon)
    assert abs(rw_lat - w_lat) < 1e-6
    assert abs(rw_lon - w_lon) < 1e-6

    b_lat, b_lon = gcj02_to_bd09(g_lat, g_lon)
    rb_lat, rb_lon = bd09_to_wgs84(b_lat, b_lon)
    assert abs(rb_lat - w_lat) < 1e-4
    assert abs(rb_lon - w_lon) < 1e-4

    # Outside China bounding box should pass through unchanged for GCJ-02.
    assert normalize_to_wgs84(51.5074, -0.1278, "gcj02") == (51.5074, -0.1278)

    hn_lat, hn_lon = 21.028511, 105.804817
    assert normalize_to_wgs84(hn_lat, hn_lon, "wgs84") == (hn_lat, hn_lon)

    # Offset 100m north / 100m east -> distance ~141.4m.
    n_lat, n_lon = offset_lat_lon(hn_lat, hn_lon, 100.0, 100.0)
    dist = haversine_meters(hn_lat, hn_lon, n_lat, n_lon)
    assert 139.0 < dist < 144.0

    # Random drift stays within radius.
    for _ in range(25):
        d_lat, d_lon = apply_random_drift(hn_lat, hn_lon, 3.0)
        assert haversine_meters(hn_lat, hn_lon, d_lat, d_lon) <= 3.05


def test_parse_gpx_with_and_without_namespace() -> None:
    gpx_ns = b"""<?xml version="1.0" encoding="UTF-8"?>
    <gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">
      <trk><trkseg>
        <trkpt lat="21.0285" lon="105.8048"><time>2026-01-01T00:00:00Z</time></trkpt>
        <trkpt lat="21.0295" lon="105.8058"><time>2026-01-01T00:00:10Z</time></trkpt>
      </trkseg></trk>
    </gpx>"""
    pts = parse_gpx_bytes(gpx_ns)
    assert len(pts) == 2
    assert pts[0]["lat"] == pytest.approx(21.0285)
    assert pts[1]["time"] == "2026-01-01T00:00:10Z"

    gpx_plain = b"<gpx><rte><rtept lat='35.6812' lon='139.7671'/></rte></gpx>"
    pts2 = parse_gpx_bytes(gpx_plain)
    assert len(pts2) == 1
    assert pts2[0]["lon"] == pytest.approx(139.7671)


def test_sqlite_store(tmp_path: Path) -> None:
    store = SpooferStore(tmp_path / "test.db")
    fav = store.add_favorite("Office", 21.0285, 105.8048, "note")
    assert fav["name"] == "Office"
    assert len(store.list_favorites()) == 1
    assert store.delete_favorite(fav["id"]) is True
    assert store.list_favorites() == []

    store.add_history(21.0285, 105.8048, "Hanoi")
    hist = store.list_history()
    assert len(hist) == 1
    assert hist[0]["label"] == "Hanoi"


def test_api_end_to_end_with_fake_manager(tmp_path: Path) -> None:
    manager = FakeDeviceManager()
    store = SpooferStore(tmp_path / "api.db")
    app = create_app(manager=manager, store=store)

    with TestClient(app) as client:
        assert client.get("/api/health").json()["ok"] is True
        devs = client.get("/api/devices").json()["devices"]
        assert len(devs) == 1
        assert devs[0]["ios_version"] == "18.3"

        # Teleport before connect fails cleanly with 400.
        r_fail = client.post("/api/location", json={"lat": 21.0, "lon": 105.8})
        assert r_fail.status_code == 400

        r_conn = client.post("/api/connect", json={"mode": "auto"})
        assert r_conn.status_code == 200
        assert r_conn.json()["connected"] is True

        # Teleport using GCJ-02 -> converted to WGS-84 before reaching manager.
        g_lat, g_lon = wgs84_to_gcj02(39.9042, 116.4074)
        r_loc = client.post(
            "/api/location",
            json={"lat": g_lat, "lon": g_lon, "coord_system": "gcj02", "label": "Beijing"},
        )
        assert r_loc.status_code == 200
        cur = r_loc.json()["current"]
        assert cur["lat"] == pytest.approx(39.9042, abs=1e-5)
        assert cur["lon"] == pytest.approx(116.4074, abs=1e-5)

        r_nudge = client.post("/api/location/nudge", json={"dx_meters": 20.0, "dy_meters": 0.0})
        assert r_nudge.status_code == 200
        assert r_nudge.json()["current"]["lon"] > cur["lon"]

        r_route = client.post(
            "/api/route/start",
            json={
                "points": [{"lat": 21.028, "lon": 105.804}, {"lat": 21.029, "lon": 105.805}],
                "speed_mps": 2.5,
                "loop": True,
            },
        )
        assert r_route.status_code == 200
        assert r_route.json()["route"]["active"] is True

        r_pause = client.post("/api/route/pause", json={"paused": True})
        assert r_pause.json()["route"]["paused"] is True

        gpx_bytes = b"<gpx><trk><trkseg><trkpt lat='21.01' lon='105.81'/><trkpt lat='21.02' lon='105.82'/></trkseg></trk></gpx>"
        r_gpx = client.post(
            "/api/route/gpx",
            files={"file": ("track.gpx", gpx_bytes, "application/gpx+xml")},
            data={"speed_mps": "3.0", "loop": "false", "drift_meters": "0"},
        )
        assert r_gpx.status_code == 200
        assert len(r_gpx.json()["waypoints"]) == 2

        r_fav = client.post("/api/favorites", json={"name": "Spot", "lat": 21.0, "lon": 105.8})
        assert r_fav.status_code == 200
        fav_id = r_fav.json()["favorite"]["id"]
        assert len(client.get("/api/favorites").json()["favorites"]) == 1
        assert client.delete(f"/api/favorites/{fav_id}").status_code == 200

        assert len(client.get("/api/history").json()["history"]) == 1

        r_clr = client.post("/api/location/clear")
        assert r_clr.status_code == 200
        assert r_clr.json()["current"] is None

        r_disc = client.post("/api/disconnect", json={"clear": True})
        assert r_disc.status_code == 200
        assert r_disc.json()["connected"] is False

        # Diagnostics & 1-click Developer Mode endpoints.
        diag = client.get("/api/diagnostics").json()
        assert diag["usbmuxd_ok"] is True
        assert diag["developer_mode"] is False

        dev_res = client.post("/api/developer-mode", json={"auto_enable": True})
        assert dev_res.status_code == 200
        assert dev_res.json()["status"] == "revealed"

        manager.usbmuxd_ok = False
        devs_err = client.get("/api/devices").json()
        assert devs_err["usbmuxd_ok"] is False
        assert devs_err["devices"] == []
        diag_err = client.get("/api/diagnostics").json()
        assert diag_err["usbmuxd_ok"] is False


class FakeCameraService:
    """In-memory TrafficCameraService stub for API tests."""

    async def scan_nearby(
        self,
        lat: float,
        lon: float,
        radius_m: int = 3000,
        limit: int = 30,
        only_online: bool = True,
    ) -> dict[str, Any]:
        return {
            "origin": {"lat": lat, "lon": lon},
            "radius_m": radius_m,
            "count": 1,
            "sources": ["hcmc_traffic"],
            "warnings": [],
            "cameras": [
                {
                    "id": "5a8250cc5058170011f6eaba",
                    "name": "Lê Văn Việt - Đình Phong Phú 1",
                    "lat": 10.844549,
                    "lon": 106.781283,
                    "distance_m": 250.0,
                    "angle": 120.0,
                    "status": "UP",
                    "online": True,
                    "source": "hcmc_traffic",
                    "stream_type": "snapshot",
                    "snapshot_url": "/api/cameras/hcmc/5a8250cc5058170011f6eaba/frame",
                    "external_url": "https://giaothong.hochiminhcity.gov.vn/expandcameraplayer/?p=5a8250cc5058170011f6eaba",
                    "refresh_ms": 2500,
                }
            ][:limit],
        }

    async def fetch_hcmc_frame(self, cam_id: str) -> tuple[bytes, str]:
        if len(cam_id) != 24:
            raise ValueError("Invalid HCMC camera id")
        return b"\xff\xd8\xff\xe0FAKEJPEG", "image/jpeg"


def test_camera_parsers_and_api(tmp_path: Path) -> None:
    assert detect_image_mime(b"\xff\xd8\xff\xe0abc", "") == "image/jpeg"
    assert detect_image_mime(b"\x89PNG\r\n\x1a\nabc", "") == "image/png"
    assert detect_image_mime(b"<html>err</html>", "text/html") is None

    raw_ajax = (
        '{"value":[null,[[{"__type":"VDMS.Sense.Helper.Model.NodeInfo, M","Title":"Cam A",'
        '"Properties":[{"Name":"CamId","Value":"5a8250cc5058170011f6eaba"},'
        '{"Name":"DisplayName","Value":"Ngã tư Thủ Đức"},'
        '{"Name":"CamStatus","Value":"UP"},'
        '{"Name":"LocationSolarGeometry","Value":"{\\"type\\":\\"Point\\",\\"coordinates\\":[106.7765,10.8501]}"},'
        '{"Name":"Angle","Value":"90"}]},'
        '{"__type":"VDMS.Sense.Helper.Model.NodeInfo, M","Title":"Cam Offline",'
        '"Properties":[{"Name":"CamId","Value":"5b25a1dcf13cba001124e710"},'
        '{"Name":"DisplayName","Value":"Offline Cam"},'
        '{"Name":"CamStatus","Value":"NOT_IMAGE"},'
        '{"Name":"LocationSolarGeometry","Value":"{\\"type\\":\\"Point\\",\\"coordinates\\":[106.7765,10.8502]}"}]},'
        '{"__type":"VDMS.Sense.Helper.Model.NodeInfo, M","Title":"Bad",'
        '"Properties":[{"Name":"CamId","Value":"bad_id"}]}],new Ajax.Web.DataTable([],[])]]}'
    )
    cams_online = parse_hcmc_ajaxpro_cameras(raw_ajax, 10.85, 106.77, only_online=True)
    assert len(cams_online) == 1
    assert cams_online[0]["id"] == "5a8250cc5058170011f6eaba"
    assert cams_online[0]["name"] == "Ngã tư Thủ Đức"
    assert cams_online[0]["snapshot_url"] == "/api/cameras/hcmc/5a8250cc5058170011f6eaba/frame"
    assert len(parse_hcmc_ajaxpro_cameras(raw_ajax, 10.85, 106.77, only_online=False)) == 2

    osm = parse_overpass_webcams(
        {
            "elements": [
                {"type": "node", "id": 1, "lat": 21.0285, "lon": 105.8048, "tags": {"name": "HN Cam", "contact:webcam": "https://example.com/cam"}},
                {"type": "node", "id": 2, "lat": 21.0, "lon": 105.8, "tags": {"contact:webcam": "javascript:alert(1)"}},
            ]
        },
        21.0285,
        105.8048,
    )
    assert len(osm) == 1
    assert osm[0]["source"] == "osm_webcam"

    app = create_app(manager=FakeDeviceManager(), store=SpooferStore(tmp_path / "cam.db"), camera_service=FakeCameraService())
    with TestClient(app) as client:
        scan = client.get("/api/cameras/scan?lat=10.86&lon=106.77&radius_m=3000")
        assert scan.status_code == 200
        assert scan.json()["count"] == 1

        frame_ok = client.get("/api/cameras/hcmc/5a8250cc5058170011f6eaba/frame")
        assert frame_ok.status_code == 200
        assert frame_ok.headers["content-type"].startswith("image/jpeg")

        frame_bad = client.get("/api/cameras/hcmc/invalid-id/frame")
        assert frame_bad.status_code == 400


def test_pymobiledevice3_real_imports(monkeypatch: pytest.MonkeyPatch) -> None:
    """Ensure DeviceManager and desktop_launcher work even when stdout/stderr are None."""
    import sys
    from app.device_manager import DeviceManager
    import desktop_launcher

    dm = DeviceManager()
    assert dm.is_connected is False
    assert asyncio.iscoroutinefunction(dm.connect)

    monkeypatch.setattr(sys, "stdout", None)
    monkeypatch.setattr(sys, "stderr", None)
    assert desktop_launcher.main(["--self-test"]) == 0

