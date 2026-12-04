"""Desktop application launcher (pywebview + embedded uvicorn) with --self-test mode."""

from __future__ import annotations

import argparse
import os
import socket
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path

import uvicorn

from app.config import STATIC_DIR

_DEVNULL_HANDLES: list[object] = []


def _ensure_stdio() -> None:
    """Ensure sys.stdout/sys.stderr are valid streams when frozen with console=False."""
    if sys.stdout is None:
        h = open(os.devnull, "w", encoding="utf-8")
        _DEVNULL_HANDLES.append(h)
        sys.stdout = h
    if sys.stderr is None:
        h = open(os.devnull, "w", encoding="utf-8")
        _DEVNULL_HANDLES.append(h)
        sys.stderr = h


def _pick_free_port(host: str, preferred: int) -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        try:
            sock.bind((host, preferred))
            return int(sock.getsockname()[1])
        except OSError:
            sock.bind((host, 0))
            return int(sock.getsockname()[1])


def _wait_for_health(port: int, timeout_s: float = 12.0) -> bool:
    deadline = time.monotonic() + timeout_s
    url = f"http://127.0.0.1:{port}/api/health"
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1.0) as resp:
                if resp.status == 200:
                    return True
        except (urllib.error.URLError, OSError):
            time.sleep(0.15)
    return False


def _run_self_test(out_path: str | None) -> int:
    try:
        index_file = STATIC_DIR / "index.html"
        if not index_file.is_file():
            raise FileNotFoundError(f"Missing static frontend asset: {index_file}")

        from pymobiledevice3.services.amfi import AmfiService  # noqa: F401
        from app.device_manager import DeviceManager
        from app.server import create_app
        from app.storage import SpooferStore

        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(
                manager=DeviceManager(),
                store=SpooferStore(Path(tmp) / "selftest.db"),
            )
            assert app.title == "iOS Location Spoofer"
            port = _pick_free_port("127.0.0.1", 0)
            cfg = uvicorn.Config(
                app,
                host="127.0.0.1",
                port=port,
                log_config=None,
                access_log=False,
            )
            server = uvicorn.Server(cfg)
            thread = threading.Thread(target=server.run, daemon=True)
            thread.start()
            try:
                if not _wait_for_health(port, timeout_s=8.0):
                    raise RuntimeError("Embedded uvicorn failed /api/health check")
            finally:
                server.should_exit = True
                thread.join(timeout=4.0)

        if out_path:
            Path(out_path).write_text("SELF_TEST_OK\n", encoding="utf-8")
        if sys.stdout is not None:
            print("SELF_TEST_OK")
        return 0
    except Exception:
        import traceback

        tb = traceback.format_exc()
        if out_path:
            Path(out_path).write_text(f"SELF_TEST_ERR\n{tb}", encoding="utf-8")
        if sys.stderr is not None:
            print(tb, file=sys.stderr)
        return 1


def main(argv: list[str] | None = None) -> int:
    _ensure_stdio()

    parser = argparse.ArgumentParser(prog="iOSLocationSpoofer")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--lan", action="store_true", help="Bind 0.0.0.0 for LAN Safari access.")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--browser", action="store_true", help="Open in default browser instead of pywebview.")
    parser.add_argument("--self-test", action="store_true", help="Verify bundled assets and imports then exit.")
    parser.add_argument("--self-test-out", default=None, help="Optional file path to record self-test status.")
    args = parser.parse_args(argv)

    if args.self_test:
        return _run_self_test(args.self_test_out)

    bind_host = "0.0.0.0" if args.lan else args.host
    port = _pick_free_port(bind_host, args.port)
    url = f"http://127.0.0.1:{port}"

    from app.server import create_app

    config = uvicorn.Config(
        create_app(),
        host=bind_host,
        port=port,
        log_config=None,
        access_log=False,
    )
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()

    if not _wait_for_health(port):
        server.should_exit = True
        return 1

    try:
        if args.browser:
            raise RuntimeError("browser mode forced")
        import webview

        webview.create_window(
            "iOS Location Spoofer",
            url,
            width=1280,
            height=820,
            min_size=(960, 640),
        )
        webview.start()
    except Exception:
        webbrowser.open(url)
        try:
            while thread.is_alive():
                time.sleep(0.5)
        except KeyboardInterrupt:
            pass
    finally:
        server.should_exit = True
        thread.join(timeout=4.0)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
