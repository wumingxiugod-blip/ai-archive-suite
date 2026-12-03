"""Parsers for Google Takeout exports (Gemini Apps HTML, AI Mode HTML, Gemini in Workspace, NotebookLM, YouTube, Chrome, and MyActivity HTML)."""

from __future__ import annotations

import csv
import html
import io
import json
import re
import urllib.parse
import zipfile
from datetime import datetime, timedelta, timezone
from html.parser import HTMLParser
from pathlib import Path, PurePosixPath
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

from parsers.common import CorpusMessage, MediaStore, _sniff_mime_ext, sanitize_name, ts_to_iso

LOCAL_TZ = timezone(timedelta(hours=8))

# Chinese Takeout timestamps: "2026年12月3日 下午5:11:42 CST" or "2026年11月26日 晚上8:36:16 CST"
ZH_TS_RE = re.compile(
    r"(?P<y>\d{4})年(?P<m>\d{1,2})月(?P<d>\d{1,2})日\s*"
    r"(?P<period>上午|下午|中午|凌晨|晚上|清晨)?\s*"
    r"(?P<hh>\d{1,2}):(?P<mm>\d{2}):(?P<ss>\d{2})\s*"
    r"(?P<tz>CST|UTC|GMT[+-]\d{1,2}(?::\d{2})?)?"
)

# English Takeout timestamps: "Dec 3, 2026, 5:11:42 PM CST" or "3 Dec 2026, 17:11:42 UTC"
EN_TS_RE = re.compile(
    r"(?:(?P<mon>[A-Za-z]{3,9})\s+(?P<d1>\d{1,2}),\s*(?P<y1>\d{4})|(?P<d2>\d{1,2})\s+(?P<mon2>[A-Za-z]{3,9})\s+(?P<y2>\d{4})),?\s*"
    r"(?P<hh>\d{1,2}):(?P<mm>\d{2}):(?P<ss>\d{2})\s*(?P<ampm>AM|PM|am|pm)?\s*"
    r"(?P<tz>CST|UTC|GMT[+-]\d{1,2}(?::\d{2})?)?"
)

_EN_MONTHS = {
    "jan": 1, "january": 1, "feb": 2, "february": 2, "mar": 3, "march": 3,
    "apr": 4, "april": 4, "may": 5, "jun": 6, "june": 6,
    "jul": 7, "july": 7, "aug": 8, "august": 8, "sep": 9, "sept": 9, "september": 9,
    "oct": 10, "october": 10, "nov": 11, "november": 11, "dec": 12, "december": 12,
}

IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"}
AUDIO_EXTS = {".mp3", ".wav", ".m4a", ".ogg", ".aac", ".opus", ".flac"}

# Map MyActivity subfolder names to (platform, room_id, room_name)
MYACTIVITY_SERVICE_MAP: Dict[str, Tuple[str, str, str]] = {
    "Search": ("google_search", "google_search", "Google Search"),
    "Chrome": ("google_chrome", "google_chrome", "Chrome 瀏覽紀錄"),
    "Google Lens": ("google_lens", "google_lens", "Google Lens"),
    "Maps": ("google_maps", "google_maps", "Google Maps"),
    "Assistant": ("google_assistant", "google_assistant", "Google Assistant"),
    "Google Play Store": ("google_play", "google_play", "Google Play Store"),
}


class _TakeoutSource:
    """Uniform read abstraction over either a Takeout ZipFile or an extracted Takeout root directory."""

    def __init__(self, zf: Optional[zipfile.ZipFile] = None, root_dir: Optional[Path] = None) -> None:
        self.zf = zf
        self.root_dir = root_dir
        if zf is not None:
            self.names = [n for n in zf.namelist() if not n.endswith("/")]
        elif root_dir is not None:
            self.names = [p.relative_to(root_dir).as_posix() for p in sorted(root_dir.rglob("*")) if p.is_file()]
        else:
            self.names = []
        self.name_set = set(self.names)
        self.lower_map = {n.lower(): n for n in self.names}

    def read_bytes(self, rel_path: str) -> bytes:
        if self.zf is not None:
            return self.zf.read(rel_path)
        assert self.root_dir is not None
        return (self.root_dir / rel_path).read_bytes()

    def read_text(self, rel_path: str) -> str:
        return self.read_bytes(rel_path).decode("utf-8-sig", errors="replace")

    def resolve_sibling(self, folder_posix: str, href_or_src: str) -> Optional[str]:
        """Resolve an attachment link or image src inside the same Takeout folder (including extensionless stems)."""
        if not href_or_src or href_or_src.startswith(("http://", "https://", "data:", "mailto:")):
            return None
        clean = urllib.parse.unquote(href_or_src.split("#", 1)[0].split("?", 1)[0]).strip()
        if not clean:
            return None
        cand = f"{folder_posix}/{clean.lstrip('./')}" if folder_posix else clean.lstrip("./")
        if cand in self.name_set:
            return cand
        low = cand.lower()
        if low in self.lower_map:
            return self.lower_map[low]
        # Fallback: match by basename or stem inside the same folder
        base = PurePosixPath(clean).name
        stem = PurePosixPath(clean).stem
        prefix = f"{folder_posix}/" if folder_posix else ""
        for n in self.names:
            if not n.startswith(prefix):
                continue
            nb = PurePosixPath(n).name
            if nb == base or (stem and PurePosixPath(n).stem == stem and not nb.endswith(".html")):
                return n
        return None


