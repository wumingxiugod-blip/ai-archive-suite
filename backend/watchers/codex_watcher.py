"""OpenAI Codex Desktop / CLI watcher — reads ~/.codex/sessions/**/*.jsonl transcripts."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List

from backend.watchers.base import BaseWatcher


def _mtime_iso(path: Path) -> str:
    try:
        return datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc).astimezone().isoformat(timespec="seconds")
    except Exception:
        return ""


class CodexWatcher(BaseWatcher):
    platform = "codex"

    def scan(self) -> Dict[str, int]:
        stats = {"created": 0, "updated": 0, "unchanged": 0, "errors": 0}
        if not self.exists():
            return stats

        sessions_dir = self.root_path / "sessions"
        search_root = sessions_dir if sessions_dir.exists() else self.root_path

        for fp in sorted(search_root.rglob("*.jsonl")):
            if fp.name == "history.jsonl":
                continue
            try:
                self._scan_session_jsonl(fp, stats)
            except Exception:
                stats["errors"] += 1

        return stats

    def _scan_session_jsonl(self, fp: Path, stats: Dict[str, int]) -> None:
        messages: List[Dict[str, Any]] = []
        session_id = fp.stem
        created_at = ""
        title = ""

        for raw_line in fp.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = raw_line.strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except Exception:
                continue

            ts = str(ev.get("timestamp") or "")
            if ts and not created_at:
                created_at = ts

            ev_type = ev.get("type", "")
            payload = ev.get("payload") if isinstance(ev.get("payload"), dict) else ev

            if ev_type == "session_meta" and payload.get("id"):
                session_id = str(payload["id"])
                continue

            # Standard Codex rollout format: type == "response_item" with payload.type == "message"
            if ev_type == "response_item" and payload.get("type") == "message":
                role = str(payload.get("role") or "assistant").lower()
                text, attachments = self._extract_content_parts(payload.get("content"))
                if text or attachments:
                    if role == "user" and not title:
                        title = text.splitlines()[0][:60]
                    messages.append(
                        {
                            "role": role,
                            "content": text,
                            "created_at": ts,
                            "attachments": attachments,
                        }
                    )
            # Simpler message line format fallback
            elif ev.get("role") in ("user", "assistant", "system") and ev.get("content") is not None:
                role = str(ev["role"]).lower()
                text, attachments = self._extract_content_parts(ev.get("content"))
                if text or attachments:
                    if role == "user" and not title:
                        title = text.splitlines()[0][:60]
                    messages.append(
                        {
                            "role": role,
                            "content": text,
                            "created_at": ts,
                            "attachments": attachments,
                        }
                    )

        if not messages:
            return

        res = self.storage.upsert_conversation(
            platform="codex",
            external_id=session_id,
            title=title or f"Codex Session {session_id[:8]}",
            messages=messages,
            source_type="desktop",
            created_at=created_at or _mtime_iso(fp),
            updated_at=_mtime_iso(fp),
        )
        st = res.get("status", "unchanged")
        if st in stats:
            stats[st] += 1

    @staticmethod
    def _extract_content_parts(content: Any) -> tuple[str, List[Dict[str, Any]]]:
        if isinstance(content, str):
            return content.strip(), []
        texts: List[str] = []
        attachments: List[Dict[str, Any]] = []
        if isinstance(content, list):
            for part in content:
                if isinstance(part, str):
                    texts.append(part)
                elif isinstance(part, dict):
                    ptype = part.get("type", "")
                    if ptype in ("input_text", "output_text", "text") and part.get("text"):
                        texts.append(str(part["text"]))
                    elif ptype in ("input_image", "image_url"):
                        img_url = part.get("image_url")
                        if isinstance(img_url, dict):
                            img_url = img_url.get("url", "")
                        if isinstance(img_url, str) and img_url.startswith("data:"):
                            attachments.append({"data_url": img_url, "alt": "codex_image"})
        return "\n\n".join(t.strip() for t in texts if t.strip()), attachments
