"""Cursor Desktop watcher — extracts chat & composer sessions from state.vscdb."""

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


class CursorWatcher(BaseWatcher):
    platform = "cursor"

    def scan(self) -> Dict[str, int]:
        stats = {"created": 0, "updated": 0, "unchanged": 0, "errors": 0}
        if not self.exists():
            return stats

        db_files: List[Path] = []
        global_db = self.root_path / "globalStorage" / "state.vscdb"
        if global_db.exists():
            db_files.append(global_db)

        ws_dir = self.root_path / "workspaceStorage"
        if ws_dir.exists():
            db_files.extend(ws_dir.glob("*/state.vscdb"))

        for db_path in db_files:
            try:
                self._scan_db(db_path, stats)
            except Exception:
                stats["errors"] += 1

        return stats

    def _scan_db(self, db_path: Path, stats: Dict[str, int]) -> None:
        kv = self.safe_read_sqlite_kv(db_path)
        if not kv:
            return

        # 1) Legacy / workspace chat tabs (workbench.panel.aichat.view.aichat.chatdata)
        for full_key, raw_val in kv.items():
            key = full_key.split("::", 1)[-1]
            if key == "workbench.panel.aichat.view.aichat.chatdata":
                self._parse_aichat_tabs(raw_val, db_path.parent.name, stats)
            elif key == "composer.composerData":
                self._parse_composer_data(raw_val, kv, stats)
            elif key.startswith("composerData:"):
                self._parse_single_composer(key.split(":", 1)[1], raw_val, kv, stats)

    def _parse_aichat_tabs(self, raw_val: str, ws_id: str, stats: Dict[str, int]) -> None:
        try:
            data = json.loads(raw_val)
        except Exception:
            return
        for tab in data.get("tabs") or []:
            tab_id = tab.get("tabId") or tab.get("id") or ""
            title = tab.get("chatTitle") or "Cursor Chat"
            bubbles = tab.get("bubbles") or []
            messages = self._extract_bubbles(bubbles)
            if not messages:
                continue
            res = self.storage.upsert_conversation(
                platform="cursor",
                external_id=f"chat_{ws_id}_{tab_id}",
                title=title,
                messages=messages,
                source_type="desktop",
                created_at=_ts_to_iso(tab.get("lastSendTime")),
                updated_at=_ts_to_iso(tab.get("lastSendTime")),
            )
            st = res.get("status", "unchanged")
            if st in stats:
                stats[st] += 1

    def _parse_composer_data(self, raw_val: str, kv: Dict[str, str], stats: Dict[str, int]) -> None:
        try:
            data = json.loads(raw_val)
        except Exception:
            return
        for comp in data.get("allComposers") or []:
            cid = comp.get("composerId") or ""
            if not cid:
                continue
            # Check if full composer data lives in cursorDiskKV
            disk_raw = kv.get(f"cursorDiskKV::composerData:{cid}")
            if disk_raw:
                self._parse_single_composer(cid, disk_raw, kv, stats)
            elif comp.get("conversation"):
                self._save_composer_obj(cid, comp, kv, stats)

    def _parse_single_composer(self, cid: str, raw_val: str, kv: Dict[str, str], stats: Dict[str, int]) -> None:
        try:
            comp = json.loads(raw_val)
        except Exception:
            return
        self._save_composer_obj(cid, comp, kv, stats)

    def _save_composer_obj(self, cid: str, comp: Dict[str, Any], kv: Dict[str, str], stats: Dict[str, int]) -> None:
        title = comp.get("name") or comp.get("title") or f"Cursor Composer {cid[:8]}"
        raw_msgs = comp.get("conversation") or []
        if not raw_msgs and comp.get("fullConversationHeadersOnly"):
            # Resolve bubbleId references in cursorDiskKV
            for hdr in comp["fullConversationHeadersOnly"]:
                bid = hdr.get("bubbleId")
                if not bid:
                    continue
                b_raw = kv.get(f"cursorDiskKV::bubbleId:{cid}:{bid}")
                if b_raw:
                    try:
                        raw_msgs.append(json.loads(b_raw))
                    except Exception:
                        pass

        messages = self._extract_bubbles(raw_msgs)
        if not messages:
            return
        res = self.storage.upsert_conversation(
            platform="cursor",
            external_id=f"composer_{cid}",
            title=title,
            messages=messages,
            source_type="desktop",
            created_at=_ts_to_iso(comp.get("createdAt")),
            updated_at=_ts_to_iso(comp.get("lastUpdatedAt") or comp.get("createdAt")),
        )
        st = res.get("status", "unchanged")
        if st in stats:
            stats[st] += 1

    @staticmethod
    def _extract_bubbles(bubbles: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        messages: List[Dict[str, Any]] = []
        for b in bubbles:
            b_type = b.get("type")
            if b_type in (1, "user", "human"):
                role = "user"
            else:
                role = "assistant"
            text = b.get("text") or b.get("rawText") or ""
            # Include attached code blocks if stored separately
            code_blocks = b.get("codeBlocks") or []
            if code_blocks and isinstance(code_blocks, list):
                extra = []
                for cb in code_blocks:
                    if isinstance(cb, dict) and cb.get("content"):
                        lang = cb.get("languageId") or ""
                        extra.append(f"```{lang}\n{cb['content']}\n```")
                if extra and extra[0] not in text:
                    text = (text + "\n\n" + "\n\n".join(extra)).strip()

            attachments = []
            for img in b.get("images") or []:
                if isinstance(img, dict) and img.get("path"):
                    attachments.append({"local_path": img["path"], "alt": "cursor_image"})

            if text.strip() or attachments:
                messages.append(
                    {
                        "role": role,
                        "content": text.strip(),
                        "created_at": _ts_to_iso(b.get("timestamp")),
                        "attachments": attachments,
                    }
                )
        return messages
