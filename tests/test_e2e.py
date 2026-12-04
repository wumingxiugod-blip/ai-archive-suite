"""Comprehensive End-to-End Test Suite for AI Archive Suite."""

from __future__ import annotations

import base64
import io
import json
import sqlite3
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

from fastapi.testclient import TestClient
from PIL import Image, ImageDraw

PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_ROOT))

from backend.config import save_config
from backend.server import create_app


def make_test_png_bytes(color=(30, 120, 220)) -> bytes:
    """Create a realistic 256x256 photographic-gradient PNG so WebP compression is verifiable."""
    img = Image.new("RGB", (256, 256), color)
    px = img.load()
    r0, g0, b0 = color
    for y in range(256):
        for x in range(256):
            px[x, y] = ((r0 + x + (y // 2)) % 256, (g0 + y + ((x * y) % 37)) % 256, (b0 + (x ^ y)) % 256)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def create_mock_desktop_sources(base_dir: Path) -> dict[str, str]:
    # 1. Mock Cursor state.vscdb
    cursor_dir = base_dir / "cursor_user"
    ws_dir = cursor_dir / "workspaceStorage" / "ws_001"
    ws_dir.mkdir(parents=True)
    db_path = ws_dir / "state.vscdb"
    conn = sqlite3.connect(str(db_path))
    conn.execute("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)")
    chat_data = {
        "tabs": [
            {
                "tabId": "tab_101",
                "chatTitle": "Fix FastAPI CORS",
                "lastSendTime": 1764700000000,
                "bubbles": [
                    {"type": 1, "text": "How do I enable CORS in FastAPI?"},
                    {
                        "type": 2,
                        "text": "Use `CORSMiddleware`.",
                        "codeBlocks": [{"languageId": "python", "content": "app.add_middleware(CORSMiddleware)"}],
                    },
                ],
            }
        ]
    }
    conn.execute(
        "INSERT INTO ItemTable (key, value) VALUES (?, ?)",
        ("workbench.panel.aichat.view.aichat.chatdata", json.dumps(chat_data)),
    )
    conn.commit()
    conn.close()

    # 2. Mock Antigravity brain folder with MD + PNG
    ag_dir = base_dir / "antigravity"
    brain_conv = ag_dir / "brain" / "conv_abc123"
    brain_conv.mkdir(parents=True)
    (brain_conv / "implementation_plan.md").write_text("# Lumina 3D Viewer Plan\n\nBuild cel-shaded shader.", encoding="utf-8")
    (brain_conv / "preview.png").write_bytes(make_test_png_bytes((20, 180, 120)))

    # 3. Mock Codex sessions/*.jsonl
    codex_dir = base_dir / "codex"
    sess_dir = codex_dir / "sessions" / "2026" / "12"
    sess_dir.mkdir(parents=True)
    codex_lines = [
        json.dumps({"type": "session_meta", "timestamp": "2026-12-03T10:00:00Z", "payload": {"id": "codex_sess_01"}}),
        json.dumps({
            "type": "response_item",
            "timestamp": "2026-12-03T10:00:01Z",
            "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Write a pytest fixture"}]},
        }),
        json.dumps({
            "type": "response_item",
            "timestamp": "2026-12-03T10:00:05Z",
            "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "```python\nimport pytest\n```"}]},
        }),
    ]
    (sess_dir / "rollout-01.jsonl").write_text("\n".join(codex_lines), encoding="utf-8")

    # 4. Mock VS Code Copilot Chat session JSON
    vscode_dir = base_dir / "vscode_user"
    cs_dir = vscode_dir / "workspaceStorage" / "ws_abc" / "chatSessions"
    cs_dir.mkdir(parents=True)
    copilot_session = {
        "sessionId": "cp_sess_99",
        "customTitle": "SQLite FTS5 Query Help",
        "creationDate": 1764700000000,
        "requests": [
            {
                "timestamp": 1764700005000,
                "message": {"text": "How does SQLite FTS5 snippet() work?"},
                "response": [{"value": "Use `snippet(table, col, '<mark>', '</mark>', '...', 24)`."}],
            }
        ],
    }
    (cs_dir / "cp_sess_99.json").write_text(json.dumps(copilot_session), encoding="utf-8")

    return {
        "cursor": str(cursor_dir),
        "antigravity": str(ag_dir),
        "codex": str(codex_dir),
        "vscode_copilot": str(vscode_dir),
    }


