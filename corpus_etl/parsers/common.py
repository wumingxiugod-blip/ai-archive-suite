"""Shared utilities: Meta UTF-8 mojibake repair, timestamp normalization, deduplication, media store."""

from __future__ import annotations

import hashlib
import io
import mimetypes
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

try:
    from PIL import Image

    PIL_AVAILABLE = True
except Exception:
    PIL_AVAILABLE = False


@dataclass
class CorpusMessage:
    platform: str          # chatgpt, claude, deepseek, gemini, cursor, antigravity, codex, copilot, instagram, messenger, facebook, line, discord
    channel_type: str      # "ai" | "social"
    room_id: str           # conversation_id or thread/channel id
    room_name: str         # conversation title or contact/group name
    ts: str                # ISO 8601 string (or "")
    speaker_role: str      # "self" | "other" | "ai" | "system"
    speaker_name: str      # display name
    text: str              # clean message text / markdown
    media: List[Dict[str, Any]] = field(default_factory=list)
    source_file: str = ""

    def compute_uid(self) -> str:
        """Deterministic SHA-256 fingerprint for idempotent deduplication across quarterly imports."""
        media_sig = ",".join(sorted(m.get("sha256", m.get("relpath", "")) for m in self.media))
        raw = f"{self.platform}|{self.room_id}|{self.ts}|{self.speaker_role}|{self.speaker_name}|{self.text.strip()}|{media_sig}"
        return hashlib.sha256(raw.encode("utf-8", errors="ignore")).hexdigest()


def fix_meta_mojibake(value: Any) -> Any:
    """
    Meta (Instagram / Facebook / Messenger) official JSON exports notoriously encode
    UTF-8 bytes as Latin-1 escaped unicode strings (e.g. '\\u00e4\\u00bd\\u00a0').
    Recursively decode strings back to proper UTF-8 Traditional Chinese / Emoji.
    """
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


def ts_to_iso(val: Any) -> str:
    if val is None or val == "":
        return ""
    if isinstance(val, dict):
        if "$numberLong" in val:
            return ts_to_iso(val["$numberLong"])
        if "$date" in val:
            return ts_to_iso(val["$date"])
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
        return ts_to_iso(int(s))
    return s


def sanitize_name(name: str, max_len: int = 48) -> str:
    cleaned = re.sub(r'[\x00-\x1f\x7f\\/:*?"<>|]+', "_", (name or "untitled").strip())
    cleaned = re.sub(r"\s+", "_", cleaned).strip("._ ")
    result = (cleaned or "untitled")[:max_len].strip("._ ")
    if result.upper() in {
        "CON", "PRN", "AUX", "NUL",
        *(f"COM{i}" for i in range(1, 10)),
        *(f"LPT{i}" for i in range(1, 10)),
    }:
        result = f"_{result}"
    return result or "untitled"


def is_self_name(name: str, self_names: Set[str]) -> bool:
    if not name:
        return False
    norm = name.strip().lower()
    return norm in self_names


def _sniff_mime_ext(raw_bytes: bytes) -> tuple[str, str]:
    """Infer (mime, ext) from magic bytes for extensionless export assets (e.g. Grok)."""
    if raw_bytes.startswith(b"%PDF"):
        return "application/pdf", ".pdf"
    if raw_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png", ".png"
    if raw_bytes.startswith(b"\xff\xd8\xff"):
        return "image/jpeg", ".jpg"
    if raw_bytes.startswith(b"GIF8"):
        return "image/gif", ".gif"
    if len(raw_bytes) >= 12 and raw_bytes[:4] == b"RIFF" and raw_bytes[8:12] == b"WEBP":
        return "image/webp", ".webp"
    if raw_bytes.startswith(b"PK\x03\x04"):
        return "application/zip", ".zip"
    return "", ""


class MediaStore:
    """Global SHA-256 deduplicated media store with optional WebP image compression."""

    def __init__(self, media_dir: Path, convert_webp: bool = True, webp_quality: int = 88) -> None:
        self.media_dir = media_dir
        self.media_dir.mkdir(parents=True, exist_ok=True)
        self.convert_webp = convert_webp
        self.webp_quality = webp_quality
        self._cache: Dict[str, Dict[str, Any]] = {}

    def store_bytes(self, raw_bytes: bytes, filename: str = "", mime: str = "") -> Dict[str, Any]:
        if not raw_bytes:
            return {}
        digest = hashlib.sha256(raw_bytes).hexdigest()
        if digest in self._cache:
            return self._cache[digest]

        guessed_mime = mime or mimetypes.guess_type(filename)[0] or "application/octet-stream"
        ext = Path(filename).suffix.lower() if filename and Path(filename).suffix else ""
        if guessed_mime == "application/octet-stream" or not ext:
            sniff_mime, sniff_ext = _sniff_mime_ext(raw_bytes)
            if sniff_mime and guessed_mime == "application/octet-stream":
                guessed_mime = sniff_mime
            if not ext:
                ext = sniff_ext or (mimetypes.guess_extension(guessed_mime) or ".bin")
        if ext == ".jpe":
            ext = ".jpg"

        out_bytes = raw_bytes
        out_mime = guessed_mime
        subdir = self.media_dir / digest[:2]
        is_convertible_img = (
            self.convert_webp
            and PIL_AVAILABLE
            and guessed_mime.startswith("image/")
            and guessed_mime not in ("image/webp", "image/gif", "image/svg+xml")
        )

        # Reuse already-stored content-addressed asset on disk without re-encoding
        if subdir.exists():
            check_cands = [(".webp", "image/webp"), (ext, guessed_mime)] if is_convertible_img else [(ext, guessed_mime)]
            for cand_ext, cand_mime in check_cands:
                existing = subdir / f"{digest}{cand_ext}"
                if existing.exists():
                    meta = {
                        "sha256": digest,
                        "relpath": f"_media/{digest[:2]}/{existing.name}",
                        "mime": cand_mime,
                        "size_bytes": existing.stat().st_size,
                        "orig_name": Path(filename).name if filename else f"{digest[:8]}{cand_ext}",
                    }
                    self._cache[digest] = meta
                    return meta

        if is_convertible_img:
            try:
                with Image.open(io.BytesIO(raw_bytes)) as img:
                    if not getattr(img, "is_animated", False):
                        buf = io.BytesIO()
                        save_img = img if img.mode in ("RGB", "RGBA") else img.convert("RGBA" if "A" in img.mode else "RGB")
                        save_img.save(buf, format="WEBP", quality=self.webp_quality, method=4)
                        webp_data = buf.getvalue()
                        if len(webp_data) < len(raw_bytes):
                            out_bytes = webp_data
                            out_mime = "image/webp"
                            ext = ".webp"
            except Exception:
                pass

        subdir = self.media_dir / digest[:2]
        subdir.mkdir(parents=True, exist_ok=True)
        target = subdir / f"{digest}{ext}"
        if not target.exists():
            target.write_bytes(out_bytes)

        meta = {
            "sha256": digest,
            "relpath": f"_media/{digest[:2]}/{digest}{ext}",
            "mime": out_mime,
            "size_bytes": len(out_bytes),
            "orig_name": Path(filename).name if filename else f"{digest[:8]}{ext}",
        }
        self._cache[digest] = meta
        return meta
