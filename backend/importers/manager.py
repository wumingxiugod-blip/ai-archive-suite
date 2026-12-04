"""Auto-detecting official export importer for AI & Social platforms:
ChatGPT, Claude, DeepSeek, Google Takeout (Gemini), Meta (Instagram/Facebook/Messenger),
Discord (Official Data Package ZIP & DiscordChatExporter JSON), and LINE (.txt).
"""

from __future__ import annotations

import csv
import io
import json
import mimetypes
import re
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

from backend.storage import ArchiveStorage, sanitize_account_id

# LINE Taiwan Traditional Chinese & English date/message regexes
LINE_DATE_RE = re.compile(
    r"^(?:(?P<y>\d{4})[./-](?P<m>\d{1,2})[./-](?P<d>\d{1,2})\s*(?:[\(（][^\)）]+[\)）]|Sun|Mon|Tue|Wed|Thu|Fri|Sat)?|"
    r"(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat),\s*(?P<m2>\d{1,2})/(?P<d2>\d{1,2})/(?P<y2>\d{4}))\s*$"
)
LINE_MSG_RE = re.compile(
    r"^(?P<ampm_zh>上午|下午)?\s*(?P<hh>\d{1,2}):(?P<mm>\d{2})(?:\s*(?P<ampm_en>AM|PM|am|pm))?\t(?P<sender>[^\t]+)\t(?P<body>.*)$"
)


def _ts_iso(val: Any) -> str:
    if val is None or val == "":
        return ""
    if isinstance(val, (int, float)):
        v = float(val)
        if v <= 0:
            return ""
        if v > 1e12:
            v /= 1000.0
        return datetime.fromtimestamp(v, tz=timezone.utc).astimezone().isoformat(timespec="seconds")
    s = str(val).strip()
    if s.isdigit():
        return _ts_iso(int(s))
    return s


def fix_meta_mojibake(value: Any) -> Any:
    """Repair Meta's Latin-1 encoded UTF-8 strings back into proper UTF-8 Traditional Chinese / Emoji."""
    if isinstance(value, str):
        try:
            return value.encode("latin-1").decode("utf-8")
        except (UnicodeEncodeError, UnicodeDecodeError):
            return value
    if isinstance(value, list):
        return [fix_meta_mojibake(v) for v in value]
    if isinstance(value, dict):
        return {k: fix_meta_mojibake(v) for k, v in value.items()}
    return value


def _parse_self_names(raw: str) -> Set[str]:
    if not raw:
        return set()
    parts = re.split(r"[,，;\n]+", raw)
    return {p.strip().lower() for p in parts if p.strip()}


def _is_self(name: str, self_names: Set[str]) -> bool:
    return bool(name and name.strip().lower() in self_names)


def _is_line_txt(head: str, filename: str) -> bool:
    if "[line]" in filename.lower():
        return True
    return any(m in head for m in ("的聊天紀錄", "Chat history with", "儲存日期：", "Saved on:"))


def _is_meta_json(data: Any) -> bool:
    return isinstance(data, dict) and isinstance(data.get("messages"), list) and "participants" in data


def _is_discord_exporter_json(data: Any) -> bool:
    return isinstance(data, dict) and "channel" in data and isinstance(data.get("messages"), list)


