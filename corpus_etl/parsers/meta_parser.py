"""Parser for Meta official JSON/ZIP exports (Instagram, Facebook, Messenger).
Automatically repairs Meta's Latin-1 encoded UTF-8 mojibake and extracts photos/videos/audio."""

from __future__ import annotations

import zipfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

from parsers.common import CorpusMessage, MediaStore, fix_meta_mojibake, is_self_name, ts_to_iso


def is_meta_message_json(data: Any) -> bool:
    return isinstance(data, dict) and isinstance(data.get("messages"), list) and "participants" in data


def parse_meta_json(
    raw_data: Dict[str, Any],
    source_path: str,
    self_names: Set[str],
    media_store: MediaStore,
    zf: Optional[zipfile.ZipFile] = None,
    zip_namelist: Optional[Set[str]] = None,
    base_dir: Optional[Path] = None,
) -> List[CorpusMessage]:
    data = fix_meta_mojibake(raw_data)
    path_lower = source_path.lower().replace("\\", "/")

    if "instagram" in path_lower or "your_instagram_activity" in path_lower:
        platform = "instagram"
    elif "facebook" in path_lower or "messenger" in path_lower or "inbox" in path_lower:
        platform = "messenger"
    else:
        platform = "messenger"

    room_name = str(data.get("title") or Path(source_path).parent.name or "Meta Chat").strip()
    thread_path = str(data.get("thread_path") or Path(source_path).parent.name)
    room_id = f"{platform}_{thread_path}"

    raw_msgs = list(data.get("messages") or [])
    # Meta stores messages newest-first; reverse to chronological order
    raw_msgs.reverse()

    out: List[CorpusMessage] = []
    for m in raw_msgs:
        if not isinstance(m, dict):
            continue
        sender = str(m.get("sender_name") or "Unknown").strip()
        role = "self" if is_self_name(sender, self_names) else "other"
        ts = ts_to_iso(m.get("timestamp_ms"))

        text_parts: List[str] = []
        if m.get("content"):
            text_parts.append(str(m["content"]).strip())
        if isinstance(m.get("share"), dict):
            share_link = m["share"].get("link") or m["share"].get("share_text") or ""
            if share_link:
                text_parts.append(f"[分享] {share_link}")
        if m.get("is_unsent"):
            text_parts.append("[已收回訊息]")

        media_items: List[Dict[str, Any]] = []
        for field_name in ("photos", "videos", "audio_files", "gifs"):
            for item in m.get(field_name) or []:
                if not isinstance(item, dict) or not item.get("uri"):
                    continue
                uri = str(item["uri"]).lstrip("/")
                stored = _load_meta_media(uri, media_store, zf, zip_namelist, base_dir)
                if stored:
                    media_items.append(stored)
                else:
                    text_parts.append(f"[媒體: {Path(uri).name}]")

        text = "\n".join(p for p in text_parts if p).strip()
        if not text and not media_items:
            continue

        out.append(
            CorpusMessage(
                platform=platform,
                channel_type="social",
                room_id=room_id,
                room_name=room_name,
                ts=ts,
                speaker_role=role,
                speaker_name=sender,
                text=text,
                media=media_items,
                source_file=source_path,
            )
        )
    return out


def _load_meta_media(
    uri: str,
    media_store: MediaStore,
    zf: Optional[zipfile.ZipFile],
    zip_namelist: Optional[Set[str]],
    base_dir: Optional[Path],
) -> Optional[Dict[str, Any]]:
    if zf and zip_namelist:
        if uri in zip_namelist:
            return media_store.store_bytes(zf.read(uri), filename=Path(uri).name)
        # Fallback match by suffix
        suffix_match = next((n for n in zip_namelist if n.endswith(uri)), None)
        if suffix_match:
            return media_store.store_bytes(zf.read(suffix_match), filename=Path(suffix_match).name)
    if base_dir:
        cand = base_dir / uri
        if cand.exists() and cand.is_file():
            return media_store.store_bytes(cand.read_bytes(), filename=cand.name)
    return None
