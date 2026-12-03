"""
Unified Offline Digital-Twin Corpus ETL Pipeline.
Scans raw_exports/ (ChatGPT, Claude, DeepSeek, Gemini Takeout, Meta IG/FB/Messenger,
Discord, LINE) + optional local Desktop AI (Cursor, Antigravity, Codex, VS Code Copilot),
deduplicates via SQLite + FTS5, and emits JSONL (full & self-only) + Git-friendly Markdown.
"""

from __future__ import annotations

import argparse
import json
import sqlite3
import zipfile
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Set

from parsers.ai_parsers import detect_ai_json_platform, parse_ai_json
from parsers.common import CorpusMessage, MediaStore, sanitize_name
from parsers.desktop_ai_parser import scan_desktop_ai
from parsers.discord_parser import (
    is_discord_exporter_json,
    parse_discord_data_package_zip,
    parse_discord_exporter_json,
)
from parsers.line_parser import is_line_txt, parse_line_txt
from parsers.meta_parser import is_meta_message_json, parse_meta_json
from parsers.takeout_parser import is_takeout_zip, parse_takeout_dir, parse_takeout_zip


def init_corpus_db(db_path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS messages (
            uid TEXT PRIMARY KEY,
            platform TEXT NOT NULL,
            channel_type TEXT NOT NULL,
            room_id TEXT NOT NULL,
            room_name TEXT NOT NULL,
            ts TEXT NOT NULL,
            speaker_role TEXT NOT NULL,
            speaker_name TEXT NOT NULL,
            text TEXT NOT NULL,
            media_json TEXT DEFAULT '[]',
            source_file TEXT DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_msg_room_ts ON messages(platform, room_id, ts);
        CREATE INDEX IF NOT EXISTS idx_msg_role ON messages(speaker_role);

        CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
            uid UNINDEXED,
            platform,
            room_name,
            speaker_role,
            speaker_name,
            text,
            tokenize='unicode61'
        );
        """
    )
    return conn


def ingest_zip(
    zip_path: Path,
    self_names: Set[str],
    media_store: MediaStore,
) -> List[CorpusMessage]:
    out: List[CorpusMessage] = []
    with zipfile.ZipFile(zip_path) as zf:
        names = zf.namelist()
        name_set = set(names)
        zip_index = {Path(n).name: n for n in names if not n.endswith("/")}

        # 1) Check if Discord Official Data Package or Google Takeout Archive
        if any(n.lower().endswith("messages/index.json") or "/messages.csv" in n.lower() for n in names):
            out.extend(parse_discord_data_package_zip(zf, str(zip_path)))

        takeout_zip = is_takeout_zip(names)
        if takeout_zip:
            out.extend(parse_takeout_zip(zf, str(zip_path), media_store))

        # 2) Inspect JSON files inside ZIP (ChatGPT, Claude, DeepSeek, Qwen, Gemini Takeout JSON, Meta IG/FB/Messenger, DiscordChatExporter)
        for n in names:
            if not n.lower().endswith(".json") or Path(n).name.startswith("."):
                continue
            low = n.lower()
            if low.endswith("messages/index.json") or low.endswith("/messages.json"):
                continue
            if takeout_zip and not any(k in low for k in ("activity", "我的活動", "gemini")):
                continue
            try:
                raw_text = zf.read(n).decode("utf-8", errors="ignore")
                data = json.loads(raw_text)
            except Exception:
                continue

            if detect_ai_json_platform(data):
                out.extend(parse_ai_json(data, f"{zip_path}::{n}", media_store, zf=zf, zip_index=zip_index, zip_paths=names))
            elif is_meta_message_json(data):
                out.extend(parse_meta_json(data, f"{zip_path}::{n}", self_names, media_store, zf=zf, zip_namelist=name_set))
            elif is_discord_exporter_json(data):
                out.extend(parse_discord_exporter_json(data, f"{zip_path}::{n}", self_names))

        # 3) Inspect LINE .txt files inside ZIP if any
        for n in names:
            if not n.lower().endswith(".txt"):
                continue
            try:
                content = zf.read(n).decode("utf-8-sig", errors="ignore")
                if is_line_txt(content[:500], Path(n).name):
                    # Write to temp path-like parsing via memory helper
                    import tempfile

                    with tempfile.TemporaryDirectory() as td:
                        tf = Path(td) / Path(n).name
                        tf.write_text(content, encoding="utf-8")
                        out.extend(parse_line_txt(tf, self_names))
            except Exception:
                continue
    return out


def scan_raw_exports(
    raw_dir: Path,
    self_names: Set[str],
    media_store: MediaStore,
) -> List[CorpusMessage]:
    all_msgs: List[CorpusMessage] = []
    if not raw_dir.exists():
        return all_msgs

    # Handle unpacked Takeout/ directories if present directly under raw_exports/
    takeout_roots: Set[Path] = set()
    for d in sorted(raw_dir.rglob("Takeout")):
        if d.is_dir():
            takeout_roots.add(d.parent)
            try:
                all_msgs.extend(parse_takeout_dir(d.parent, media_store))
            except Exception as exc:
                print(f"[WARN] 略過 Takeout 目錄 {d}: {exc}")

    for fp in sorted(raw_dir.rglob("*")):
        if not fp.is_file() or fp.name.startswith(".") or fp.name == "PUT_EXPORTS_HERE.txt":
            continue
        if any(fp.is_relative_to(tr / "Takeout") for tr in takeout_roots):
            continue
        sfx = fp.suffix.lower()
        try:
            if sfx == ".zip":
                all_msgs.extend(ingest_zip(fp, self_names, media_store))
            elif sfx == ".json":
                data = json.loads(fp.read_text(encoding="utf-8", errors="ignore"))
                if detect_ai_json_platform(data):
                    all_msgs.extend(parse_ai_json(data, str(fp), media_store))
                elif is_meta_message_json(data):
                    all_msgs.extend(parse_meta_json(data, str(fp), self_names, media_store, base_dir=raw_dir))
                elif is_discord_exporter_json(data):
                    all_msgs.extend(parse_discord_exporter_json(data, str(fp), self_names))
            elif sfx == ".txt":
                head = fp.read_text(encoding="utf-8-sig", errors="ignore")[:500]
                if is_line_txt(head, fp.name):
                    all_msgs.extend(parse_line_txt(fp, self_names))
        except Exception as exc:
            print(f"[WARN] 略過檔案 {fp.name}: {exc}")

    return all_msgs


def upsert_messages(conn: sqlite3.Connection, msgs: List[CorpusMessage]) -> Dict[str, int]:
    inserted = 0
    deduped = 0
    with conn:
        for m in msgs:
            uid = m.compute_uid()
            cur = conn.execute(
                """
                INSERT OR IGNORE INTO messages
                (uid, platform, channel_type, room_id, room_name, ts, speaker_role, speaker_name, text, media_json, source_file)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    uid,
                    m.platform,
                    m.channel_type,
                    m.room_id,
                    m.room_name,
                    m.ts,
                    m.speaker_role,
                    m.speaker_name,
                    m.text,
                    json.dumps(m.media, ensure_ascii=False),
                    m.source_file,
                ),
            )
            if cur.rowcount > 0:
                inserted += 1
                conn.execute(
                    "INSERT INTO messages_fts (uid, platform, room_name, speaker_role, speaker_name, text) VALUES (?, ?, ?, ?, ?, ?)",
                    (uid, m.platform, m.room_name, m.speaker_role, m.speaker_name, m.text),
                )
            else:
                deduped += 1
    return {"inserted": inserted, "deduplicated": deduped}


