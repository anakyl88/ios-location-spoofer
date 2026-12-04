"""iOS device discovery, DDI mounting, RSD tunnel lifecycle, and GPS simulation engine."""

from __future__ import annotations

import asyncio
from contextlib import AsyncExitStack, suppress
from typing import Any, Optional

from packaging.version import Version
from pymobiledevice3 import usbmux
from pymobiledevice3.exceptions import (
    AlreadyMountedError,
    ConnectionFailedToUsbmuxdError,
    DeveloperModeIsNotEnabledError,
    DeviceHasPasscodeSetError,
    DeviceNotFoundError,
    NoDeviceConnectedError,
    PyMobileDevice3Exception,
    TunneldConnectionError,
)
from pymobiledevice3.lockdown import create_using_usbmux
from pymobiledevice3.remote.userspace_tunnel import UserspaceRsdTunnel
from pymobiledevice3.services.amfi import AmfiService
from pymobiledevice3.services.dvt.instruments.dvt_provider import DvtProvider
from pymobiledevice3.services.dvt.instruments.location_simulation import LocationSimulation
from pymobiledevice3.services.mobile_image_mounter import auto_mount
from pymobiledevice3.services.simulate_location import DtSimulateLocation
from pymobiledevice3.tunneld.api import get_tunneld_device_by_udid, get_tunneld_devices

from app.config import (
    DEFAULT_DRIFT_INTERVAL_S,
    DEFAULT_SPEED_MPS,
    ROUTE_TICK_S,
    TUNNELD_HOST,
    TUNNELD_PORT,
)
from app.coords import (
    apply_random_drift,
    haversine_meters,
    interpolate_point,
    offset_lat_lon,
    validate_wgs84,
)


class DeviceActionError(RuntimeError):
    """Actionable error surfaced directly to CLI/API clients."""


