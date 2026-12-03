"""Unified entry point for AI Archive Suite daemon (supports System Tray or headless mode)."""

from __future__ import annotations

import argparse
import logging
import os
import threading
import webbrowser
from pathlib import Path

import uvicorn

from backend.config import DEFAULT_CONFIG_PATH, load_config
from backend.server import create_app

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("ai_archive.run")


def _run_with_tray(host: str, port: int, archive_dir: str, app) -> None:
    try:
        import pystray
        from PIL import Image, ImageDraw
    except Exception:
        logger.info("pystray not installed — running in standard console/background mode.")
        uvicorn.run(app, host=host, port=port, log_level="warning")
        return

    server = uvicorn.Server(uvicorn.Config(app, host=host, port=port, log_level="warning"))
    server_thread = threading.Thread(target=server.run, daemon=True)
    server_thread.start()

    # Draw a crisp 64x64 tray icon
    img = Image.new("RGBA", (64, 64), (24, 24, 32, 255))
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle((6, 6, 58, 58), radius=14, fill=(37, 99, 235, 255))
    draw.text((19, 18), "AI", fill=(255, 255, 255, 255))

    url = f"http://{host}:{port}"

    def on_open_ui(icon, item):
        webbrowser.open(url)

    def on_open_folder(icon, item):
        Path(archive_dir).mkdir(parents=True, exist_ok=True)
        if os.name == "nt":
            os.startfile(archive_dir)

    def on_scan_now(icon, item):
        try:
            app.state.watcher_mgr.scan_all()
        except Exception:
            pass

    def on_quit(icon, item):
        server.should_exit = True
        icon.stop()

    menu = pystray.Menu(
        pystray.MenuItem("開啟本機搜尋介面 (Dashboard)", on_open_ui, default=True),
        pystray.MenuItem("開啟存檔資料夾 (AI_Archive)", on_open_folder),
        pystray.MenuItem("立即掃描桌面端 AI", on_scan_now),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("結束背景程式", on_quit),
    )

    icon = pystray.Icon("AIArchiveSuite", img, f"AI Archive Suite ({url})", menu)
    icon.run()


def main() -> None:
    parser = argparse.ArgumentParser(description="AI Archive Suite local background daemon")
    parser.add_argument("--host", default=None, help="Bind host (default from config.json)")
    parser.add_argument("--port", type=int, default=None, help="Bind port (default 18765)")
    parser.add_argument("--config", default=str(DEFAULT_CONFIG_PATH), help="Path to config.json")
    parser.add_argument("--no-tray", action="store_true", help="Run without system tray icon")
    args = parser.parse_args()

    cfg_path = Path(args.config)
    cfg = load_config(cfg_path)
    host = args.host or cfg.get("host", "127.0.0.1")
    port = args.port or int(cfg.get("port", 18765))

    app = create_app(config_path=cfg_path, start_watchers=True)
    logger.info("AI Archive Suite running at http://%s:%d (Archive: %s)", host, port, cfg["archive_dir"])

    if args.no_tray:
        uvicorn.run(app, host=host, port=port, log_level="warning")
    else:
        _run_with_tray(host, port, cfg["archive_dir"], app)


if __name__ == "__main__":
    main()