class _HtmlToMarkdown(HTMLParser):
    """Lightweight stdlib HTML-to-Markdown converter for Takeout activity & NotebookLM HTML."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.out: List[str] = []
        self.skip_depth = 0
        self.in_pre = False
        self.in_code = False
        self.list_stack: List[Tuple[str, int]] = []
        self.link_stack: List[Tuple[str, int]] = []

    def handle_starttag(self, tag: str, attrs: List[Tuple[str, Optional[str]]]) -> None:
        t = tag.lower()
        if t in ("style", "script", "noscript"):
            self.skip_depth += 1
            return
        if self.skip_depth:
            return

        attr_map = {k.lower(): (v or "") for k, v in attrs}
        if t == "br":
            self.out.append("\n")
        elif t in ("p", "div", "section", "article"):
            if self.out and not self.out[-1].endswith("\n"):
                self.out.append("\n")
        elif t in ("h1", "h2", "h3", "h4", "h5", "h6"):
            level = int(t[1])
            self.out.append(f"\n\n{'#' * level} ")
        elif t == "hr":
            self.out.append("\n\n---\n\n")
        elif t == "blockquote":
            self.out.append("\n> ")
        elif t == "ul":
            self.list_stack.append(("ul", 0))
            self.out.append("\n")
        elif t == "ol":
            self.list_stack.append(("ol", 0))
            self.out.append("\n")
        elif t == "li":
            indent = "  " * max(0, len(self.list_stack) - 1)
            if self.list_stack and self.list_stack[-1][0] == "ol":
                kind, idx = self.list_stack[-1]
                idx += 1
                self.list_stack[-1] = (kind, idx)
                self.out.append(f"\n{indent}{idx}. ")
            else:
                self.out.append(f"\n{indent}- ")
        elif t == "pre":
            self.in_pre = True
            self.out.append("\n```\n")
        elif t == "code":
            self.in_code = True
            if not self.in_pre:
                self.out.append("`")
        elif t in ("strong", "b"):
            self.out.append("**")
        elif t in ("em", "i"):
            self.out.append("*")
        elif t == "a":
            href = attr_map.get("href", "").strip()
            self.link_stack.append((href, len(self.out)))
        elif t == "tr":
            self.out.append("\n")
        elif t in ("td", "th"):
            self.out.append(" | ")

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t in ("style", "script", "noscript"):
            if self.skip_depth > 0:
                self.skip_depth -= 1
            return
        if self.skip_depth:
            return

        if t in ("p", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote"):
            self.out.append("\n\n")
        elif t in ("ul", "ol"):
            if self.list_stack:
                self.list_stack.pop()
            self.out.append("\n")
        elif t == "pre":
            self.in_pre = False
            self.out.append("\n```\n")
        elif t == "code":
            if not self.in_pre:
                self.out.append("`")
            self.in_code = False
        elif t in ("strong", "b"):
            self.out.append("**")
        elif t in ("em", "i"):
            self.out.append("*")
        elif t == "a" and self.link_stack:
            href, start_idx = self.link_stack.pop()
            label = "".join(self.out[start_idx:]).strip()
            if href and label and href != label and not href.startswith("javascript:"):
                del self.out[start_idx:]
                self.out.append(f"[{label}]({href})")

    def handle_data(self, data: str) -> None:
        if self.skip_depth:
            return
        if self.in_pre:
            self.out.append(data)
        else:
            self.out.append(data.replace("\xa0", " "))

    def get_markdown(self) -> str:
        raw = "".join(self.out)
        lines = [ln.rstrip() for ln in raw.splitlines()]
        cleaned = "\n".join(lines)
        cleaned = re.sub(r"\n{3,}", "\n\n", cleaned)
        return cleaned.strip()


def html_to_markdown(html_fragment: str) -> str:
    if not html_fragment or not html_fragment.strip():
        return ""
    parser = _HtmlToMarkdown()
    parser.feed(html_fragment)
    parser.close()
    return parser.get_markdown()


def _strip_html_plain(fragment: str) -> str:
    txt = re.sub(r"<[^>]+>", " ", fragment)
    txt = html.unescape(txt).replace("\xa0", " ")
    return re.sub(r"\s+", " ", txt).strip()


def _parse_tz(tz_str: Optional[str]) -> timezone:
    if not tz_str:
        return LOCAL_TZ
    t = tz_str.strip().upper()
    if t == "UTC":
        return timezone.utc
    if t == "CST":
        return LOCAL_TZ
    m = re.match(r"GMT([+-])(\d{1,2})(?::(\d{2}))?", t)
    if m:
        sign = 1 if m.group(1) == "+" else -1
        hrs = int(m.group(2))
        mins = int(m.group(3) or 0)
        return timezone(sign * timedelta(hours=hrs, minutes=mins))
    return LOCAL_TZ


def parse_takeout_ts(raw_text: str) -> Tuple[str, Optional[re.Match[str]]]:
    """Parse Chinese or English Google Takeout timestamp and return (ISO8601_str, regex_match)."""
    m = ZH_TS_RE.search(raw_text)
    if m:
        y, mo, d = int(m.group("y")), int(m.group("m")), int(m.group("d"))
        hh, mm, ss = int(m.group("hh")), int(m.group("mm")), int(m.group("ss"))
        period = m.group("period") or ""
        if period in ("上午", "凌晨", "清晨"):
            if hh == 12:
                hh = 0
        elif period == "中午":
            if 1 <= hh <= 10:
                hh += 12
        elif period in ("下午", "晚上"):
            if 1 <= hh <= 11:
                hh += 12
        tz = _parse_tz(m.group("tz"))
        try:
            dt = datetime(y, mo, d, hh, mm, ss, tzinfo=tz).astimezone(LOCAL_TZ)
            return dt.isoformat(timespec="seconds"), m
        except ValueError:
            return "", m

    me = EN_TS_RE.search(raw_text)
    if me:
        mon_s = (me.group("mon") or me.group("mon2") or "").lower()
        mo = _EN_MONTHS.get(mon_s, 0)
        if mo:
            y = int(me.group("y1") or me.group("y2"))
            d = int(me.group("d1") or me.group("d2"))
            hh, mm, ss = int(me.group("hh")), int(me.group("mm")), int(me.group("ss"))
            ampm = (me.group("ampm") or "").upper()
            if ampm == "PM" and 1 <= hh <= 11:
                hh += 12
            elif ampm == "AM" and hh == 12:
                hh = 0
            tz = _parse_tz(me.group("tz"))
            try:
                dt = datetime(y, mo, d, hh, mm, ss, tzinfo=tz).astimezone(LOCAL_TZ)
                return dt.isoformat(timespec="seconds"), me
            except ValueError:
                return "", me
    return "", None


def _iso_to_epoch(iso_str: str) -> Optional[float]:
    if not iso_str:
        return None
    try:
        return datetime.fromisoformat(iso_str).timestamp()
    except ValueError:
        return None


def is_takeout_zip(names: List[str]) -> bool:
    return any(n.startswith(("Takeout/", "takeout/")) for n in names[:200]) or any(
        n.startswith(("Takeout/", "takeout/")) for n in names
    )


def _split_outer_cells(raw_html: str) -> List[str]:
    bidx = raw_html.find("<body")
    body = raw_html[bidx:] if bidx >= 0 else raw_html
    parts = body.split('<div class="outer-cell')
    return parts[1:] if len(parts) > 1 else []


def _extract_cell_sections(cell_html: str) -> Tuple[str, str, str]:
    """Return (left_body_html, right_media_html, caption_html) from a Takeout outer-cell."""
    cap_marker = '<div class="content-cell mdl-cell mdl-cell--12-col mdl-typography--caption">'
    right_marker = '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1 mdl-typography--text-right">'
    left_marker = '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">'

    cap_html = ""
    main_part = cell_html
    if cap_marker in main_part:
        main_part, cap_html = main_part.split(cap_marker, 1)

    right_html = ""
    if right_marker in main_part:
        main_part, right_html = main_part.split(right_marker, 1)

    left_html = ""
    if left_marker in main_part:
        left_html = main_part.split(left_marker, 1)[1]
    else:
        left_html = main_part

    return left_html.strip(), right_html.strip(), cap_html.strip()


def _collect_local_attachments(
    src: _TakeoutSource,
    folder_posix: str,
    refs: List[Tuple[str, str]],
    media_store: MediaStore,
) -> Tuple[List[Dict[str, Any]], List[str]]:
    """Store image/audio attachments in MediaStore and return (media_list, non_media_tags)."""
    media: List[Dict[str, Any]] = []
    tags: List[str] = []
    seen_paths: Set[str] = set()

    for href, label in refs:
        resolved = src.resolve_sibling(folder_posix, href)
        display_name = label or PurePosixPath(urllib.parse.unquote(href)).name
        if not resolved:
            if display_name and not href.startswith(("http://", "https://")):
                tags.append(f"[附件: {display_name}]")
            elif display_name and "myactivity.google.com/attachment" in href:
                tags.append(f"[附件: {display_name}]")
            continue
        if resolved in seen_paths:
            continue
        seen_paths.add(resolved)

        ext = PurePosixPath(resolved).suffix.lower()
        raw_bytes = src.read_bytes(resolved)
        sniff_mime, _ = _sniff_mime_ext(raw_bytes[:32])
        is_media = (
            ext in IMAGE_EXTS
            or ext in AUDIO_EXTS
            or sniff_mime.startswith(("image/", "audio/"))
        )
        if is_media:
            meta = media_store.store_bytes(raw_bytes, filename=PurePosixPath(resolved).name)
            if meta:
                media.append(meta)
        else:
            tags.append(f"[附件: {display_name or PurePosixPath(resolved).name}]")
    return media, tags


def _extract_refs_from_html(html_frag: str) -> List[Tuple[str, str]]:
    refs: List[Tuple[str, str]] = []
    for m in re.finditer(r'<img[^>]+src="([^"]+)"', html_frag, re.I):
        refs.append((html.unescape(m.group(1)), ""))
    for m in re.finditer(r'<source[^>]+src="([^"]+)"', html_frag, re.I):
        refs.append((html.unescape(m.group(1)), ""))
    for m in re.finditer(r'<a[^>]+href="([^"]+)"[^>]*>(.*?)</a>', html_frag, re.I | re.S):
        href = html.unescape(m.group(1))
        lbl = _strip_html_plain(m.group(2))
        refs.append((href, lbl))
    return refs


def _parse_gemini_apps_html(
    raw_html: str,
    folder_posix: str,
    src: _TakeoutSource,
    source_file: str,
    media_store: MediaStore,
) -> List[CorpusMessage]:
    cells = _split_outer_cells(raw_html)
    grouped: Dict[str, List[Tuple[str, int, str, List[Dict[str, Any]], str]]] = {}

    for idx, cell in enumerate(cells):
        left_html, right_html, cap_html = _extract_cell_sections(cell)
        ts, ts_match = parse_takeout_ts(left_html)
        if not ts_match:
            continue

        header_html = left_html[: ts_match.start()]
        resp_html = left_html[ts_match.end() :]
        resp_html = re.sub(r"^\s*(?:<br\s*/?>\s*)+", "", resp_html, flags=re.I)

        header_plain = _strip_html_plain(header_html)
        if not header_plain.startswith("Prompted"):
            continue

        # Remove "Attached N file(s). - filename" block from prompt text while keeping links
        prompt_only_html = re.split(r"<br\s*/?>\s*Attached\s+\d+\s+file", header_html, maxsplit=1, flags=re.I)[0]
        prompt_text = html_to_markdown(prompt_only_html)
        if prompt_text.startswith("Prompted"):
            prompt_text = prompt_text[len("Prompted") :].lstrip(" \t\xa0")

        refs = _extract_refs_from_html(header_html) + _extract_refs_from_html(right_html)
        media, att_tags = _collect_local_attachments(src, folder_posix, refs, media_store)
        if att_tags:
            prompt_text = (prompt_text + "\n\n" + "\n".join(att_tags)).strip()

        resp_md = html_to_markdown(resp_html)

        conv_m = re.search(r"https://gemini\.google\.com/app/([A-Za-z0-9_-]+)", cap_html)
        room_id = f"gemini_app_{conv_m.group(1)}" if conv_m else f"gemini_takeout_{ts[:10]}_{idx}"
        grouped.setdefault(room_id, []).append((ts, idx, prompt_text.strip(), media, resp_md))

    out: List[CorpusMessage] = []
    for room_id, turns in grouped.items():
        # Takeout lists newest first, so tie-break with -idx to restore chronological order
        turns.sort(key=lambda t: (t[0], -t[1]))
        first_prompt = next((t[2] for t in turns if t[2]), "")
        room_name = (first_prompt.splitlines()[0][:60] if first_prompt else room_id)

        for ts, _, prompt_text, media, resp_md in turns:
            if prompt_text or media:
                out.append(
                    CorpusMessage(
                        platform="gemini",
                        channel_type="ai",
                        room_id=room_id,
                        room_name=room_name,
                        ts=ts,
                        speaker_role="self",
                        speaker_name="Me",
                        text=prompt_text,
                        media=media,
                        source_file=source_file,
                    )
                )
            if resp_md:
                out.append(
                    CorpusMessage(
                        platform="gemini",
                        channel_type="ai",
                        room_id=room_id,
                        room_name=room_name,
                        ts=ts,
                        speaker_role="ai",
                        speaker_name="Gemini",
                        text=resp_md,
                        source_file=source_file,
                    )
                )
    return out


def _parse_ai_mode_html(
    raw_html: str,
    folder_posix: str,
    src: _TakeoutSource,
    source_file: str,
    media_store: MediaStore,
) -> List[CorpusMessage]:
    cells = _split_outer_cells(raw_html)
    events: List[Dict[str, Any]] = []

    for idx, cell in enumerate(cells):
        left_html, right_html, _ = _extract_cell_sections(cell)
        ts, ts_match = parse_takeout_ts(left_html)
        if not ts_match:
            continue

        header_html = left_html[: ts_match.start()]
        body_html = left_html[ts_match.end() :]
        header_plain = _strip_html_plain(header_html)

        if header_plain == "Used AI Mode":
            continue

        refs = _extract_refs_from_html(header_html) + _extract_refs_from_html(right_html)

        if header_plain.startswith("Searched with Google Lens"):
            events.append({"kind": "lens", "ts": ts, "idx": idx, "refs": refs})
            continue
        if header_plain.startswith("Attached"):
            events.append({"kind": "attach", "ts": ts, "idx": idx, "refs": refs})
            continue
        if not header_plain.startswith("Searched for"):
            continue

        # Extract prompt & response from AI Mode body
        prompt_text = ""
        resp_md = ""
        body_clean = re.sub(r"^\s*(?:<br\s*/?>\s*)+", "", body_html, flags=re.I)

        m_resp = re.search(
            r"(?:<p>\s*)?<strong>\s*Search(?:&#39;|'|’)?s response:\s*</strong>(?:\s*(?:<br\s*/?>|</p>))?",
            body_clean,
            re.I,
        )
        if m_resp:
            prompt_section = body_clean[: m_resp.start()]
            resp_section = body_clean[m_resp.end() :]
            prompt_section = re.sub(r"^\s*<p>\s*<strong>\s*Your prompt:\s*</strong>\s*(?:<br\s*/?>)?", "", prompt_section, flags=re.I)
            prompt_text = html_to_markdown(prompt_section)
            resp_md = html_to_markdown(resp_section)
        else:
            m_yp = re.search(r"<p>\s*<strong>\s*Your prompt:\s*</strong>\s*(?:<br\s*/?>)?(.*?)</p>", body_clean, re.I | re.S)
            if m_yp:
                prompt_text = html_to_markdown(m_yp.group(1))
                resp_md = html_to_markdown(body_clean[m_yp.end() :])
            else:
                resp_md = html_to_markdown(body_clean)

        if not prompt_text:
            q_m = re.search(r"<a[^>]+>(.*?)</a>", header_html, re.I | re.S)
            prompt_text = _strip_html_plain(q_m.group(1)) if q_m else header_plain[len("Searched for") :].strip()

        events.append({
            "kind": "prompt",
            "ts": ts,
            "idx": idx,
            "prompt": prompt_text.strip(),
            "resp": resp_md.strip(),
            "refs": refs,
        })

    # Convert to chronological order and pair preceding Lens/Attach cells with the prompt
    events.reverse()
    out: List[CorpusMessage] = []
    pending_refs: List[Tuple[str, float, List[Tuple[str, str]]]] = []

    for ev in events:
        ev_epoch = _iso_to_epoch(ev["ts"])
        if ev["kind"] in ("lens", "attach"):
            if ev["refs"] and ev_epoch is not None:
                pending_refs.append((ev["ts"], ev_epoch, ev["refs"]))
            continue

        combined_refs = list(ev["refs"])
        kept_pending: List[Tuple[str, float, List[Tuple[str, str]]]] = []
        for p_ts, p_ep, p_refs in pending_refs:
            if ev_epoch is not None and 0 <= (ev_epoch - p_ep) <= 300:
                combined_refs.extend(p_refs)
            else:
                kept_pending.append((p_ts, p_ep, p_refs))
        pending_refs = kept_pending

        media, att_tags = _collect_local_attachments(src, folder_posix, combined_refs, media_store)
        prompt_text = ev["prompt"]
        if att_tags:
            existing = prompt_text
            new_tags = [t for t in att_tags if t.strip("[附件: ]") not in existing]
            if new_tags:
                prompt_text = (prompt_text + "\n\n" + "\n".join(new_tags)).strip()

        day = ev["ts"][:10] if len(ev["ts"]) >= 10 else "undated"
        room_id = f"google_ai_{day}"
        room_name = f"AI Mode ({day})"

        if prompt_text or media:
            out.append(
                CorpusMessage(
                    platform="google_ai",
                    channel_type="ai",
                    room_id=room_id,
                    room_name=room_name,
                    ts=ev["ts"],
                    speaker_role="self",
                    speaker_name="Me",
                    text=prompt_text,
                    media=media,
                    source_file=source_file,
                )
            )
        if ev["resp"]:
            out.append(
                CorpusMessage(
                    platform="google_ai",
                    channel_type="ai",
                    room_id=room_id,
                    room_name=room_name,
                    ts=ev["ts"],
                    speaker_role="ai",
                    speaker_name="Google AI Mode",
                    text=ev["resp"],
                    source_file=source_file,
                )
            )

    # Emit any remaining standalone Google Lens image queries
    for p_ts, _, p_refs in pending_refs:
        media, _ = _collect_local_attachments(src, folder_posix, p_refs, media_store)
        if media:
            day = p_ts[:10] if len(p_ts) >= 10 else "undated"
            out.append(
                CorpusMessage(
                    platform="google_ai",
                    channel_type="ai",
                    room_id=f"google_ai_{day}",
                    room_name=f"AI Mode ({day})",
                    ts=p_ts,
                    speaker_role="self",
                    speaker_name="Me",
                    text="[Google Lens 圖片查詢]",
                    media=media,
                    source_file=source_file,
                )
            )
    return out


def _parse_gemini_workspace_txt(
    path_posix: str,
    src: _TakeoutSource,
    source_file: str,
    media_store: MediaStore,
) -> List[CorpusMessage]:
    try:
        data = json.loads(src.read_text(path_posix))
    except Exception:
        return []
    if not isinstance(data, dict) or not isinstance(data.get("conversation_turns"), list):
        return []

    folder_posix = PurePosixPath(path_posix).parent.as_posix()
    stem = PurePosixPath(path_posix).stem
    room_id = f"gemini_ws_{stem}"
    room_name = str(data.get("title") or stem)
    turns = sorted(
        data["conversation_turns"],
        key=lambda t: (t.get("user_turn") or t.get("system_turn") or {}).get("turn_index", 0),
    )

    out: List[CorpusMessage] = []
    for turn in turns:
        if not isinstance(turn, dict):
            continue
        if isinstance(turn.get("user_turn"), dict):
            ut = turn["user_turn"]
            txt = str(ut.get("prompt") or "").strip()
            if txt:
                out.append(
                    CorpusMessage(
                        platform="gemini",
                        channel_type="ai",
                        room_id=room_id,
                        room_name=room_name,
                        ts=ts_to_iso(ut.get("turn_last_modified") or data.get("creation_time")),
                        speaker_role="self",
                        speaker_name="Me",
                        text=txt,
                        source_file=source_file,
                    )
                )
        elif isinstance(turn.get("system_turn"), dict):
            st = turn["system_turn"]
            chunks = [str(x.get("data") or "").strip() for x in (st.get("text") or []) if isinstance(x, dict) and x.get("data")]
            cites = [
                f"- [{c.get('display_text') or c.get('url')}]({c.get('url')})"
                for c in (st.get("citations") or [])
                if isinstance(c, dict) and c.get("url")
            ]
            if cites:
                chunks.append("參考來源：\n" + "\n".join(cites))
            media: List[Dict[str, Any]] = []
            for img_id in st.get("images") or []:
                for ext in (".jpg", ".png", ".webp", ".jpeg"):
                    cand = src.resolve_sibling(folder_posix, f"{img_id}{ext}")
                    if cand:
                        meta = media_store.store_bytes(src.read_bytes(cand), filename=PurePosixPath(cand).name)
                        if meta:
                            media.append(meta)
                        break
            txt = "\n\n".join(chunks).strip()
            if txt or media:
                out.append(
                    CorpusMessage(
                        platform="gemini",
                        channel_type="ai",
                        room_id=room_id,
                        room_name=room_name,
                        ts=ts_to_iso(st.get("turn_last_modified") or data.get("creation_time")),
                        speaker_role="ai",
                        speaker_name="Gemini",
                        text=txt,
                        media=media,
                        source_file=source_file,
                    )
                )
    return out


def _parse_notebooklm(src: _TakeoutSource, source_label: str) -> List[CorpusMessage]:
    nb_prefix = "Takeout/NotebookLM/"
    nb_paths = [n for n in src.names if n.startswith(nb_prefix)]
    if not nb_paths:
        return []

    # Load notebook-level metadata (title, createTime, lastViewed)
    nb_meta: Dict[str, Dict[str, str]] = {}
    for n in nb_paths:
        rel = n[len(nb_prefix) :]
        parts = rel.split("/")
        if len(parts) == 2 and parts[1].endswith("metadata.json"):
            try:
                d = json.loads(src.read_text(n))
                meta = d.get("metadata") or {}
                nb_meta[parts[0]] = {
                    "title": str(d.get("title") or parts[0]).strip() or parts[0],
                    "ts": ts_to_iso(meta.get("lastViewed") or meta.get("createTime")),
                }
            except Exception:
                pass

    out: List[CorpusMessage] = []
    for n in sorted(nb_paths):
        rel = n[len(nb_prefix) :]
        parts = rel.split("/")
        nb_key = parts[0] if len(parts) >= 2 and parts[0] not in ("Chat History", "Sources") else "(root)"
        nb_info = nb_meta.get(nb_key, {"title": nb_key if nb_key != "(root)" else "NotebookLM", "ts": ""})
        nb_title = nb_info["title"]
        src_ref = f"{source_label}::{n}"

        # 1) Chat History HTML (stored newest-first in Takeout; reverse to restore chronological order)
        if "/Chat History/" in n or rel.startswith("Chat History/"):
            if not n.lower().endswith(".html"):
                continue
            raw = src.read_text(n)
            blocks = re.split(r"(?m)^(USER|MODEL):\s*", raw)
            turns: List[Tuple[str, str]] = []
            for i in range(1, len(blocks), 2):
                role_tag = blocks[i]
                md = html_to_markdown(blocks[i + 1])
                if md:
                    turns.append((role_tag, md))
            turns.reverse()
            sid = PurePosixPath(n).stem.replace("Chat Session - ", "")
            room_id = f"notebooklm_chat_{sid}"
            room_name = f"{nb_title} (Chat)"
            for role_tag, md in turns:
                is_user = role_tag == "USER"
                out.append(
                    CorpusMessage(
                        platform="notebooklm",
                        channel_type="ai",
                        room_id=room_id,
                        room_name=room_name,
                        ts=nb_info["ts"],
                        speaker_role="self" if is_user else "ai",
                        speaker_name="Me" if is_user else "NotebookLM",
                        text=md,
                        source_file=src_ref,
                    )
                )

        # 2) Markdown Artifacts
        elif "/Artifacts/" in n and n.lower().endswith(".md"):
            md = src.read_text(n).strip()
            if md:
                title = PurePosixPath(n).stem
                out.append(
                    CorpusMessage(
                        platform="notebooklm",
                        channel_type="activity",
                        room_id=f"notebooklm_artifacts_{sanitize_name(nb_title, 24)}",
                        room_name=f"{nb_title} (Artifacts)",
                        ts=nb_info["ts"],
                        speaker_role="ai",
                        speaker_name=f"NotebookLM ({title})",
                        text=f"# {title}\n\n{md}",
                        source_file=src_ref,
                    )
                )

        # 3) Sources HTML (tagged speaker_role="other" so external PDFs never pollute corpus_self_only.jsonl)
        elif ("/Sources/" in n or rel.startswith("Sources/")) and n.lower().endswith(".html"):
            stem = PurePosixPath(n).stem
            meta_cand = f"{PurePosixPath(n).parent.as_posix()}/{stem} metadata.json"
            if meta_cand not in src.name_set and stem.endswith((".pdf", ".docx", ".doc", ".txt", ".md")):
                meta_cand = f"{PurePosixPath(n).parent.as_posix()}/{PurePosixPath(stem).stem} metadata.json"
            src_title = stem
            src_ts = nb_info["ts"]
            if meta_cand in src.name_set:
                try:
                    sm = json.loads(src.read_text(meta_cand))
                    src_title = str(sm.get("title") or src_title)
                    s_meta = sm.get("metadata") or {}
                    src_ts = ts_to_iso(s_meta.get("sourceAddedTimestamp") or (s_meta.get("revisionData") or {}).get("dateAdded") or src_ts)
                except Exception:
                    pass
            md = html_to_markdown(src.read_text(n))
            if md:
                out.append(
                    CorpusMessage(
                        platform="notebooklm",
                        channel_type="activity",
                        room_id=f"notebooklm_sources_{sanitize_name(nb_title, 24)}",
                        room_name=f"{nb_title} (Sources)",
                        ts=src_ts,
                        speaker_role="other",
                        speaker_name=f"Source: {src_title}",
                        text=f"# {src_title}\n\n{md}",
                        source_file=src_ref,
                    )
                )
    return out


def _decode_youtube_comment_json(raw: str) -> str:
    """Decode YouTube Takeout comment JSON (single object or comma-separated objects without outer brackets)."""
    s = (raw or "").strip()
    if not s:
        return ""
    for candidate in (s, f"[{s}]"):
        try:
            obj = json.loads(candidate)
            if isinstance(obj, dict):
                return str(obj.get("text") or "").strip()
            if isinstance(obj, list):
                return "".join(str(x.get("text") or "") for x in obj if isinstance(x, dict)).strip()
        except Exception:
            continue
    return s


def _parse_youtube_csvs(src: _TakeoutSource, source_label: str) -> List[CorpusMessage]:
    out: List[CorpusMessage] = []
    channel_name = "Me"
    for n in src.names:
        if n.endswith("/頻道/頻道.csv") or n.lower().endswith("/channels/channels.csv"):
            rows = list(csv.DictReader(io.StringIO(src.read_text(n))))
            for r in rows:
                cn = str(r.get("頻道名稱 (原始)") or r.get("Channel title (original)") or r.get("Channel name (original)") or "").strip()
                if cn:
                    channel_name = cn
                    break

    for n in sorted(src.names):
        low = n.lower()
        src_ref = f"{source_label}::{n}"
        if low.endswith("comments/comments.csv"):
            for r in csv.DictReader(io.StringIO(src.read_text(n))):
                body = _decode_youtube_comment_json(r.get("留言文字") or r.get("Comment text") or "")
                if not body:
                    continue
                vid = str(r.get("影片 ID") or r.get("Video ID") or "").strip()
                ts = ts_to_iso(r.get("留言建立時間戳記") or r.get("Comment create timestamp") or "")
                text = f"[影片: https://youtu.be/{vid}]\n{body}" if vid else body
                out.append(
                    CorpusMessage(
                        platform="youtube",
                        channel_type="social",
                        room_id="yt_comments",
                        room_name="YouTube 留言紀錄",
                        ts=ts,
                        speaker_role="self",
                        speaker_name=channel_name,
                        text=text,
                        source_file=src_ref,
                    )
                )
        elif low.endswith("聊天室/聊天室.csv") or low.endswith("live_chat/live_chat.csv"):
            for r in csv.DictReader(io.StringIO(src.read_text(n))):
                body = _decode_youtube_comment_json(r.get("聊天室留言文字") or r.get("Live chat message text") or "")
                if not body:
                    continue
                vid = str(r.get("影片 ID") or r.get("Video ID") or "").strip()
                ts = ts_to_iso(r.get("聊天室建立時間戳記") or r.get("Live chat create timestamp") or "")
                text = f"[直播: https://youtu.be/{vid}]\n{body}" if vid else body
                out.append(
                    CorpusMessage(
                        platform="youtube",
                        channel_type="social",
                        room_id="yt_livechat",
                        room_name="YouTube 直播聊天室",
                        ts=ts,
                        speaker_role="self",
                        speaker_name=channel_name,
                        text=text,
                        source_file=src_ref,
                    )
                )
        elif low.endswith("影片中繼資料/影片.csv") or low.endswith("video metadata/videos.csv"):
            for r in csv.DictReader(io.StringIO(src.read_text(n))):
                title = str(r.get("影片標題 (原版)") or r.get("Video title (original)") or "").strip()
                desc = str(r.get("影片說明 (原文)") or r.get("Video description (original)") or "").strip()
                vid = str(r.get("影片 ID") or r.get("Video ID") or "").strip()
                if not title and not desc:
                    continue
                ts = ts_to_iso(r.get("影片發布時間戳記") or r.get("影片建立時間戳記") or "")
                parts = [f"標題：{title}" if title else "", f"說明：{desc}" if desc else "", f"https://youtu.be/{vid}" if vid else ""]
                out.append(
                    CorpusMessage(
                        platform="youtube",
                        channel_type="social",
                        room_id="yt_uploads",
                        room_name="YouTube 上傳影片",
                        ts=ts,
                        speaker_role="self",
                        speaker_name=channel_name,
                        text="\n".join(p for p in parts if p),
                        source_file=src_ref,
                    )
                )
    return out


def _parse_myactivity_generic_html(
    raw_html: str,
    folder_posix: str,
    src: _TakeoutSource,
    source_file: str,
    media_store: MediaStore,
    platform: str,
    room_id: str,
    room_name: str,
    speaker_name: str,
    is_youtube: bool = False,
) -> List[CorpusMessage]:
    cells = _split_outer_cells(raw_html)
    out: List[CorpusMessage] = []

    for cell in cells:
        left_html, right_html, _ = _extract_cell_sections(cell)
        ts, ts_match = parse_takeout_ts(left_html)
        if not ts_match:
            continue

        header_html = left_html[: ts_match.start()]
        extra_html = left_html[ts_match.end() :]
        header_md = html_to_markdown(header_html)
        header_plain = _strip_html_plain(header_html)
        if not header_md:
            continue

        role = "activity"
        spk = speaker_name
        cur_room_id = room_id
        cur_room_name = room_name

        if is_youtube:
            # Normalize Watched vs Searched entries identically across watch-history.html and 我的活動/YouTube
            if header_plain.startswith("Searched for"):
                cur_room_id = "yt_search_history"
                cur_room_name = "YouTube 搜尋紀錄"
            else:
                cur_room_id = "yt_watch_history"
                cur_room_name = "YouTube 觀看紀錄"
        elif platform == "google_assistant" and header_plain.startswith("Said"):
            role = "self"
            spk = "Me"
            header_md = re.sub(r"^Said\s+", "", header_md).strip()

        refs = _extract_refs_from_html(right_html)
        media, _ = _collect_local_attachments(src, folder_posix, refs, media_store)

        # Preserve concise details (e.g. survey questions) while skipping redundant audio fallback notices
        extra_md = html_to_markdown(extra_html)
        if extra_md and "音訊檔案：" not in extra_md:
            text = f"{header_md}\n\n{extra_md}".strip()
        else:
            text = header_md

        if text or media:
            out.append(
                CorpusMessage(
                    platform=platform,
                    channel_type="activity",
                    room_id=cur_room_id,
                    room_name=cur_room_name,
                    ts=ts,
                    speaker_role=role,
                    speaker_name=spk,
                    text=text,
                    media=media,
                    source_file=source_file,
                )
            )
    out.reverse()
    return out


def _parse_chrome_history_json(raw_text: str, source_file: str) -> List[CorpusMessage]:
    try:
        data = json.loads(raw_text)
    except Exception:
        return []
    entries = data.get("Browser History") if isinstance(data, dict) else None
    if not isinstance(entries, list):
        return []

    out: List[CorpusMessage] = []
    seen_sec_url: Set[Tuple[str, str]] = set()
    for item in reversed(entries):
        if not isinstance(item, dict):
            continue
        url = str(item.get("url") or "").strip()
        title = str(item.get("title") or "").strip()
        usec = item.get("time_usec")
        ts = ""
        if isinstance(usec, (int, float)) and usec > 0:
            ts = datetime.fromtimestamp(float(usec) / 1_000_000.0, tz=timezone.utc).astimezone(LOCAL_TZ).isoformat(timespec="seconds")
        if not url and not title:
            continue
        dedup_key = (ts, url)
        if dedup_key in seen_sec_url:
            continue
        seen_sec_url.add(dedup_key)
        text = f"Visited [{title}]({url})" if title and url else (f"Visited {url}" if url else f"Visited {title}")
        out.append(
            CorpusMessage(
                platform="google_chrome",
                channel_type="activity",
                room_id="google_chrome",
                room_name="Chrome 瀏覽紀錄",
                ts=ts,
                speaker_role="activity",
                speaker_name="Chrome",
                text=text,
                source_file=source_file,
            )
        )
    return out


def _parse_chrome_bookmarks_html(raw_html: str, source_file: str) -> List[CorpusMessage]:
    out: List[CorpusMessage] = []
    for m in re.finditer(r'<A\s+HREF="([^"]+)"[^>]*ADD_DATE="(\d+)"[^>]*>(.*?)</A>', raw_html, re.I | re.S):
        url = html.unescape(m.group(1)).strip()
        ts = ts_to_iso(int(m.group(2)))
        title = _strip_html_plain(m.group(3))
        text = f"Bookmarked [{title or url}]({url})"
        out.append(
            CorpusMessage(
                platform="google_chrome",
                channel_type="activity",
                room_id="google_chrome_bookmarks",
                room_name="Chrome 書籤",
                ts=ts,
                speaker_role="activity",
                speaker_name="Chrome",
                text=text,
                source_file=source_file,
            )
        )
    return out


def parse_takeout_source(
    src: _TakeoutSource,
    source_label: str,
    media_store: MediaStore,
) -> List[CorpusMessage]:
    out: List[CorpusMessage] = []
    has_chrome_json = any(n.endswith("Takeout/Chrome/歷史記錄.json") or n.endswith("Chrome/BrowserHistory.json") for n in src.names)

    # 1) Gemini in Workspace
    for n in sorted(src.names):
        if "/Gemini in Workspace/Conversation History/" in n and n.lower().endswith(".txt"):
            out.extend(_parse_gemini_workspace_txt(n, src, f"{source_label}::{n}", media_store))

    # 2) NotebookLM
    out.extend(_parse_notebooklm(src, source_label))

    # 3) YouTube CSVs (comments, live chat, uploads)
    out.extend(_parse_youtube_csvs(src, source_label))

    # 4) Chrome BrowserHistory JSON & Bookmarks
    for n in sorted(src.names):
        if n.endswith("Takeout/Chrome/歷史記錄.json") or n.endswith("Chrome/BrowserHistory.json"):
            out.extend(_parse_chrome_history_json(src.read_text(n), f"{source_label}::{n}"))
        elif n.endswith("Takeout/Chrome/書籤.html") or n.endswith("Chrome/Bookmarks.html"):
            out.extend(_parse_chrome_bookmarks_html(src.read_text(n), f"{source_label}::{n}"))

    # 5) YouTube HTML watch-history / search-history (in Takeout YouTube folder)
    for n in sorted(src.names):
        low = n.lower()
        if low.endswith("watch-history.html") or low.endswith("search-history.html"):
            folder_posix = PurePosixPath(n).parent.as_posix()
            out.extend(
                _parse_myactivity_generic_html(
                    src.read_text(n),
                    folder_posix,
                    src,
                    f"{source_label}::{n}",
                    media_store,
                    platform="youtube",
                    room_id="yt_watch_history",
                    room_name="YouTube 觀看紀錄",
                    speaker_name="YouTube",
                    is_youtube=True,
                )
            )

    # 6) Takeout/我的活動/*/我的活動.html (and My Activity/*/MyActivity.html)
    for n in sorted(src.names):
        parts = n.split("/")
        if len(parts) == 4 and parts[1] in ("我的活動", "My Activity") and parts[3] in ("我的活動.html", "MyActivity.html"):
            service = parts[2]
            folder_posix = PurePosixPath(n).parent.as_posix()
            src_ref = f"{source_label}::{n}"
            raw_html = src.read_text(n)

            if service == "Gemini Apps":
                out.extend(_parse_gemini_apps_html(raw_html, folder_posix, src, src_ref, media_store))
            elif service == "AI Mode":
                out.extend(_parse_ai_mode_html(raw_html, folder_posix, src, src_ref, media_store))
            elif service == "Chrome" and has_chrome_json:
                continue
            elif service == "YouTube":
                out.extend(
                    _parse_myactivity_generic_html(
                        raw_html,
                        folder_posix,
                        src,
                        src_ref,
                        media_store,
                        platform="youtube",
                        room_id="yt_watch_history",
                        room_name="YouTube 觀看紀錄",
                        speaker_name="YouTube",
                        is_youtube=True,
                    )
                )
            else:
                plat, rid, rname = MYACTIVITY_SERVICE_MAP.get(
                    service,
                    ("google_activity", f"google_{sanitize_name(service.lower(), 24)}", f"Google {service}"),
                )
                out.extend(
                    _parse_myactivity_generic_html(
                        raw_html,
                        folder_posix,
                        src,
                        src_ref,
                        media_store,
                        platform=plat,
                        room_id=rid,
                        room_name=rname,
                        speaker_name=service,
                    )
                )

    return out


def parse_takeout_zip(
    zf: zipfile.ZipFile,
    source_file: str,
    media_store: MediaStore,
) -> List[CorpusMessage]:
    return parse_takeout_source(_TakeoutSource(zf=zf), source_file, media_store)


def parse_takeout_dir(
    takeout_parent_dir: Path,
    media_store: MediaStore,
) -> List[CorpusMessage]:
    return parse_takeout_source(_TakeoutSource(root_dir=takeout_parent_dir), str(takeout_parent_dir), media_store)
