"""Parser for LINE official exported .txt chat logs (Traditional Chinese Taiwan & English formats)."""

from __future__ import annotations

import re
from pathlib import Path
from typing import List, Set

from parsers.common import CorpusMessage, is_self_name

# Matches: 2026/12/03（四） or 2026/12/03(Thu) or 2026.12.03 Thu or Thu, 12/03/2026
DATE_HEADER_RE = re.compile(
    r"^(?:(?P<y>\d{4})[./-](?P<m>\d{1,2})[./-](?P<d>\d{1,2})\s*(?:[\(（][^\)）]+[\)）]|Sun|Mon|Tue|Wed|Thu|Fri|Sat)?|"
    r"(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat),\s*(?P<m2>\d{1,2})/(?P<d2>\d{1,2})/(?P<y2>\d{4}))\s*$"
)

# Matches: 下午05:10\tSender\tMessage  OR  17:10\tSender\tMessage  OR  5:10 PM\tSender\tMessage
MSG_LINE_RE = re.compile(
    r"^(?P<ampm_zh>上午|下午)?\s*(?P<hh>\d{1,2}):(?P<mm>\d{2})(?:\s*(?P<ampm_en>AM|PM|am|pm))?\t(?P<sender>[^\t]+)\t(?P<body>.*)$"
)


def is_line_txt(content_head: str, filename: str) -> bool:
    if "[line]" in filename.lower():
        return True
    return any(
        marker in content_head
        for marker in ("的聊天紀錄", "Chat history with", "儲存日期：", "Saved on:")
    )


def _to_24h(hh: int, ampm_zh: str | None, ampm_en: str | None) -> int:
    if ampm_zh == "下午" or (ampm_en and ampm_en.upper() == "PM"):
        return hh if hh == 12 else hh + 12
    if ampm_zh == "上午" or (ampm_en and ampm_en.upper() == "AM"):
        return 0 if hh == 12 else hh
    return hh


def parse_line_txt(path: Path, self_names: Set[str]) -> List[CorpusMessage]:
    text = path.read_text(encoding="utf-8-sig", errors="ignore")
    lines = text.splitlines()
    if not lines:
        return []

    # Infer room name from first line or filename
    room_name = path.stem
    m_title = re.search(r"\[LINE\]\s*與(.+?)的聊天", lines[0] + " " + path.stem)
    if m_title:
        room_name = m_title.group(1).strip()
    else:
        m_en = re.search(r"Chat history with (.+)", lines[0])
        if m_en:
            room_name = m_en.group(1).strip()

    room_id = f"line_{room_name}"
    current_date = ""
    out: List[CorpusMessage] = []

    for raw_line in lines:
        line = raw_line.rstrip("\r\n")
        dm = DATE_HEADER_RE.match(line.strip())
        if dm:
            y = int(dm.group("y") or dm.group("y2"))
            mo = int(dm.group("m") or dm.group("m2"))
            d = int(dm.group("d") or dm.group("d2"))
            current_date = f"{y:04d}-{mo:02d}-{d:02d}"
            continue

        mm = MSG_LINE_RE.match(line)
        if mm:
            hh = _to_24h(int(mm.group("hh")), mm.group("ampm_zh"), mm.group("ampm_en"))
            mi = int(mm.group("mm"))
            ts = f"{current_date}T{hh:02d}:{mi:02d}:00+08:00" if current_date else ""
            sender = mm.group("sender").strip()
            body = mm.group("body")
            # Strip wrapping double-quotes LINE adds to multiline messages
            if body.startswith('"') and body.endswith('"') and len(body) >= 2:
                body = body[1:-1]
            role = "self" if is_self_name(sender, self_names) else "other"
            out.append(
                CorpusMessage(
                    platform="line",
                    channel_type="social",
                    room_id=room_id,
                    room_name=room_name,
                    ts=ts,
                    speaker_role=role,
                    speaker_name=sender,
                    text=body.strip(),
                    source_file=str(path),
                )
            )
        elif out and line.strip() and not line.startswith("儲存日期") and not line.startswith("Saved on"):
            # Continuation line of a multiline message
            cont = line[:-1] if line.endswith('"') else line
            out[-1].text = (out[-1].text + "\n" + cont).strip()

    return out
