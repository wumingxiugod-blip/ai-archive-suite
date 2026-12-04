"""End-to-end verification for Google AI Mode file-upload conversations & sidebar enumeration.
Runs the real JS modules (dom_to_markdown.js, registry.js, content_core.js) in Node.js,
sends their exact payloads to FastAPI /api/ingest, and verifies list & search visibility."""

from __future__ import annotations

import base64
import io
import json
import subprocess
import sys
import tempfile
from pathlib import Path

from fastapi.testclient import TestClient
from PIL import Image

PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_ROOT))

from backend.config import save_config
from backend.server import create_app


def make_data_url_png() -> str:
    img = Image.new("RGB", (64, 64), (40, 140, 220))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


NODE_HARNESS = r"""
const { domToMarkdown } = require(process.argv[2]);
const { getAdapterForUrl } = require(process.argv[3]);
const { collectGoogleAiSidebarThreads, finalizeMessageAttachments } = require(process.argv[4]);
const MOCK_IMG_DATA_URL = process.argv[5];

// Minimal faithful DOM mock for Node.js testing
class El {
  constructor(tag, attrs = {}, children = []) {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.attrs = { ...attrs };
    this.className = attrs.class || "";
    this.childNodes = [];
    this.parentElement = null;
    this.src = attrs.src || "";
    this.currentSrc = attrs.src || "";
    this.alt = attrs.alt || "";
    this.naturalWidth = attrs.width || 0;
    this.naturalHeight = attrs.height || 0;
    this.width = attrs.width || 0;
    this.height = attrs.height || 0;
    this.classList = { contains: (c) => this.className.split(/\s+/).includes(c) };
    for (const c of children) this.appendChild(c);
  }
  appendChild(c) {
    if (typeof c === "string") {
      this.childNodes.push({ nodeType: 3, nodeValue: c, parentElement: this });
    } else {
      c.parentElement = this;
      this.childNodes.push(c);
    }
    return c;
  }
  get children() { return this.childNodes.filter(c => c.nodeType === 1); }
  get textContent() {
    return this.childNodes.map(c => c.nodeType === 3 ? c.nodeValue : c.textContent).join("");
  }
  getAttribute(k) { return k in this.attrs ? String(this.attrs[k]) : null; }
  hasAttribute(k) { return k in this.attrs; }
  matches(sel) {
    return sel.split(",").map(s => s.trim()).some(part => {
      if (part.startsWith("[") && part.endsWith("]")) {
        const inner = part.slice(1, -1);
        if (inner.includes("*=")) {
          const [k, v] = inner.split("*=");
          const val = this.getAttribute(k.trim()) || "";
          return val.includes(v.trim().replace(/^['"]|['"]$/g, ""));
        }
        if (inner.includes("=")) {
          const [k, v] = inner.split("=");
          return this.getAttribute(k.trim()) === v.trim().replace(/^['"]|['"]$/g, "");
        }
        return this.hasAttribute(inner);
      }
      if (part.startsWith("a[href*='")) {
        const sub = part.match(/a\[href\*='([^']+)'\]/)[1];
        return this.tagName === "A" && (this.getAttribute("href") || "").includes(sub);
      }
      if (part.includes("[")) {
        const [tag, rest] = part.split("[");
        return (!tag || this.tagName === tag.toUpperCase()) && this.matches("[" + rest);
      }
      return this.tagName === part.toUpperCase();
    });
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => {
      for (const c of n.children) {
        if (c.matches(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

async function runScenario(name, url, docTitle, turnEls) {
  const main = new El("main", { role: "main" }, turnEls);
  const acct = new El("a", { "aria-label": "Google 帳戶：student@niu.edu.tw" }, []);
  global.document = new El("html", {}, [acct, main]);
  global.document.title = docTitle;
  global.document.body = main;
  global.location = { href: url };

  const adapter = getAdapterForUrl(url);
  const msgs = adapter.extractMessages(domToMarkdown);
  await finalizeMessageAttachments(msgs, async (u) => u.startsWith("blob:") ? MOCK_IMG_DATA_URL : null);
  return {
    scenario: name,
    platform: adapter.platform,
    account_id: adapter.getAccountId(url),
    external_id: adapter.getConversationId(url, msgs),
    title: adapter.getTitle(msgs),
    url,
    messages: msgs
  };
}

(async () => {
  // 1. Sidebar enumeration test (normal + empty-text PDF link + empty-text image thumb + UI buttons)
  const nav = new El("nav", { role: "navigation" }, [
    new El("button", {}, ["新增對話串"]),
    new El("button", {}, ["搜尋討論串"]),
    new El("a", { href: "/search?udm=50&q=CO2" }, ["超臨界二氧化碳萃取技術"]),
    new El("a", { href: "/search?udm=50&mstk=pdf_only_01", "aria-label": "glycolysis_lecture.pdf" }, []),
    new El("a", { href: "/search?udm=50&mstk=img_only_02" }, [new El("img", { alt: "上傳的顯微鏡圖片", src: "blob:thumb" })]),
    new El("button", {}, ["設定"])
  ]);
  const sidebarDoc = new El("html", {}, [nav]);
  sidebarDoc.body = nav;
  const threads = collectGoogleAiSidebarThreads(sidebarDoc);

  // 2. Four acceptance scenarios
  const s1 = await runScenario(
    "pdf_only",
    "https://www.google.com/search?udm=50&mstk=pdf_only_01",
    "Google",
    [
      new El("div", { "data-aim-turn": "1", "data-role": "user" }, [
        new El("button", { class: "file-card", "aria-label": "glycolysis_lecture.pdf" }, ["glycolysis_lecture.pdf PDF"])
      ]),
      new El("div", { "data-aim-turn": "2", "data-role": "assistant" }, [
        new El("p", {}, ["這份 PDF 講義整理了糖解作用的十個酵素步驟。"])
      ])
    ]
  );

  const s2 = await runScenario(
    "image_only",
    "https://www.google.com/search?udm=50&mstk=img_only_02",
    "Google",
    [
      new El("div", { "data-aim-turn": "1", "data-role": "user" }, [
        new El("img", { class: "upload-preview", src: "blob:https://www.google.com/cell_01", alt: "cell_diagram.png", width: 32, height: 32 })
      ]),
      new El("div", { "data-aim-turn": "2", "data-role": "assistant" }, [
        new El("p", {}, ["這張圖片顯示真核細胞的粒線體構造。"])
      ])
    ]
  );

  const s3 = await runScenario(
    "text_plus_attachment",
    "https://www.google.com/search?udm=50&q=%E8%AB%8B%E6%95%B4%E7%90%86%E9%87%8D%E9%BB%9E&mstk=mix_03",
    "請整理重點 - Google",
    [
      new El("div", { "data-aim-turn": "1", "data-role": "user" }, [
        new El("p", {}, ["請幫我整理這份實驗步驟的注意事項"]),
        new El("div", { class: "attachment-card", "data-file-name": "lab_protocol.pdf" }, ["lab_protocol.pdf PDF"])
      ]),
      new El("div", { "data-aim-turn": "2", "data-role": "assistant" }, [
        new El("p", {}, ["主要注意滅菌溫度與 pH 校正。"])
      ])
    ]
  );

  const s4 = await runScenario(
    "plain_text",
    "https://www.google.com/search?udm=50&q=PCR+Tm&mstk=txt_04",
    "PCR Tm - Google",
    [
      new El("div", { "data-aim-turn": "1", "data-role": "user" }, [new El("p", {}, ["PCR 引子 Tm 值怎麼算？"])]),
      new El("div", { "data-aim-turn": "2", "data-role": "assistant" }, [new El("p", {}, ["可用 Wallace 公式粗估。"])])
    ]
  );

  console.log(JSON.stringify({ sidebar_count: threads.length, sidebar_labels: threads.map(t => t.label), scenarios: [s1, s2, s3, s4] }));
})();
"""