def export_artifacts(conn: sqlite3.Connection, out_dir: Path) -> Dict[str, Any]:
    rows = conn.execute(
        "SELECT * FROM messages ORDER BY platform, room_id, ts ASC, rowid ASC"
    ).fetchall()

    # 1) Write corpus_all.jsonl and corpus_self_only.jsonl
    all_jsonl = out_dir / "corpus_all.jsonl"
    self_jsonl = out_dir / "corpus_self_only.jsonl"

    by_platform: Dict[str, Dict[str, int]] = defaultdict(
        lambda: {"total": 0, "self": 0, "other": 0, "ai": 0, "activity": 0, "chars_self": 0}
    )
    room_groups: Dict[tuple, List[sqlite3.Row]] = defaultdict(list)

    with all_jsonl.open("w", encoding="utf-8") as f_all, self_jsonl.open("w", encoding="utf-8") as f_self:
        last_non_self_by_room: Dict[tuple, str] = {}
        for r in rows:
            media = json.loads(r["media_json"] or "[]")
            rec = {
                "uid": r["uid"],
                "ts": r["ts"],
                "platform": r["platform"],
                "channel_type": r["channel_type"],
                "room_id": r["room_id"],
                "room_name": r["room_name"],
                "speaker_role": r["speaker_role"],
                "speaker_name": r["speaker_name"],
                "text": r["text"],
                "media": [m.get("relpath") for m in media if m.get("relpath")],
            }
            f_all.write(json.dumps(rec, ensure_ascii=False) + "\n")

            key = (r["channel_type"], r["platform"], r["room_id"])
            room_groups[key].append(r)

            st = by_platform[r["platform"]]
            st["total"] += 1
            if r["speaker_role"] in ("self", "other", "ai", "activity"):
                st[r["speaker_role"]] += 1

            if r["speaker_role"] == "self":
                st["chars_self"] += len(r["text"])
                self_rec = {
                    "uid": r["uid"],
                    "ts": r["ts"],
                    "platform": r["platform"],
                    "channel_type": r["channel_type"],
                    "room_name": r["room_name"],
                    "prompt_context": last_non_self_by_room.get(key, ""),
                    "self_text": r["text"],
                }
                f_self.write(json.dumps(self_rec, ensure_ascii=False) + "\n")
            else:
                if r["text"].strip():
                    last_non_self_by_room[key] = r["text"][:1000]

    # 2) Write Git-friendly Markdown (Social split by Room + YYYY-MM; AI by platform + YYYY-MM_title)
    md_root = out_dir / "markdown"
    for (ctype, platform, room_id), rlist in room_groups.items():
        room_name = rlist[0]["room_name"]
        safe_room = sanitize_name(room_name)

        if ctype in ("social", "activity"):
            by_month: Dict[str, List[sqlite3.Row]] = defaultdict(list)
            for r in rlist:
                ym = r["ts"][:7] if len(r["ts"]) >= 7 else "unknown_date"
                by_month[ym].append(r)
            for ym, mrows in by_month.items():
                md_dir = md_root / ctype / platform / safe_room
                md_dir.mkdir(parents=True, exist_ok=True)
                _write_md_file(md_dir / f"{ym}.md", platform, room_name, ym, mrows, rel_prefix="../../../../")
        else:
            first_ym = rlist[0]["ts"][:7] if len(rlist[0]["ts"]) >= 7 else "undated"
            id_tail = room_id
            for pfx in ("gemini_app_", "gemini_ws_conversation_", "gemini_ws_", "notebooklm_chat_"):
                if id_tail.startswith(pfx):
                    id_tail = id_tail[len(pfx) :]
                    break
            short_id = sanitize_name(id_tail, 10)
            md_dir = md_root / "ai" / platform
            md_dir.mkdir(parents=True, exist_ok=True)
            _write_md_file(
                md_dir / f"{first_ym}_{safe_room}_{short_id}.md",
                platform,
                room_name,
                first_ym,
                rlist,
                rel_prefix="../../../",
            )

    stats = {
        "generated_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        "total_messages": len(rows),
        "total_self_messages": sum(v["self"] for v in by_platform.values()),
        "total_self_chars": sum(v["chars_self"] for v in by_platform.values()),
        "by_platform": dict(by_platform),
    }
    (out_dir / "stats.json").write_text(json.dumps(stats, ensure_ascii=False, indent=2), encoding="utf-8")
    return stats