class DeviceManager:
    """Manages a single active iOS location simulation session (iOS 15 through iOS 26+)."""

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._stack: Optional[AsyncExitStack] = None
        self._loc_sim: Optional[LocationSimulation | DtSimulateLocation] = None
        self._engine: Optional[str] = None
        self._device_info: Optional[dict[str, Any]] = None
        self._current_coord: Optional[tuple[float, float]] = None
        self._anchor_coord: Optional[tuple[float, float]] = None
        self._drift_meters: float = 0.0
        self._drift_interval_s: float = DEFAULT_DRIFT_INTERVAL_S
        self._drift_task: Optional[asyncio.Task[None]] = None
        self._route_task: Optional[asyncio.Task[None]] = None
        self._route_paused: bool = False
        self._route_state: dict[str, Any] = {
            "active": False,
            "paused": False,
            "index": 0,
            "total": 0,
            "speed_mps": DEFAULT_SPEED_MPS,
            "loop": False,
        }

    @property
    def is_connected(self) -> bool:
        return self._loc_sim is not None and self._stack is not None

    async def list_devices(self) -> list[dict[str, Any]]:
        """Enumerate connected USB/Network iOS devices via usbmuxd."""
        try:
            mux_devices = await usbmux.list_devices()
        except (ConnectionFailedToUsbmuxdError, OSError) as exc:
            raise DeviceActionError(
                "Chưa cài hoặc chưa chạy Apple Mobile Device Service (usbmuxd)."
            ) from exc

        by_udid: dict[str, dict[str, Any]] = {}
        for dev in mux_devices:
            entry = by_udid.get(dev.serial)
            if entry is None:
                by_udid[dev.serial] = {
                    "udid": dev.serial,
                    "connection_types": [dev.connection_type],
                    "preferred_connection": dev.connection_type,
                    "name": None,
                    "ios_version": None,
                    "product_type": None,
                    "paired": False,
                    "developer_mode": None,
                    "error": None,
                }
            else:
                if dev.connection_type not in entry["connection_types"]:
                    entry["connection_types"].append(dev.connection_type)
                if dev.is_usb:
                    entry["preferred_connection"] = "USB"

        for entry in by_udid.values():
            try:
                async with await create_using_usbmux(
                    serial=entry["udid"],
                    autopair=False,
                    connection_type=entry["preferred_connection"],
                ) as ld:
                    all_vals = ld.all_values or {}
                    entry["name"] = ld.display_name or all_vals.get("DeviceName") or entry["udid"]
                    entry["ios_version"] = ld.product_version
                    entry["product_type"] = all_vals.get("ProductType")
                    entry["paired"] = True
                    if Version(ld.product_version) < Version("16.0"):
                        entry["developer_mode"] = True
                    else:
                        with suppress(Exception):
                            entry["developer_mode"] = await ld.get_developer_mode_status()
            except PyMobileDevice3Exception as exc:
                entry["error"] = str(exc)
            except OSError as exc:
                entry["error"] = str(exc)

        return list(by_udid.values())

    async def check_environment(self, udid: Optional[str] = None) -> dict[str, Any]:
        """Return 3-step onboarding readiness (usbmuxd driver, USB/Trust, Developer Mode)."""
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
                "hint": "Chưa có Apple USB Driver (usbmuxd). Bấm 'Cài Driver Apple' để tự động cài.",
            }

        if not devices:
            return {
                "usbmuxd_ok": True,
                "device_connected": False,
                "paired": False,
                "developer_mode": None,
                "keep_on_unplug_supported": False,
                "devices": [],
                "device": None,
                "hint": "Chưa thấy iPhone. Cắm cáp USB, mở khóa màn hình và nhấn Tin cậy (Trust).",
            }

        target = next((d for d in devices if udid and d["udid"] == udid), devices[0])
        paired = bool(target.get("paired"))
        dev_mode = target.get("developer_mode")
        ios_ver = target.get("ios_version")
        keep_on_unplug = False
        if ios_ver:
            with suppress(Exception):
                keep_on_unplug = Version(ios_ver) < Version("17.0")

        if not paired:
            hint = "iPhone chưa xác nhận Tin cậy máy tính. Mở khóa màn hình và nhấn Trust."
        elif dev_mode is False:
            hint = "Chế độ nhà phát triển đang TẮT. Bấm '1-Click Hiện/Bật Dev Mode' để mở."
        elif dev_mode is True:
            hint = "Sẵn sàng kết nối! Bấm Connect để bắt đầu."
        else:
            hint = "Đã nhận thiết bị. Bấm Connect để kiểm tra và mount DDI."

        return {
            "usbmuxd_ok": True,
            "device_connected": True,
            "paired": paired,
            "developer_mode": dev_mode,
            "keep_on_unplug_supported": keep_on_unplug,
            "devices": devices,
            "device": target,
            "hint": hint,
        }

    async def enable_or_reveal_developer_mode(
        self,
        udid: Optional[str] = None,
        auto_enable: bool = True,
    ) -> dict[str, Any]:
        """Enable Developer Mode (if no passcode) or reveal the toggle in iOS Settings."""
        try:
            async with await create_using_usbmux(serial=udid, autopair=True) as ld:
                if Version(ld.product_version) < Version("16.0"):
                    return {
                        "status": "not_required",
                        "developer_mode": True,
                        "message": "iOS dưới 16 không cần bật Developer Mode.",
                    }
                if await ld.get_developer_mode_status():
                    return {
                        "status": "already_enabled",
                        "developer_mode": True,
                        "message": "Chế độ nhà phát triển đã được bật sẵn.",
                    }
                if auto_enable:
                    try:
                        await AmfiService(ld).enable_developer_mode(enable_post_restart=False)
                        return {
                            "status": "enabled_rebooting",
                            "developer_mode": False,
                            "message": "Đã kích hoạt Chế độ nhà phát triển, iPhone đang khởi động lại. Mở khóa và xác nhận Bật.",
                        }
                    except DeviceHasPasscodeSetError:
                        pass
                await AmfiService(ld).reveal_developer_mode_option_in_ui()
                return {
                    "status": "revealed",
                    "developer_mode": False,
                    "message": "Đã mở ẩn mục Chế độ nhà phát triển. Trên iPhone vào Cài đặt -> Quyền riêng tư & Bảo mật -> Chế độ nhà phát triển để bật.",
                }
        except (ConnectionFailedToUsbmuxdError, OSError) as exc:
            raise DeviceActionError(
                "Chưa cài hoặc chưa chạy Apple Mobile Device Service (usbmuxd)."
            ) from exc
        except (NoDeviceConnectedError, DeviceNotFoundError) as exc:
            raise DeviceActionError(
                "Không tìm thấy iPhone qua USB. Hãy cắm cáp, mở khóa và nhấn Trust."
            ) from exc
        except PyMobileDevice3Exception as exc:
            raise DeviceActionError(f"Không thao tác được AMFI Developer Mode: {exc}") from exc

    async def connect(
        self,
        udid: Optional[str] = None,
        mode: str = "auto",
        remotepairing_host: Optional[str] = None,
        remotepairing_port: Optional[int] = None,
        skip_mount: bool = False,
    ) -> dict[str, Any]:
        """Connect to an iOS device, mount DDI if needed, and keep DVT/RSD session open."""
        norm_mode = (mode or "auto").strip().lower()
        if norm_mode not in {"auto", "usb", "wifi", "tunneld"}:
            raise DeviceActionError(f"Unsupported connection mode: {mode}")

        async with self._lock:
            await self._disconnect_locked(clear_before_close=False)

            stack = AsyncExitStack()
            try:
                if norm_mode in {"auto", "usb"}:
                    info, engine, loc_sim = await self._connect_usb_or_auto_locked(
                        stack=stack,
                        udid=udid,
                        force_usb=(norm_mode == "usb"),
                        skip_mount=skip_mount,
                    )
                elif norm_mode == "wifi":
                    info, engine, loc_sim = await self._connect_wifi_locked(
                        stack=stack,
                        udid=udid,
                        host=remotepairing_host,
                        port=remotepairing_port,
                    )
                else:
                    info, engine, loc_sim = await self._connect_tunneld_locked(
                        stack=stack,
                        udid=udid,
                    )
            except BaseException:
                with suppress(Exception):
                    await stack.aclose()
                raise

            self._stack = stack
            self._loc_sim = loc_sim
            self._engine = engine
            self._device_info = info
            return self.status()

    async def _connect_usb_or_auto_locked(
        self,
        stack: AsyncExitStack,
        udid: Optional[str],
        force_usb: bool,
        skip_mount: bool,
    ) -> tuple[dict[str, Any], str, LocationSimulation | DtSimulateLocation]:
        conn_type = "USB" if force_usb else None
        try:
            async with await create_using_usbmux(
                serial=udid,
                autopair=True,
                connection_type=conn_type,
            ) as ld:
                resolved_udid = ld.udid
                version_str = ld.product_version
                all_vals = ld.all_values or {}
                device_info = {
                    "udid": resolved_udid,
                    "name": ld.display_name or all_vals.get("DeviceName") or resolved_udid,
                    "ios_version": version_str,
                    "product_type": all_vals.get("ProductType"),
                    "mode": "usb" if force_usb else "auto",
                }
                if not skip_mount:
                    try:
                        await auto_mount(ld)
                    except AlreadyMountedError:
                        pass
                    except DeveloperModeIsNotEnabledError as exc:
                        raise DeviceActionError(
                            "Developer Mode chưa được bật trên iPhone. "
                            "Vào Settings -> Privacy & Security -> Developer Mode để bật và khởi động lại máy."
                        ) from exc
        except (NoDeviceConnectedError, DeviceNotFoundError) as exc:
            raise DeviceActionError("Không tìm thấy iPhone qua usbmuxd. Hãy cắm cáp USB, mở khóa và nhấn Trust.") from exc
        except DeviceActionError:
            raise
        except PyMobileDevice3Exception as exc:
            raise DeviceActionError(f"Lỗi kết nối lockdown/DDI: {exc}") from exc

        # Exit initial lockdown context BEFORE opening UserspaceRsdTunnel (single PyTCP stack per process).
        if Version(version_str) >= Version("17.0"):
            try:
                rsd = await stack.enter_async_context(
                    UserspaceRsdTunnel(
                        serial=resolved_udid,
                        autopair=True,
                        remotepairing_fallback=not force_usb,
                    )
                )
                dvt = await stack.enter_async_context(DvtProvider(rsd))
                loc = await stack.enter_async_context(LocationSimulation(dvt))
                return device_info, "dvt-userspace-rsd", loc
            except DeveloperModeIsNotEnabledError as exc:
                raise DeviceActionError(
                    "Developer Mode chưa được bật trên iPhone (Settings -> Privacy & Security -> Developer Mode)."
                ) from exc
            except PyMobileDevice3Exception as exc:
                raise DeviceActionError(f"Không mở được RSD/DVT tunnel: {exc}") from exc

        try:
            ld_keepalive = await stack.enter_async_context(
                await create_using_usbmux(serial=resolved_udid, autopair=True, connection_type=conn_type)
            )
            loc = DtSimulateLocation(ld_keepalive)
            return device_info, "dt-simulatelocation", loc
        except PyMobileDevice3Exception as exc:
            raise DeviceActionError(f"Không mở được dịch vụ DtSimulateLocation (iOS < 17): {exc}") from exc

    async def _connect_wifi_locked(
        self,
        stack: AsyncExitStack,
        udid: Optional[str],
        host: Optional[str],
        port: Optional[int],
    ) -> tuple[dict[str, Any], str, LocationSimulation]:
        addr = (host, int(port)) if host and port else None
        try:
            rsd = await stack.enter_async_context(
                UserspaceRsdTunnel(
                    serial=udid,
                    autopair=True,
                    remotepairing=True,
                    remotepairing_address=addr,
                )
            )
            dvt = await stack.enter_async_context(DvtProvider(rsd))
            loc = await stack.enter_async_context(LocationSimulation(dvt))
        except PyMobileDevice3Exception as exc:
            raise DeviceActionError(
                f"Không kết nối được Wi-Fi RemotePairing ({exc}). "
                "Đảm bảo máy tính và iPhone cùng mạng LAN và đã pair trước."
            ) from exc

        info = self._extract_rsd_info(rsd, mode="wifi")
        return info, "dvt-userspace-wifi", loc

    async def _connect_tunneld_locked(
        self,
        stack: AsyncExitStack,
        udid: Optional[str],
    ) -> tuple[dict[str, Any], str, LocationSimulation]:
        try:
            if udid:
                rsd = await get_tunneld_device_by_udid(udid, (TUNNELD_HOST, TUNNELD_PORT))
                if rsd is None:
                    raise DeviceActionError(f"tunneld không thấy thiết bị UDID {udid}")
            else:
                rsds = await get_tunneld_devices((TUNNELD_HOST, TUNNELD_PORT))
                if not rsds:
                    raise DeviceActionError("tunneld đang chạy nhưng chưa có tunnel nào active.")
                rsd = rsds[0]
                for extra in rsds[1:]:
                    with suppress(Exception):
                        await extra.close()
        except TunneldConnectionError as exc:
            raise DeviceActionError(
                f"Không kết nối được tunneld tại {TUNNELD_HOST}:{TUNNELD_PORT}. "
                "Hãy chạy `pymobiledevice3 remote tunneld` trước hoặc dùng mode auto."
            ) from exc
        except DeviceActionError:
            raise
        except PyMobileDevice3Exception as exc:
            raise DeviceActionError(f"Lỗi kết nối qua tunneld: {exc}") from exc

        stack.push_async_callback(rsd.close)
        try:
            dvt = await stack.enter_async_context(DvtProvider(rsd))
            loc = await stack.enter_async_context(LocationSimulation(dvt))
        except PyMobileDevice3Exception as exc:
            raise DeviceActionError(f"Không mở được DVT trên tunneld: {exc}") from exc

        info = self._extract_rsd_info(rsd, mode="tunneld")
        return info, "dvt-tunneld", loc

    @staticmethod
    def _extract_rsd_info(rsd: Any, mode: str) -> dict[str, Any]:
        all_vals = getattr(rsd, "all_values", None) or {}
        peer_props = (getattr(rsd, "peer_info", None) or {}).get("Properties", {})
        resolved_udid = getattr(rsd, "udid", None) or peer_props.get("UniqueDeviceID") or "unknown"
        name = all_vals.get("DeviceName") or peer_props.get("DeviceName") or resolved_udid
        version = None
        with suppress(Exception):
            version = rsd.product_version
        return {
            "udid": resolved_udid,
            "name": name,
            "ios_version": version or "17+",
            "product_type": all_vals.get("ProductType") or peer_props.get("ProductType"),
            "mode": mode,
        }

    async def set_location(
        self,
        lat: float,
        lon: float,
        drift_meters: float = 0.0,
        drift_interval_s: float = DEFAULT_DRIFT_INTERVAL_S,
    ) -> dict[str, Any]:
        """Set a simulated GPS coordinate and optionally keep gentle random drift active."""
        lat_f, lon_f = validate_wgs84(lat, lon)
        drift_m = max(0.0, float(drift_meters))
        interval_s = max(0.5, float(drift_interval_s))

        async with self._lock:
            self._require_connected()
            await self._cancel_background_tasks_locked()
            await self._push_coord_locked(lat_f, lon_f)
            self._anchor_coord = (lat_f, lon_f)
            self._drift_meters = drift_m
            self._drift_interval_s = interval_s
            if drift_m > 0.0:
                self._drift_task = asyncio.create_task(
                    self._drift_loop(lat_f, lon_f, drift_m, interval_s),
                    name="gps-drift-loop",
                )
            return self.status()

    async def nudge(self, dx_east_m: float, dy_north_m: float) -> dict[str, Any]:
        """Move current anchor coordinate by east/north meters (for virtual joystick)."""
        async with self._lock:
            self._require_connected()
            base = self._anchor_coord or self._current_coord
            if base is None:
                raise DeviceActionError("Chưa có tọa độ hiện tại để dịch chuyển. Hãy Teleport một điểm trước.")
            new_lat, new_lon = offset_lat_lon(base[0], base[1], dx_east_m, dy_north_m)
            drift_m = self._drift_meters
            interval_s = self._drift_interval_s

        return await self.set_location(new_lat, new_lon, drift_meters=drift_m, drift_interval_s=interval_s)

    async def start_route(
        self,
        points: list[tuple[float, float]],
        speed_mps: float = DEFAULT_SPEED_MPS,
        loop: bool = False,
        drift_meters: float = 0.0,
    ) -> dict[str, Any]:
        """Replay a polyline route smoothly at speed_mps."""
        if len(points) < 2:
            raise ValueError("Route requires at least 2 waypoints")
        validated = [validate_wgs84(p[0], p[1]) for p in points]
        speed = max(0.2, min(200.0, float(speed_mps)))
        drift_m = max(0.0, float(drift_meters))

        async with self._lock:
            self._require_connected()
            await self._cancel_background_tasks_locked()
            self._route_paused = False
            self._drift_meters = drift_m
            self._route_state = {
                "active": True,
                "paused": False,
                "index": 0,
                "total": len(validated),
                "speed_mps": speed,
                "loop": bool(loop),
            }
            await self._push_coord_locked(validated[0][0], validated[0][1])
            self._anchor_coord = validated[0]
            self._route_task = asyncio.create_task(
                self._route_loop(validated, speed, bool(loop), drift_m),
                name="gps-route-loop",
            )
            return self.status()

    async def pause_route(self, paused: bool) -> dict[str, Any]:
        """Pause or resume active route playback."""
        async with self._lock:
            if not self._route_state.get("active"):
                raise DeviceActionError("Không có tuyến đường nào đang chạy.")
            self._route_paused = bool(paused)
            self._route_state["paused"] = self._route_paused
            return self.status()

    async def stop_route(self) -> dict[str, Any]:
        """Stop route playback while holding the last simulated position."""
        async with self._lock:
            await self._cancel_route_task_locked()
            return self.status()

    async def clear_location(self) -> dict[str, Any]:
        """Clear simulated GPS on the device and restore real hardware GPS."""
        async with self._lock:
            self._require_connected()
            await self._cancel_background_tasks_locked()
            assert self._loc_sim is not None
            try:
                await self._loc_sim.clear()
            except PyMobileDevice3Exception as exc:
                raise DeviceActionError(f"Không reset được GPS: {exc}") from exc
            self._current_coord = None
            self._anchor_coord = None
            self._drift_meters = 0.0
            return self.status()

    async def disconnect(self, clear_before_close: bool = True) -> dict[str, Any]:
        """Cancel active loops, optionally clear GPS, and tear down DVT/RSD tunnel."""
        async with self._lock:
            await self._disconnect_locked(clear_before_close=clear_before_close)
            return self.status()

    def status(self) -> dict[str, Any]:
        """Snapshot of current connection, engine, coordinate, drift, and route state."""
        return {
            "connected": self.is_connected,
            "engine": self._engine,
            "device": self._device_info,
            "current": (
                {"lat": self._current_coord[0], "lon": self._current_coord[1]}
                if self._current_coord is not None
                else None
            ),
            "anchor": (
                {"lat": self._anchor_coord[0], "lon": self._anchor_coord[1]}
                if self._anchor_coord is not None
                else None
            ),
            "drift": {
                "enabled": self._drift_meters > 0.0,
                "meters": self._drift_meters,
                "interval_s": self._drift_interval_s,
            },
            "route": dict(self._route_state),
        }

    def _require_connected(self) -> None:
        if not self.is_connected:
            raise DeviceActionError("Chưa kết nối tới thiết bị iOS.")

    async def _push_coord_locked(self, lat: float, lon: float) -> None:
        assert self._loc_sim is not None
        try:
            await self._loc_sim.set(lat, lon)
        except PyMobileDevice3Exception as exc:
            raise DeviceActionError(f"Gửi tọa độ tới thiết bị thất bại: {exc}") from exc
        self._current_coord = (lat, lon)

    async def _drift_loop(self, anchor_lat: float, anchor_lon: float, radius_m: float, interval_s: float) -> None:
        try:
            while True:
                await asyncio.sleep(interval_s)
                d_lat, d_lon = apply_random_drift(anchor_lat, anchor_lon, radius_m)
                async with self._lock:
                    if not self.is_connected or self._anchor_coord != (anchor_lat, anchor_lon):
                        break
                    await self._push_coord_locked(d_lat, d_lon)
        except asyncio.CancelledError:
            raise
        except Exception:
            # Stop drift silently if transport dropped; status reflects disconnection on next call.
            return

    async def _route_loop(
        self,
        points: list[tuple[float, float]],
        speed_mps: float,
        loop: bool,
        drift_meters: float,
    ) -> None:
        try:
            while True:
                for idx in range(len(points) - 1):
                    p1 = points[idx]
                    p2 = points[idx + 1]
                    dist_m = haversine_meters(p1[0], p1[1], p2[0], p2[1])
                    steps = max(1, int((dist_m / speed_mps) / ROUTE_TICK_S)) if dist_m > 0.05 else 1
                    for step in range(1, steps + 1):
                        while self._route_paused:
                            await asyncio.sleep(0.2)
                        await asyncio.sleep(ROUTE_TICK_S)
                        while self._route_paused:
                            await asyncio.sleep(0.2)
                        lat, lon = interpolate_point(p1[0], p1[1], p2[0], p2[1], step / steps)
                        if drift_meters > 0.0:
                            lat, lon = apply_random_drift(lat, lon, min(drift_meters, 1.5))
                        async with self._lock:
                            if not self.is_connected:
                                return
                            self._route_state["index"] = idx + 1
                            self._anchor_coord = (lat, lon)
                            await self._push_coord_locked(lat, lon)
                if not loop:
                    break
            async with self._lock:
                self._route_state["active"] = False
                self._route_state["paused"] = False
        except asyncio.CancelledError:
            raise
        except Exception:
            async with self._lock:
                self._route_state["active"] = False
                self._route_state["paused"] = False

    async def _cancel_route_task_locked(self) -> None:
        if self._route_task is not None:
            self._route_task.cancel()
            with suppress(asyncio.CancelledError):
                await self._route_task
            self._route_task = None
        self._route_paused = False
        self._route_state["active"] = False
        self._route_state["paused"] = False

    async def _cancel_background_tasks_locked(self) -> None:
        if self._drift_task is not None:
            self._drift_task.cancel()
            with suppress(asyncio.CancelledError):
                await self._drift_task
            self._drift_task = None
        await self._cancel_route_task_locked()

    async def _disconnect_locked(self, clear_before_close: bool) -> None:
        await self._cancel_background_tasks_locked()
        if clear_before_close and self._loc_sim is not None:
            with suppress(Exception):
                await self._loc_sim.clear()
        if self._stack is not None:
            with suppress(Exception):
                await self._stack.aclose()
        self._stack = None
        self._loc_sim = None
        self._engine = None
        self._device_info = None
        self._current_coord = None
        self._anchor_coord = None
        self._drift_meters = 0.0

