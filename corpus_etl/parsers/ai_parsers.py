"""Parsers for AI official exports: ChatGPT, Claude, DeepSeek (v1/v3), Grok, Qwen, Google Takeout (Gemini), and AI Archive Suite raw.json."""

from __future__ import annotations

import json
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any, Dict, Iterable, List, Optional

from parsers.common import CorpusMessage, MediaStore, ts_to_iso


def detect_ai_json_platform(data: Any) -> Optional[str]:
    if isinstance(data, dict):
        if (
            isinstance(data.get("conversations"), list)
            and data["conversations"]
            and isinstance(data["conversations"][0], dict)
            and "conversation" in data["conversations"][0]
            and "responses" in data["conversations"][0]
        ):
            return "grok"
        if (
            isinstance(data.get("data"), list)
            and "success" in data
            and data["data"]
            and isinstance(data["data"][0], dict)
            and "chat" in data["data"][0]
            and isinstance((data["data"][0].get("chat") or {}).get("history"), dict)
        ):
            return "qwen"
        if "id" in data and isinstance(data.get("messages"), list) and ("current_message_id" in data or "inserted_at" in data):
            msgs = data["messages"]
            if not msgs or (isinstance(msgs[0], dict) and "fragments" in msgs[0]):
                return "deepseek_v3"
        if "platform" in data and "external_id" in data and "source_type" in data and isinstance(data.get("messages"), list):
            return "ai_archive"
        return None

    if not isinstance(data, list) or not data or not isinstance(data[0], dict):
        return None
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
    if "chat" in first and isinstance((first.get("chat") or {}).get("history"), dict):
        return "qwen"
    return None


def parse_ai_json(
    data: Any,
    source_file: str,
    media_store: MediaStore,
    zf: Optional[zipfile.ZipFile] = None,
    zip_index: Optional[Dict[str, str]] = None,
    zip_paths: Optional[Iterable[str]] = None,
    archive_root: Optional[Path] = None,
    skip_ai_archive_desktop: bool = False,
) -> List[CorpusMessage]:
    platform = detect_ai_json_platform(data)
    if platform == "chatgpt":
        return _parse_chatgpt(data, source_file, media_store, zf, zip_index or {})
    if platform == "claude":
        return _parse_claude(data, source_file)
    if platform == "deepseek":
        return _parse_deepseek(data, source_file)
    if platform == "deepseek_v3":
        return _parse_deepseek_v3(data, source_file, media_store, zf, set(zip_paths or ()))
    if platform == "grok":
        return _parse_grok(data, source_file, media_store, zf, list(zip_paths or ()))
    if platform == "qwen":
        return _parse_qwen(data, source_file)
    if platform == "gemini":
        return _parse_gemini_takeout(data, source_file)
    if platform == "ai_archive":
        return _parse_ai_archive_raw(data, source_file, media_store, archive_root=archive_root, skip_desktop=skip_ai_archive_desktop)
    return []


def _walk_active_branch(nodes_by_id: Dict[str, Dict[str, Any]], leaf_id: Any, parent_key: str) -> List[Dict[str, Any]]:
    """Follow parent pointers backward from leaf_id to reconstruct the active conversation branch."""
    if leaf_id is None:
        return []
    chain: List[Dict[str, Any]] = []
    seen = set()
    cur: Any = leaf_id
    while cur is not None and str(cur) in nodes_by_id and str(cur) not in seen:
        seen.add(str(cur))
        node = nodes_by_id[str(cur)]
        chain.append(node)
        cur = node.get(parent_key)
    chain.reverse()
    return chain