def import_archive_bytes(
    storage: ArchiveStorage,
    filename: str,
    raw_bytes: bytes,
    platform_hint: str = "auto",
    account_id: str = "default",
    self_names_raw: str = "",
) -> Dict[str, Any]:
    """Import an uploaded JSON, ZIP, or LINE TXT official export into ArchiveStorage."""
    name_lower = (filename or "").lower()
    acct = sanitize_account_id(account_id)
    self_names = _parse_self_names(self_names_raw)
    summary: Dict[str, Any] = {
        "platform": platform_hint,
        "account_id": acct,
        "platforms_detected": [],
        "created": 0,
        "updated": 0,
        "unchanged": 0,
        "skipped": 0,
    }
    detected_set: Set[str] = set()

    if name_lower.endswith(".zip") or zipfile.is_zipfile(io.BytesIO(raw_bytes)):
        with zipfile.ZipFile(io.BytesIO(raw_bytes)) as zf:
            names = zf.namelist()
            name_set = set(names)
            zip_files = {Path(n).name: n for n in names if not n.endswith("/")}

            # 1) Discord Official Data Package ZIP
            is_discord_pkg = (
                platform_hint == "discord"
                or any(n.lower().endswith("messages/index.json") or "/messages.csv" in n.lower() for n in names)
            )
            if is_discord_pkg:
                before = summary["created"] + summary["updated"] + summary["unchanged"]
                _import_discord_package_zip(storage, zf, acct, summary)
                if (summary["created"] + summary["updated"] + summary["unchanged"]) > before:
                    detected_set.add("discord")

            # 2) Inspect JSON files inside ZIP (AI, Meta IG/FB/Messenger, DiscordChatExporter)
            json_names = [n for n in names if n.lower().endswith(".json") and not Path(n).name.startswith(".")]
            for jname in json_names:
                low = jname.lower()
                if low.endswith("messages/index.json") or low.endswith("/messages.json"):
                    continue
                try:
                    data = json.loads(zf.read(jname).decode("utf-8", errors="ignore"))
                except Exception:
                    continue

                if _is_meta_json(data):
                    plat = _import_meta_json(storage, data, jname, acct, self_names, summary, zf=zf, zip_namelist=name_set)
                    if plat:
                        detected_set.add(plat)
                elif _is_discord_exporter_json(data):
                    _import_discord_exporter_json(storage, data, acct, self_names, summary)
                    detected_set.add("discord")
                else:
                    det = _detect_ai_format(data)
                    if det != "unknown" or (platform_hint in ("chatgpt", "claude", "deepseek", "gemini")):
                        used = _dispatch_ai_json(storage, data, platform_hint, acct, summary, zf=zf, zip_files=zip_files)
                        if used:
                            detected_set.add(used)

            # 3) Inspect LINE .txt files inside ZIP
            for tname in names:
                if not tname.lower().endswith(".txt") or Path(tname).name.startswith("."):
                    continue
                text = zf.read(tname).decode("utf-8-sig", errors="ignore")
                if platform_hint == "line" or _is_line_txt(text[:500], Path(tname).name):
                    _import_line_text(storage, text, Path(tname).name, acct, self_names, summary)
                    detected_set.add("line")

        if not detected_set and (summary["created"] + summary["updated"] + summary["unchanged"]) == 0:
            raise ValueError("ZIP 內未偵測到支援的官方匯出格式（支援 ChatGPT、Claude、DeepSeek、Gemini、Meta IG/FB/Messenger、Discord、LINE）。")

    elif name_lower.endswith(".txt"):
        text = raw_bytes.decode("utf-8-sig", errors="ignore")
        if platform_hint == "line" or _is_line_txt(text[:500], filename):
            _import_line_text(storage, text, filename, acct, self_names, summary)
            detected_set.add("line")
        else:
            raise ValueError("無法辨識的 TXT 格式。目前 TXT 僅支援 LINE 官方匯出聊天紀錄。")

    else:
        try:
            data = json.loads(raw_bytes.decode("utf-8", errors="ignore"))
        except Exception as exc:
            raise ValueError(f"JSON 解析失敗：{exc}") from exc

        if platform_hint in ("meta", "instagram", "facebook", "messenger") or _is_meta_json(data):
            plat = _import_meta_json(storage, data, filename, acct, self_names, summary, platform_override=platform_hint)
            if plat:
                detected_set.add(plat)
        elif platform_hint == "discord" or _is_discord_exporter_json(data):
            _import_discord_exporter_json(storage, data, acct, self_names, summary)
            detected_set.add("discord")
        else:
            used = _dispatch_ai_json(storage, data, platform_hint, acct, summary)
            if not used:
                raise ValueError("無法辨識的 JSON 格式。支援 ChatGPT、Claude、DeepSeek、Gemini Takeout、Meta (IG/FB/Messenger)、DiscordChatExporter。")
            detected_set.add(used)

    summary["platforms_detected"] = sorted(detected_set)
    if detected_set:
        summary["platform"] = ", ".join(sorted(detected_set))
    return summary


