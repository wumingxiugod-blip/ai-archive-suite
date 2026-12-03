"""Dual-track storage engine: SQLite (with FTS5) + Markdown/JSON + SHA-256 deduplicated assets."""

from __future__ import annotations

import base64
import hashlib
import io
import json
import mimetypes
import re
import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Tuple

try:
    from PIL import Image

    PIL_AVAILABLE = True
except Exception:
    PIL_AVAILABLE = False


PLATFORM_LABELS = {
    "google_ai": "Google AI Mode",
    "chatgpt": "ChatGPT",
    "qwen": "Qwen",
    "claude": "Claude",
    "grok": "Grok",
    "cursor": "Cursor",
    "gemini": "Gemini",
    "antigravity": "Antigravity",
    "codex": "Codex",
    "deepseek": "DeepSeek",
    "kimi": "Kimi",
    "copilot": "Copilot",
}


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def sanitize_filename(name: str, max_len: int = 48) -> str:
    cleaned = re.sub(r'[\\/:*?"<>|\r\n\t]+', "_", (name or "untitled").strip())
    cleaned = re.sub(r"\s+", "_", cleaned).strip("._ ")
    if not cleaned:
        cleaned = "untitled"
    return cleaned[:max_len]


def short_hash(value: str, length: int = 8) -> str:
    return hashlib.sha256(value.encode("utf-8", errors="ignore")).hexdigest()[:length]


def _guess_extension(mime: str, filename: str = "") -> str:
    if filename and "." in filename:
        ext = filename.rsplit(".", 1)[-1].lower()
        if 1 <= len(ext) <= 5 and ext.isalnum():
            return f".{ext}"
    ext = mimetypes.guess_extension(mime or "") or ".bin"
    if ext == ".jpe":
        ext = ".jpg"
    return ext


