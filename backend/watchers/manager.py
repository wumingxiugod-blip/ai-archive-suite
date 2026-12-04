"""Unified desktop watcher manager with optional watchdog real-time events + polling fallback."""

from __future__ import annotations

import logging
import os
import threading
from pathlib import Path
from typing import Any, Dict, List

from backend.storage import ArchiveStorage
from backend.watchers.antigravity_watcher import AntigravityWatcher
from backend.watchers.base import BaseWatcher
from backend.watchers.codex_watcher import CodexWatcher
from backend.watchers.copilot_watcher import CopilotDesktopWatcher
from backend.watchers.cursor_watcher import CursorWatcher

logger = logging.getLogger("ai_archive.watchers")


class DesktopWatcherManager:
    def __init__(self, config: Dict[str, Any], storage: ArchiveStorage) -> None:
        self.config = config
        self.storage = storage
        self.watchers: List[BaseWatcher] = []
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self.last_scan_summary: Dict[str, Any] = {}
        self._build_watchers()

    def _build_watchers(self) -> None:
        paths = self.config.get("desktop_paths") or {}
        if paths.get("cursor"):
            self.watchers.append(CursorWatcher(paths["cursor"], self.storage))
        if paths.get("antigravity"):
            self.watchers.append(AntigravityWatcher(paths["antigravity"], self.storage))
        if paths.get("codex"):
            self.watchers.append(CodexWatcher(paths["codex"], self.storage))

        # Auto-detect VS Code Copilot Chat path if not explicitly specified
        vscode_path = paths.get("vscode_copilot")
        if not vscode_path:
            appdata = os.environ.get("APPDATA", "")
            vscode_path = str(Path(appdata) / "Code" / "User") if appdata else str(Path.home() / ".config" / "Code" / "User")
        self.watchers.append(CopilotDesktopWatcher(vscode_path, self.storage))

    def scan_all(self) -> Dict[str, Any]:
        summary: Dict[str, Any] = {}
        for w in self.watchers:
            try:
                if w.exists():
                    summary[w.platform] = w.scan()
                else:
                    summary[w.platform] = {"status": "path_not_found", "path": str(w.root_path)}
            except Exception as exc:
                logger.warning("Watcher %s failed: %s", w.platform, exc)
                summary[w.platform] = {"status": "error", "error": str(exc)}
        self.last_scan_summary = summary
        return summary

    def start_background(self) -> None:
        if not self.config.get("desktop_watch_enabled", True):
            return
        if self._thread and self._thread.is_alive():
            return
        interval = max(10, int(self.config.get("desktop_poll_interval_sec", 30)))

        def _loop() -> None:
            while not self._stop_event.is_set():
                try:
                    self.scan_all()
                except Exception as exc:
                    logger.warning("Desktop poll error: %s", exc)
                self._stop_event.wait(interval)

        self._thread = threading.Thread(target=_loop, name="DesktopWatcherPoll", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