def _parse_chatgpt(
    items: List[Dict[str, Any]],
    source_file: str,
    media_store: MediaStore,
    zf: Optional[zipfile.ZipFile],
    zip_index: Dict[str, str],
) -> List[CorpusMessage]:
    out: List[CorpusMessage] = []
    for conv in items:
        if not isinstance(conv, dict):
            continue
        mapping = conv.get("mapping") or {}
        conv_id = str(conv.get("id") or conv.get("conversation_id") or "")
        title = str(conv.get("title") or "ChatGPT Conversation")

        chain = _walk_active_branch(mapping, conv.get("current_node"), "parent")
        if not chain:
            chain = list(mapping.values())

        for node in chain:
            msg = node.get("message")
            if not isinstance(msg, dict):
                continue
            raw_role = ((msg.get("author") or {}).get("role") or "assistant").lower()
            if raw_role == "system":
                continue
            role = "self" if raw_role == "user" else "ai"
            parts = (msg.get("content") or {}).get("parts") or []
            texts: List[str] = []
            media: List[Dict[str, Any]] = []

            for part in parts:
                if isinstance(part, str) and part.strip():
                    texts.append(part)
                elif isinstance(part, dict):
                    if part.get("text"):
                        texts.append(str(part["text"]))
                    ptr = part.get("asset_pointer") or ""
                    if ptr and zf:
                        fid = ptr.split("://")[-1]
                        matched = next((zp for fn, zp in zip_index.items() if fid in fn), None)
                        if matched:
                            meta = media_store.store_bytes(zf.read(matched), filename=Path(matched).name)
                            if meta:
                                media.append(meta)

            text = "\n\n".join(texts).strip()
            if text or media:
                out.append(
                    CorpusMessage(
                        platform="chatgpt",
                        channel_type="ai",
                        room_id=conv_id or title,
                        room_name=title,
                        ts=ts_to_iso(msg.get("create_time") or conv.get("create_time")),
                        speaker_role=role,
                        speaker_name="Me" if role == "self" else "ChatGPT",
                        text=text,
                        media=media,
                        source_file=source_file,
                    )
                )
    return out


def _parse_claude(items: List[Dict[str, Any]], source_file: str) -> List[CorpusMessage]:
    out: List[CorpusMessage] = []
    for conv in items:
        if not isinstance(conv, dict):
            continue
        cid = str(conv.get("uuid") or "")
        title = str(conv.get("name") or "Claude Conversation")
        for m in conv.get("chat_messages") or []:
            sender = (m.get("sender") or "assistant").lower()
            role = "self" if sender in ("human", "user") else "ai"
            text = str(m.get("text") or "").strip()
            if not text and isinstance(m.get("content"), list):
                text = "\n\n".join(str(c.get("text", "")) for c in m["content"] if isinstance(c, dict) and c.get("text")).strip()
            if text:
                out.append(
                    CorpusMessage(
                        platform="claude",
                        channel_type="ai",
                        room_id=cid or title,
                        room_name=title,
                        ts=ts_to_iso(m.get("created_at") or conv.get("created_at")),
                        speaker_role=role,
                        speaker_name="Me" if role == "self" else "Claude",
                        text=text,
                        source_file=source_file,
                    )
                )
    return out


def _extract_deepseek_fragments(
    fragments: List[Dict[str, Any]],
    fallback_content: Any,
    media_store: Optional[MediaStore] = None,
    zf: Optional[zipfile.ZipFile] = None,
    zip_path_set: Optional[set[str]] = None,
) -> tuple[str, Optional[str], List[Dict[str, Any]]]:
    """Extract (text, detected_role_override, media_list) from DeepSeek fragment objects."""
    role_override: Optional[str] = None
    parts: List[str] = []
    media: List[Dict[str, Any]] = []

    for f in fragments or []:
        if not isinstance(f, dict):
            continue
        ftype = str(f.get("type") or "").upper()
        content = str(f.get("content") or "").strip()

        if ftype == "REQUEST":
            role_override = "self"
            if content:
                parts.append(content)
        elif ftype == "THINK":
            if content:
                parts.append(f"<details><summary>Thinking</summary>\n\n{content}\n\n</details>")
        elif ftype == "FILE":
            for fi in f.get("files") or []:
                if not isinstance(fi, dict):
                    continue
                fname = str(fi.get("file_name") or "").strip()
                exp_path = str(fi.get("export_path") or "").strip()
                stored = False
                if exp_path and zf and media_store and (zip_path_set is None or exp_path in zip_path_set):
                    try:
                        meta = media_store.store_bytes(zf.read(exp_path), filename=fname or PurePosixPath(exp_path).name)
                        if meta:
                            media.append(meta)
                            stored = True
                    except KeyError:
                        pass
                if fname and not stored:
                    parts.append(f"[附件: {fname}]")
        elif content:
            parts.append(content)

    if not parts and fallback_content:
        parts.append(str(fallback_content).strip())

    return "\n\n".join(parts).strip(), role_override, media


