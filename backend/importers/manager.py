"""Auto-detecting official export importer for ChatGPT, Claude, DeepSeek, and Google Takeout (Gemini)."""

from __future__ import annotations

import io
import json
import mimetypes
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from backend.storage import ArchiveStorage


def _ts_iso(val: Any) -> str:
    if not val:
        return ""
    if isinstance(val, (int, float)):
        v = float(val)
        if v > 1e12:
            v /= 1000.0
        return datetime.fromtimestamp(v, tz=timezone.utc).astimezone().isoformat(timespec="seconds")
    return str(val)


def import_archive_bytes(
    storage: ArchiveStorage,
    filename: str,
    raw_bytes: bytes,
    platform_hint: str = "auto",
) -> Dict[str, Any]:
    """Import an uploaded JSON or ZIP official export into ArchiveStorage."""
    name_lower = (filename or "").lower()
    summary = {"platform": platform_hint, "created": 0, "updated": 0, "unchanged": 0, "skipped": 0}

    if name_lower.endswith(".zip") or zipfile.is_zipfile(io.BytesIO(raw_bytes)):
        with zipfile.ZipFile(io.BytesIO(raw_bytes)) as zf:
            names = zf.namelist()
            # Map embedded images by basename for ChatGPT ZIP exports
            zip_files = {Path(n).name: n for n in names if not n.endswith("/")}

            json_candidates = [
                n for n in names
                if n.lower().endswith(".json")
                and not Path(n).name.startswith(".")
                and any(
                    k in n.lower()
                    for k in ("conversations.json", "myactivity.json", "deepseek", "chat")
                )
            ]
            if not json_candidates:
                json_candidates = [n for n in names if n.lower().endswith(".json") and not Path(n).name.startswith(".")]

            for jname in json_candidates:
                try:
                    data = json.loads(zf.read(jname).decode("utf-8", errors="ignore"))
                except Exception:
                    continue
                _dispatch_json(storage, data, platform_hint, summary, zf=zf, zip_files=zip_files)
    else:
        data = json.loads(raw_bytes.decode("utf-8", errors="ignore"))
        _dispatch_json(storage, data, platform_hint, summary)

    return summary


def _dispatch_json(
    storage: ArchiveStorage,
    data: Any,
    platform_hint: str,
    summary: Dict[str, Any],
    zf: Optional[zipfile.ZipFile] = None,
    zip_files: Optional[Dict[str, str]] = None,
) -> None:
    detected = platform_hint if platform_hint and platform_hint != "auto" else _detect_format(data)
    summary["platform"] = detected

    if detected == "chatgpt":
        _import_chatgpt(storage, data, summary, zf=zf, zip_files=zip_files or {})
    elif detected == "claude":
        _import_claude(storage, data, summary)
    elif detected == "deepseek":
        _import_deepseek(storage, data, summary)
    elif detected == "gemini":
        _import_gemini_takeout(storage, data, summary)
    else:
        raise ValueError(f"無法辨識的匯出格式（偵測結果：{detected}）。支援 ChatGPT、Claude、DeepSeek、Google Takeout (Gemini) JSON/ZIP。")


def _detect_format(data: Any) -> str:
    if isinstance(data, list) and data:
        first = data[0]
        if isinstance(first, dict):
            if "mapping" in first and ("current_node" in first or "title" in first):
                # ChatGPT and DeepSeek both use mapping trees; distinguish via ChatGPT-specific fields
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


def _import_chatgpt(
    storage: ArchiveStorage,
    items: List[Dict[str, Any]],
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

        # Walk from current_node back to root so we capture the active branch in order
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
                if isinstance(part, str):
                    if part.strip():
                        text_chunks.append(part)
                elif isinstance(part, dict):
                    if part.get("text"):
                        text_chunks.append(str(part["text"]))
                    asset_ptr = part.get("asset_pointer") or ""
                    if asset_ptr and zf:
                        # ChatGPT pointers look like file-service://file-XYZ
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


def _import_claude(storage: ArchiveStorage, items: List[Dict[str, Any]], summary: Dict[str, Any]) -> None:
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


def _import_deepseek(storage: ArchiveStorage, items: List[Dict[str, Any]], summary: Dict[str, Any]) -> None:
    for conv in items:
        if not isinstance(conv, dict):
            continue
        cid = conv.get("id") or ""
        title = conv.get("title") or "DeepSeek Conversation"
        mapping = conv.get("mapping") or {}
        messages: List[Dict[str, Any]] = []

        # Traverse mapping starting from "root"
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
                    messages.append(
                        {
                            "role": role,
                            "content": "\n\n".join(parts),
                            "created_at": str(msg.get("inserted_at") or ""),
                        }
                    )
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


def _import_gemini_takeout(storage: ArchiveStorage, items: List[Dict[str, Any]], summary: Dict[str, Any]) -> None:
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
            external_id=f"takeout_{ts}_{idx}",
            title=(prompt.splitlines()[0][:60] if prompt else f"Gemini Activity {idx}"),
            messages=messages,
            source_type="import",
            created_at=ts,
            updated_at=ts,
        )
        st = res.get("status", "skipped")
        summary[st] = summary.get(st, 0) + 1