def _detect_ai_format(data: Any) -> str:
    if isinstance(data, list) and data and isinstance(data[0], dict):
        first = data[0]
        if "mapping" in first and ("current_node" in first or "title" in first):
            if "gizmo_id" in first or "conversation_id" in first or "create_time" in first:
                return "chatgpt"
            return "deepseek"
        if "chat_messages" in first and "uuid" in first:
            return "claude"
        if "header" in first and "Gemini" in str(first.get("header", "")):
            return "gemini"
        if "products" in first and any("Gemini" in str(p) for p in (first.get("products") or [])):
            return "gemini"
    return "unknown"


def _dispatch_ai_json(
    storage: ArchiveStorage,
    data: Any,
    platform_hint: str,
    account_id: str,
    summary: Dict[str, Any],
    zf: Optional[zipfile.ZipFile] = None,
    zip_files: Optional[Dict[str, str]] = None,
) -> Optional[str]:
    detected = platform_hint if platform_hint in ("chatgpt", "claude", "deepseek", "gemini") else _detect_ai_format(data)
    if detected == "chatgpt":
        _import_chatgpt(storage, data, account_id, summary, zf=zf, zip_files=zip_files or {})
        return "chatgpt"
    if detected == "claude":
        _import_claude(storage, data, account_id, summary)
        return "claude"
    if detected == "deepseek":
        _import_deepseek(storage, data, account_id, summary)
        return "deepseek"
    if detected == "gemini":
        _import_gemini_takeout(storage, data, account_id, summary)
        return "gemini"
    return None


def _import_meta_json(
    storage: ArchiveStorage,
    raw_data: Dict[str, Any],
    source_path: str,
    account_id: str,
    self_names: Set[str],
    summary: Dict[str, Any],
    zf: Optional[zipfile.ZipFile] = None,
    zip_namelist: Optional[Set[str]] = None,
    platform_override: str = "auto",
) -> Optional[str]:
    if not isinstance(raw_data, dict) or not isinstance(raw_data.get("messages"), list):
        return None
    data = fix_meta_mojibake(raw_data)
    path_lower = source_path.lower().replace("\\", "/")

    if platform_override in ("instagram", "facebook", "messenger"):
        platform = platform_override
    elif "instagram" in path_lower or "your_instagram_activity" in path_lower:
        platform = "instagram"
    elif "facebook" in path_lower and "messenger" not in path_lower and "inbox" not in path_lower:
        platform = "facebook"
    else:
        platform = "messenger"

    room_name = str(data.get("title") or Path(source_path).parent.name or f"{platform.title()} Chat").strip()
    thread_path = str(data.get("thread_path") or Path(source_path).parent.name or room_name)
    raw_msgs = list(data.get("messages") or [])
    raw_msgs.reverse()

    messages: List[Dict[str, Any]] = []
    first_ts = ""
    last_ts = ""

    for m in raw_msgs:
        if not isinstance(m, dict):
            continue
        sender = str(m.get("sender_name") or "Unknown").strip()
        role = "user" if _is_self(sender, self_names) else "assistant"
        ts = _ts_iso(m.get("timestamp_ms"))
        if ts and not first_ts:
            first_ts = ts
        if ts:
            last_ts = ts

        parts: List[str] = []
        if m.get("content"):
            parts.append(str(m["content"]).strip())
        if isinstance(m.get("share"), dict):
            slink = m["share"].get("link") or m["share"].get("share_text") or ""
            if slink:
                parts.append(f"[分享] {slink}")
        if m.get("is_unsent"):
            parts.append("[已收回訊息]")

        attachments: List[Dict[str, Any]] = []
        for field in ("photos", "videos", "audio_files", "gifs"):
            for item in m.get(field) or []:
                if not isinstance(item, dict) or not item.get("uri"):
                    continue
                uri = str(item["uri"]).lstrip("/")
                loaded = _read_zip_media(uri, zf, zip_namelist)
                if loaded:
                    attachments.append(loaded)
                else:
                    parts.append(f"[媒體: {Path(uri).name}]")

        text = "\n".join(p for p in parts if p).strip()
        if text or attachments:
            messages.append(
                {
                    "role": role,
                    "speaker": sender,
                    "content": text,
                    "created_at": ts,
                    "attachments": attachments,
                }
            )

    if not messages:
        summary["skipped"] += 1
        return platform

    res = storage.upsert_conversation(
        platform=platform,
        account_id=account_id,
        external_id=thread_path,
        title=room_name,
        messages=messages,
        source_type="import",
        created_at=first_ts,
        updated_at=last_ts or first_ts,
    )
    st = res.get("status", "skipped")
    summary[st] = summary.get(st, 0) + 1
    return platform