def _parse_deepseek(items: List[Dict[str, Any]], source_file: str) -> List[CorpusMessage]:
    out: List[CorpusMessage] = []
    for conv in items:
        if not isinstance(conv, dict):
            continue
        cid = str(conv.get("id") or "")
        title = str(conv.get("title") or "DeepSeek Conversation")
        mapping = conv.get("mapping") or {}
        visited = set()

        def walk(nid: str) -> None:
            if not nid or nid in visited or nid not in mapping:
                return
            visited.add(nid)
            node = mapping[nid]
            msg = node.get("message")
            if isinstance(msg, dict):
                text, role_override, _ = _extract_deepseek_fragments(msg.get("fragments") or [], msg.get("content"))
                role = role_override or "ai"
                if text:
                    out.append(
                        CorpusMessage(
                            platform="deepseek",
                            channel_type="ai",
                            room_id=cid or title,
                            room_name=title,
                            ts=ts_to_iso(msg.get("inserted_at") or conv.get("inserted_at")),
                            speaker_role=role,
                            speaker_name="Me" if role == "self" else "DeepSeek",
                            text=text,
                            source_file=source_file,
                        )
                    )
            for child in node.get("children") or []:
                walk(child)

        if "root" in mapping:
            walk("root")
        else:
            for k in mapping:
                walk(k)
    return out


def _parse_deepseek_v3(
    conv: Dict[str, Any],
    source_file: str,
    media_store: MediaStore,
    zf: Optional[zipfile.ZipFile],
    zip_path_set: set[str],
) -> List[CorpusMessage]:
    """Parse DeepSeek export_format_version 3 single-session JSON (chat_sessions/*.json)."""
    cid = str(conv.get("id") or "")
    title = str(conv.get("title") or "DeepSeek Conversation")
    raw_msgs = [m for m in (conv.get("messages") or []) if isinstance(m, dict)]
    if not raw_msgs:
        return []

    by_id = {str(m["id"]): m for m in raw_msgs if m.get("id") is not None}
    chain = _walk_active_branch(by_id, conv.get("current_message_id"), "parent_id")
    if not chain:
        chain = raw_msgs

    out: List[CorpusMessage] = []
    for m in chain:
        raw_role = str(m.get("role") or "ASSISTANT").upper()
        text, role_override, media = _extract_deepseek_fragments(
            m.get("fragments") or [],
            m.get("content"),
            media_store=media_store,
            zf=zf,
            zip_path_set=zip_path_set,
        )
        role = "self" if raw_role == "USER" else (role_override or "ai")
        if text or media:
            out.append(
                CorpusMessage(
                    platform="deepseek",
                    channel_type="ai",
                    room_id=cid or title,
                    room_name=title,
                    ts=ts_to_iso(m.get("inserted_at") or conv.get("inserted_at")),
                    speaker_role=role,
                    speaker_name="Me" if role == "self" else "DeepSeek",
                    text=text,
                    media=media,
                    source_file=source_file,
                )
            )
    return out


