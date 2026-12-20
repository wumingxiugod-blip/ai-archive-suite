import fs from "node:fs";
import path from "node:path";

/**
 * M5(c): Zero-dependency Python 3 standard-library restore tool written to
 * `AI_Archive/_tools/standalone_restore.py`.
 * Decades later, even without Node.js, npm, or Life Archive Suite installed, any machine with
 * Python 3 can rebuild `rebuilt.sqlite` (conversations + messages tables) and/or CSV exports
 * directly from `raw.json` (with fallback to `conversation.md`).
 */
export const STANDALONE_RESTORE_PY = `#!/usr/bin/env python3
"""
Life Archive Suite — Standalone Zero-Dependency Restore Tool (Python 3 stdlib only)

Reads every conversation folder under an AI_Archive directory (skipping all top-level
underscore directories such as _assets, _imports_raw, _user_metadata, _versions, etc.),
parses raw.json (or falls back to conversation.md), and writes:
  1. SQLite database (conversations & messages tables, plus people & life_stages if present)
  2. Optional CSV files (conversations.csv & messages.csv)

Usage:
  python3 _tools/standalone_restore.py [archive_dir] [--db rebuilt.sqlite] [--csv out_csv_dir]
"""

import argparse
import csv
import hashlib
import json
import os
import re
import sqlite3
import sys
from pathlib import Path


# W6: Windows consoles default to cp1252, which cannot encode non-ASCII output
# (the JSON summary and PARSE_WARNING lines contain Chinese parse_warnings).
# Force UTF-8 on stdout/stderr so the tool never crashes on print() on
# Windows; on UTF-8 systems this is a no-op. Guarded: old Pythons without
# TextIOWrapper.reconfigure() simply keep their default encoding.
try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass


def short_hash(value: str, length: int = 16) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:length]


def discover_conversation_dirs(archive_dir: Path):
    """Walk archive_dir skipping all top-level directories starting with '_'."""
    found = []
    if not archive_dir.is_dir():
        return found

    def walk(cur: Path, rel_prefix: str):
        try:
            entries = sorted(cur.iterdir(), key=lambda p: p.name)
        except OSError:
            return
        has_raw = False
        has_md = False
        subdirs = []
        for entry in entries:
            if entry.is_file():
                if entry.name == "raw.json":
                    has_raw = True
                elif entry.name == "conversation.md":
                    has_md = True
            elif entry.is_dir():
                # Skip all top-level underscore directories (Section 2 rule)
                if not rel_prefix and entry.name.startswith("_"):
                    continue
                subdirs.append(entry)
        if rel_prefix and (has_raw or has_md):
            found.append((cur, rel_prefix, has_raw, has_md))
            return
        for sd in subdirs:
            next_rel = f"{rel_prefix}/{sd.name}" if rel_prefix else sd.name
            walk(sd, next_rel)

    walk(archive_dir, "")
    return found


def normalize_message(raw_msg: dict, fallback_seq: int, is_deleted: int = 0):
    content_md = str(raw_msg.get("content_md") or raw_msg.get("content") or "").strip()
    attachments = raw_msg.get("attachments")
    if not isinstance(attachments, list):
        attachments = []
    if not content_md and len(attachments) == 0:
        return None
    role = str(raw_msg.get("role") or "assistant").strip().lower()
    speaker = str(raw_msg.get("speaker") or "").strip()
    created_at = str(raw_msg.get("created_at") or raw_msg.get("first_seen_at") or "")
    first_seen_at = str(raw_msg.get("first_seen_at") or created_at)
    last_seen_at = str(raw_msg.get("last_seen_at") or first_seen_at)
    seq_val = raw_msg.get("seq")
    seq = int(seq_val) if isinstance(seq_val, (int, float)) else fallback_seq
    return {
        "seq": seq,
        "role": role,
        "speaker": speaker,
        "content_md": content_md,
        "created_at": created_at,
        "first_seen_at": first_seen_at,
        "last_seen_at": last_seen_at,
        "timestamp_source": "captured" if raw_msg.get("timestamp_source") == "captured" else "source",
        "model_name": str(raw_msg.get("model_name") or ""),
        "attachments_json": json.dumps(attachments, ensure_ascii=False),
        "is_deleted": is_deleted,
        "deleted_at": str(raw_msg.get("deleted_at") or "") if is_deleted else "",
    }


def parse_raw_json(file_path: Path, folder_relpath: str):
    data = json.loads(file_path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        return None
    parts = folder_relpath.split("/")
    platform = str(data.get("platform") or (parts[0] if parts else "unknown")).strip().lower()
    account_id = str(data.get("account_id") or "default").strip() or "default"
    title = str(data.get("title") or file_path.parent.name)
    external_id = str(data.get("external_id") or "").strip() or short_hash(
        f"{platform}:{account_id}:{folder_relpath}", 16
    )

    messages = []
    for raw_m in data.get("messages") or []:
        if isinstance(raw_m, dict):
            norm = normalize_message(raw_m, len(messages), is_deleted=0)
            if norm:
                messages.append(norm)

    deleted_messages = []
    for raw_dm in data.get("deleted_messages") or []:
        if isinstance(raw_dm, dict):
            norm = normalize_message(raw_dm, len(deleted_messages), is_deleted=1)
            if norm:
                deleted_messages.append(norm)

    if not messages and not deleted_messages:
        return None

    created_at = str(data.get("created_at") or (messages[0]["created_at"] if messages else ""))
    updated_at = str(data.get("updated_at") or created_at)

    return {
        "folder_relpath": folder_relpath,
        "platform": platform,
        "account_id": account_id,
        "external_id": external_id,
        "title": title,
        "url": str(data.get("url") or ""),
        "source_type": str(data.get("source_type") or "import"),
        "model_name": str(data.get("model_name") or ""),
        "created_at": created_at,
        "updated_at": updated_at,
        "is_deleted": 1 if data.get("is_deleted") else 0,
        "deleted_at": str(data.get("deleted_at") or ""),
        "messages": messages,
        "deleted_messages": deleted_messages,
    }


def unquote_yaml(val: str) -> str:
    s = val.strip()
    if (s.startswith('"') and s.endswith('"')) or (s.startswith("'") and s.endswith("'")):
        return s[1:-1].replace('\\\\"', '"').replace("\\\\\\\\", "\\\\")
    return s


def parse_markdown(file_path: Path, folder_relpath: str):
    # R8(a): Open with newline="" so \\r\\n inside message bodies is preserved verbatim
    with file_path.open("r", encoding="utf-8", newline="") as f:
        text = f.read()
    frontmatter = {}
    body = text
    m = re.match(r"^---\\r?\\n([\\s\\S]*?)\\r?\\n---\\r?\\n?([\\s\\S]*)$", text)
    if m:
        for line in m.group(1).splitlines():
            if ":" in line:
                k, v = line.split(":", 1)
                if k.strip():
                    frontmatter[k.strip()] = unquote_yaml(v)
        body = m.group(2)

    parts = folder_relpath.split("/")
    platform = str(frontmatter.get("platform") or (parts[0] if parts else "unknown")).strip().lower()
    account_id = str(frontmatter.get("account_id") or "default").strip() or "default"
    title = frontmatter.get("title") or file_path.parent.name
    external_id = frontmatter.get("external_id") or short_hash(
        f"{platform}:{account_id}:{folder_relpath}", 16
    )
    created_at = frontmatter.get("created_at") or ""
    updated_at = frontmatter.get("updated_at") or created_at

    sections = re.split(r"(?m)^## ", body)[1:]
    messages = []
    parse_warnings = []
    prev_explicit_ts = ""
    ignored_headings = (
        "Model & Settings",
        "Alternate Branches",
        "Deleted Messages Archive",
        "已刪除訊息封存",
        "模型與設定",
    )

    for sec in sections:
        if "\\n" in sec:
            heading_raw, content_raw = sec.split("\\n", 1)
        else:
            heading_raw, content_raw = sec, ""
        heading = heading_raw.rstrip("\\r").strip()
        if any(heading.startswith(ih) for ih in ignored_headings):
            continue

        # Parse speaker & optional timestamp from heading parts
        h_parts = [p.strip() for p in heading.split(" · ")]
        label = h_parts[0] if h_parts and h_parts[0] else "assistant"
        msg_ts = created_at
        has_explicit_ts = False
        ts_source = "source"
        model_name = ""
        for part in h_parts[1:]:
            ts_m = re.match(r"^\`(\\d{4}-\\d{2}-\\d{2}[^\`]*)\`(?:\\s*\\((captured)\\))?", part)
            if ts_m:
                msg_ts = ts_m.group(1)
                has_explicit_ts = True
                if ts_m.group(2) == "captured":
                    ts_source = "captured"
            else:
                mod_m = re.match(r"^\`([^\`]+)\`$", part)
                if mod_m and not model_name:
                    model_name = mod_m.group(1)

        if has_explicit_ts:
            if prev_explicit_ts and msg_ts < prev_explicit_ts:
                parse_warnings.append(
                    f"訊息時間倒退（{msg_ts} < {prev_explicit_ts}，疑似內文含 ## 標題樣式行遭降級解析誤切）"
                )
            prev_explicit_ts = msg_ts

        # Strip only separator blank lines / trailing horizontal rule while preserving internal \\r\\n verbatim
        content = re.sub(r"\\r?\\n---[ \\t]*\\r?\\n?$", "", content_raw)
        content = content.strip(" \\t\\r\\n")
        if not content:
            parse_warnings.append(
                f"空白訊息區段（標題「{heading[:60]}」後無內文，疑似內文含 ## 標題樣式行遭降級解析誤切）"
            )
            continue

        role = "assistant"
        speaker = label
        lower_h = label.lower()
        if lower_h in ("user", "me") or "user" in lower_h or label.startswith("我") or label.startswith("使用者"):
            role = "user"
        elif "system" in lower_h:
            role = "system"
        messages.append(
            {
                "seq": len(messages),
                "role": role,
                "speaker": speaker,
                "content_md": content,
                "created_at": msg_ts,
                "first_seen_at": msg_ts,
                "last_seen_at": msg_ts or updated_at,
                "timestamp_source": ts_source,
                "model_name": model_name,
                "attachments_json": "[]",
                "is_deleted": 0,
                "deleted_at": "",
            }
        )

    if not messages:
        return None

    return {
        "folder_relpath": folder_relpath,
        "platform": platform,
        "account_id": account_id,
        "external_id": external_id,
        "title": title,
        "url": frontmatter.get("url") or "",
        "source_type": frontmatter.get("source_type") or "markdown",
        "model_name": frontmatter.get("model_name") or "",
        "created_at": created_at,
        "updated_at": updated_at,
        "is_deleted": 1 if frontmatter.get("is_deleted") == "true" else 0,
        "deleted_at": frontmatter.get("deleted_at") or "",
        "messages": messages,
        "deleted_messages": [],
        "parse_warnings": parse_warnings,
    }


def write_sqlite(db_path: Path, conversations: list, archive_dir: Path):
    if db_path.exists():
        db_path.unlink()
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    try:
        cur = conn.cursor()
        cur.executescript(
            """
            CREATE TABLE conversations (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              platform TEXT NOT NULL,
              account_id TEXT NOT NULL,
              external_id TEXT NOT NULL,
              title TEXT NOT NULL,
              url TEXT NOT NULL,
              source_type TEXT NOT NULL,
              model_name TEXT NOT NULL,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL,
              is_deleted INTEGER NOT NULL DEFAULT 0,
              deleted_at TEXT NOT NULL DEFAULT '',
              message_count INTEGER NOT NULL DEFAULT 0,
              deleted_message_count INTEGER NOT NULL DEFAULT 0,
              folder_relpath TEXT NOT NULL
            );

            CREATE TABLE messages (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              conversation_id INTEGER NOT NULL,
              seq INTEGER NOT NULL,
              role TEXT NOT NULL,
              speaker TEXT NOT NULL,
              content_md TEXT NOT NULL,
              created_at TEXT NOT NULL,
              first_seen_at TEXT NOT NULL,
              last_seen_at TEXT NOT NULL,
              timestamp_source TEXT NOT NULL,
              model_name TEXT NOT NULL,
              attachments_json TEXT NOT NULL,
              is_deleted INTEGER NOT NULL DEFAULT 0,
              deleted_at TEXT NOT NULL DEFAULT '',
              FOREIGN KEY (conversation_id) REFERENCES conversations(id)
            );

            CREATE INDEX idx_messages_conv ON messages(conversation_id, seq);
            CREATE INDEX idx_conversations_platform ON conversations(platform, created_at);
            """
        )

        for conv in conversations:
            cur.execute(
                """
                INSERT INTO conversations (
                  platform, account_id, external_id, title, url, source_type, model_name,
                  created_at, updated_at, is_deleted, deleted_at, message_count,
                  deleted_message_count, folder_relpath
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    conv["platform"],
                    conv["account_id"],
                    conv["external_id"],
                    conv["title"],
                    conv["url"],
                    conv["source_type"],
                    conv["model_name"],
                    conv["created_at"],
                    conv["updated_at"],
                    conv["is_deleted"],
                    conv["deleted_at"],
                    len(conv["messages"]),
                    len(conv["deleted_messages"]),
                    conv["folder_relpath"],
                ),
            )
            conv_id = cur.lastrowid
            for msg in conv["messages"] + conv["deleted_messages"]:
                cur.execute(
                    """
                    INSERT INTO messages (
                      conversation_id, seq, role, speaker, content_md, created_at,
                      first_seen_at, last_seen_at, timestamp_source, model_name,
                      attachments_json, is_deleted, deleted_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        conv_id,
                        msg["seq"],
                        msg["role"],
                        msg["speaker"],
                        msg["content_md"],
                        msg["created_at"],
                        msg["first_seen_at"],
                        msg["last_seen_at"],
                        msg["timestamp_source"],
                        msg["model_name"],
                        msg["attachments_json"],
                        msg["is_deleted"],
                        msg["deleted_at"],
                    ),
                )

        # Also restore _user_metadata if present
        meta_dir = archive_dir / "_user_metadata"
        people_file = meta_dir / "people.json"
        if people_file.is_file():
            try:
                pdata = json.loads(people_file.read_text(encoding="utf-8"))
                cur.execute(
                    """
                    CREATE TABLE IF NOT EXISTS people (
                      id INTEGER PRIMARY KEY,
                      display_name TEXT NOT NULL,
                      note TEXT NOT NULL,
                      is_self INTEGER NOT NULL,
                      aliases_json TEXT NOT NULL
                    )
                    """
                )
                for p in pdata.get("people") or []:
                    cur.execute(
                        "INSERT OR REPLACE INTO people (id, display_name, note, is_self, aliases_json) VALUES (?, ?, ?, ?, ?)",
                        (
                            int(p.get("id", 0)),
                            str(p.get("display_name", "")),
                            str(p.get("note", "")),
                            1 if p.get("is_self") else 0,
                            json.dumps(p.get("aliases") or [], ensure_ascii=False),
                        ),
                    )
            except Exception:
                pass

        stages_file = meta_dir / "life_stages.json"
        if stages_file.is_file():
            try:
                sdata = json.loads(stages_file.read_text(encoding="utf-8"))
                cur.execute(
                    """
                    CREATE TABLE IF NOT EXISTS life_stages (
                      id INTEGER PRIMARY KEY,
                      name TEXT NOT NULL,
                      start_date TEXT NOT NULL,
                      end_date TEXT NOT NULL,
                      note TEXT NOT NULL,
                      color TEXT NOT NULL
                    )
                    """
                )
                for s in sdata.get("life_stages") or []:
                    cur.execute(
                        "INSERT OR REPLACE INTO life_stages (id, name, start_date, end_date, note, color) VALUES (?, ?, ?, ?, ?, ?)",
                        (
                            int(s.get("id", 0)),
                            str(s.get("name", "")),
                            str(s.get("start_date", "")),
                            str(s.get("end_date", "")),
                            str(s.get("note", "")),
                            str(s.get("color", "")),
                        ),
                    )
            except Exception:
                pass

        conn.commit()
    finally:
        conn.close()


def write_csv(csv_dir: Path, conversations: list):
    csv_dir.mkdir(parents=True, exist_ok=True)
    with (csv_dir / "conversations.csv").open("w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(
            [
                "id",
                "platform",
                "account_id",
                "external_id",
                "title",
                "created_at",
                "updated_at",
                "is_deleted",
                "message_count",
                "deleted_message_count",
                "folder_relpath",
            ]
        )
        for idx, c in enumerate(conversations, start=1):
            w.writerow(
                [
                    idx,
                    c["platform"],
                    c["account_id"],
                    c["external_id"],
                    c["title"],
                    c["created_at"],
                    c["updated_at"],
                    c["is_deleted"],
                    len(c["messages"]),
                    len(c["deleted_messages"]),
                    c["folder_relpath"],
                ]
            )

    with (csv_dir / "messages.csv").open("w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(
            [
                "conversation_id",
                "platform",
                "title",
                "seq",
                "role",
                "speaker",
                "created_at",
                "is_deleted",
                "content_md",
            ]
        )
        for idx, c in enumerate(conversations, start=1):
            for m in c["messages"] + c["deleted_messages"]:
                w.writerow(
                    [
                        idx,
                        c["platform"],
                        c["title"],
                        m["seq"],
                        m["role"],
                        m["speaker"],
                        m["created_at"],
                        m["is_deleted"],
                        m["content_md"],
                    ]
                )


def main():
    parser = argparse.ArgumentParser(description="Standalone Life Archive Suite restorer (Python 3 stdlib)")
    parser.add_argument(
        "archive_dir",
        nargs="?",
        default="",
        help="Path to AI_Archive directory (defaults to parent of _tools/)",
    )
    parser.add_argument(
        "--archive",
        default="",
        help="Optional explicit path to AI_Archive directory",
    )
    parser.add_argument(
        "--db",
        "--out",
        dest="db",
        default="rebuilt.sqlite",
        help="Output SQLite file path (default: rebuilt.sqlite in current directory)",
    )
    parser.add_argument(
        "--csv",
        default="",
        help="Optional directory path to export conversations.csv and messages.csv",
    )
    args = parser.parse_args()

    resolved_archive_arg = args.archive or args.archive_dir or str(Path(__file__).resolve().parent.parent)
    archive_dir = Path(resolved_archive_arg).resolve()
    if not archive_dir.is_dir():
        print(f"ERROR: Archive directory not found: {archive_dir}", file=sys.stderr)
        sys.exit(1)

    dirs = discover_conversation_dirs(archive_dir)
    conversations = []
    errors = []

    for conv_dir, relpath, has_raw, has_md in dirs:
        parsed = None
        try:
            if has_raw:
                parsed = parse_raw_json(conv_dir / "raw.json", relpath)
            elif has_md:
                parsed = parse_markdown(conv_dir / "conversation.md", relpath)
        except Exception as exc:
            errors.append(f"{relpath}: {exc}")
            if has_raw and has_md:
                try:
                    parsed = parse_markdown(conv_dir / "conversation.md", relpath)
                except Exception as exc2:
                    errors.append(f"{relpath} (md fallback): {exc2}")
        if parsed:
            conversations.append(parsed)

    total_active_msgs = sum(len(c["messages"]) for c in conversations)
    total_deleted_msgs = sum(len(c["deleted_messages"]) for c in conversations)
    parse_warnings = [
        {"folder_relpath": c["folder_relpath"], "warnings": c["parse_warnings"]}
        for c in conversations
        if c.get("parse_warnings")
    ]

    if args.db:
        write_sqlite(Path(args.db).resolve(), conversations, archive_dir)
    if args.csv:
        write_csv(Path(args.csv).resolve(), conversations)

    summary = {
        "archive_dir": str(archive_dir),
        "conversations": len(conversations),
        "active_messages": total_active_msgs,
        "deleted_messages": total_deleted_msgs,
        "errors": len(errors),
        "parse_warnings": parse_warnings,
        "db_path": str(Path(args.db).resolve()) if args.db else "",
        "csv_dir": str(Path(args.csv).resolve()) if args.csv else "",
    }
    print(json.dumps(summary, ensure_ascii=False))
    if errors:
        for e in errors[:10]:
            print(f"WARN: {e}", file=sys.stderr)
    if parse_warnings:
        for pw in parse_warnings[:10]:
            print(f"PARSE_WARNING ({pw['folder_relpath']}): {'; '.join(pw['warnings'])}", file=sys.stderr)


if __name__ == "__main__":
    main()
`;

/**
 * Writes `AI_Archive/_tools/standalone_restore.py` atomically if missing or changed.
 */
export function writeStandaloneRestoreTool(archiveDir: string): string {
  const toolsDir = path.join(path.resolve(archiveDir), "_tools");
  fs.mkdirSync(toolsDir, { recursive: true });
  const targetPath = path.join(toolsDir, "standalone_restore.py");
  if (fs.existsSync(targetPath)) {
    try {
      const existing = fs.readFileSync(targetPath, "utf8");
      if (existing === STANDALONE_RESTORE_PY) {
        return targetPath;
      }
    } catch {
      // Rewrite below
    }
  }
  const tmpPath = `${targetPath}.tmp_${process.pid}_${Date.now()}`;
  fs.writeFileSync(tmpPath, STANDALONE_RESTORE_PY, "utf8");
  fs.renameSync(tmpPath, targetPath);
  try {
    fs.chmodSync(targetPath, 0o755);
  } catch {
    // Ignore on Windows
  }
  return targetPath;
}