def _read_zip_media(
    uri: str,
    zf: Optional[zipfile.ZipFile],
    zip_namelist: Optional[Set[str]],
) -> Optional[Dict[str, Any]]:
    if not zf or not zip_namelist:
        return None
    target = uri if uri in zip_namelist else next((n for n in zip_namelist if n.endswith(uri)), None)
    if not target:
        return None
    raw = zf.read(target)
    fname = Path(target).name
    mime = mimetypes.guess_type(fname)[0] or "application/octet-stream"
    return {"raw_bytes": raw, "mime": mime, "filename": fname, "alt": fname}


def _import_discord_package_zip(
    storage: ArchiveStorage,
    zf: zipfile.ZipFile,
    account_id: str,
    summary: Dict[str, Any],
) -> None:
    names = zf.namelist()
    index_map: Dict[str, str] = {}
    idx_file = next((n for n in names if n.lower().endswith("messages/index.json")), None)
    if idx_file:
        try:
            index_map = json.loads(zf.read(idx_file).decode("utf-8", errors="ignore"))
        except Exception:
            index_map = {}

    for n in names:
        low = n.lower()
        if not (low.endswith("/messages.csv") or low.endswith("/messages.json")):
            continue
        ch_folder = Path(n).parent.name
        ch_id = ch_folder.lstrip("c")
        room_name = str(index_map.get(ch_id) or ch_folder)

        rows: List[Dict[str, Any]] = []
        if low.endswith(".csv"):
            text = zf.read(n).decode("utf-8-sig", errors="ignore")
            rows = list(csv.DictReader(io.StringIO(text)))
        else:
            try:
                parsed = json.loads(zf.read(n).decode("utf-8", errors="ignore"))
                if isinstance(parsed, list):
                    rows = [r for r in parsed if isinstance(r, dict)]
            except Exception:
                continue
        rows.reverse()

        messages: List[Dict[str, Any]] = []
        first_ts = ""
        last_ts = ""
        for row in rows:
            content = str(row.get("Contents") or "").strip()
            atts = str(row.get("Attachments") or "").strip()
            if atts:
                content = (content + f"\n[附件: {atts}]").strip()
            if not content:
                continue
            ts = _ts_iso(row.get("Timestamp"))
            if ts and not first_ts:
                first_ts = ts
            if ts:
                last_ts = ts
            messages.append({"role": "user", "speaker": "Me", "content": content, "created_at": ts})

        if not messages:
            summary["skipped"] += 1
            continue

        res = storage.upsert_conversation(
            platform="discord",
            account_id=account_id,
            external_id=f"ch_{ch_id}",
            title=room_name,
            messages=messages,
            source_type="import",
            created_at=first_ts,
            updated_at=last_ts or first_ts,
        )
        st = res.get("status", "skipped")
        summary[st] = summary.get(st, 0) + 1