def _parse_grok(
    data: Dict[str, Any],
    source_file: str,
    media_store: MediaStore,
    zf: Optional[zipfile.ZipFile],
    zip_paths: List[str],
) -> List[CorpusMessage]:
    """Parse Grok official export (prod-grok-backend.json + prod-mc-asset-server assets)."""
    asset_map: Dict[str, str] = {}
    for zp in zip_paths:
        if "prod-mc-asset-server" in zp and not zp.endswith("/"):
            asset_id = PurePosixPath(zp).parent.name
            if asset_id:
                asset_map[asset_id] = zp

    out: List[CorpusMessage] = []
    for entry in data.get("conversations") or []:
        if not isinstance(entry, dict):
            continue
        conv = entry.get("conversation") or {}
        cid = str(conv.get("id") or "")
        title = str(conv.get("title") or "Grok Conversation")

        resps = [
            (r.get("response") if isinstance(r.get("response"), dict) else r)
            for r in (entry.get("responses") or [])
            if isinstance(r, dict)
        ]
        resps = [r for r in resps if isinstance(r, dict)]
        if not resps:
            continue

        by_id = {str(r["_id"]): r for r in resps if r.get("_id") is not None}
        chain = _walk_active_branch(by_id, conv.get("leaf_response_id"), "parent_response_id")
        if not chain:
            chain = sorted(resps, key=lambda x: ts_to_iso(x.get("create_time")))

        for resp in chain:
            sender = str(resp.get("sender") or "assistant").lower()
            role = "self" if sender in ("human", "user") else "ai"
            text = str(resp.get("message") or "").strip()
            media: List[Dict[str, Any]] = []
            for att_id in resp.get("file_attachments") or []:
                zp = asset_map.get(str(att_id))
                if zp and zf:
                    try:
                        meta = media_store.store_bytes(zf.read(zp), filename=str(att_id))
                        if meta:
                            media.append(meta)
                    except KeyError:
                        pass
            if text or media:
                out.append(
                    CorpusMessage(
                        platform="grok",
                        channel_type="ai",
                        room_id=cid or title,
                        room_name=title,
                        ts=ts_to_iso(resp.get("create_time") or conv.get("create_time")),
                        speaker_role=role,
                        speaker_name="Me" if role == "self" else "Grok",
                        text=text,
                        media=media,
                        source_file=source_file,
                    )
                )
    return out


def _parse_ai_archive_raw(
    data: Dict[str, Any],
    source_file: str,
    media_store: MediaStore,
    archive_root: Optional[Path] = None,
    skip_desktop: bool = False,
) -> List[CorpusMessage]:
    """Parse AI Archive Suite conversation raw.json records into CorpusMessage list."""
    if skip_desktop and str(data.get("source_type") or "").lower() == "desktop":
        return []

    platform = str(data.get("platform") or "unknown").lower()
    ext_id = str(data.get("external_id") or "")
    title = str(data.get("title") or f"{platform.title()} Conversation")
    conv_created = ts_to_iso(data.get("created_at"))
    root = archive_root or Path(source_file).resolve().parent.parent.parent

    out: List[CorpusMessage] = []
    for m in data.get("messages") or []:
        if not isinstance(m, dict):
            continue
        raw_role = str(m.get("role") or "assistant").lower()
        if raw_role == "system":
            continue
        role = "self" if raw_role in ("user", "human") else "ai"
        text = str(m.get("content_md") or m.get("content") or "").strip()
        media: List[Dict[str, Any]] = []

        for att in m.get("attachments") or []:
            if not isinstance(att, dict):
                continue
            rel = str(att.get("relpath") or "").lstrip("/")
            if rel and root.exists():
                asset_fp = root / rel
                if asset_fp.exists() and asset_fp.is_file():
                    meta = media_store.store_bytes(
                        asset_fp.read_bytes(),
                        filename=asset_fp.name,
                        mime=str(att.get("mime") or ""),
                    )
                    if meta:
                        media.append(meta)

        if text or media:
            out.append(
                CorpusMessage(
                    platform=platform,
                    channel_type="ai",
                    room_id=ext_id or title,
                    room_name=title,
                    ts=ts_to_iso(m.get("created_at") or conv_created),
                    speaker_role=role,
                    speaker_name="Me" if role == "self" else platform.title(),
                    text=text,
                    media=media,
                    source_file=source_file,
                )
            )
    return out


def _parse_gemini_takeout(items: List[Dict[str, Any]], source_file: str) -> List[CorpusMessage]:
    out: List[CorpusMessage] = []
    for idx, entry in enumerate(items):
        if not isinstance(entry, dict):
            continue
        prompt = str(entry.get("title") or "").strip()
        if prompt.startswith("Prompted "):
            prompt = prompt[len("Prompted ") :].strip()
        ts = ts_to_iso(entry.get("time"))
        room_id = f"gemini_takeout_{ts[:10]}_{idx}"
        room_name = (prompt.splitlines()[0][:60] if prompt else f"Gemini Activity {idx}")

        if prompt:
            out.append(
                CorpusMessage(
                    platform="gemini",
                    channel_type="ai",
                    room_id=room_id,
                    room_name=room_name,
                    ts=ts,
                    speaker_role="self",
                    speaker_name="Me",
                    text=prompt,
                    source_file=source_file,
                )
            )
        safe_html = entry.get("safeHtmlItem") or []
        resp = "\n\n".join(str(x.get("html") or "") for x in safe_html if isinstance(x, dict) and x.get("html")).strip()
        if resp:
            out.append(
                CorpusMessage(
                    platform="gemini",
                    channel_type="ai",
                    room_id=room_id,
                    room_name=room_name,
                    ts=ts,
                    speaker_role="ai",
                    speaker_name="Gemini",
                    text=resp,
                    source_file=source_file,
                )
            )
    return out


