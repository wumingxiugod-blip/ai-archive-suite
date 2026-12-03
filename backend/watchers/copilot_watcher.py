"""VS Code GitHub Copilot Chat watcher — reads workspaceStorage/*/chatSessions/*.json."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List

from backend.watchers.base import BaseWatcher


def _ts_to_iso(ts: Any) -> str:
    if not ts:
        return ""
    try:
        val = float(ts)
        if val > 1e12:
            val /= 1000.0
        return datetime.fromtimestamp(val, tz=timezone.utc).astimezone().isoformat(timespec="seconds")
    except Exception:
        return str(ts)


class CopilotDesktopWatcher(BaseWatcher):
    platform = "copilot"

    def scan(self) -> Dict[str, int]:
        stats = {"created": 0, "updated": 0, "unchanged": 0, "errors": 0}
        if not self.exists():
            return stats

        ws_dir = self.root_path / "workspaceStorage"
        search_root = ws_dir if ws_dir.exists() else self.root_path

        for fp in sorted(search_root.rglob("chatSessions/*.json")):
            try:
                self._scan_session(fp, stats)
            except Exception:
                stats["errors"] += 1

        return stats

    def _scan_session(self, fp: Path, stats: Dict[str, int]) -> None:
        data = json.loads(fp.read_text(encoding="utf-8", errors="ignore"))
        requests = data.get("requests") or []
        if not requests:
            return

        session_id = data.get("sessionId") or fp.stem
        title = data.get("customTitle") or ""
        messages: List[Dict[str, Any]] = []

        for req in requests:
            user_msg = req.get("message") or {}
            user_text = user_msg.get("text") if isinstance(user_msg, dict) else str(user_msg)
            ts = _ts_to_iso(req.get("timestamp"))
            if user_text and str(user_text).strip():
                if not title:
                    title = str(user_text).strip().splitlines()[0][:60]
                messages.append({"role": "user", "content": str(user_text).strip(), "created_at": ts})

            resp_parts = req.get("response") or []
            resp_texts: List[str] = []
            if isinstance(resp_parts, list):
                for part in resp_parts:
                    if isinstance(part, dict) and isinstance(part.get("value"), str):
                        resp_texts.append(part["value"])
                    elif isinstance(part, str):
                        resp_texts.append(part)
            elif isinstance(resp_parts, str):
                resp_texts.append(resp_parts)

            full_resp = "".join(resp_texts).strip()
            if full_resp:
                messages.append({"role": "assistant", "content": full_resp, "created_at": ts})

        if not messages:
            return

        res = self.storage.upsert_conversation(
            platform="copilot",
            external_id=f"vscode_{session_id}",
            title=title or f"Copilot Chat {session_id[:8]}",
            messages=messages,
            source_type="desktop",
            created_at=_ts_to_iso(data.get("creationDate")),
            updated_at=_ts_to_iso(data.get("lastMessageDate") or data.get("creationDate")),
        )
        st = res.get("status", "unchanged")
        if st in stats:
            stats[st] += 1
