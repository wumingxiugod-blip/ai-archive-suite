"""End-to-end verification test for Corpus ETL Toolkit across AI + Meta + LINE + Discord + Deduplication."""

from __future__ import annotations

import io
import json
import sqlite3
import sys
import tempfile
import zipfile
from pathlib import Path

from PIL import Image

PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_ROOT))

from build_corpus import run_pipeline


def make_png_bytes() -> bytes:
    img = Image.new("RGB", (256, 256), (40, 100, 200))
    px = img.load()
    for y in range(256):
        for x in range(256):
            px[x, y] = ((40 + x + (y // 2)) % 256, (100 + y + ((x * y) % 37)) % 256, (200 + (x ^ y)) % 256)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def encode_meta_mojibake(s: str) -> str:
    """Simulate Meta's infamous Latin-1 escaped UTF-8 encoding."""
    return s.encode("utf-8").decode("latin-1")


def test_full_etl() -> None:
    with tempfile.TemporaryDirectory(prefix="corpus_etl_test_") as tmp:
        root = Path(tmp)
        raw_dir = root / "raw_exports"
        out_dir = root / "Corpus_Output"
        raw_dir.mkdir(parents=True)

        # 1. Mock Meta Instagram ZIP (with Latin-1 Chinese mojibake + photo)
        ig_zip = raw_dir / "instagram_export.zip"
        with zipfile.ZipFile(ig_zip, "w") as zf:
            zf.writestr("your_instagram_activity/messages/inbox/alice_123/photos/p1.png", make_png_bytes())
            ig_payload = {
                "participants": [{"name": encode_meta_mojibake("小明")}, {"name": encode_meta_mojibake("阿華")}],
                "title": encode_meta_mojibake("阿華"),
                "thread_path": "inbox/alice_123",
                "messages": [
                    {
                        "sender_name": encode_meta_mojibake("小明"),
                        "timestamp_ms": 1764750600000,
                        "content": encode_meta_mojibake("實驗室切片看完了，晚點吃飯！"),
                        "photos": [{"uri": "your_instagram_activity/messages/inbox/alice_123/photos/p1.png"}],
                    },
                    {
                        "sender_name": encode_meta_mojibake("阿華"),
                        "timestamp_ms": 1764750000000,
                        "content": encode_meta_mojibake("你今天去實驗室了嗎？"),
                    },
                ],
            }
            zf.writestr("your_instagram_activity/messages/inbox/alice_123/message_1.json", json.dumps(ig_payload))

        # 2. Mock LINE Traditional Chinese Taiwan .txt export
        line_txt = raw_dir / "[LINE] 與實驗室學長的聊天.txt"
        line_txt.write_text(
            "[LINE] 與實驗室學長的聊天紀錄\n"
            "儲存日期：2026/12/03 17:10\n\n"
            "2026/12/03（四）\n"
            "上午09:15\t實驗室學長\t今天 PCR 跑好了嗎？\n"
            "下午02:30\t小明\t\"跑好了，電泳圖很清楚\n"
            "晚點傳給你\"\n",
            encoding="utf-8",
        )

        # 3. Mock Discord Official Data Package ZIP
        dc_zip = raw_dir / "discord_package.zip"
        with zipfile.ZipFile(dc_zip, "w") as zf:
            zf.writestr("messages/index.json", json.dumps({"999888": "BCI 研究群組"}))
            zf.writestr(
                "messages/c999888/messages.csv",
                "ID,Timestamp,Contents,Attachments\n"
                "101,2026-12-03 10:00:00,我覺得這篇 EEG 論文很值得看,\n",
            )

        # 4. Mock ChatGPT JSON + Claude JSON
        (raw_dir / "chatgpt.json").write_text(
            json.dumps([
                {
                    "id": "cg_01",
                    "title": "PCR Primer Design",
                    "create_time": 1764740000,
                    "current_node": "n2",
                    "mapping": {
                        "n1": {"parent": None, "message": {"author": {"role": "user"}, "content": {"parts": ["幫我檢查這組引子 Tm 值"]}}},
                        "n2": {"parent": "n1", "message": {"author": {"role": "assistant"}, "content": {"parts": ["Tm 約為 60.5°C，非常理想。"]}}},
                    },
                }
            ]),
            encoding="utf-8",
        )
        (raw_dir / "claude.json").write_text(
            json.dumps([
                {
                    "uuid": "cl_01",
                    "name": "Digital Twin Architecture",
                    "created_at": "2026-12-03T11:00:00Z",
                    "chat_messages": [
                        {"sender": "human", "text": "每季用官方匯出做語料庫好嗎？", "created_at": "2026-12-03T11:00:00Z"},
                        {"sender": "assistant", "text": "非常務實且零維護成本。", "created_at": "2026-12-03T11:00:05Z"},
                    ],
                }
            ]),
            encoding="utf-8",
        )

        # 5. Mock DeepSeek v3 ZIP (chat_sessions/<id>.json + chat_session_index.json + image export_path)
        ds_zip = raw_dir / "deepseek_v3.zip"
        with zipfile.ZipFile(ds_zip, "w") as zf:
            zf.writestr("manifest.json", json.dumps({"export_format_version": 3}))
            zf.writestr("chat_session_index.json", json.dumps([{"id": "ds_v3_1", "title": "DeepSeek V3 Test", "message_count": 2}]))
            zf.writestr("chat_sessions/ds_v3_1_files/img1.png", make_png_bytes())
            zf.writestr(
                "chat_sessions/ds_v3_1.json",
                json.dumps({
                    "id": "ds_v3_1",
                    "title": "DeepSeek V3 Test",
                    "current_message_id": 2,
                    "inserted_at": "2026-12-03T12:00:00Z",
                    "messages": [
                        {
                            "id": 1,
                            "parent_id": None,
                            "role": "USER",
                            "inserted_at": "2026-12-03T12:00:01Z",
                            "fragments": [
                                {"type": "FILE", "files": [{"id": "f1", "file_name": "img1.png", "export_path": "chat_sessions/ds_v3_1_files/img1.png", "is_image": True}]},
                                {"type": "REQUEST", "content": "Analyze this DeepSeek image"},
                            ],
                        },
                        {
                            "id": 2,
                            "parent_id": 1,
                            "role": "ASSISTANT",
                            "inserted_at": "2026-12-03T12:00:05Z",
                            "fragments": [
                                {"type": "THINK", "content": "Checking diagram"},
                                {"type": "RESPONSE", "content": "DeepSeek v3 parsed cleanly."},
                            ],
                        },
                    ],
                }),
            )

        # 6. Mock Grok Official ZIP (prod-grok-backend.json + extensionless prod-mc-asset-server content + Mongo $date)
        grok_zip = raw_dir / "grok_official.zip"
        with zipfile.ZipFile(grok_zip, "w") as zf:
            zf.writestr("ttl/30d/export_data/uid1/prod-mc-asset-server//att_png_1/content", make_png_bytes())
            zf.writestr("ttl/30d/export_data/uid1/prod-mc-asset-server//att_pdf_2/content", b"%PDF-1.7\n%mock\n")
            zf.writestr(
                "ttl/30d/export_data/uid1/prod-grok-backend.json",
                json.dumps({
                    "conversations": [
                        {
                            "conversation": {
                                "id": "grok_c1",
                                "title": "Grok Export Test",
                                "create_time": {"$date": {"$numberLong": "1796036311000"}},
                                "leaf_response_id": "r2",
                            },
                            "responses": [
                                {
                                    "response": {
                                        "_id": "r1",
                                        "sender": "human",
                                        "message": "Check Grok attachment",
                                        "create_time": {"$date": {"$numberLong": "1796036311485"}},
                                        "parent_response_id": None,
                                        "file_attachments": ["att_png_1", "att_pdf_2"],
                                    }
                                },
                                {
                                    "response": {
                                        "_id": "r2",
                                        "sender": "ASSISTANT",
                                        "message": "Grok response OK.",
                                        "create_time": {"$date": {"$numberLong": "1796036315000"}},
                                        "parent_response_id": "r1",
                                        "file_attachments": [],
                                    }
                                },
                            ],
                        }
                    ]
                }),
            )

        # 7. Mock AI Archive Suite folder (web record ingested, desktop record skipped)
        ai_arch_dir = root / "AI_Archive"
        (ai_arch_dir / "_assets" / "ab").mkdir(parents=True)
        (ai_arch_dir / "_assets" / "ab" / "ab1234.png").write_bytes(make_png_bytes())
        web_conv = ai_arch_dir / "google_ai" / "2026-12-03_search_111"
        web_conv.mkdir(parents=True)
        (web_conv / "raw.json").write_text(
            json.dumps({
                "platform": "google_ai",
                "external_id": "g_ai_1",
                "title": "Google AI Mode Query",
                "source_type": "web",
                "created_at": "2026-12-03T13:00:00+08:00",
                "messages": [
                    {"seq": 0, "role": "user", "content_md": "What is udm=50?", "created_at": "2026-12-03T13:00:00+08:00", "attachments": [{"relpath": "_assets/ab/ab1234.png", "mime": "image/png"}]},
                    {"seq": 1, "role": "assistant", "content_md": "Google AI Mode parameter.", "created_at": "2026-12-03T13:00:02+08:00", "attachments": []},
                ],
            }),
            encoding="utf-8",
        )
        desk_conv = ai_arch_dir / "cursor" / "2026-12-03_desk_222"
        desk_conv.mkdir(parents=True)
        (desk_conv / "raw.json").write_text(
            json.dumps({
                "platform": "cursor",
                "external_id": "cur_skip",
                "title": "Should Be Skipped",
                "source_type": "desktop",
                "created_at": "2026-12-03T13:05:00+08:00",
                "messages": [{"seq": 0, "role": "user", "content_md": "Skip desktop duplicate", "attachments": []}],
            }),
            encoding="utf-8",
        )

        # 8. Mock Desktop AI: Cursor composerData + bubbleId, and Antigravity transcript.jsonl + transcript_full.jsonl + summaries
        mock_cursor = root / "mock_cursor"
        (mock_cursor / "globalStorage").mkdir(parents=True)
        cdb = sqlite3.connect(str(mock_cursor / "globalStorage" / "state.vscdb"))
        cdb.execute("CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)")
        cdb.execute(
            "INSERT INTO cursorDiskKV VALUES (?, ?)",
            (
                "composerData:comp_1",
                json.dumps({
                    "composerId": "comp_1",
                    "name": "Cursor Composer Test",
                    "createdAt": 1764750000000,
                    "fullConversationHeadersOnly": [
                        {"bubbleId": "b1", "type": 1},
                        {"bubbleId": "b2", "type": 2},
                    ],
                }),
            ),
        )
        cdb.execute(
            "INSERT INTO cursorDiskKV VALUES (?, ?)",
            ("bubbleId:comp_1:b1", json.dumps({"type": 1, "text": "Composer user prompt", "createdAt": "2026-12-03T14:00:00Z"})),
        )
        cdb.execute(
            "INSERT INTO cursorDiskKV VALUES (?, ?)",
            ("bubbleId:comp_1:b2", json.dumps({"type": 2, "text": "Composer assistant reply", "createdAt": "2026-12-03T14:00:05Z"})),
        )
        cdb.commit()
        cdb.close()

        mock_ag = root / "mock_ag"
        mock_ag.mkdir(parents=True)
        sdb = sqlite3.connect(str(mock_ag / "conversation_summaries.db"))
        sdb.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, parent_conversation_id TEXT)")
        sdb.execute("INSERT INTO conversation_summaries VALUES ('ag_main', 'Main AG Session', '')")
        sdb.execute("INSERT INTO conversation_summaries VALUES ('ag_sub', 'Subagent Task', 'ag_main')")
        sdb.commit()
        sdb.close()

        ag_logs = mock_ag / "brain" / "ag_main" / ".system_generated" / "logs"
        ag_logs.mkdir(parents=True)
        (ag_logs / "transcript.jsonl").write_text(
            "\n".join([
                json.dumps({"step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "created_at": "2026-12-03T15:00:00Z", "content": "Short preview", "truncated_fields": ["content"]}),
                json.dumps({"step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "created_at": "2026-12-03T15:00:05Z", "content": "Full AG reply"}),
                '{"broken_json_line": ',
            ]),
            encoding="utf-8",
        )
        (ag_logs / "transcript_full.jsonl").write_text(
            json.dumps({"step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "created_at": "2026-12-03T15:00:00Z", "content": "Full untruncated AG user prompt"}) + "\n",
            encoding="utf-8",
        )
        sub_logs = mock_ag / "brain" / "ag_sub" / ".system_generated" / "logs"
        sub_logs.mkdir(parents=True)
        (sub_logs / "transcript.jsonl").write_text(
            json.dumps({"step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "created_at": "2026-12-03T15:01:00Z", "content": "Subagent brief should be skipped"}) + "\n",
            encoding="utf-8",
        )

        # 9. Mock Qwen Official JSON (content_list phases + attached file)
        (raw_dir / "qwen_export.json").write_text(
            json.dumps({
                "success": True,
                "request_id": "req_1",
                "data": [
                    {
                        "id": "qw_c1",
                        "title": "Qwen Test Conv",
                        "created_at": 1795830393,
                        "currentId": "qw_m2",
                        "chat": {
                            "history": {
                                "currentId": "qw_m2",
                                "messages": {
                                    "qw_m1": {
                                        "id": "qw_m1",
                                        "role": "user",
                                        "parentId": None,
                                        "timestamp": 1795830393,
                                        "content": "Summarize Qwen PDF",
                                        "files": [{"name": "lec1.pdf"}],
                                    },
                                    "qw_m2": {
                                        "id": "qw_m2",
                                        "role": "assistant",
                                        "parentId": "qw_m1",
                                        "timestamp": 1795830399,
                                        "content": "",
                                        "content_list": [
                                            {"phase": "thinking_summary", "extra": {"summary_thought": {"content": ["Reading PDF"]}}},
                                            {"phase": "answer", "content": "Qwen answer content."},
                                        ],
                                    },
                                },
                            }
                        },
                    }
                ],
            }),
            encoding="utf-8",
        )

        # 10. Mock Google Takeout ZIP (Gemini Apps HTML, AI Mode HTML + Lens, Workspace, NotebookLM, YouTube CSV/HTML, Search, Assistant, Chrome JSON)
        takeout_zip = raw_dir / "takeout_mock.zip"
        with zipfile.ZipFile(takeout_zip, "w") as zf:
            zf.writestr("Takeout/我的活動/Gemini Apps/img_ga.png", make_png_bytes())
            zf.writestr(
                "Takeout/我的活動/Gemini Apps/我的活動.html",
                '<html><body><div class="mdl-grid">'
                '<div class="outer-cell mdl-cell mdl-cell--12-col mdl-shadow--2dp"><div class="mdl-grid">'
                '<div class="header-cell mdl-cell mdl-cell--12-col"><p class="mdl-typography--title">Gemini Apps<br></p></div>'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">'
                'Prompted&nbsp;第二句追問<br>2026年12月3日 晚上20:10:00 CST<br><p>Gemini 第二段回覆</p><br></div>'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1 mdl-typography--text-right"></div>'
                '<div class="content-cell mdl-cell mdl-cell--12-col mdl-typography--caption"><b>詳細資料：</b><br>https://gemini.google.com/app/ga_conv_1</div>'
                '</div></div>'
                '<div class="outer-cell mdl-cell mdl-cell--12-col mdl-shadow--2dp"><div class="mdl-grid">'
                '<div class="header-cell mdl-cell mdl-cell--12-col"><p class="mdl-typography--title">Gemini Apps<br></p></div>'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">'
                'Prompted&nbsp;第一句提問<br>Attached 1 file.<br>- &nbsp;<a href="img_ga.png">img_ga.png</a><br>'
                '2026年12月3日 下午5:00:00 CST<br><p>Gemini 第一段回覆</p><br></div>'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1 mdl-typography--text-right"><img src="img_ga.png"></div>'
                '<div class="content-cell mdl-cell mdl-cell--12-col mdl-typography--caption"><b>詳細資料：</b><br>https://gemini.google.com/app/ga_conv_1</div>'
                '</div></div>'
                '<div class="outer-cell mdl-cell mdl-cell--12-col mdl-shadow--2dp"><div class="mdl-grid">'
                '<div class="header-cell mdl-cell mdl-cell--12-col"><p class="mdl-typography--title">Gemini Apps<br></p></div>'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">'
                'Prompted&nbsp;Bad\x10Ctrl\x11Chars<br>2026年12月3日 下午4:00:00 CST<br><p>Sanitized path ok</p><br></div>'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1 mdl-typography--text-right"></div>'
                '<div class="content-cell mdl-cell mdl-cell--12-col mdl-typography--caption"><b>詳細資料：</b><br>https://gemini.google.com/app/ga_conv_2</div>'
                '</div></div>'
                '</div></body></html>',
            )
            zf.writestr("Takeout/我的活動/AI Mode/lens_1.png", make_png_bytes())
            zf.writestr(
                "Takeout/我的活動/AI Mode/我的活動.html",
                '<html><body><div class="mdl-grid">'
                '<div class="outer-cell mdl-cell mdl-cell--12-col mdl-shadow--2dp"><div class="mdl-grid">'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">'
                'Searched for&nbsp;<a href="https://www.google.com/?udm=50&q=test">AI Mode 提問</a><br>'
                '2026年12月1日 下午5:34:20 CST<br>'
                '<p><strong>Your prompt:</strong><br>AI Mode 提問</p>'
                '<p><strong>Search&#39;s response:</strong><br>AI Mode 回覆內容</p></div>'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1 mdl-typography--text-right"></div>'
                '<div class="content-cell mdl-cell mdl-cell--12-col mdl-typography--caption"></div></div></div>'
                '<div class="outer-cell mdl-cell mdl-cell--12-col mdl-shadow--2dp"><div class="mdl-grid">'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">'
                'Searched with Google Lens<br>2026年12月1日 下午5:34:08 CST<br></div>'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1 mdl-typography--text-right"><img src="lens_1.png"></div>'
                '<div class="content-cell mdl-cell mdl-cell--12-col mdl-typography--caption"></div></div></div>'
                '<div class="outer-cell mdl-cell mdl-cell--12-col mdl-shadow--2dp"><div class="mdl-grid">'
                '<div class="header-cell mdl-cell mdl-cell--12-col"><p class="mdl-typography--title">Gemini Apps<br></p></div>'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">'
                'Prompted&nbsp;Bad\x10Ctrl\x11Chars<br>2026年12月3日 下午4:00:00 CST<br><p>Sanitized path ok</p><br></div>'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1 mdl-typography--text-right"></div>'
                '<div class="content-cell mdl-cell mdl-cell--12-col mdl-typography--caption"><b>詳細資料：</b><br>https://gemini.google.com/app/ga_conv_2</div>'
                '</div></div>'
                '</div></body></html>',
            )
            zf.writestr(
                "Takeout/Gemini in Workspace/Conversation History/conversation_1.txt",
                json.dumps({
                    "title": "Workspace Test",
                    "creation_time": "2026-05-21T09:32:21Z",
                    "conversation_turns": [
                        {"user_turn": {"prompt": "Workspace prompt", "turn_index": 0, "turn_last_modified": "2026-05-21T09:32:21Z"}},
                        {"system_turn": {"text": [{"data": "Workspace reply"}], "turn_index": 1, "turn_last_modified": "2026-05-21T09:32:22Z"}},
                    ],
                }),
            )
            zf.writestr(
                "Takeout/NotebookLM/NB1/ metadata.json",
                json.dumps({"title": "My Notebook", "metadata": {"lastViewed": "2026-08-10T10:44:00Z"}}),
            )
            zf.writestr(
                "Takeout/NotebookLM/NB1/Chat History/Chat Session - nb_s1.html",
                "MODEL: <p>NB Model Second</p>\nUSER: <p>NB User Second</p>\nMODEL: <p>NB Model First</p>\nUSER: <p>NB User First</p>\n",
            )
            zf.writestr(
                "Takeout/NotebookLM/NB1/Sources/textbook.pdf.html",
                "<p>Textbook paragraph should not enter self_only.</p>",
            )
            zf.writestr(
                "Takeout/YouTube 和 YouTube Music/comments/comments.csv",
                '留言 ID,頻道 ID,留言建立時間戳記,價格,原始留言 ID,影片 ID,留言文字,頂層留言 ID\n'
                'c1,ch1,2026-01-20T11:56:50+00:00,0,,vid1,"{""text"":""@user""},{""text"":"" 留言測試""}",\n',
            )
            zf.writestr(
                "Takeout/YouTube 和 YouTube Music/觀看記錄/watch-history.html",
                '<html><body><div class="mdl-grid">'
                '<div class="outer-cell mdl-cell mdl-cell--12-col mdl-shadow--2dp"><div class="mdl-grid">'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">'
                'Watched&nbsp;<a href="https://www.youtube.com/watch?v=v1">科學影片</a><br>2026年11月11日 上午11:39:12 CST<br></div>'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1 mdl-typography--text-right"></div>'
                '<div class="content-cell mdl-cell mdl-cell--12-col mdl-typography--caption"></div></div></div>'
                '<div class="outer-cell mdl-cell mdl-cell--12-col mdl-shadow--2dp"><div class="mdl-grid">'
                '<div class="header-cell mdl-cell mdl-cell--12-col"><p class="mdl-typography--title">Gemini Apps<br></p></div>'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">'
                'Prompted&nbsp;Bad\x10Ctrl\x11Chars<br>2026年12月3日 下午4:00:00 CST<br><p>Sanitized path ok</p><br></div>'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1 mdl-typography--text-right"></div>'
                '<div class="content-cell mdl-cell mdl-cell--12-col mdl-typography--caption"><b>詳細資料：</b><br>https://gemini.google.com/app/ga_conv_2</div>'
                '</div></div>'
                '</div></body></html>',
            )
            zf.writestr(
                "Takeout/我的活動/YouTube/我的活動.html",
                '<html><body><div class="mdl-grid">'
                '<div class="outer-cell mdl-cell mdl-cell--12-col mdl-shadow--2dp"><div class="mdl-grid">'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">'
                'Watched&nbsp;<a href="https://www.youtube.com/watch?v=v1">科學影片</a><br>2026年11月11日 上午11:39:12 CST<br></div>'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1 mdl-typography--text-right"></div>'
                '<div class="content-cell mdl-cell mdl-cell--12-col mdl-typography--caption"></div></div></div>'
                '<div class="outer-cell mdl-cell mdl-cell--12-col mdl-shadow--2dp"><div class="mdl-grid">'
                '<div class="header-cell mdl-cell mdl-cell--12-col"><p class="mdl-typography--title">Gemini Apps<br></p></div>'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">'
                'Prompted&nbsp;Bad\x10Ctrl\x11Chars<br>2026年12月3日 下午4:00:00 CST<br><p>Sanitized path ok</p><br></div>'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1 mdl-typography--text-right"></div>'
                '<div class="content-cell mdl-cell mdl-cell--12-col mdl-typography--caption"><b>詳細資料：</b><br>https://gemini.google.com/app/ga_conv_2</div>'
                '</div></div>'
                '</div></body></html>',
            )
            zf.writestr(
                "Takeout/我的活動/Assistant/我的活動.html",
                '<html><body><div class="mdl-grid">'
                '<div class="outer-cell mdl-cell mdl-cell--12-col mdl-shadow--2dp"><div class="mdl-grid">'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">'
                'Said&nbsp;<a href="https://www.google.com/search?q=hi">打電話給我媽</a><br>2025年10月8日 上午10:02:07 CST<br></div>'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1 mdl-typography--text-right"></div>'
                '<div class="content-cell mdl-cell mdl-cell--12-col mdl-typography--caption"></div></div></div>'
                '<div class="outer-cell mdl-cell mdl-cell--12-col mdl-shadow--2dp"><div class="mdl-grid">'
                '<div class="header-cell mdl-cell mdl-cell--12-col"><p class="mdl-typography--title">Gemini Apps<br></p></div>'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">'
                'Prompted&nbsp;Bad\x10Ctrl\x11Chars<br>2026年12月3日 下午4:00:00 CST<br><p>Sanitized path ok</p><br></div>'
                '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1 mdl-typography--text-right"></div>'
                '<div class="content-cell mdl-cell mdl-cell--12-col mdl-typography--caption"><b>詳細資料：</b><br>https://gemini.google.com/app/ga_conv_2</div>'
                '</div></div>'
                '</div></body></html>',
            )
            zf.writestr(
                "Takeout/Chrome/歷史記錄.json",
                json.dumps({"Browser History": [{"title": "Example", "url": "https://example.com", "time_usec": 1796289486000000}]}),
            )

        cfg_path = root / "config.json"
        cfg_path.write_text(
            json.dumps(
                {
                    "self_names": ["小明"],
                    "raw_exports_dir": str(raw_dir),
                    "output_dir": str(out_dir),
                    "ai_archive_dir": str(ai_arch_dir),
                    "include_desktop_ai": True,
                    "desktop_paths": {
                        "cursor": str(mock_cursor),
                        "antigravity": str(mock_ag),
                        "codex": str(root / "empty_codex"),
                        "vscode_copilot": str(root / "empty_vscode"),
                    },
                    "convert_images_to_webp": True,
                    "webp_quality": 88,
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )

        # First run: 38 (previous) + 2 (Gemini Apps ctrl-char conv) = 40
        res1 = run_pipeline(cfg_path)
        assert res1["ingest"]["inserted"] == 40, f"Expected 40 inserted, got {res1['ingest']}"
        assert res1["ingest"]["deduplicated"] == 1, f"Expected 1 cross-file YT watch deduplicated, got {res1['ingest']}"

        # Second run -> 100% idempotent deduplication (all 41 emitted records already exist)!
        res2 = run_pipeline(cfg_path)
        assert res2["ingest"]["inserted"] == 0
        assert res2["ingest"]["deduplicated"] == 41

        # Verify Meta mojibake was repaired & self_only.jsonl captured prompt_context!
        self_lines = [json.loads(ln) for ln in (out_dir / "corpus_self_only.jsonl").read_text(encoding="utf-8").splitlines()]
        assert len(self_lines) == 20, f"Expected 20 self messages, got {len(self_lines)}"
        assert any(x["platform"] == "qwen" and "Summarize Qwen PDF" in x["self_text"] and "lec1.pdf" in x["self_text"] for x in self_lines)
        assert any(x["platform"] == "gemini" and x["self_text"] == "第二句追問" and "Gemini 第一段回覆" in x["prompt_context"] for x in self_lines)
        assert any(x["platform"] == "gemini" and x["self_text"] == "Workspace prompt" for x in self_lines)
        assert any(x["platform"] == "google_ai" and x["self_text"] == "AI Mode 提問" for x in self_lines)
        assert any(x["platform"] == "notebooklm" and x["self_text"] == "NB User Second" and "NB Model First" in x["prompt_context"] for x in self_lines)
        assert not any("Textbook paragraph" in x["self_text"] for x in self_lines), "NotebookLM source must not pollute self_only"
        assert any(x["platform"] == "youtube" and "@user 留言測試" in x["self_text"] for x in self_lines)
        assert any(x["platform"] == "google_assistant" and "打電話給我媽" in x["self_text"] for x in self_lines)
        assert not any(x["platform"] == "google_chrome" for x in self_lines), "Chrome history must stay out of self_only"
        assert any(x["platform"] == "deepseek" and "DeepSeek image" in x["self_text"] for x in self_lines)
        assert any(x["platform"] == "grok" and "Check Grok attachment" in x["self_text"] for x in self_lines)
        assert any(x["platform"] == "google_ai" and "udm=50" in x["self_text"] for x in self_lines)
        assert any(x["platform"] == "cursor" and x["self_text"] == "Composer user prompt" for x in self_lines)
        assert not any(x["platform"] == "cursor" and "Skip desktop duplicate" in x["self_text"] for x in self_lines), "Desktop AI Archive entry should be skipped"
        assert any(x["platform"] == "antigravity" and x["self_text"] == "Full untruncated AG user prompt" and x["room_name"] == "Main AG Session" for x in self_lines)
        assert not any("Subagent brief" in x["self_text"] for x in self_lines), "Subagent conversation should be skipped"
        ig_self = next(x for x in self_lines if x["platform"] == "instagram")
        assert "實驗室切片看完了" in ig_self["self_text"]
        assert "你今天去實驗室了嗎" in ig_self["prompt_context"]

        line_self = next(x for x in self_lines if x["platform"] == "line")
        assert "電泳圖很清楚\n晚點傳給你" in line_self["self_text"]
        assert "2026-12-03T14:30:00+08:00" == line_self["ts"]

        # Verify SQLite FTS5 search & Grok PDF/WebP sniffing & AI Mode Lens image attachment
        conn = sqlite3.connect(str(out_dir / "corpus.db"))
        hits = conn.execute("SELECT platform, speaker_role FROM messages_fts WHERE messages_fts MATCH 'EEG'").fetchall()
        grok_row = conn.execute("SELECT media_json FROM messages WHERE platform = 'grok' AND speaker_role = 'self'").fetchone()
        ai_mode_row = conn.execute("SELECT media_json FROM messages WHERE platform = 'google_ai' AND speaker_role = 'self' AND text LIKE '%AI Mode 提問%'").fetchone()
        conn.close()
        assert hits == [("discord", "self")]
        grok_media = json.loads(grok_row[0])
        assert any(m["mime"] == "image/webp" and m["relpath"].endswith(".webp") for m in grok_media)
        assert any(m["mime"] == "application/pdf" and m["relpath"].endswith(".pdf") for m in grok_media)
        assert len(json.loads(ai_mode_row[0])) == 1

        # Verify Chrome activity markdown
        chrome_mds = list((out_dir / "markdown" / "activity" / "google_chrome").rglob("*.md"))
        assert len(chrome_mds) == 1 and "https://example.com" in chrome_mds[0].read_text(encoding="utf-8")

        # Verify monthly Markdown split for social
        ig_mds = list((out_dir / "markdown" / "social" / "instagram").rglob("*.md"))
        assert len(ig_mds) == 1 and ".webp" in ig_mds[0].read_text(encoding="utf-8")

        print("ALL CORPUS ETL TESTS PASSED SUCCESSFULLY!")
        print(f"Stats: {res1['stats']['total_messages']} total msgs, {res1['stats']['total_self_messages']} self msgs.")


if __name__ == "__main__":
    test_full_etl()