def _write_md_file(
    target: Path,
    platform: str,
    room_name: str,
    period: str,
    rows: List[sqlite3.Row],
    rel_prefix: str,
) -> None:
    lines = [
        "---",
        f'platform: "{platform}"',
        f'room: "{room_name.replace(chr(34), "")}"',
        f'period: "{period}"',
        f"messages: {len(rows)}",
        "---",
        "",
        f"# {room_name} ({platform} · {period})",
        "",
    ]
    for r in rows:
        role_tag = f"[{r['speaker_role']}]"
        ts_str = r["ts"][:19].replace("T", " ") if r["ts"] else ""
        lines.append(f"### {r['speaker_name']} {role_tag} · `{ts_str}`")
        lines.append("")
        if r["text"]:
            lines.append(r["text"])
            lines.append("")
        for m in json.loads(r["media_json"] or "[]"):
            rel = m.get("relpath", "")
            if not rel:
                continue
            mime = str(m.get("mime", ""))
            link = f"{rel_prefix}{rel}"
            if mime.startswith("image/"):
                lines.append(f"![{m.get('orig_name', 'image')}]({link})")
            else:
                lines.append(f"[{m.get('orig_name', 'media')}]({link})")
            lines.append("")
    target.write_text("\n".join(lines).rstrip() + "\n", encoding="utf-8")


