"""Offline scanner for local desktop AI histories: Cursor, Antigravity, Codex, VS Code Copilot."""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List

from parsers.common import CorpusMessage, MediaStore, ts_to_iso


def _default_desktop_paths() -> Dict[str, Path]:
    appdata = os.environ.get("APPDATA", "")
    userprofile = os.environ.get("USERPROFILE") or str(Path.home())
    return {
        "cursor": (Path(appdata) / "Cursor" / "User") if appdata else (Path.home() / ".config" / "Cursor" / "User"),
        "antigravity": Path(userprofile) / ".gemini" / "antigravity",
        "codex": Path(userprofile) / ".codex",
        "vscode_copilot": (Path(appdata) / "Code" / "User") if appdata else (Path.home() / ".config" / "Code" / "User"),
    }


def scan_desktop_ai(custom_paths: Dict[str, str], media_store: MediaStore) -> List[CorpusMessage]:
    defaults = _default_desktop_paths()
    paths = {k: (Path(custom_paths[k]).expanduser() if custom_paths.get(k) else defaults[k]) for k in defaults}
    msgs: List[CorpusMessage] = []
    if paths["cursor"].exists():
        msgs.extend(_scan_cursor(paths["cursor"]))
    if paths["antigravity"].exists():
        msgs.extend(_scan_antigravity(paths["antigravity"], media_store))
    if paths["codex"].exists():
        msgs.extend(_scan_codex(paths["codex"]))
    if paths["vscode_copilot"].exists():
        msgs.extend(_scan_vscode_copilot(paths["vscode_copilot"]))
    return msgs


def _copy_and_query_sqlite(db_path: Path, query_fn):
    """Copy a live SQLite DB (+ WAL/SHM) to a temp dir, run query_fn(conn), and close cleanly."""
    with tempfile.TemporaryDirectory(prefix="etl_db_") as tmp:
        dst = Path(tmp) / db_path.name
        conn = None
        try:
            shutil.copy2(db_path, dst)
            for sfx in ("-wal", "-shm"):
                sc = Path(str(db_path) + sfx)
                if sc.exists():
                    shutil.copy2(sc, Path(str(dst) + sfx))
            conn = sqlite3.connect(str(dst), timeout=10)
            return query_fn(conn)
        except Exception:
            return None
        finally:
            if conn is not None:
                conn.close()


