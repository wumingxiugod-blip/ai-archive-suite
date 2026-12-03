"""Acceptance test suite for AI Archive Suite v2:
1. Legacy archive.db migration (preserving existing data & FTS5 search)
2. Multi-account isolation (same platform + same external_id across 2 accounts)
3. Meta (IG/FB/Messenger JSON/ZIP with mojibake repair & media), Discord (ZIP & Exporter JSON), LINE (Taiwan TXT)
4. Chrome Extension JS syntax & Google account detection
"""

from __future__ import annotations

import io
import json
import sqlite3
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

from fastapi.testclient import TestClient
from PIL import Image

PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_ROOT))

from backend.config import save_config
from backend.server import create_app


def make_png_bytes() -> bytes:
    img = Image.new("RGB", (200, 200), (50, 90, 180))
    px = img.load()
    for y in range(200):
        for x in range(200):
            px[x, y] = ((50 + x) % 256, (90 + y) % 256, (180 + (x ^ y)) % 256)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def mojibake(s: str) -> str:
    return s.encode("utf-8").decode("latin-1")


def create_legacy_db(archive_dir: Path) -> None:
    """Create a v1 archive.db WITHOUT account_id and WITH UNIQUE(platform, external_id)."""
    archive_dir.mkdir(parents=True, exist_ok=True)
    db_path = archive_dir / "archive.db"
    conn = sqlite3.connect(str(db_path))
    conn.executescript(
        """
        CREATE TABLE conversations (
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
        CREATE TABLE messages (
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
        CREATE TABLE assets (
            sha256 TEXT PRIMARY KEY,
            relpath TEXT NOT NULL,
            original_mime TEXT DEFAULT '',
            stored_mime TEXT DEFAULT '',
            width INTEGER DEFAULT 0,
            height INTEGER DEFAULT 0,
            size_bytes INTEGER DEFAULT 0,
            created_at TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE conversations_fts USING fts5(
            conversation_id UNINDEXED, platform, title, full_text, tokenize='unicode61'
        );
        INSERT INTO conversations
        (id, platform, external_id, title, url, source_type, created_at, updated_at, message_count, folder_relpath, content_hash)
        VALUES (7, 'chatgpt', 'legacy_ext_001', 'Legacy Biochemistry Note', '', 'web', '2026-11-01T10:00:00+08:00', '2026-11-01T10:00:00+08:00', 1, 'chatgpt/2026-11-01_Legacy_abc123', 'oldhash123');
        INSERT INTO messages (conversation_id, seq, role, content_md, created_at, attachments_json, msg_hash)
        VALUES (7, 0, 'user', 'Citric acid cycle ATP yield calculation', '2026-11-01T10:00:00+08:00', '[]', 'mhash1');
        INSERT INTO conversations_fts (conversation_id, platform, title, full_text)
        VALUES (7, 'chatgpt', 'Legacy Biochemistry Note', 'Citric acid cycle ATP yield calculation');
        """
    )
    conn.commit()
    conn.close()