def _import_discord_exporter_json(
    storage: ArchiveStorage,
    data: Dict[str, Any],
    account_id: str,
    self_names: Set[str],
    summary: Dict[str, Any],
) -> None:
    if not _is_discord_exporter_json(data):
        raise ValueError("不是有效的 DiscordChatExporter JSON 檔案。")
    ch = data.get("channel") or {}
    guild = data.get("guild") or {}
    ch_id = str(ch.get("id") or "unknown")
    ch_name = str(ch.get("name") or ch_id)
    guild_name = str(guild.get("name") or "")
    title = f"{guild_name} / #{ch_name}" if guild_name and guild_name != "Direct Messages" else ch_name

    messages: List[Dict[str, Any]] = []
    first_ts = ""
    last_ts = ""
    for m in data.get("messages") or []:
        if not isinstance(m, dict):
            continue
        author = m.get("author") or {}
        name = str(author.get("nickname") or author.get("name") or "Unknown")
        role = "user" if (_is_self(name, self_names) or _is_self(str(author.get("name") or ""), self_names)) else "assistant"
        content = str(m.get("content") or "").strip()
        atts = m.get("attachments") or []
        if atts:
            notes = [f"[附件: {a.get('fileName') or a.get('url')}]" for a in atts if isinstance(a, dict)]
            content = (content + "\n" + "\n".join(notes)).strip()
        if not content:
            continue
        ts = _ts_iso(m.get("timestamp"))
        if ts and not first_ts:
            first_ts = ts
        if ts:
            last_ts = ts
        messages.append({"role": role, "speaker": name, "content": content, "created_at": ts})

    if not messages:
        summary["skipped"] += 1
        return

    res = storage.upsert_conversation(
        platform="discord",
        account_id=account_id,
        external_id=f"ch_{ch_id}",
        title=title,
        messages=messages,
        source_type="import",
        created_at=first_ts,
        updated_at=last_ts or first_ts,
    )
    st = res.get("status", "skipped")
    summary[st] = summary.get(st, 0) + 1


def _line_to_24h(hh: int, ampm_zh: Optional[str], ampm_en: Optional[str]) -> int:
    if ampm_zh == "下午" or (ampm_en and ampm_en.upper() == "PM"):
        return hh if hh == 12 else hh + 12
    if ampm_zh == "上午" or (ampm_en and ampm_en.upper() == "AM"):
        return 0 if hh == 12 else hh
    return hh


def _import_line_text(
    storage: ArchiveStorage,
    text: str,
    filename: str,
    account_id: str,
    self_names: Set[str],
    summary: Dict[str, Any],
) -> None:
    lines = text.splitlines()
    if not lines:
        summary["skipped"] += 1
        return

    stem = Path(filename).stem
    room_name = stem
    m_zh = re.search(r"\[LINE\]\s*與(.+?)的聊天", lines[0] + " " + stem)
    if m_zh:
        room_name = m_zh.group(1).strip()
    else:
        m_en = re.search(r"Chat history with (.+)", lines[0])
        if m_en:
            room_name = m_en.group(1).strip()

    current_date = ""
    messages: List[Dict[str, Any]] = []
    first_ts = ""
    last_ts = ""

    for raw_line in lines:
        line = raw_line.rstrip("\r\n")
        dm = LINE_DATE_RE.match(line.strip())
        if dm:
            y = int(dm.group("y") or dm.group("y2"))
            mo = int(dm.group("m") or dm.group("m2"))
            d = int(dm.group("d") or dm.group("d2"))
            current_date = f"{y:04d}-{mo:02d}-{d:02d}"
            continue

        mm = LINE_MSG_RE.match(line)
        if mm:
            hh = _line_to_24h(int(mm.group("hh")), mm.group("ampm_zh"), mm.group("ampm_en"))
            mi = int(mm.group("mm"))
            ts = f"{current_date}T{hh:02d}:{mi:02d}:00+08:00" if current_date else ""
            if ts and not first_ts:
                first_ts = ts
            if ts:
                last_ts = ts
            sender = mm.group("sender").strip()
            body = mm.group("body")
            if body.startswith('"') and body.endswith('"') and len(body) >= 2:
                body = body[1:-1]
            elif body.startswith('"'):
                body = body[1:]
            role = "user" if _is_self(sender, self_names) else "assistant"
            messages.append({"role": role, "speaker": sender, "content": body.strip(), "created_at": ts})
        elif messages and line.strip() and not line.startswith("儲存日期") and not line.startswith("Saved on"):
            cont = line[:-1] if line.endswith('"') else line
            messages[-1]["content"] = (messages[-1]["content"] + "\n" + cont).strip()

    if not messages:
        summary["skipped"] += 1
        return

    res = storage.upsert_conversation(
        platform="line",
        account_id=account_id,
        external_id=f"line_{room_name}",
        title=room_name,
        messages=messages,
        source_type="import",
        created_at=first_ts,
        updated_at=last_ts or first_ts,
    )
    st = res.get("status", "skipped")
    summary[st] = summary.get(st, 0) + 1


