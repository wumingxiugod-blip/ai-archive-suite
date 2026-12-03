"""Google Antigravity Desktop watcher — scans local brain/conversations artifacts and JSON/MD logs."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List

from backend.watchers.base import BaseWatcher


IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif"}


def _mtime_iso(path: Path) -> str:
    try:
        return datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc).astimezone().isoformat(timespec="seconds")
    except Exception:
        return ""


class AntigravityWatcher(BaseWatcher):
    platform = "antigravity"

    def scan(self) -> Dict[str, int]:
        stats = {"created": 0, "updated": 0, "unchanged": 0, "errors": 0}
        if not self.exists():
            return stats

        # 1) Scan brain/<conversation_id>/ folders (markdown artifacts, plans, walkthroughs, screenshots)
        brain_dir = self.root_path / "brain"
        if brain_dir.exists() and brain_dir.is_dir():
            for conv_dir in sorted(brain_dir.iterdir()):
                if not conv_dir.is_dir():
                    continue
                try:
                    self._scan_brain_dir(conv_dir, stats)
                except Exception:
                    stats["errors"] += 1

        # 2) Scan any structured JSON/JSONL conversation transcripts under conversations/ or sessions/
        for sub in ("conversations", "sessions", "chats"):
            sub_dir = self.root_path / sub
            if not sub_dir.exists():
                continue
            for fp in sub_dir.rglob("*.json*"):
                if fp.suffix.lower() not in (".json", ".jsonl"):
                    continue
                try:
                    self._scan_transcript_file(fp, stats)
                except Exception:
                    stats["errors"] += 1

        return stats

    def _scan_brain_dir(self, conv_dir: Path, stats: Dict[str, int]) -> None:
        md_files = sorted(conv_dir.glob("*.md"))
        img_files = sorted(p for p in conv_dir.rglob("*") if p.is_file() and p.suffix.lower() in IMAGE_EXTS)
        if not md_files and not img_files:
            return

        messages: List[Dict[str, Any]] = []
        title = f"Antigravity Session {conv_dir.name[:8]}"

        for md in md_files:
            content = md.read_text(encoding="utf-8", errors="ignore").strip()
            if not content:
                continue
            if md.stem.lower() in ("task", "implementation_plan", "walkthrough") and title.startswith("Antigravity Session"):
                first_h1 = next((ln[2:].strip() for ln in content.splitlines() if ln.startswith("# ")), "")
                if first_h1:
                    title = first_h1
            messages.append(
                {
                    "role": "assistant",
                    "content": f"### Artifact: `{md.name}`\n\n{content}",
                    "created_at": _mtime_iso(md),
                    "attachments": [],
                }
            )

        if img_files:
            att_list = [{"local_path": str(img), "alt": img.name} for img in img_files]
            if messages:
                messages[-1]["attachments"].extend(att_list)
            else:
                messages.append(
                    {
                        "role": "assistant",
                        "content": "Captured Antigravity visual artifacts.",
                        "created_at": _mtime_iso(img_files[-1]),
                        "attachments": att_list,
                    }
                )

        res = self.storage.upsert_conversation(
            platform="antigravity",
            external_id=f"brain_{conv_dir.name}",
            title=title,
            messages=messages,
            source_type="desktop",
            updated_at=_mtime_iso(conv_dir),
        )
        st = res.get("status", "unchanged")
        if st in stats:
            stats[st] += 1

    def _scan_transcript_file(self, fp: Path, stats: Dict[str, int]) -> None:
        messages: List[Dict[str, Any]] = []
        title = fp.stem

        if fp.suffix.lower() == ".jsonl":
            for line in fp.read_text(encoding="utf-8", errors="ignore").splitlines():
                line = line.strip()
                if not line:
                    continue
                obj = json.loads(line)
                role = obj.get("role") or obj.get("author") or "assistant"
                content = obj.get("content") or obj.get("text") or ""
                if isinstance(content, list):
                    content = "\n".join(str(p.get("text", "")) if isinstance(p, dict) else str(p) for p in content)
                if str(content).strip():
                    messages.append({"role": role, "content": str(content).strip(), "created_at": str(obj.get("timestamp") or "")})
        else:
            data = json.loads(fp.read_text(encoding="utf-8", errors="ignore"))
            if isinstance(data, dict):
                title = data.get("title") or title
                raw_msgs = data.get("messages") or data.get("turns") or []
            elif isinstance(data, list):
                raw_msgs = data
            else:
                raw_msgs = []
            for m in raw_msgs:
                if not isinstance(m, dict):
                    continue
                role = m.get("role") or m.get("author") or "assistant"
                content = m.get("content") or m.get("text") or ""
                if isinstance(content, list):
                    content = "\n".join(str(p.get("text", "")) if isinstance(p, dict) else str(p) for p in content)
                if str(content).strip():
                    messages.append({"role": role, "content": str(content).strip(), "created_at": str(m.get("timestamp") or "")})

        if not messages:
            return
        res = self.storage.upsert_conversation(
            platform="antigravity",
            external_id=f"file_{fp.stem}",
            title=title,
            messages=messages,
            source_type="desktop",
            updated_at=_mtime_iso(fp),
        )
        st = res.get("status", "unchanged")
        if st in stats:
            stats[st] += 1
