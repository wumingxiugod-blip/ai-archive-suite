"""Parser for Discord Official Data Package ZIP and DiscordChatExporter JSON."""

from __future__ import annotations

import csv
import io
import json
import zipfile
from pathlib import Path
from typing import Any, Dict, List, Set

from parsers.common import CorpusMessage, is_self_name, ts_to_iso


def is_discord_exporter_json(data: Any) -> bool:
    return isinstance(data, dict) and "channel" in data and isinstance(data.get("messages"), list)


def parse_discord_exporter_json(data: Dict[str, Any], source_file: str, self_names: Set[str]) -> List[CorpusMessage]:
    ch = data.get("channel") or {}
    guild = data.get("guild") or {}
    ch_id = str(ch.get("id") or "unknown")
    ch_name = str(ch.get("name") or ch_id)
    guild_name = str(guild.get("name") or "")
    room_name = f"{guild_name} / #{ch_name}" if guild_name and guild_name != "Direct Messages" else ch_name

    out: List[CorpusMessage] = []
    for m in data.get("messages") or []:
        if not isinstance(m, dict):
            continue
        author = m.get("author") or {}
        name = str(author.get("nickname") or author.get("name") or "Unknown")
        role = "self" if (is_self_name(name, self_names) or is_self_name(str(author.get("name") or ""), self_names)) else "other"
        content = str(m.get("content") or "").strip()
        atts = m.get("attachments") or []
        if atts:
            att_notes = [f"[附件: {a.get('fileName') or a.get('url')}]" for a in atts if isinstance(a, dict)]
            content = (content + "\n" + "\n".join(att_notes)).strip()
        if not content:
            continue
        out.append(
            CorpusMessage(
                platform="discord",
                channel_type="social",
                room_id=f"discord_{ch_id}",
                room_name=room_name,
                ts=ts_to_iso(m.get("timestamp")),
                speaker_role=role,
                speaker_name=name,
                text=content,
                source_file=source_file,
            )
        )
    return out


def parse_discord_data_package_zip(zf: zipfile.ZipFile, source_file: str) -> List[CorpusMessage]:
    """
    Parse official Discord 'Request all of my Data' ZIP package.
    Note: Discord official package only contains messages sent by YOU (speaker_role='self').
    """
    names = zf.namelist()
    index_map: Dict[str, str] = {}
    idx_file = next((n for n in names if n.lower().endswith("messages/index.json")), None)
    if idx_file:
        try:
            index_map = json.loads(zf.read(idx_file).decode("utf-8", errors="ignore"))
        except Exception:
            index_map = {}

    out: List[CorpusMessage] = []
    for n in names:
        low = n.lower()
        if not (low.endswith("/messages.csv") or low.endswith("/messages.json")):
            continue
        ch_folder = Path(n).parent.name
        ch_id = ch_folder.lstrip("c")
        room_name = str(index_map.get(ch_id) or ch_folder)

        if low.endswith(".csv"):
            text = zf.read(n).decode("utf-8-sig", errors="ignore")
            reader = csv.DictReader(io.StringIO(text))
            rows = list(reader)
            rows.reverse()
            for row in rows:
                content = str(row.get("Contents") or "").strip()
                atts = str(row.get("Attachments") or "").strip()
                if atts:
                    content = (content + f"\n[附件: {atts}]").strip()
                if not content:
                    continue
                out.append(
                    CorpusMessage(
                        platform="discord",
                        channel_type="social",
                        room_id=f"discord_{ch_id}",
                        room_name=room_name,
                        ts=ts_to_iso(row.get("Timestamp")),
                        speaker_role="self",
                        speaker_name="Me",
                        text=content,
                        source_file=f"{source_file}::{n}",
                    )
                )
        else:
            try:
                rows = json.loads(zf.read(n).decode("utf-8", errors="ignore"))
            except Exception:
                continue
            if not isinstance(rows, list):
                continue
            rows.reverse()
            for row in rows:
                if not isinstance(row, dict):
                    continue
                content = str(row.get("Contents") or "").strip()
                atts = str(row.get("Attachments") or "").strip()
                if atts:
                    content = (content + f"\n[附件: {atts}]").strip()
                if not content:
                    continue
                out.append(
                    CorpusMessage(
                        platform="discord",
                        channel_type="social",
                        room_id=f"discord_{ch_id}",
                        room_name=room_name,
                        ts=ts_to_iso(row.get("Timestamp")),
                        speaker_role="self",
                        speaker_name="Me",
                        text=content,
                        source_file=f"{source_file}::{n}",
                    )
                )
    return out