def test_google_ai_uploads() -> None:
    ext = PROJECT_ROOT / "chrome_extension"
    proc = subprocess.run(
        [
            "node",
            "-e",
            NODE_HARNESS,
            str(ext / "shared" / "dom_to_markdown.js"),
            str(ext / "adapters" / "registry.js"),
            str(ext / "shared" / "content_core.js"),
            make_data_url_png(),
        ],
        capture_output=True,
        text=True,
    )
    assert proc.returncode == 0, f"Node harness failed: {proc.stderr}"
    out = json.loads(proc.stdout)

    # Verify sidebar discovered all 3 real threads (including empty-text PDF & image-only) and skipped UI buttons
    assert out["sidebar_count"] == 3, f"Expected 3 sidebar threads, got {out}"
    assert "glycolysis_lecture.pdf" in out["sidebar_labels"]
    assert "上傳的顯微鏡圖片" in out["sidebar_labels"]

    # Send all 4 scenarios to real FastAPI backend and verify storage, list, and search
    with tempfile.TemporaryDirectory(prefix="gai_upload_acc_") as tmp:
        root = Path(tmp)
        cfg_path = root / "config.json"
        save_config(
            {
                "host": "127.0.0.1",
                "port": 18765,
                "archive_dir": str(root / "AI_Archive"),
                "convert_images_to_webp": True,
                "webp_quality": 88,
                "save_raw_json": True,
                "desktop_watch_enabled": False,
                "desktop_paths": {},
            },
            cfg_path,
        )
        client = TestClient(create_app(config_path=cfg_path, start_watchers=False))

        for sc in out["scenarios"]:
            assert sc["account_id"] == "student@niu.edu.tw"
            assert len(sc["messages"]) == 2, f"Scenario {sc['scenario']} lost messages: {sc}"
            assert sc["messages"][0]["role"] == "user" and sc["messages"][1]["role"] == "assistant"
            r = client.post("/api/ingest", json=sc)
            assert r.status_code == 200 and r.json()["status"] == "created", r.text

        # All 4 conversations must appear in list
        all_convs = client.get("/api/conversations", params={"platform": "google_ai", "account_id": "student@niu.edu.tw"}).json()
        assert all_convs["total"] == 4, f"Expected 4 conversations, got {all_convs}"

        # Scenario 1 (PDF-only): searchable by filename & preserves "內容未取得" notice
        r_pdf = client.get("/api/conversations", params={"q": "glycolysis_lecture.pdf"}).json()
        assert r_pdf["total"] == 1
        pdf_conv = client.get(f"/api/conversations/{r_pdf['items'][0]['id']}").json()
        assert "內容未取得" in pdf_conv["messages"][0]["content_md"]
        assert "PDF" in pdf_conv["messages"][0]["content_md"]

        # Scenario 2 (Image-only): saved image asset & searchable
        r_img = client.get("/api/conversations", params={"q": "粒線體構造"}).json()
        assert r_img["total"] == 1
        img_conv = client.get(f"/api/conversations/{r_img['items'][0]['id']}").json()
        assert len(img_conv["messages"][0]["attachments"]) == 1

        # Scenario 3 (Text + Attachment): searchable by both text and filename
        assert client.get("/api/conversations", params={"q": "lab_protocol.pdf"}).json()["total"] == 1
        assert client.get("/api/conversations", params={"q": "實驗步驟的注意事項"}).json()["total"] == 1

        # Scenario 4 (Plain text): searchable
        assert client.get("/api/conversations", params={"q": "Wallace"}).json()["total"] == 1

    print("ALL GOOGLE AI MODE FILE-UPLOAD ACCEPTANCE TESTS PASSED!")


if __name__ == "__main__":
    test_google_ai_uploads()