def _import_chatgpt(
    storage: ArchiveStorage,
    items: List[Dict[str, Any]],
    account_id: str,
    summary: Dict[str, Any],
    zf: Optional[zipfile.ZipFile],
    zip_files: Dict[str, str],
) -> None:
    for conv in items:
        if not isinstance(conv, dict):
            continue
        mapping = conv.get("mapping") or {}
        conv_id = conv.get("id") or conv.get("conversation_id") or ""
        title = conv.get("title") or "ChatGPT Conversation"
        created_at = _ts_iso(conv.get("create_time"))
        updated_at = _ts_iso(conv.get("update_time") or conv.get("create_time"))

        chain: List[Dict[str, Any]] = []
        node_id = conv.get("current_node")
        seen = set()
        while node_id and node_id in mapping and node_id not in seen:
            seen.add(node_id)
            node = mapping[node_id]
            chain.append(node)
            node_id = node.get("parent")
        chain.reverse()
        if not chain:
            chain = list(mapping.values())

        messages: List[Dict[str, Any]] = []
        for node in chain:
            msg = node.get("message")
            if not isinstance(msg, dict):
                continue
            role = ((msg.get("author") or {}).get("role") or "assistant").lower()
            if role == "system":
                continue
            content_obj = msg.get("content") or {}
            parts = content_obj.get("parts") or []
            text_chunks: List[str] = []
            attachments: List[Dict[str, Any]] = []

            for part in parts:
                if isinstance(part, str) and part.strip():
                    text_chunks.append(part)
                elif isinstance(part, dict):
                    if part.get("text"):
                        text_chunks.append(str(part["text"]))
                    asset_ptr = part.get("asset_pointer") or ""
                    if asset_ptr and zf:
                        file_id = asset_ptr.split("://")[-1]
                        matched_name = next((zpath for fname, zpath in zip_files.items() if file_id in fname), None)
                        if matched_name:
                            raw_img = zf.read(matched_name)
                            mime = mimetypes.guess_type(matched_name)[0] or "image/png"
                            attachments.append({"raw_bytes": raw_img, "mime": mime, "filename": Path(matched_name).name})

            text = "\n\n".join(text_chunks).strip()
            if text or attachments:
                messages.append(
                    {
                        "role": "user" if role == "user" else "assistant",
                        "content": text,
                        "created_at": _ts_iso(msg.get("create_time")),
                        "attachments": attachments,
                    }
                )

        if not messages:
            summary["skipped"] += 1
            continue

        res = storage.upsert_conversation(
            platform="chatgpt",
            account_id=account_id,
            external_id=str(conv_id),
            title=title,
            messages=messages,
            url=f"https://chatgpt.com/c/{conv_id}" if conv_id else "",
            source_type="import",
            created_at=created_at,
            updated_at=updated_at,
        )
        st = res.get("status", "skipped")
        summary[st] = summary.get(st, 0) + 1


def _import_claude(storage: ArchiveStorage, items: List[Dict[str, Any]], account_id: str, summary: Dict[str, Any]) -> None:
    for conv in items:
        if not isinstance(conv, dict):
            continue
        cid = conv.get("uuid") or ""
        title = conv.get("name") or "Claude Conversation"
        messages: List[Dict[str, Any]] = []
        for m in conv.get("chat_messages") or []:
            sender = (m.get("sender") or "assistant").lower()
            role = "user" if sender in ("human", "user") else "assistant"
            text = m.get("text") or ""
            if not text and isinstance(m.get("content"), list):
                text = "\n\n".join(str(c.get("text", "")) for c in m["content"] if isinstance(c, dict) and c.get("text"))
            if text.strip():
                messages.append({"role": role, "content": text.strip(), "created_at": str(m.get("created_at") or "")})

        if not messages:
            summary["skipped"] += 1
            continue

        res = storage.upsert_conversation(
            platform="claude",
            account_id=account_id,
            external_id=str(cid),
            title=title,
            messages=messages,
            url=f"https://claude.ai/chat/{cid}" if cid else "",
            source_type="import",
            created_at=str(conv.get("created_at") or ""),
            updated_at=str(conv.get("updated_at") or conv.get("created_at") or ""),
        )
        st = res.get("status", "skipped")
        summary[st] = summary.get(st, 0) + 1


