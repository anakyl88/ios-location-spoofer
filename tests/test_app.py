"""Automated unit, API, and pymobiledevice3 import smoke tests."""

from __future__ import annotations

import asyncio
import sqlite3
from pathlib import Path
from typing import Any, Optional

import pytest
from fastapi.testclient import TestClient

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
    db_file = tmp_path / "test.db"
    store = SpooferStore(db_file)
    fav = store.add_favorite("Office", 21.0285, 105.8048, "note")
    assert fav["name"] == "Office"
    assert len(store.list_favorites()) == 1
    assert store.delete_favorite(fav["id"]) is True
    assert store.list_favorites() == []

    h1 = store.add_history(21.0285, 105.8048, "Hanoi", "Cổng chính")
    hist = store.list_history()
    assert len(hist) == 1
    assert hist[0]["label"] == "Hanoi"
    assert hist[0]["note"] == "Cổng chính"

    updated = store.update_history_note(h1["id"], "Cổng phụ")
    assert updated is not None
    assert updated["note"] == "Cổng phụ"
    assert store.update_history_note(999999, "Missing") is None

    assert store.delete_history(h1["id"]) is True
    assert store.list_history() == []

    # Verify automatic migration on legacy DB missing history.note column.
    legacy_db = tmp_path / "legacy.db"
    with sqlite3.connect(legacy_db) as conn:
        conn.execute(
            "CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, lat REAL NOT NULL, lon REAL NOT NULL, label TEXT DEFAULT '', created_at TEXT NOT NULL)"
        )
        conn.execute(
            "INSERT INTO history (lat, lon, label, created_at) VALUES (10.0, 106.0, 'Old', '2026-01-01T00:00:00+00:00')"
        )
        conn.commit()
    migrated = SpooferStore(legacy_db)
    rows = migrated.list_history()
    assert len(rows) == 1
    assert rows[0]["note"] == ""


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
            json={"lat": g_lat, "lon": g_lon, "coord_system": "gcj02", "label": "Beijing", "note": "Cửa Bắc"},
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

        hist_items = client.get("/api/history").json()["history"]
        assert len(hist_items) == 1
        assert hist_items[0]["note"] == "Cửa Bắc"

        hist_id = hist_items[0]["id"]
        r_patch = client.patch(f"/api/history/{hist_id}", json={"note": "Cổng mới"})
        assert r_patch.status_code == 200
        assert r_patch.json()["item"]["note"] == "Cổng mới"
        assert client.patch("/api/history/999999", json={"note": "x"}).status_code == 404

        assert client.delete(f"/api/history/{hist_id}").status_code == 200
        assert client.get("/api/history").json()["history"] == []
        assert client.delete(f"/api/history/{hist_id}").status_code == 404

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