def run_all_tests() -> None:
    with tempfile.TemporaryDirectory(prefix="ai_arch_test_") as tmp:
        tmp_path = Path(tmp)
        archive_dir = tmp_path / "AI_Archive"
        cfg_path = tmp_path / "config.json"
        desktop_paths = create_mock_desktop_sources(tmp_path / "mock_desktop")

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
                "desktop_paths": desktop_paths,
            },
            cfg_path,
        )

        app = create_app(config_path=cfg_path, start_watchers=False)
        client = TestClient(app)

        # 1. Dashboard & Health
        r_idx = client.get("/")
        assert r_idx.status_code == 200 and "AI Archive Suite" in r_idx.text
        r_health = client.get("/api/health")
        assert r_health.status_code == 200 and r_health.json()["status"] == "ok"

        # 2. Ingest Web conversation with PNG image -> verify WebP conversion & SHA-256 deduplication
        png_bytes = make_test_png_bytes()
        data_url = "data:image/png;base64," + base64.b64encode(png_bytes).decode("ascii")

        payload1 = {
            "platform": "claude",
            "external_id": "claude_001",
            "title": "Biochemistry Glycolysis Notes",
            "url": "https://claude.ai/chat/claude_001",
            "messages": [
                {
                    "role": "user",
                    "content": "Explain this pathway diagram:\n\n![diagram](https://cdn.example.com/img1.png)",
                    "attachments": [{"data_url": data_url, "original_url": "https://cdn.example.com/img1.png", "alt": "diagram"}],
                },
                {"role": "assistant", "content": "Glycolysis converts glucose to pyruvate.\n\n```python\nprint('ATP net = 2')\n```"},
            ],
        }
        r1 = client.post("/api/ingest", json=payload1)
        assert r1.status_code == 200 and r1.json()["status"] == "created"
        conv1_id = r1.json()["conversation_id"]

        # Re-ingest identical payload -> must be unchanged
        r1_dup = client.post("/api/ingest", json=payload1)
        assert r1_dup.json()["status"] == "unchanged"

        # Ingest SAME image on Gemini -> must deduplicate asset on disk!
        payload2 = {
            "platform": "gemini",
            "external_id": "gem_002",
            "title": "Same Image Check",
            "url": "https://gemini.google.com/app/gem_002",
            "messages": [
                {"role": "user", "content": "Compare this image", "attachments": [{"data_url": data_url, "alt": "same_img"}]},
                {"role": "assistant", "content": "Looks like the same pathway diagram."},
            ],
        }
        r2 = client.post("/api/ingest", json=payload2)
        assert r2.status_code == 200 and r2.json()["status"] == "created"

        stats = client.get("/api/stats").json()
        assert stats["total_assets"] == 1, f"Expected 1 deduplicated asset, got {stats['total_assets']}"
        assert stats["assets_size_bytes"] < len(png_bytes), "Expected WebP to be smaller than original PNG"

        # Verify Markdown & Asset Serving
        conv1 = client.get(f"/api/conversations/{conv1_id}").json()
        md_file = archive_dir / conv1["folder_relpath"] / "conversation.md"
        raw_file = archive_dir / conv1["folder_relpath"] / "raw.json"
        assert md_file.exists() and raw_file.exists()
        md_text = md_file.read_text(encoding="utf-8")
        assert "../../_assets/" in md_text and ".webp" in md_text and "```python" in md_text

        asset_rel = conv1["messages"][0]["attachments"][0]["relpath"]
        r_asset = client.get(f"/api/assets/{asset_rel}")
        assert r_asset.status_code == 200 and len(r_asset.content) > 0

        # 3. Desktop Watchers Scan (Cursor, Antigravity, Codex, VS Code Copilot)
        r_scan = client.post("/api/desktop/scan")
        assert r_scan.status_code == 200
        scan_summary = r_scan.json()["summary"]
        for p in ("cursor", "antigravity", "codex", "copilot"):
            assert scan_summary[p]["created"] == 1, f"Desktop watcher {p} failed: {scan_summary[p]}"

        # 4. Official Bulk Importers (ChatGPT ZIP with image, Claude, DeepSeek, Gemini Takeout)
        # 4a. ChatGPT ZIP
        zbuf = io.BytesIO()
        with zipfile.ZipFile(zbuf, "w") as zf:
            zf.writestr("file-abc123.png", make_test_png_bytes((200, 60, 60)))
            cgpt_json = [
                {
                    "id": "cgpt_hist_1",
                    "title": "Old ChatGPT Thread",
                    "create_time": 1760000000,
                    "current_node": "n2",
                    "mapping": {
                        "n1": {
                            "parent": None,
                            "message": {
                                "author": {"role": "user"},
                                "content": {"parts": ["Check this photo", {"asset_pointer": "file-service://file-abc123"}]},
                            },
                        },
                        "n2": {
                            "parent": "n1",
                            "message": {"author": {"role": "assistant"}, "content": {"parts": ["Great photo!"]}},
                        },
                    },
                }
            ]
            zf.writestr("conversations.json", json.dumps(cgpt_json))
        r_imp_cgpt = client.post(
            "/api/import",
            files={"file": ("chatgpt_export.zip", zbuf.getvalue(), "application/zip")},
            data={"platform": "auto"},
        )
        assert r_imp_cgpt.status_code == 200 and r_imp_cgpt.json()["summary"]["created"] == 1

        # 4b. DeepSeek JSON
        ds_json = [
            {
                "id": "ds_01",
                "title": "DeepSeek R1 Test",
                "mapping": {
                    "root": {"children": ["m1"]},
                    "m1": {"children": ["m2"], "message": {"fragments": [{"type": "REQUEST", "content": "Solve x^2=4"}]}},
                    "m2": {"children": [], "message": {"fragments": [{"type": "THINK", "content": "x = +-2"}, {"type": "RESPONSE", "content": "x = 2 or -2"}]}},
                },
            }
        ]
        r_imp_ds = client.post(
            "/api/import",
            files={"file": ("deepseek.json", json.dumps(ds_json).encode("utf-8"), "application/json")},
            data={"platform": "auto"},
        )
        assert r_imp_ds.status_code == 200 and r_imp_ds.json()["summary"]["platform"] == "deepseek"
        assert r_imp_ds.json()["summary"]["created"] == 1

        # 5. Full-text Search (FTS5)
        r_search = client.get("/api/conversations", params={"q": "Glycolysis"})
        assert r_search.status_code == 200 and r_search.json()["total"] == 1
        r_search_code = client.get("/api/conversations", params={"q": "CORSMiddleware"})
        assert r_search_code.status_code == 200 and r_search_code.json()["total"] == 1

        # 6. Settings Update
        r_set = client.post("/api/settings", json={"convert_images_to_webp": False, "webp_quality": 92})
        assert r_set.status_code == 200 and r_set.json()["settings"]["convert_images_to_webp"] is False

        # 7. Chrome Extension Manifest + JS Syntax + Adapter Routing Verification (via Node.js)
        ext_dir = PROJECT_ROOT / "chrome_extension"
        manifest = json.loads((ext_dir / "manifest.json").read_text(encoding="utf-8"))
        assert manifest["manifest_version"] == 3
        for icon_rel in manifest["icons"].values():
            assert (ext_dir / icon_rel).exists(), f"Missing icon: {icon_rel}"

        for js_file in ext_dir.rglob("*.js"):
            chk = subprocess.run(["node", "--check", str(js_file)], capture_output=True, text=True)
            assert chk.returncode == 0, f"JS syntax error in {js_file}: {chk.stderr}"

        # Unit test all 9 web URL adapters in Node.js
        node_test = f"""
        const {{ getAdapterForUrl }} = require({json.dumps(str(ext_dir / 'adapters' / 'registry.js'))});
        const urls = [
          ["https://www.google.com/search?q=test&udm=50&aep=11", "google_ai"],
          ["https://chatgpt.com/c/abc-123", "chatgpt"],
          ["https://claude.ai/chat/def-456", "claude"],
          ["https://gemini.google.com/app/ghi-789", "gemini"],
          ["https://grok.com/chat/jkl-000", "grok"],
          ["https://chat.deepseek.com/a/chat/s/mno-111", "deepseek"],
          ["https://chat.qwen.ai/c/pqr-222", "qwen"],
          ["https://kimi.moonshot.cn/chat/stu-333", "kimi"],
          ["https://copilot.microsoft.com/chats/vwx-444", "copilot"]
        ];
        for (const [u, expected] of urls) {{
          const a = getAdapterForUrl(u);
          if (!a || a.platform !== expected) {{
            throw new Error(`Adapter mismatch for ${{u}}: got ${{a && a.platform}} expected ${{expected}}`);
          }}
        }}
        console.log("ALL_9_WEB_ADAPTERS_OK");
        """
        res_node = subprocess.run(["node", "-e", node_test], capture_output=True, text=True)
        assert res_node.returncode == 0 and "ALL_9_WEB_ADAPTERS_OK" in res_node.stdout, res_node.stderr

        print("ALL E2E TESTS PASSED SUCCESSFULLY!")
        print(f"Final DB stats: {client.get('/api/stats').json()['total_conversations']} conversations, {client.get('/api/stats').json()['total_assets']} deduplicated assets.")


if __name__ == "__main__":
    run_all_tests()
