"""CLI entry point for iOS Location Spoofer."""

from __future__ import annotations

import argparse
import asyncio
import json
from contextlib import suppress
from pathlib import Path
from typing import Optional

import uvicorn

from app.config import DEFAULT_DRIFT_METERS, DEFAULT_SPEED_MPS, HOST, PORT
from app.coords import parse_gpx_bytes
from app.device_manager import DeviceActionError, DeviceManager


async def _wait_until_interrupted() -> None:
    try:
        while True:
            await asyncio.sleep(3600)
    except (asyncio.CancelledError, KeyboardInterrupt):
        return


async def _cmd_devices() -> int:
    manager = DeviceManager()
    devices = await manager.list_devices()
    print(json.dumps(devices, indent=2, ensure_ascii=False))
    return 0


async def _cmd_set(
    lat: float,
    lon: float,
    udid: Optional[str],
    mode: str,
    drift: float,
    skip_mount: bool,
) -> int:
    manager = DeviceManager()
    try:
        status = await manager.connect(udid=udid, mode=mode, skip_mount=skip_mount)
        dev = status["device"]
        print(f"Connected: {dev['name']} (iOS {dev['ios_version']}, engine={status['engine']})")
        await manager.set_location(lat, lon, drift_meters=drift)
        print(f"Spoofing at {lat:.6f}, {lon:.6f} (drift={drift}m). Press Ctrl+C to stop and reset GPS.")
        await _wait_until_interrupted()
    except DeviceActionError as exc:
        print(f"Error: {exc}")
        return 1
    finally:
        with suppress(Exception):
            await manager.disconnect(clear_before_close=True)
    return 0


async def _cmd_gpx(
    file_path: Path,
    udid: Optional[str],
    mode: str,
    speed: float,
    loop: bool,
    drift: float,
    skip_mount: bool,
) -> int:
    parsed = parse_gpx_bytes(file_path.read_bytes())
    pts = [(float(p["lat"]), float(p["lon"])) for p in parsed]
    manager = DeviceManager()
    try:
        status = await manager.connect(udid=udid, mode=mode, skip_mount=skip_mount)
        dev = status["device"]
        print(f"Connected: {dev['name']} (iOS {dev['ios_version']}, engine={status['engine']})")
        if len(pts) == 1:
            await manager.set_location(pts[0][0], pts[0][1], drift_meters=drift)
            print(f"Single waypoint set: {pts[0][0]:.6f}, {pts[0][1]:.6f}. Press Ctrl+C to stop.")
        else:
            await manager.start_route(pts, speed_mps=speed, loop=loop, drift_meters=drift)
            print(f"Replaying {len(pts)} waypoints at {speed} m/s (loop={loop}). Press Ctrl+C to stop.")
        await _wait_until_interrupted()
    except DeviceActionError as exc:
        print(f"Error: {exc}")
        return 1
    finally:
        with suppress(Exception):
            await manager.disconnect(clear_before_close=True)
    return 0


async def _cmd_clear(udid: Optional[str], mode: str, skip_mount: bool) -> int:
    manager = DeviceManager()
    try:
        await manager.connect(udid=udid, mode=mode, skip_mount=skip_mount)
        await manager.clear_location()
        print("Simulated location cleared; real GPS restored.")
        return 0
    except DeviceActionError as exc:
        print(f"Error: {exc}")
        return 1
    finally:
        with suppress(Exception):
            await manager.disconnect(clear_before_close=False)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="ios-location-spoofer",
        description="No-jailbreak iOS GPS spoofer via pymobiledevice3 DVT/RSD userspace tunnel.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_serve = sub.add_parser("serve", help="Start Web/PWA controller server.")
    p_serve.add_argument("--host", default=HOST)
    p_serve.add_argument("--port", type=int, default=PORT)

    sub.add_parser("devices", help="List connected iOS devices via usbmux.")

    p_set = sub.add_parser("set", help="Hold a simulated GPS coordinate until Ctrl+C.")
    p_set.add_argument("lat", type=float)
    p_set.add_argument("lon", type=float)
    p_set.add_argument("--udid", default=None)
    p_set.add_argument("--mode", default="auto", choices=["auto", "usb", "wifi", "tunneld"])
    p_set.add_argument("--drift", type=float, default=DEFAULT_DRIFT_METERS)
    p_set.add_argument("--skip-mount", action="store_true")

    p_gpx = sub.add_parser("gpx", help="Replay a GPX route until Ctrl+C.")
    p_gpx.add_argument("file", type=Path)
    p_gpx.add_argument("--udid", default=None)
    p_gpx.add_argument("--mode", default="auto", choices=["auto", "usb", "wifi", "tunneld"])
    p_gpx.add_argument("--speed", type=float, default=DEFAULT_SPEED_MPS)
    p_gpx.add_argument("--loop", action="store_true")
    p_gpx.add_argument("--drift", type=float, default=0.0)
    p_gpx.add_argument("--skip-mount", action="store_true")

    p_clear = sub.add_parser("clear", help="Clear simulated GPS and restore real hardware GPS.")
    p_clear.add_argument("--udid", default=None)
    p_clear.add_argument("--mode", default="auto", choices=["auto", "usb", "wifi", "tunneld"])
    p_clear.add_argument("--skip-mount", action="store_true")

    return parser


def main(argv: Optional[list[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.command == "serve":
        uvicorn.run("app.server:app", host=args.host, port=args.port, reload=False)
        return 0
    if args.command == "devices":
        return asyncio.run(_cmd_devices())
    if args.command == "set":
        try:
            return asyncio.run(
                _cmd_set(args.lat, args.lon, args.udid, args.mode, args.drift, args.skip_mount)
            )
        except KeyboardInterrupt:
            return 0
    if args.command == "gpx":
        try:
            return asyncio.run(
                _cmd_gpx(args.file, args.udid, args.mode, args.speed, args.loop, args.drift, args.skip_mount)
            )
        except KeyboardInterrupt:
            return 0
    if args.command == "clear":
        return asyncio.run(_cmd_clear(args.udid, args.mode, args.skip_mount))
    return 1


if __name__ == "__main__":
    raise SystemExit(main())