def _import_deepseek(storage: ArchiveStorage, items: List[Dict[str, Any]], account_id: str, summary: Dict[str, Any]) -> None:
    for conv in items:
        if not isinstance(conv, dict):
            continue
        cid = conv.get("id") or ""
        title = conv.get("title") or "DeepSeek Conversation"
        mapping = conv.get("mapping") or {}
        messages: List[Dict[str, Any]] = []
        visited = set()

        def walk(nid: str) -> None:
            if not nid or nid in visited or nid not in mapping:
                return
            visited.add(nid)
            node = mapping[nid]
            msg = node.get("message")
            if isinstance(msg, dict):
                frags = msg.get("fragments") or []
                parts = []
                role = "assistant"
                for f in frags:
                    if not isinstance(f, dict):
                        continue
                    ftype = str(f.get("type") or "").upper()
                    content = str(f.get("content") or "").strip()
                    if not content:
                        continue
                    if ftype == "REQUEST":
                        role = "user"
                        parts.append(content)
                    elif ftype == "THINK":
                        parts.append(f"<details><summary>Thinking</summary>\n\n{content}\n\n</details>")
                    else:
                        parts.append(content)
                if not parts and msg.get("content"):
                    parts.append(str(msg["content"]))
                if parts:
                    messages.append({"role": role, "content": "\n\n".join(parts), "created_at": str(msg.get("inserted_at") or "")})
            for child in node.get("children") or []:
                walk(child)

        if "root" in mapping:
            walk("root")
        else:
            for k in mapping:
                walk(k)

        if not messages:
            summary["skipped"] += 1
            continue

        res = storage.upsert_conversation(
            platform="deepseek",
            account_id=account_id,
            external_id=str(cid),
            title=title,
            messages=messages,
            url=f"https://chat.deepseek.com/a/chat/s/{cid}" if cid else "",
            source_type="import",
            created_at=str(conv.get("inserted_at") or ""),
            updated_at=str(conv.get("updated_at") or conv.get("inserted_at") or ""),
        )
        st = res.get("status", "skipped")
        summary[st] = summary.get(st, 0) + 1


def _import_gemini_takeout(storage: ArchiveStorage, items: List[Dict[str, Any]], account_id: str, summary: Dict[str, Any]) -> None:
    for idx, entry in enumerate(items):
        if not isinstance(entry, dict):
            continue
        prompt = str(entry.get("title") or "").strip()
        if prompt.startswith("Prompted "):
            prompt = prompt[len("Prompted ") :].strip()
        ts = str(entry.get("time") or "")
        safe_html = entry.get("safeHtmlItem") or []
        resp_parts = [str(x.get("html") or "") for x in safe_html if isinstance(x, dict) and x.get("html")]
        resp = "\n\n".join(resp_parts).strip()

        messages = []
        if prompt:
            messages.append({"role": "user", "content": prompt, "created_at": ts})
        if resp:
            messages.append({"role": "assistant", "content": resp, "created_at": ts})
        if not messages:
            summary["skipped"] += 1
            continue

        res = storage.upsert_conversation(
            platform="gemini",
            account_id=account_id,
            external_id=f"takeout_{ts}_{idx}",
            title=(prompt.splitlines()[0][:60] if prompt else f"Gemini Activity {idx}"),
            messages=messages,
            source_type="import",
            created_at=ts,
            updated_at=ts,
        )
        st = res.get("status", "skipped")
        summary[st] = summary.get(st, 0) + 1