class ArchiveStorage:
    """Thread-safe SQLite + Markdown + deduplicated asset storage."""

    def __init__(
        self,
        archive_dir: str | Path,
        convert_images_to_webp: bool = True,
        webp_quality: int = 88,
        save_raw_json: bool = True,
    ) -> None:
        self.archive_dir = Path(archive_dir)
        self.archive_dir.mkdir(parents=True, exist_ok=True)
        self.assets_dir = self.archive_dir / "_assets"
        self.assets_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self.archive_dir / "archive.db"

        self.convert_images_to_webp = convert_images_to_webp
        self.webp_quality = webp_quality
        self.save_raw_json = save_raw_json
        self._lock = threading.RLock()

        self._init_db()

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(str(self.db_path), timeout=30, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA journal_mode=WAL;")
            conn.execute("PRAGMA foreign_keys=ON;")
            with conn:
                yield conn
        finally:
            conn.close()

    def _init_db(self) -> None:
        with self._lock, self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS conversations (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    platform TEXT NOT NULL,
                    external_id TEXT NOT NULL,
                    title TEXT NOT NULL,
                    url TEXT DEFAULT '',
                    source_type TEXT DEFAULT 'web',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    message_count INTEGER DEFAULT 0,
                    folder_relpath TEXT NOT NULL,
                    content_hash TEXT NOT NULL,
                    UNIQUE(platform, external_id)
                );

                CREATE TABLE IF NOT EXISTS messages (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    conversation_id INTEGER NOT NULL,
                    seq INTEGER NOT NULL,
                    role TEXT NOT NULL,
                    content_md TEXT NOT NULL,
                    created_at TEXT DEFAULT '',
                    attachments_json TEXT DEFAULT '[]',
                    msg_hash TEXT NOT NULL,
                    FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
                );

                CREATE INDEX IF NOT EXISTS idx_messages_conv
                    ON messages(conversation_id, seq);

                CREATE TABLE IF NOT EXISTS assets (
                    sha256 TEXT PRIMARY KEY,
                    relpath TEXT NOT NULL,
                    original_mime TEXT DEFAULT '',
                    stored_mime TEXT DEFAULT '',
                    width INTEGER DEFAULT 0,
                    height INTEGER DEFAULT 0,
                    size_bytes INTEGER DEFAULT 0,
                    created_at TEXT NOT NULL
                );

                CREATE VIRTUAL TABLE IF NOT EXISTS conversations_fts USING fts5(
                    conversation_id UNINDEXED,
                    platform,
                    title,
                    full_text,
                    tokenize='unicode61'
                );
                """
            )

    def store_asset_bytes(
        self,
        raw_bytes: bytes,
        mime: str = "image/png",
        filename: str = "",
        alt: str = "",
    ) -> Dict[str, Any]:
        """Deduplicate by SHA-256 of raw bytes, optionally compress to WebP, and store in _assets/."""
        if not raw_bytes:
            return {}

        digest = hashlib.sha256(raw_bytes).hexdigest()
        with self._lock, self._connect() as conn:
            existing = conn.execute(
                "SELECT sha256, relpath, original_mime, stored_mime, width, height, size_bytes FROM assets WHERE sha256 = ?",
                (digest,),
            ).fetchone()
            if existing:
                return {
                    "sha256": existing["sha256"],
                    "relpath": existing["relpath"],
                    "mime": existing["stored_mime"],
                    "width": existing["width"],
                    "height": existing["height"],
                    "size_bytes": existing["size_bytes"],
                    "alt": alt or filename or "image",
                    "deduplicated": True,
                }

        stored_bytes = raw_bytes
        stored_mime = mime or "application/octet-stream"
        ext = _guess_extension(stored_mime, filename)
        width, height = 0, 0

        is_convertible_image = (
            PIL_AVAILABLE
            and stored_mime.startswith("image/")
            and stored_mime not in ("image/svg+xml", "image/gif", "image/webp")
        )

        if PIL_AVAILABLE and stored_mime.startswith("image/") and stored_mime != "image/svg+xml":
            try:
                with Image.open(io.BytesIO(raw_bytes)) as img:
                    width, height = img.size
                    is_animated = getattr(img, "is_animated", False)
                    if self.convert_images_to_webp and is_convertible_image and not is_animated:
                        buf = io.BytesIO()
                        save_img = img
                        if save_img.mode not in ("RGB", "RGBA"):
                            save_img = save_img.convert("RGBA" if "A" in save_img.mode else "RGB")
                        save_img.save(buf, format="WEBP", quality=self.webp_quality, method=4)
                        webp_bytes = buf.getvalue()
                        if len(webp_bytes) < len(raw_bytes):
                            stored_bytes = webp_bytes
                            stored_mime = "image/webp"
                            ext = ".webp"
            except Exception:
                pass

        subdir = self.assets_dir / digest[:2]
        subdir.mkdir(parents=True, exist_ok=True)
        out_file = subdir / f"{digest}{ext}"
        if not out_file.exists():
            out_file.write_bytes(stored_bytes)

        relpath = f"_assets/{digest[:2]}/{digest}{ext}"
        now = utc_now_iso()

        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT OR IGNORE INTO assets
                (sha256, relpath, original_mime, stored_mime, width, height, size_bytes, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (digest, relpath, mime, stored_mime, width, height, len(stored_bytes), now),
            )

        return {
            "sha256": digest,
            "relpath": relpath,
            "mime": stored_mime,
            "width": width,
            "height": height,
            "size_bytes": len(stored_bytes),
            "alt": alt or filename or "image",
            "deduplicated": False,
        }

    def store_asset_data_url(
        self,
        data_url: str,
        filename: str = "",
        alt: str = "",
    ) -> Optional[Dict[str, Any]]:
        """Decode a data: URL or raw base64 payload and store it."""
        if not data_url:
            return None
        mime = "image/png"
        b64_part = data_url
        if data_url.startswith("data:"):
            match = re.match(r"^data:([^;]+);base64,(.*)$", data_url, re.DOTALL)
            if not match:
                return None
            mime = match.group(1).strip()
            b64_part = match.group(2)
        try:
            raw = base64.b64decode(b64_part, validate=False)
        except Exception:
            return None
        if not raw:
            return None
        return self.store_asset_bytes(raw, mime=mime, filename=filename, alt=alt)

    def upsert_conversation(
        self,
        platform: str,
        external_id: str,
        title: str,
        messages: List[Dict[str, Any]],
        url: str = "",
        source_type: str = "web",
        created_at: str = "",
        updated_at: str = "",
    ) -> Dict[str, Any]:
        """Insert or update a conversation, localize attachments, update FTS5, and write Markdown/JSON."""
        platform_key = re.sub(r"[^a-z0-9_]+", "_", platform.lower()).strip("_") or "unknown"
        ext_id = (external_id or "").strip() or short_hash(f"{platform_key}:{title}:{url}", 16)
        clean_title = (title or "Untitled Conversation").strip() or "Untitled Conversation"
        now = utc_now_iso()
        c_at = created_at or now
        u_at = updated_at or now

        normalized_msgs: List[Dict[str, Any]] = []
        for idx, msg in enumerate(messages):
            role = str(msg.get("role") or "assistant").strip().lower()
            content_md = str(msg.get("content") or msg.get("content_md") or "").strip()
            m_created = str(msg.get("created_at") or "")
            stored_attachments: List[Dict[str, Any]] = []

            for att in msg.get("attachments") or []:
                if not isinstance(att, dict):
                    continue
                meta = None
                if att.get("data_url"):
                    meta = self.store_asset_data_url(
                        att["data_url"],
                        filename=att.get("filename", ""),
                        alt=att.get("alt", ""),
                    )
                elif att.get("raw_bytes"):
                    meta = self.store_asset_bytes(
                        att["raw_bytes"],
                        mime=att.get("mime", "image/png"),
                        filename=att.get("filename", ""),
                        alt=att.get("alt", ""),
                    )
                elif att.get("local_path") and Path(att["local_path"]).exists():
                    lp = Path(att["local_path"])
                    mime = att.get("mime") or mimetypes.guess_type(lp.name)[0] or "application/octet-stream"
                    meta = self.store_asset_bytes(
                        lp.read_bytes(),
                        mime=mime,
                        filename=lp.name,
                        alt=att.get("alt", lp.name),
                    )
                elif att.get("relpath"):
                    meta = {
                        "sha256": att.get("sha256", ""),
                        "relpath": att["relpath"],
                        "mime": att.get("mime", "image/png"),
                        "alt": att.get("alt", "image"),
                    }
                if meta:
                    # Replace inline placeholder if present, e.g. [[ASSET:0]] or original URL
                    orig_url = att.get("original_url", "")
                    if orig_url and orig_url in content_md:
                        content_md = content_md.replace(orig_url, f"../../{meta['relpath']}")
                    stored_attachments.append(meta)

            if not content_md and not stored_attachments:
                continue

            msg_hash = short_hash(
                json.dumps(
                    {
                        "role": role,
                        "content_md": content_md,
                        "attachments": [a.get("sha256") or a.get("relpath") for a in stored_attachments],
                    },
                    ensure_ascii=False,
                    sort_keys=True,
                ),
                16,
            )
            normalized_msgs.append(
                {
                    "seq": len(normalized_msgs),
                    "role": role,
                    "content_md": content_md,
                    "created_at": m_created,
                    "attachments": stored_attachments,
                    "msg_hash": msg_hash,
                }
            )

        if not normalized_msgs:
            return {"status": "skipped", "reason": "no_messages"}

        content_hash = short_hash(
            json.dumps(
                {
                    "title": clean_title,
                    "msgs": [m["msg_hash"] for m in normalized_msgs],
                },
                ensure_ascii=False,
            ),
            24,
        )

        with self._lock, self._connect() as conn:
            existing = conn.execute(
                "SELECT id, folder_relpath, content_hash, created_at FROM conversations WHERE platform = ? AND external_id = ?",
                (platform_key, ext_id),
            ).fetchone()

            if existing and existing["content_hash"] == content_hash:
                return {
                    "status": "unchanged",
                    "conversation_id": existing["id"],
                    "platform": platform_key,
                    "folder_relpath": existing["folder_relpath"],
                    "message_count": len(normalized_msgs),
                }

            if existing:
                conv_id = existing["id"]
                folder_relpath = existing["folder_relpath"]
                c_at = existing["created_at"]
                conn.execute(
                    """
                    UPDATE conversations
                    SET title = ?, url = ?, source_type = ?, updated_at = ?,
                        message_count = ?, content_hash = ?
                    WHERE id = ?
                    """,
                    (clean_title, url, source_type, u_at, len(normalized_msgs), content_hash, conv_id),
                )
                conn.execute("DELETE FROM messages WHERE conversation_id = ?", (conv_id,))
                status = "updated"
            else:
                date_prefix = (c_at[:10] if len(c_at) >= 10 else now[:10])
                folder_name = f"{date_prefix}_{sanitize_filename(clean_title)}_{short_hash(ext_id, 6)}"
                folder_relpath = f"{platform_key}/{folder_name}"
                cur = conn.execute(
                    """
                    INSERT INTO conversations
                    (platform, external_id, title, url, source_type, created_at, updated_at, message_count, folder_relpath, content_hash)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        platform_key,
                        ext_id,
                        clean_title,
                        url,
                        source_type,
                        c_at,
                        u_at,
                        len(normalized_msgs),
                        folder_relpath,
                        content_hash,
                    ),
                )
                conv_id = int(cur.lastrowid)
                status = "created"

            for m in normalized_msgs:
                conn.execute(
                    """
                    INSERT INTO messages
                    (conversation_id, seq, role, content_md, created_at, attachments_json, msg_hash)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        conv_id,
                        m["seq"],
                        m["role"],
                        m["content_md"],
                        m["created_at"],
                        json.dumps(m["attachments"], ensure_ascii=False),
                        m["msg_hash"],
                    ),
                )

            full_text = "\n\n".join(m["content_md"] for m in normalized_msgs)
            conn.execute("DELETE FROM conversations_fts WHERE conversation_id = ?", (conv_id,))
            conn.execute(
                "INSERT INTO conversations_fts (conversation_id, platform, title, full_text) VALUES (?, ?, ?, ?)",
                (conv_id, platform_key, clean_title, full_text),
            )

        self._write_files(
            folder_relpath=folder_relpath,
            platform=platform_key,
            external_id=ext_id,
            title=clean_title,
            url=url,
            source_type=source_type,
            created_at=c_at,
            updated_at=u_at,
            messages=normalized_msgs,
        )

        return {
            "status": status,
            "conversation_id": conv_id,
            "platform": platform_key,
            "folder_relpath": folder_relpath,
            "message_count": len(normalized_msgs),
        }

    def _write_files(
        self,
        folder_relpath: str,
        platform: str,
        external_id: str,
        title: str,
        url: str,
        source_type: str,
        created_at: str,
        updated_at: str,
        messages: List[Dict[str, Any]],
    ) -> None:
        conv_dir = self.archive_dir / folder_relpath
        conv_dir.mkdir(parents=True, exist_ok=True)

        # Build Markdown with YAML frontmatter
        safe_yaml_title = title.replace('"', '\\"')
        lines = [
            "---",
            f'platform: "{platform}"',
            f'external_id: "{external_id}"',
            f'title: "{safe_yaml_title}"',
            f'url: "{url}"',
            f'source_type: "{source_type}"',
            f'created_at: "{created_at}"',
            f'updated_at: "{updated_at}"',
            f"message_count: {len(messages)}",
            "---",
            "",
            f"# {title}",
            "",
        ]

        role_display = {
            "user": "User",
            "assistant": PLATFORM_LABELS.get(platform, platform.title()),
            "system": "System",
            "tool": "Tool",
        }

        for m in messages:
            label = role_display.get(m["role"], m["role"].title())
            ts = f" · `{m['created_at']}`" if m.get("created_at") else ""
            lines.append(f"## {label}{ts}")
            lines.append("")
            if m["content_md"]:
                lines.append(m["content_md"])
                lines.append("")
            for att in m.get("attachments") or []:
                rel = att.get("relpath", "")
                if not rel:
                    continue
                md_path = f"../../{rel}"
                if md_path in m["content_md"]:
                    continue
                alt = att.get("alt") or "attachment"
                if str(att.get("mime", "")).startswith("image/"):
                    lines.append(f"![{alt}]({md_path})")
                else:
                    lines.append(f"[{alt}]({md_path})")
                lines.append("")

        (conv_dir / "conversation.md").write_text("\n".join(lines).rstrip() + "\n", encoding="utf-8")

        if self.save_raw_json:
            payload = {
                "platform": platform,
                "external_id": external_id,
                "title": title,
                "url": url,
                "source_type": source_type,
                "created_at": created_at,
                "updated_at": updated_at,
                "messages": messages,
            }
            (conv_dir / "raw.json").write_text(
                json.dumps(payload, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )

    def list_conversations(
        self,
        platform: str = "",
        query: str = "",
        limit: int = 50,
        offset: int = 0,
    ) -> Tuple[List[Dict[str, Any]], int]:
        """List or full-text search conversations."""
        with self._lock, self._connect() as conn:
            params: List[Any] = []
            if query.strip():
                # Escape double quotes and wrap terms for safe FTS5 match
                terms = [f'"{t.replace(chr(34), "")}"' for t in query.strip().split() if t.strip()]
                fts_query = " AND ".join(terms)
                where = "WHERE conversations_fts MATCH ?"
                params.append(fts_query)
                if platform:
                    where += " AND c.platform = ?"
                    params.append(platform)

                count_sql = f"""
                    SELECT COUNT(*) FROM conversations_fts
                    JOIN conversations c ON c.id = conversations_fts.conversation_id
                    {where}
                """
                total = conn.execute(count_sql, params).fetchone()[0]

                sql = f"""
                    SELECT c.*, snippet(conversations_fts, 3, '<mark>', '</mark>', '…', 24) AS snippet
                    FROM conversations_fts
                    JOIN conversations c ON c.id = conversations_fts.conversation_id
                    {where}
                    ORDER BY c.updated_at DESC
                    LIMIT ? OFFSET ?
                """
                rows = conn.execute(sql, params + [limit, offset]).fetchall()
            else:
                where = ""
                if platform:
                    where = "WHERE platform = ?"
                    params.append(platform)
                total = conn.execute(f"SELECT COUNT(*) FROM conversations {where}", params).fetchone()[0]
                rows = conn.execute(
                    f"""
                    SELECT *, '' AS snippet FROM conversations
                    {where}
                    ORDER BY updated_at DESC
                    LIMIT ? OFFSET ?
                    """,
                    params + [limit, offset],
                ).fetchall()

        return [dict(r) for r in rows], int(total)

    def get_conversation(self, conv_id: int) -> Optional[Dict[str, Any]]:
        with self._lock, self._connect() as conn:
            conv = conn.execute("SELECT * FROM conversations WHERE id = ?", (conv_id,)).fetchone()
            if not conv:
                return None
            msgs = conn.execute(
                "SELECT seq, role, content_md, created_at, attachments_json FROM messages WHERE conversation_id = ? ORDER BY seq ASC",
                (conv_id,),
            ).fetchall()

        result = dict(conv)
        result["messages"] = []
        for m in msgs:
            item = dict(m)
            item["attachments"] = json.loads(item.pop("attachments_json") or "[]")
            result["messages"].append(item)
        return result

    def get_stats(self) -> Dict[str, Any]:
        with self._lock, self._connect() as conn:
            total_convs = conn.execute("SELECT COUNT(*) FROM conversations").fetchone()[0]
            total_msgs = conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0]
            asset_row = conn.execute(
                "SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS total_bytes FROM assets"
            ).fetchone()
            by_platform_rows = conn.execute(
                "SELECT platform, COUNT(*) AS cnt, SUM(message_count) AS msgs FROM conversations GROUP BY platform ORDER BY cnt DESC"
            ).fetchall()

        return {
            "total_conversations": total_convs,
            "total_messages": total_msgs,
            "total_assets": asset_row["cnt"],
            "assets_size_bytes": asset_row["total_bytes"],
            "archive_dir": str(self.archive_dir),
            "by_platform": [dict(r) for r in by_platform_rows],
        }