def _extract_qwen_content(msg: Dict[str, Any], role: str) -> str:
    """Extract readable Markdown text (including thinking summaries and attachments) from a Qwen message node."""
    if role == "self":
        text = str(msg.get("content") or "").strip()
        att_tags: List[str] = []
        for fi in msg.get("files") or []:
            if not isinstance(fi, dict):
                continue
            fname = str(fi.get("name") or (fi.get("file") or {}).get("filename") or "").strip()
            if fname and fname not in text:
                att_tags.append(f"[附件: {fname}]")
        if att_tags:
            text = (text + "\n\n" + "\n".join(att_tags)).strip()
        return text

    think_chunks: List[str] = []
    answer_chunks: List[str] = []

    raw_reasoning = str(msg.get("reasoning_content") or "").strip()
    if raw_reasoning:
        think_chunks.append(raw_reasoning)

    for item in msg.get("content_list") or []:
        if not isinstance(item, dict):
            continue
        phase = item.get("phase")
        content = str(item.get("content") or "").strip()
        if phase == "thinking_summary":
            extra = item.get("extra") or {}
            thoughts = ((extra.get("summary_thought") or {}).get("content")) or []
            if isinstance(thoughts, list):
                for th in thoughts:
                    s = str(th or "").strip()
                    if s:
                        think_chunks.append(s)
            elif content:
                think_chunks.append(content)
        elif phase == "think":
            if content:
                think_chunks.append(content)
        elif phase in ("answer", "ResearchPlanning", "ResearchNotice"):
            if content:
                answer_chunks.append(content)
        elif phase == "image_gen":
            if content:
                answer_chunks.append(f"[生成圖片]({content})")

    if not answer_chunks:
        fallback = str(msg.get("content") or "").strip()
        if fallback:
            answer_chunks.append(fallback)

    parts: List[str] = []
    if think_chunks:
        joined_think = "\n\n".join(think_chunks).strip()
        parts.append(f"<details><summary>Thinking</summary>\n\n{joined_think}\n\n</details>")
    if answer_chunks:
        parts.append("\n\n".join(answer_chunks).strip())
    return "\n\n".join(parts).strip()


def _parse_qwen(data: Any, source_file: str) -> List[CorpusMessage]:
    """Parse Qwen Chat official JSON export (chat-export-*.json)."""
    convs = data.get("data") if isinstance(data, dict) else data
    if not isinstance(convs, list):
        return []

    out: List[CorpusMessage] = []
    for conv in convs:
        if not isinstance(conv, dict):
            continue
        cid = str(conv.get("id") or "")
        title = str(conv.get("title") or "Qwen Conversation")
        hist = (conv.get("chat") or {}).get("history") or {}
        msgs_map = hist.get("messages") or {}
        if not isinstance(msgs_map, dict) or not msgs_map:
            continue

        cur_id = hist.get("currentId") or conv.get("currentId")
        chain = _walk_active_branch(msgs_map, cur_id, "parentId")
        if not chain:
            chain = sorted(
                (m for m in msgs_map.values() if isinstance(m, dict)),
                key=lambda x: float(x.get("timestamp") or 0),
            )

        for m in chain:
            if not isinstance(m, dict):
                continue
            raw_role = str(m.get("role") or "assistant").lower()
            if raw_role == "system":
                continue
            role = "self" if raw_role in ("user", "human") else "ai"
            text = _extract_qwen_content(m, role)
            if not text:
                continue
            out.append(
                CorpusMessage(
                    platform="qwen",
                    channel_type="ai",
                    room_id=cid or title,
                    room_name=title,
                    ts=ts_to_iso(m.get("timestamp") or conv.get("created_at")),
                    speaker_role=role,
                    speaker_name="Me" if role == "self" else "Qwen",
                    text=text,
                    source_file=source_file,
                )
            )
    return out