def _safe_read_sqlite_kv(db_path: Path) -> Dict[str, str]:
    def _query(conn: sqlite3.Connection) -> Dict[str, str]:
        out: Dict[str, str] = {}
        cur = conn.cursor()
        tables = {r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        for tbl in ("ItemTable", "cursorDiskKV"):
            if tbl in tables:
                for k, v in cur.execute(f"SELECT key, value FROM {tbl}"):
                    if isinstance(v, bytes):
                        v = v.decode("utf-8", errors="ignore")
                    out[f"{tbl}::{k}"] = str(v)
        return out

    return _copy_and_query_sqlite(db_path, _query) or {}


def _extract_cursor_bubble_text(bubble: Dict[str, Any]) -> str:
    txt = str(bubble.get("text") or bubble.get("rawText") or "").strip()
    if not txt and isinstance(bubble.get("richText"), str) and not bubble["richText"].startswith("{"):
        txt = bubble["richText"].strip()
    blocks = bubble.get("codeBlocks") or bubble.get("suggestedCodeBlocks") or []
    for cb in blocks:
        if not isinstance(cb, dict):
            continue
        code = str(cb.get("content") or cb.get("code") or "").strip()
        lang = str(cb.get("languageId") or cb.get("language") or "").strip()
        if code and code not in txt:
            txt = f"{txt}\n\n```{lang}\n{code}\n```".strip()
    return txt


def _scan_cursor(root: Path) -> List[CorpusMessage]:
    out: List[CorpusMessage] = []
    dbs: List[Path] = []
    if (root / "globalStorage" / "state.vscdb").exists():
        dbs.append(root / "globalStorage" / "state.vscdb")
    ws = root / "workspaceStorage"
    if ws.exists():
        dbs.extend(sorted(ws.glob("*/state.vscdb")))

    composer_titles: Dict[str, str] = {}
    composers: Dict[str, tuple[Path, Dict[str, Any]]] = {}
    bubbles: Dict[str, Dict[str, Dict[str, Any]]] = {}

    for db in dbs:
        kv = _safe_read_sqlite_kv(db)
        for fk, raw in kv.items():
            key = fk.split("::", 1)[-1]
            if key == "workbench.panel.aichat.view.aichat.chatdata":
                try:
                    data = json.loads(raw)
                except Exception:
                    continue
                for tab in data.get("tabs") or []:
                    tid = str(tab.get("tabId") or tab.get("id") or "tab")
                    title = str(tab.get("chatTitle") or "Cursor Chat")
                    for b in tab.get("bubbles") or []:
                        role = "self" if b.get("type") in (1, "user", "human") else "ai"
                        txt = _extract_cursor_bubble_text(b)
                        if txt:
                            out.append(
                                CorpusMessage(
                                    platform="cursor",
                                    channel_type="ai",
                                    room_id=f"cursor_{db.parent.name}_{tid}",
                                    room_name=title,
                                    ts=ts_to_iso(b.get("timestamp") or tab.get("lastSendTime")),
                                    speaker_role=role,
                                    speaker_name="Me" if role == "self" else "Cursor",
                                    text=txt,
                                    source_file=str(db),
                                )
                            )
            elif key == "composer.composerData":
                try:
                    data = json.loads(raw)
                    for item in data.get("allComposers") or []:
                        if isinstance(item, dict) and item.get("composerId") and item.get("name"):
                            composer_titles[str(item["composerId"])] = str(item["name"])
                except Exception:
                    pass
            elif key.startswith("composerData:"):
                cid = key.split(":", 1)[1]
                try:
                    obj = json.loads(raw)
                    if isinstance(obj, dict):
                        composers[cid] = (db, obj)
                except Exception:
                    pass
            elif key.startswith("bubbleId:"):
                parts = key.split(":", 2)
                if len(parts) == 3:
                    cid, bid = parts[1], parts[2]
                    try:
                        obj = json.loads(raw)
                        if isinstance(obj, dict):
                            bubbles.setdefault(cid, {})[bid] = obj
                    except Exception:
                        pass

    for cid, (db, comp) in composers.items():
        headers = comp.get("fullConversationHeadersOnly") or []
        ordered_bubbles: List[Dict[str, Any]] = []
        if headers and cid in bubbles:
            bmap = bubbles[cid]
            for h in headers:
                if isinstance(h, dict) and h.get("bubbleId") in bmap:
                    ordered_bubbles.append(bmap[str(h["bubbleId"])])
        if not ordered_bubbles and isinstance(comp.get("conversation"), list):
            ordered_bubbles = [b for b in comp["conversation"] if isinstance(b, dict)]
        if not ordered_bubbles:
            continue

        title = str(comp.get("name") or composer_titles.get(cid) or "").strip()
        if not title:
            first_user = next(
                (_extract_cursor_bubble_text(b) for b in ordered_bubbles if b.get("type") in (1, "user", "human") and _extract_cursor_bubble_text(b)),
                "",
            )
            title = (first_user.splitlines()[0][:60] if first_user else f"Cursor {cid[:8]}")

        comp_ts = comp.get("createdAt")
        for b in ordered_bubbles:
            txt = _extract_cursor_bubble_text(b)
            if not txt:
                continue
            role = "self" if b.get("type") in (1, "user", "human") else "ai"
            out.append(
                CorpusMessage(
                    platform="cursor",
                    channel_type="ai",
                    room_id=f"cursor_composer_{cid}",
                    room_name=title,
                    ts=ts_to_iso(b.get("createdAt") or b.get("timestamp") or comp_ts),
                    speaker_role=role,
                    speaker_name="Me" if role == "self" else "Cursor",
                    text=txt,
                    source_file=str(db),
                )
            )
    return out


def _load_antigravity_summaries(root: Path) -> Dict[str, tuple[str, str]]:
    """Return {conversation_id: (title, parent_conversation_id)} from conversation_summaries.db."""
    sdb = root / "conversation_summaries.db"
    if not sdb.exists():
        return {}

    def _query(conn: sqlite3.Connection) -> Dict[str, tuple[str, str]]:
        out: Dict[str, tuple[str, str]] = {}
        for cid, title, parent in conn.execute(
            "SELECT conversation_id, title, parent_conversation_id FROM conversation_summaries"
        ):
            out[str(cid)] = (str(title or "").strip(), str(parent or "").strip())
        return out

    return _copy_and_query_sqlite(sdb, _query) or {}


def _parse_jsonl_safe(path: Path) -> List[Dict[str, Any]]:
    items: List[Dict[str, Any]] = []
    for ln in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        if not ln.strip():
            continue
        try:
            obj = json.loads(ln)
            if isinstance(obj, dict):
                items.append(obj)
        except Exception:
            continue
    return items


def _scan_antigravity(root: Path, media_store: MediaStore) -> List[CorpusMessage]:
    out: List[CorpusMessage] = []
    summaries = _load_antigravity_summaries(root)
    brain = root / "brain"
    if not brain.exists():
        return out

    for conv_dir in sorted(brain.iterdir()):
        if not conv_dir.is_dir():
            continue
        cid = conv_dir.name
        title, parent_cid = summaries.get(cid, ("", ""))
        if parent_cid:
            # Skip spawned subagent conversations so parent-AI briefs are not misattributed as human self messages
            continue
        room_id = f"ag_{cid}"
        room_name = title or f"Antigravity {cid[:8]}"

        # 1) Read full conversation transcript (USER_INPUT + PLANNER_RESPONSE)
        transcript_path = conv_dir / ".system_generated" / "logs" / "transcript.jsonl"
        if transcript_path.exists():
            steps = _parse_jsonl_safe(transcript_path)
            needs_full = any(
                s.get("type") in ("USER_INPUT", "PLANNER_RESPONSE") and "content" in (s.get("truncated_fields") or [])
                for s in steps
            )
            full_by_step: Dict[Any, Dict[str, Any]] = {}
            full_path = transcript_path.with_name("transcript_full.jsonl")
            if needs_full and full_path.exists():
                for fs in _parse_jsonl_safe(full_path):
                    if fs.get("step_index") is not None:
                        full_by_step[fs["step_index"]] = fs

            for s in steps:
                stype = s.get("type")
                if stype not in ("USER_INPUT", "PLANNER_RESPONSE"):
                    continue
                if "content" in (s.get("truncated_fields") or []) and s.get("step_index") in full_by_step:
                    s = full_by_step[s["step_index"]]

                if stype == "USER_INPUT":
                    src = s.get("source")
                    if src and src != "USER_EXPLICIT":
                        continue
                    role, name = "self", "Me"
                else:
                    role, name = "ai", "Antigravity"

                raw_content = s.get("content")
                text = raw_content.strip() if isinstance(raw_content, str) else ""
                if text:
                    out.append(
                        CorpusMessage(
                            platform="antigravity",
                            channel_type="ai",
                            room_id=room_id,
                            room_name=room_name,
                            ts=ts_to_iso(s.get("created_at")),
                            speaker_role=role,
                            speaker_name=name,
                            text=text,
                            source_file=str(transcript_path),
                        )
                    )

        # 2) Preserve generated Markdown artifacts in brain/<conv_id>/*.md
        for md in sorted(conv_dir.glob("*.md")):
            txt = md.read_text(encoding="utf-8", errors="ignore").strip()
            if not txt:
                continue
            mtime = datetime.fromtimestamp(md.stat().st_mtime, tz=timezone.utc).astimezone().isoformat(timespec="seconds")
            out.append(
                CorpusMessage(
                    platform="antigravity",
                    channel_type="ai",
                    room_id=room_id,
                    room_name=room_name,
                    ts=mtime,
                    speaker_role="ai",
                    speaker_name="Antigravity",
                    text=f"### `{md.name}`\n\n{txt}",
                    source_file=str(md),
                )
            )
    return out


def _scan_codex(root: Path) -> List[CorpusMessage]:
    out: List[CorpusMessage] = []
    sdir = root / "sessions"
    target = sdir if sdir.exists() else root
    for fp in sorted(target.rglob("*.jsonl")):
        if fp.name == "history.jsonl":
            continue
        sid = fp.stem
        for line in fp.read_text(encoding="utf-8", errors="ignore").splitlines():
            if not line.strip():
                continue
            try:
                ev = json.loads(line)
            except Exception:
                continue
            payload = ev.get("payload") if isinstance(ev.get("payload"), dict) else ev
            if ev.get("type") == "session_meta" and payload.get("id"):
                sid = str(payload["id"])
                continue
            if ev.get("type") == "response_item" and payload.get("type") == "message":
                r = str(payload.get("role") or "assistant").lower()
                role = "self" if r == "user" else "ai"
                content = payload.get("content")
                if isinstance(content, list):
                    txt = "\n\n".join(str(p.get("text", "")) for p in content if isinstance(p, dict) and p.get("text")).strip()
                else:
                    txt = str(content or "").strip()
                if txt:
                    out.append(
                        CorpusMessage(
                            platform="codex",
                            channel_type="ai",
                            room_id=f"codex_{sid}",
                            room_name=f"Codex {sid[:8]}",
                            ts=ts_to_iso(ev.get("timestamp")),
                            speaker_role=role,
                            speaker_name="Me" if role == "self" else "Codex",
                            text=txt,
                            source_file=str(fp),
                        )
                    )
    return out


def _scan_vscode_copilot(root: Path) -> List[CorpusMessage]:
    out: List[CorpusMessage] = []
    ws = root / "workspaceStorage"
    target = ws if ws.exists() else root
    for fp in sorted(target.rglob("chatSessions/*.json")):
        try:
            data = json.loads(fp.read_text(encoding="utf-8", errors="ignore"))
        except Exception:
            continue
        sid = str(data.get("sessionId") or fp.stem)
        title = str(data.get("customTitle") or f"Copilot {sid[:8]}")
        for req in data.get("requests") or []:
            ts = ts_to_iso(req.get("timestamp"))
            um = req.get("message") or {}
            utxt = str(um.get("text") if isinstance(um, dict) else um).strip()
            if utxt:
                out.append(
                    CorpusMessage(
                        platform="copilot",
                        channel_type="ai",
                        room_id=f"copilot_{sid}",
                        room_name=title,
                        ts=ts,
                        speaker_role="self",
                        speaker_name="Me",
                        text=utxt,
                        source_file=str(fp),
                    )
                )
            resp = req.get("response") or []
            rtxt = "".join(str(p.get("value", "")) if isinstance(p, dict) else str(p) for p in resp).strip() if isinstance(resp, list) else str(resp).strip()
            if rtxt:
                out.append(
                    CorpusMessage(
                        platform="copilot",
                        channel_type="ai",
                        room_id=f"copilot_{sid}",
                        room_name=title,
                        ts=ts,
                        speaker_role="ai",
                        speaker_name="Copilot",
                        text=rtxt,
                        source_file=str(fp),
                    )
                )
    return out