def scan_ai_archive(
    archive_dir: Path,
    media_store: MediaStore,
    skip_desktop: bool = True,
) -> List[CorpusMessage]:
    """Ingest web conversations archived by AI Archive Suite (AI_Archive/*/raw.json)."""
    out: List[CorpusMessage] = []
    if not archive_dir.exists() or not archive_dir.is_dir():
        return out
    for fp in sorted(archive_dir.rglob("raw.json")):
        if "_assets" in fp.parts:
            continue
        try:
            data = json.loads(fp.read_text(encoding="utf-8", errors="ignore"))
            if detect_ai_json_platform(data) == "ai_archive":
                out.extend(
                    parse_ai_json(
                        data,
                        str(fp),
                        media_store,
                        archive_root=archive_dir,
                        skip_ai_archive_desktop=skip_desktop,
                    )
                )
        except Exception as exc:
            print(f"[WARN] 略過 AI Archive 檔 {fp}: {exc}")
    return out


def run_pipeline(config_path: Path) -> Dict[str, Any]:
    base_dir = config_path.resolve().parent
    cfg = json.loads(config_path.read_text(encoding="utf-8"))

    raw_dir = Path(cfg.get("raw_exports_dir", "raw_exports"))
    if not raw_dir.is_absolute():
        raw_dir = base_dir / raw_dir

    out_dir = Path(cfg.get("output_dir", "Corpus_Output"))
    if not out_dir.is_absolute():
        out_dir = base_dir / out_dir
    out_dir.mkdir(parents=True, exist_ok=True)

    self_names = {str(n).strip().lower() for n in (cfg.get("self_names") or []) if str(n).strip()}
    media_store = MediaStore(
        out_dir / "_media",
        convert_webp=bool(cfg.get("convert_images_to_webp", True)),
        webp_quality=int(cfg.get("webp_quality", 88)),
    )

    msgs = scan_raw_exports(raw_dir, self_names, media_store)
    if cfg.get("include_desktop_ai", True):
        msgs.extend(scan_desktop_ai(cfg.get("desktop_paths") or {}, media_store))
    ai_archive_cfg = str(cfg.get("ai_archive_dir") or "").strip()
    if ai_archive_cfg:
        ai_archive_path = Path(ai_archive_cfg).expanduser()
        if not ai_archive_path.is_absolute():
            ai_archive_path = base_dir / ai_archive_path
        msgs.extend(
            scan_ai_archive(
                ai_archive_path,
                media_store,
                skip_desktop=not bool(cfg.get("include_ai_archive_desktop", False)),
            )
        )

    conn = init_corpus_db(out_dir / "corpus.db")
    ingest_res = upsert_messages(conn, msgs)
    stats = export_artifacts(conn, out_dir)
    conn.close()

    return {"ingest": ingest_res, "stats": stats, "output_dir": str(out_dir)}


def main() -> None:
    parser = argparse.ArgumentParser(description="Build unified digital-twin corpus from official AI & Social exports.")
    parser.add_argument("--config", default=str(Path(__file__).resolve().parent / "config.json"), help="Path to config.json")
    args = parser.parse_args()

    res = run_pipeline(Path(args.config))
    print("=== 語料庫建置完成 ===")
    print(f"本次新增：{res['ingest']['inserted']} 則 | 重複略過：{res['ingest']['deduplicated']} 則")
    print(f"累計總訊息：{res['stats']['total_messages']} 則（其中本人發言：{res['stats']['total_self_messages']} 則，共 {res['stats']['total_self_chars']:,} 字）")
    print(f"輸出位置：{res['output_dir']}")


if __name__ == "__main__":
    main()
