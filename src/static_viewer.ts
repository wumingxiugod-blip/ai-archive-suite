import fs from "node:fs";
import path from "node:path";
import { ArchiveStorage, PLATFORM_LABELS, utcNowIso } from "./storage.ts";

export interface OfflineViewerWriteResult {
  ok: boolean;
  path: string;
  entries_count: number;
  bytes: number;
  generated_at: string;
}

function safeJsonForInlineScript(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * P3-1: Generates a completely self-contained, zero-server, zero-CDN HTML archive browser
 * (`AI_Archive/offline_viewer.html`) designed to open directly via `file://` decades from now.
 */
export function generateOfflineViewerHtml(storage: ArchiveStorage): {
  html: string;
  entries_count: number;
  generated_at: string;
} {
  const generatedAt = utcNowIso();
  const entries = storage.listAllConversationIndexEntries();
  const stats = storage.getStats();
  const payload = {
    generated_at: generatedAt,
    stats: {
      total_conversations: stats.total_conversations,
      total_messages: stats.total_messages,
      total_assets: stats.total_assets,
    },
    platform_labels: PLATFORM_LABELS,
    entries,
  };

  const embeddedJson = safeJsonForInlineScript(payload);

  const html = `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>AI Archive 離線封存瀏覽器（免伺服器）</title>
<style>
  :root {
    --bg: #f6f7f9;
    --panel: #ffffff;
    --border: #dfe3ea;
    --text: #1c2430;
    --muted: #606d80;
    --accent: #1d4ed8;
    --accent-soft: #eff6ff;
    --warn-bg: #fffbeb;
    --warn-border: #fde68a;
    --code-bg: #f1f5f9;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft JhengHei", "Noto Sans TC", sans-serif;
    background: var(--bg);
    color: var(--text);
    line-height: 1.6;
  }
  header {
    background: var(--panel);
    border-bottom: 1px solid var(--border);
    padding: 14px 20px;
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    align-items: center;
    justify-content: space-between;
  }
  header h1 { margin: 0; font-size: 18px; }
  .sub { color: var(--muted); font-size: 12px; }
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
  }
  button, select, input[type="search"] {
    font: inherit;
    font-size: 13px;
    padding: 6px 10px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: #fff;
    color: var(--text);
  }
  button { cursor: pointer; }
  button.primary {
    background: var(--accent);
    color: #fff;
    border-color: var(--accent);
  }
  button.tab.active {
    background: var(--accent-soft);
    border-color: var(--accent);
    color: var(--accent);
    font-weight: 600;
  }
  .banner {
    background: var(--warn-bg);
    border-bottom: 1px solid var(--warn-border);
    padding: 8px 20px;
    font-size: 12px;
    color: #78350f;
  }
  .layout {
    display: grid;
    grid-template-columns: 360px 1fr;
    height: calc(100vh - 108px);
    min-height: 520px;
  }
  @media (max-width: 860px) {
    .layout { grid-template-columns: 1fr; height: auto; }
  }
  .sidebar {
    background: var(--panel);
    border-right: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .filters {
    padding: 10px 12px;
    border-bottom: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .tabs { display: flex; flex-wrap: wrap; gap: 6px; }
  .list {
    overflow-y: auto;
    flex: 1;
  }
  .item {
    padding: 10px 12px;
    border-bottom: 1px solid #eef1f5;
    cursor: pointer;
  }
  .item:hover { background: #f8fafc; }
  .item.active { background: var(--accent-soft); }
  .item-title { font-weight: 600; font-size: 14px; margin-bottom: 4px; word-break: break-word; }
  .item-meta { font-size: 12px; color: var(--muted); display: flex; flex-wrap: wrap; gap: 6px; }
  .item-preview { font-size: 12px; color: #475569; margin-top: 4px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .badge {
    display: inline-block;
    font-size: 11px;
    padding: 1px 6px;
    border-radius: 4px;
    background: #eef2f6;
    color: #334155;
  }
  .badge.sens { background: #fee2e2; color: #991b1b; }
  .reader {
    overflow-y: auto;
    padding: 20px 26px;
  }
  .card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 18px 20px;
    max-width: 960px;
    margin: 0 auto;
  }
  .meta-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    font-size: 12px;
    color: var(--muted);
    margin: 8px 0 16px;
  }
  .md-body h1, .md-body h2, .md-body h3 { margin: 16px 0 8px; }
  .md-body p { margin: 8px 0; white-space: pre-wrap; word-break: break-word; }
  .md-body pre {
    background: var(--code-bg);
    padding: 12px;
    border-radius: 6px;
    overflow-x: auto;
    font-size: 12px;
  }
  .md-body code {
    background: var(--code-bg);
    padding: 1px 4px;
    border-radius: 4px;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  }
  .md-body pre code { background: transparent; padding: 0; }
  .md-body blockquote {
    border-left: 3px solid var(--accent);
    margin: 10px 0;
    padding: 4px 12px;
    color: var(--muted);
    background: #f8fafc;
  }
  .md-body table { border-collapse: collapse; width: 100%; margin: 10px 0; font-size: 13px; }
  .md-body th, .md-body td { border: 1px solid var(--border); padding: 6px 8px; text-align: left; }
  .md-body img { max-width: 100%; border-radius: 6px; margin: 6px 0; }
  .footer-more { padding: 10px; text-align: center; }
  .empty { color: var(--muted); text-align: center; padding: 48px 16px; }
  .hidden { display: none; }
</style>
</head>
<body>
<header>
  <div>
    <h1>AI Archive 離線封存瀏覽器</h1>
    <div class="sub" id="summaryLine">載入索引中…</div>
  </div>
  <div class="toolbar">
    <button class="primary" id="btnPickDir" type="button">選擇 AI_Archive 資料夾（讀取完整 Markdown 與圖片）</button>
    <input id="fallbackDirInput" type="file" webkitdirectory multiple class="hidden">
    <span class="sub" id="folderStatus">目前模式：純索引預覽</span>
  </div>
</header>
<div class="banner">
  本頁面完全離線、零外部依賴，可直接以瀏覽器開啟。點擊上方「選擇 AI_Archive 資料夾」即可在無須安裝 Node.js 或伺服器的情況下閱讀所有完整對話與本地附件。
</div>
<div class="layout">
  <aside class="sidebar">
    <div class="filters">
      <input type="search" id="searchInput" placeholder="搜尋標題、預覽、平台、帳號、日期…">
      <div class="tabs" id="channelTabs">
        <button type="button" class="tab active" data-channel="">全部</button>
        <button type="button" class="tab" data-channel="ai">AI 對話</button>
        <button type="button" class="tab" data-channel="social">社群通訊</button>
        <button type="button" class="tab" data-channel="activity">活動紀錄</button>
        <button type="button" class="tab" data-channel="notes">個人筆記</button>
      </div>
      <div style="display:flex;gap:6px;">
        <select id="platformFilter" style="flex:1;"><option value="">全部平台</option></select>
        <span class="sub" id="matchCount" style="align-self:center;"></span>
      </div>
    </div>
    <div class="list" id="convList"></div>
    <div class="footer-more hidden" id="loadMoreWrap">
      <button type="button" id="btnLoadMore">載入更多</button>
    </div>
  </aside>
  <main class="reader" id="readerPane">
    <div class="empty">請從左側選擇一篇對話；若要閱讀完整全文與附件，請先按上方「選擇 AI_Archive 資料夾」。</div>
  </main>
</div>

<script id="archive-index-data" type="application/json">${embeddedJson}</script>
<script>
(function () {
  "use strict";
  const rawEl = document.getElementById("archive-index-data");
  const DATA = JSON.parse(rawEl ? rawEl.textContent || "{}" : "{}");
  const ENTRIES = Array.isArray(DATA.entries) ? DATA.entries : [];
  const LABELS = DATA.platform_labels || {};

  let activeChannel = "";
  let activePlatform = "";
  let queryText = "";
  let selectedId = null;
  let visibleLimit = 80;
  let dirHandle = null;
  let fallbackFileMap = null;
  const activeObjectUrls = [];

  const summaryLine = document.getElementById("summaryLine");
  const folderStatus = document.getElementById("folderStatus");
  const searchInput = document.getElementById("searchInput");
  const platformFilter = document.getElementById("platformFilter");
  const matchCount = document.getElementById("matchCount");
  const convList = document.getElementById("convList");
  const loadMoreWrap = document.getElementById("loadMoreWrap");
  const btnLoadMore = document.getElementById("btnLoadMore");
  const readerPane = document.getElementById("readerPane");
  const btnPickDir = document.getElementById("btnPickDir");
  const fallbackDirInput = document.getElementById("fallbackDirInput");

  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function safeHttpUrl(url) {
    const s = String(url || "").trim();
    if (/^https?:\\/\\//i.test(s)) return s;
    return "";
  }

  function clearObjectUrls() {
    while (activeObjectUrls.length) {
      try { URL.revokeObjectURL(activeObjectUrls.pop()); } catch {}
    }
  }

  function renderSafeMarkdown(mdText) {
    const src = String(mdText || "").replace(/\\r\\n?/g, "\\n");
    const blocks = [];
    const fenced = src.replace(/\`\`\`([a-zA-Z0-9_-]*)\\n([\\s\\S]*?)\`\`\`/g, function (_, lang, code) {
      const idx = blocks.length;
      blocks.push("<pre><code>" + escapeHtml(code) + "</code></pre>");
      return "\\u0000BLOCK" + idx + "\\u0000";
    });

    const lines = fenced.split("\\n");
    const out = [];
    let i = 0;

    function formatInline(raw) {
      let s = escapeHtml(raw);
      s = s.replace(/\`([^\`]+)\`/g, "<code>$1</code>");
      s = s.replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>");
      s = s.replace(/!\\[([^\\]]*)\\]\\(([^)]+)\\)/g, function (_, alt, href) {
        const cleanHref = href.trim();
        if (/^https?:\\/\\//i.test(cleanHref)) {
          return '<img src="' + escapeHtml(cleanHref) + '" alt="' + escapeHtml(alt) + '">';
        }
        return '<img data-local-asset="' + escapeHtml(cleanHref) + '" alt="' + escapeHtml(alt) + '">';
      });
      s = s.replace(/\\[([^\\]]+)\\]\\(([^)]+)\\)/g, function (_, label, href) {
        const safe = safeHttpUrl(href);
        if (safe) {
          return '<a href="' + escapeHtml(safe) + '" target="_blank" rel="noopener noreferrer">' + label + "</a>";
        }
        return label + " (" + escapeHtml(href) + ")";
      });
      return s;
    }

    while (i < lines.length) {
      const line = lines[i];
      const blockMatch = line.match(/^\\u0000BLOCK(\\d+)\\u0000$/);
      if (blockMatch) {
        out.push(blocks[Number(blockMatch[1])]);
        i++;
        continue;
      }
      if (/^#{1,3}\\s+/.test(line)) {
        const level = line.match(/^(#{1,3})/)[1].length;
        out.push("<h" + level + ">" + formatInline(line.slice(level + 1)) + "</h" + level + ">");
        i++;
        continue;
      }
      if (/^>\\s?/.test(line)) {
        const qLines = [];
        while (i < lines.length && /^>\\s?/.test(lines[i])) {
          qLines.push(formatInline(lines[i].replace(/^>\\s?/, "")));
          i++;
        }
        out.push("<blockquote>" + qLines.join("<br>") + "</blockquote>");
        continue;
      }
      if (/^\\s*[-*]\\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\\s*[-*]\\s+/.test(lines[i])) {
          items.push("<li>" + formatInline(lines[i].replace(/^\\s*[-*]\\s+/, "")) + "</li>");
          i++;
        }
        out.push("<ul>" + items.join("") + "</ul>");
        continue;
      }
      if (/^\\s*\\d+\\.\\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\\s*\\d+\\.\\s+/.test(lines[i])) {
          items.push("<li>" + formatInline(lines[i].replace(/^\\s*\\d+\\.\\s+/, "")) + "</li>");
          i++;
        }
        out.push("<ol>" + items.join("") + "</ol>");
        continue;
      }
      if (line.trim().startsWith("|") && i + 1 < lines.length && /^\\s*\\|?[\\s:-]+\\|[\\s|:-]+$/.test(lines[i + 1])) {
        const headerCells = line.trim().replace(/^\\||\\|$/g, "").split("|").map(function (c) { return "<th>" + formatInline(c.trim()) + "</th>"; });
        i += 2;
        const bodyRows = [];
        while (i < lines.length && lines[i].trim().startsWith("|")) {
          const cells = lines[i].trim().replace(/^\\||\\|$/g, "").split("|").map(function (c) { return "<td>" + formatInline(c.trim()) + "</td>"; });
          bodyRows.push("<tr>" + cells.join("") + "</tr>");
          i++;
        }
        out.push("<table><thead><tr>" + headerCells.join("") + "</tr></thead><tbody>" + bodyRows.join("") + "</tbody></table>");
        continue;
      }
      if (!line.trim()) {
        i++;
        continue;
      }
      out.push("<p>" + formatInline(line) + "</p>");
      i++;
    }
    return out.join("\\n");
  }

  function normalizeRelPath(baseRel, targetHref) {
    const baseParts = String(baseRel || "").replace(/\\\\/g, "/").split("/").filter(Boolean);
    const relParts = String(targetHref || "").replace(/\\\\/g, "/").split("/");
    const stack = baseParts.slice();
    for (const part of relParts) {
      if (!part || part === ".") continue;
      if (part === "..") stack.pop();
      else stack.push(part);
    }
    return stack.join("/");
  }

  async function readRelativeFile(relPath) {
    const clean = String(relPath || "").replace(/\\\\/g, "/").replace(/^\\/+/, "");
    if (!clean) return null;
    if (dirHandle) {
      try {
        const parts = clean.split("/").filter(Boolean);
        let cur = dirHandle;
        for (let i = 0; i < parts.length - 1; i++) {
          cur = await cur.getDirectoryHandle(parts[i]);
        }
        const fh = await cur.getFileHandle(parts[parts.length - 1]);
        return await fh.getFile();
      } catch {
        return null;
      }
    }
    if (fallbackFileMap) {
      return fallbackFileMap.get(clean) || null;
    }
    return null;
  }

  function filteredEntries() {
    const q = queryText.trim().toLowerCase();
    return ENTRIES.filter(function (e) {
      if (activeChannel && e.channel_type !== activeChannel) return false;
      if (activePlatform && e.platform !== activePlatform) return false;
      if (!q) return true;
      const hay = [
        e.title,
        e.preview,
        e.platform,
        LABELS[e.platform] || "",
        e.account_id,
        e.created_at,
        e.updated_at,
        e.folder_relpath,
      ].join(" ").toLowerCase();
      return hay.includes(q);
    });
  }

  function renderList() {
    const list = filteredEntries();
    matchCount.textContent = "共 " + list.length + " 篇";
    const slice = list.slice(0, visibleLimit);
    convList.innerHTML = slice.map(function (e) {
      const cls = "item" + (e.id === selectedId ? " active" : "");
      const platLabel = LABELS[e.platform] || e.platform;
      const sens = e.has_sensitive ? '<span class="badge sens">敏感</span>' : "";
      return (
        '<div class="' + cls + '" data-id="' + e.id + '">' +
        '<div class="item-title">' + escapeHtml(e.title || "(無標題)") + "</div>" +
        '<div class="item-meta">' +
        '<span class="badge">' + escapeHtml(platLabel) + "</span>" +
        "<span>" + escapeHtml(e.account_id || "default") + "</span>" +
        "<span>" + escapeHtml((e.updated_at || e.created_at || "").slice(0, 10)) + "</span>" +
        "<span>" + (e.message_count || 0) + " 則</span>" +
        sens +
        "</div>" +
        (e.preview ? '<div class="item-preview">' + escapeHtml(e.preview) + "</div>" : "") +
        "</div>"
      );
    }).join("") || '<div class="empty">沒有符合條件的紀錄</div>';

    if (list.length > visibleLimit) {
      loadMoreWrap.classList.remove("hidden");
    } else {
      loadMoreWrap.classList.add("hidden");
    }
  }

  async function selectEntry(entry) {
    selectedId = entry.id;
    renderList();
    clearObjectUrls();

    const platLabel = LABELS[entry.platform] || entry.platform;
    const headerHtml =
      '<div class="card">' +
      "<h2>" + escapeHtml(entry.title || "(無標題)") + "</h2>" +
      '<div class="meta-grid">' +
      '<span class="badge">' + escapeHtml(platLabel) + "</span>" +
      "<span>帳號：" + escapeHtml(entry.account_id || "default") + "</span>" +
      "<span>建立：" + escapeHtml(entry.created_at || "") + "</span>" +
      "<span>更新：" + escapeHtml(entry.updated_at || "") + "</span>" +
      "<span>訊息數：" + (entry.message_count || 0) + "</span>" +
      "<span>目錄：" + escapeHtml(entry.folder_relpath || "") + "</span>" +
      "</div>" +
      '<div class="md-body" id="mdBody">載入內容中…</div>' +
      "</div>";
    readerPane.innerHTML = headerHtml;
    const mdBody = document.getElementById("mdBody");

    if (!dirHandle && !fallbackFileMap) {
      mdBody.innerHTML =
        "<p><strong>預覽摘要：</strong></p><p>" + escapeHtml(entry.preview || "（無預覽內容）") + "</p>" +
        '<p class="sub">提示：請點擊上方「選擇 AI_Archive 資料夾」以載入完整 <code>' +
        escapeHtml(entry.folder_relpath + "/conversation.md") + "</code> 與本地圖片。</p>";
      return;
    }

    const mdFile = await readRelativeFile(entry.folder_relpath + "/conversation.md");
    if (!mdFile) {
      mdBody.innerHTML =
        "<p>找不到 <code>" + escapeHtml(entry.folder_relpath + "/conversation.md") + "</code>，請確認選擇的是 AI_Archive 根目錄。</p>";
      return;
    }

    const text = await mdFile.text();
    mdBody.innerHTML = renderSafeMarkdown(text);

    const imgs = mdBody.querySelectorAll("img[data-local-asset]");
    for (const img of imgs) {
      const href = img.getAttribute("data-local-asset") || "";
      const rel = normalizeRelPath(entry.folder_relpath, href);
      const assetFile = await readRelativeFile(rel);
      if (assetFile) {
        const objUrl = URL.createObjectURL(assetFile);
        activeObjectUrls.push(objUrl);
        img.setAttribute("src", objUrl);
      } else {
        img.setAttribute("alt", (img.getAttribute("alt") || "附件") + " [找不到本地檔案]");
      }
    }
  }

  // Populate summary & platform select
  summaryLine.textContent =
    "產生時間：" + (DATA.generated_at || "") +
    " ｜ 對話：" + (DATA.stats ? DATA.stats.total_conversations : ENTRIES.length) +
    " 篇 ｜ 訊息：" + (DATA.stats ? DATA.stats.total_messages : 0) +
    " 則 ｜ 附件：" + (DATA.stats ? DATA.stats.total_assets : 0) + " 個";

  const platSet = Array.from(new Set(ENTRIES.map(function (e) { return e.platform; }))).sort();
  for (const p of platSet) {
    const opt = document.createElement("option");
    opt.value = p;
    opt.textContent = LABELS[p] ? LABELS[p] + " (" + p + ")" : p;
    platformFilter.appendChild(opt);
  }

  searchInput.addEventListener("input", function () {
    queryText = searchInput.value;
    visibleLimit = 80;
    renderList();
  });

  platformFilter.addEventListener("change", function () {
    activePlatform = platformFilter.value;
    visibleLimit = 80;
    renderList();
  });

  document.getElementById("channelTabs").addEventListener("click", function (ev) {
    const btn = ev.target.closest("button[data-channel]");
    if (!btn) return;
    activeChannel = btn.getAttribute("data-channel") || "";
    visibleLimit = 80;
    document.querySelectorAll("#channelTabs button").forEach(function (b) {
      b.classList.toggle("active", b === btn);
    });
    renderList();
  });

  convList.addEventListener("click", function (ev) {
    const row = ev.target.closest(".item[data-id]");
    if (!row) return;
    const id = Number(row.getAttribute("data-id"));
    const entry = ENTRIES.find(function (e) { return e.id === id; });
    if (entry) void selectEntry(entry);
  });

  btnLoadMore.addEventListener("click", function () {
    visibleLimit += 80;
    renderList();
  });

  btnPickDir.addEventListener("click", async function () {
    if (typeof window.showDirectoryPicker === "function") {
      try {
        dirHandle = await window.showDirectoryPicker({ mode: "read" });
        fallbackFileMap = null;
        folderStatus.textContent = "已連結資料夾：" + dirHandle.name;
        const cur = ENTRIES.find(function (e) { return e.id === selectedId; });
        if (cur) void selectEntry(cur);
        return;
      } catch {
        // Cancelled or blocked; fall back to file input if unsupported
        return;
      }
    }
    fallbackDirInput.click();
  });

  fallbackDirInput.addEventListener("change", function () {
    const files = fallbackDirInput.files;
    if (!files || !files.length) return;
    const map = new Map();
    let rootName = "AI_Archive";
    for (const f of files) {
      const rel = String(f.webkitRelativePath || f.name).replace(/\\\\/g, "/");
      const slash = rel.indexOf("/");
      if (slash > 0) {
        rootName = rel.slice(0, slash);
        map.set(rel.slice(slash + 1), f);
      } else {
        map.set(rel, f);
      }
    }
    dirHandle = null;
    fallbackFileMap = map;
    folderStatus.textContent = "已載入資料夾：" + rootName + "（" + map.size + " 檔）";
    const cur = ENTRIES.find(function (e) { return e.id === selectedId; });
    if (cur) void selectEntry(cur);
  });

  renderList();
})();
</script>
</body>
</html>
`;

  return { html, entries_count: entries.length, generated_at: generatedAt };
}

export function writeOfflineViewer(storage: ArchiveStorage): OfflineViewerWriteResult {
  const { html, entries_count, generated_at } = generateOfflineViewerHtml(storage);
  const outPath = path.join(storage.archive_dir, "offline_viewer.html");
  const tmpPath = `${outPath}.tmp_${process.pid}`;
  fs.mkdirSync(storage.archive_dir, { recursive: true });
  fs.writeFileSync(tmpPath, html, "utf8");
  fs.renameSync(tmpPath, outPath);
  const bytes = Buffer.byteLength(html, "utf8");
  return {
    ok: true,
    path: outPath,
    entries_count,
    bytes,
    generated_at,
  };
}