def run_acceptance_tests() -> None:
    with tempfile.TemporaryDirectory(prefix="ai_arch_v2_acc_") as tmp:
        root = Path(tmp)
        archive_dir = root / "AI_Archive"
        cfg_path = root / "config.json"

        # 1. Seed legacy v1 archive.db BEFORE initializing app
        create_legacy_db(archive_dir)
        save_config(
            {
                "host": "127.0.0.1",
                "port": 18765,
                "archive_dir": str(archive_dir),
                "convert_images_to_webp": True,
                "webp_quality": 88,
                "save_raw_json": True,
                "desktop_watch_enabled": False,
                "desktop_poll_interval_sec": 30,
                "desktop_paths": {},
            },
            cfg_path,
        )

        app = create_app(config_path=cfg_path, start_watchers=False)
        client = TestClient(app)

        # Verify legacy data survived migration & is searchable via FTS5
        r_old = client.get("/api/conversations", params={"q": "Citric"})
        assert r_old.status_code == 200 and r_old.json()["total"] == 1
        old_item = r_old.json()["items"][0]
        assert old_item["id"] == 7 and old_item["account_id"] == "default"

        # Verify SQLite foreign keys are intact
        conn = sqlite3.connect(str(archive_dir / "archive.db"))
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
        conn.close()

        # 2. Multi-account isolation on Google AI Mode with IDENTICAL external_id
        for acct, text in [("acct_school", "School account discussion"), ("acct_personal", "Personal account discussion")]:
            r = client.post(
                "/api/ingest",
                json={
                    "platform": "google_ai",
                    "account_id": acct,
                    "external_id": "gai_shared_ext_99",
                    "title": f"Google AI ({acct})",
                    "messages": [{"role": "user", "content": text}],
                },
            )
            assert r.status_code == 200 and r.json()["status"] == "created"
            assert r.json()["account_id"] == acct

        # Duplicate ingest on acct_school -> unchanged; updated text -> updated, acct_personal untouched
        r_dup = client.post(
            "/api/ingest",
            json={
                "platform": "google_ai",
                "account_id": "acct_school",
                "external_id": "gai_shared_ext_99",
                "title": "Google AI (acct_school)",
                "messages": [{"role": "user", "content": "School account discussion"}],
            },
        )
        assert r_dup.json()["status"] == "unchanged"

        r_upd = client.post(
            "/api/ingest",
            json={
                "platform": "google_ai",
                "account_id": "acct_school",
                "external_id": "gai_shared_ext_99",
                "title": "Google AI (acct_school)",
                "messages": [
                    {"role": "user", "content": "School account discussion"},
                    {"role": "assistant", "content": "Follow-up reply"},
                ],
            },
        )
        assert r_upd.json()["status"] == "updated"

        r_gai_all = client.get("/api/conversations", params={"platform": "google_ai"})
        assert r_gai_all.json()["total"] == 2
        r_gai_p = client.get("/api/conversations", params={"platform": "google_ai", "account_id": "acct_personal"})
        assert r_gai_p.json()["total"] == 1 and r_gai_p.json()["items"][0]["message_count"] == 1

        # Verify Markdown includes account_id in frontmatter
        p_folder = r_gai_p.json()["items"][0]["folder_relpath"]
        assert "acct_personal" in p_folder
        md_content = (archive_dir / p_folder / "conversation.md").read_text(encoding="utf-8")
        assert 'account_id: "acct_personal"' in md_content

        # 3. Meta ZIP (IG + Messenger with Latin-1 mojibake + PNG photo)
        meta_buf = io.BytesIO()
        with zipfile.ZipFile(meta_buf, "w") as zf:
            zf.writestr("your_instagram_activity/messages/inbox/bob_1/photos/pic1.png", make_png_bytes())
            zf.writestr(
                "your_instagram_activity/messages/inbox/bob_1/message_1.json",
                json.dumps({
                    "participants": [{"name": mojibake("小明")}, {"name": mojibake("阿寶")}],
                    "title": mojibake("阿寶"),
                    "thread_path": "inbox/bob_1",
                    "messages": [
                        {
                            "sender_name": mojibake("小明"),
                            "timestamp_ms": 1764750600000,
                            "content": mojibake("這張顯微鏡照片很清楚"),
                            "photos": [{"uri": "your_instagram_activity/messages/inbox/bob_1/photos/pic1.png"}],
                        },
                        {
                            "sender_name": mojibake("阿寶"),
                            "timestamp_ms": 1764750000000,
                            "content": mojibake("傳來看看！"),
                        },
                    ],
                }),
            )
            zf.writestr(
                "messages/inbox/team_2/message_1.json",
                json.dumps({
                    "participants": [{"name": mojibake("小明")}, {"name": mojibake("組員")}],
                    "title": mojibake("專題群組"),
                    "thread_path": "inbox/team_2",
                    "messages": [
                        {"sender_name": mojibake("組員"), "timestamp_ms": 1764751000000, "content": mojibake("明天討論報告")}
                    ],
                }),
            )
        r_meta = client.post(
            "/api/import",
            files={"file": ("meta_export.zip", meta_buf.getvalue(), "application/zip")},
            data={"platform": "auto", "account_id": "meta_main", "self_names": "小明"},
        )
        assert r_meta.status_code == 200, r_meta.text
        msum = r_meta.json()["summary"]
        assert msum["created"] == 2 and set(msum["platforms_detected"]) == {"instagram", "messenger"}
        r_ig_search = client.get("/api/conversations", params={"q": "顯微鏡照片"})
        assert r_ig_search.json()["total"] == 1
        ig_conv = client.get(f"/api/conversations/{r_ig_search.json()['items'][0]['id']}").json()
        ig_md = (archive_dir / ig_conv["folder_relpath"] / "conversation.md").read_text(encoding="utf-8")
        assert "../../../_assets/" in ig_md and (".webp" in ig_md or ".png" in ig_md)

        # 4. Discord Official Data Package ZIP imported into TWO DIFFERENT accounts with same channel ID!
        dc_buf = io.BytesIO()
        with zipfile.ZipFile(dc_buf, "w") as zf:
            zf.writestr("messages/index.json", json.dumps({"555111": "BCI 討論區"}))
            zf.writestr(
                "messages/c555111/messages.csv",
                "ID,Timestamp,Contents,Attachments\n1,2026-12-03 11:00:00,測試雙帳號隔離,\n",
            )
        for dc_acct in ("dc_main", "dc_alt"):
            r_dc = client.post(
                "/api/import",
                files={"file": ("discord_pkg.zip", dc_buf.getvalue(), "application/zip")},
                data={"platform": "auto", "account_id": dc_acct},
            )
            assert r_dc.status_code == 200 and r_dc.json()["summary"]["created"] == 1

        # DiscordChatExporter JSON
        dce_json = {
            "guild": {"name": "BioLab"},
            "channel": {"id": "777888", "name": "general"},
            "messages": [
                {"timestamp": "2026-12-03T12:00:00Z", "author": {"name": "小明"}, "content": "PCR 結果出來了"},
                {"timestamp": "2026-12-03T12:01:00Z", "author": {"name": "學姊"}, "content": "太棒了！"},
            ],
        }
        r_dce = client.post(
            "/api/import",
            files={"file": ("biolab_general.json", json.dumps(dce_json).encode("utf-8"), "application/json")},
            data={"platform": "auto", "account_id": "dc_main", "self_names": "小明"},
        )
        assert r_dce.status_code == 200 and r_dce.json()["summary"]["created"] == 1

        r_dc_all = client.get("/api/conversations", params={"platform": "discord"})
        assert r_dc_all.json()["total"] == 3  # ch_555111 (dc_main) + ch_555111 (dc_alt) + ch_777888 (dc_main)

        # 5. LINE Taiwan Traditional Chinese TXT (with AM/PM and multiline)
        line_content = (
            "[LINE] 與學長的聊天紀錄\n"
            "儲存日期：2026/12/03 18:00\n\n"
            "2026/12/03（四）\n"
            "上午09:05\t學長\t早安，今天幾點進實驗室？\n"
            "下午01:45\t小明\t\"下午兩點到\n"
            "順便帶培養基過去\"\n"
        )
        r_line = client.post(
            "/api/import",
            files={"file": ("[LINE] 與學長的聊天.txt", line_content.encode("utf-8"), "text/plain")},
            data={"platform": "auto", "account_id": "line_main", "self_names": "小明"},
        )
        assert r_line.status_code == 200 and r_line.json()["summary"]["created"] == 1
        r_line_s = client.get("/api/conversations", params={"platform": "line"})
        line_conv = client.get(f"/api/conversations/{r_line_s.json()['items'][0]['id']}").json()
        assert line_conv["messages"][1]["created_at"] == "2026-12-03T13:45:00+08:00"
        assert "下午兩點到\n順便帶培養基過去" in line_conv["messages"][1]["content_md"]

        # 6. Invalid TXT should return 400 with clear error message
        r_bad = client.post(
            "/api/import",
            files={"file": ("random.txt", b"hello world not line", "text/plain")},
            data={"platform": "auto"},
        )
        assert r_bad.status_code == 400 and "LINE" in r_bad.json()["detail"]

        # 7. Stats lists all accounts
        stats = client.get("/api/stats").json()
        for expected_acct in ("default", "acct_school", "acct_personal", "meta_main", "dc_main", "dc_alt", "line_main"):
            assert expected_acct in stats["accounts"], f"Missing account {expected_acct} in {stats['accounts']}"

        # 8. Chrome Extension syntax + Google account detection & Qwen/Kimi/Google AI Mode check
        ext_dir = PROJECT_ROOT / "chrome_extension"
        for js_file in ext_dir.rglob("*.js"):
            chk = subprocess.run(["node", "--check", str(js_file)], capture_output=True, text=True)
            assert chk.returncode == 0, f"JS syntax error in {js_file}: {chk.stderr}"

        node_chk = f"""
        const {{ getAdapterForUrl, detectGoogleAccountId }} = require({json.dumps(str(ext_dir / 'adapters' / 'registry.js'))});
        if (detectGoogleAccountId("https://www.google.com/search?q=hi&udm=50&authuser=1") !== "google_u1") throw new Error("authuser=1 failed");
        if (detectGoogleAccountId("https://gemini.google.com/u/2/app/abc") !== "google_u2") throw new Error("/u/2/ failed");
        for (const [u, p] of [
          ["https://www.google.com/search?q=x&udm=50", "google_ai"],
          ["https://chat.qwen.ai/c/123", "qwen"],
          ["https://kimi.moonshot.cn/chat/456", "kimi"]
        ]) {{
          const a = getAdapterForUrl(u);
          if (!a || a.platform !== p) throw new Error("Adapter failed for " + p);
        }}
        console.log("EXT_V2_OK");
        """
        r_node = subprocess.run(["node", "-e", node_chk], capture_output=True, text=True)
        assert r_node.returncode == 0 and "EXT_V2_OK" in r_node.stdout, r_node.stderr

        print("ALL ACCEPTANCE V2 TESTS PASSED SUCCESSFULLY!")
        print(f"Accounts verified: {stats['accounts']}")


if __name__ == "__main__":
    run_acceptance_tests()
