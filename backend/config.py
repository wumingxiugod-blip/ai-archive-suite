"""Configuration loader and defaults for AI Archive Suite."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Dict

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CONFIG_PATH = PROJECT_ROOT / "config.json"


def _default_desktop_paths() -> Dict[str, str]:
    """Return sensible default local storage paths for Windows (and cross-platform fallback)."""
    appdata = os.environ.get("APPDATA", "")
    userprofile = os.environ.get("USERPROFILE") or str(Path.home())

    if appdata:
        cursor_path = str(Path(appdata) / "Cursor" / "User")
    else:
        cursor_path = str(Path.home() / ".config" / "Cursor" / "User")

    antigravity_path = str(Path(userprofile) / ".gemini" / "antigravity")
    codex_path = str(Path(userprofile) / ".codex")

    return {
        "cursor": cursor_path,
        "antigravity": antigravity_path,
        "codex": codex_path,
    }


DEFAULT_CONFIG: Dict[str, Any] = {
    "host": "127.0.0.1",
    "port": 18765,
    "archive_dir": str(PROJECT_ROOT / "AI_Archive"),
    "convert_images_to_webp": True,
    "webp_quality": 88,
    "save_raw_json": True,
    "desktop_watch_enabled": True,
    "desktop_poll_interval_sec": 30,
    "desktop_paths": _default_desktop_paths(),
}


def load_config(config_path: Path | None = None) -> Dict[str, Any]:
    """Load config.json, merging with defaults and creating the file if missing."""
    path = Path(config_path) if config_path else DEFAULT_CONFIG_PATH
    cfg = json.loads(json.dumps(DEFAULT_CONFIG))

    if path.exists():
        try:
            user_cfg = json.loads(path.read_text(encoding="utf-8"))
            for key, val in user_cfg.items():
                if key == "desktop_paths" and isinstance(val, dict):
                    cfg["desktop_paths"].update(val)
                else:
                    cfg[key] = val
        except Exception:
            pass
    else:
        save_config(cfg, path)

    return cfg


def save_config(cfg: Dict[str, Any], config_path: Path | None = None) -> None:
    """Persist configuration to JSON."""
    path = Path(config_path) if config_path else DEFAULT_CONFIG_PATH
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(cfg, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
