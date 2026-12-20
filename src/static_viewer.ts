import type { JobProgressReport } from "./job_progress.ts";
import fs from "node:fs";
import path from "node:path";
import { ARCHIVE_SCHEMA_VERSION } from "./schema_doc.ts";
import { ArchiveStorage, PLATFORM_LABELS, utcNowIso } from "./storage.ts";
import { toTaipeiDate } from "./time.ts";
import { getViewerSearchCoreSource } from "./viewer_search_core.ts";
import type { ViewerShardEntry, ViewerShardFile } from "./viewer_search_core.ts";

export const DEFAULT_MAX_VIEWER_SHARD_BYTES = 5 * 1024 * 1024; // 5 MB strict ceiling

export interface ViewerShardMeta {
  shard_id: string;
  relpath: string;
  year: string;
  month?: string;
  entries_count: number;
  bytes: number;
}

export interface OfflineViewerWriteResult {
  ok: boolean;
  path: string;
  entries_count: number;
  bytes: number;
  shards_count: number;
  shards: ViewerShardMeta[];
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

function splitEntriesToMaxBytes(
  baseId: string,
  year: string,
  month: string | undefined,
  entries: ViewerShardEntry[],
  maxBytes: number
): Array<{ shardId: string; json: string; entriesCount: number; bytes: number }> {
  const buildJson = (shardId: string, subset: ViewerShardEntry[]): string => {
    const payload: ViewerShardFile = {
      schema_version: ARCHIVE_SCHEMA_VERSION,
      shard_id: shardId,
      year,
      ...(month ? { month } : {}),
      entries: subset,
    };
    return JSON.stringify(payload);
  };

  const singleJson = buildJson(baseId, entries);
  const singleBytes = Buffer.byteLength(singleJson, "utf8");
  if (singleBytes <= maxBytes || entries.length <= 1) {
    return [{ shardId: baseId, json: singleJson, entriesCount: entries.length, bytes: singleBytes }];
  }

  // Split greedily into parts guaranteed <= maxBytes (unless a single massive entry alone exceeds maxBytes)
  const parts: Array<{ shardId: string; json: string; entriesCount: number; bytes: number }> = [];
  let bucket: ViewerShardEntry[] = [];
  let partIdx = 1;

  const flushBucket = () => {
    if (bucket.length === 0) return;
    const sid = `${baseId}-p${partIdx}`;
    const j = buildJson(sid, bucket);
    parts.push({ shardId: sid, json: j, entriesCount: bucket.length, bytes: Buffer.byteLength(j, "utf8") });
    partIdx += 1;
    bucket = [];
  };

  for (const entry of entries) {
    const candidate = [...bucket, entry];
    const sid = `${baseId}-p${partIdx}`;
    const candidateBytes = Buffer.byteLength(buildJson(sid, candidate), "utf8");
    if (bucket.length > 0 && candidateBytes > maxBytes) {
      flushBucket();
      bucket.push(entry);
    } else {
      bucket.push(entry);
    }
  }
  flushBucket();
  return parts;
}

/**
 * U1: Builds sharded full-text index JSON files under `AI_Archive/_viewer_index/`.
 * Groups conversations by Taipei year (`YYYY.json`); whenever a yearly shard exceeds `maxShardBytes`
 * (default 5 MB), automatically splits by month (`YYYY-MM.json`, and further into `-pN.json` if needed).
 * Never embeds full message text into `offline_viewer.html`.
 */
function* buildViewerSearchShards(
  storage: ArchiveStorage,
  options?: { maxShardBytes?: number }
): Generator<{ done: number; total: number }, ViewerShardMeta[], void> {
  const maxBytes = Math.max(4096, options?.maxShardBytes ?? DEFAULT_MAX_VIEWER_SHARD_BYTES);
  const indexDir = path.join(storage.archive_dir, "_viewer_index");
  fs.mkdirSync(indexDir, { recursive: true });

  const convRows = storage.listActiveConversationsForViewerShards();

  const byYear = new Map<string, ViewerShardEntry[]>();

  let processedConvs = 0;
  for (const c of convRows) {
    processedConvs += 1;
    if (processedConvs % 100 === 0 || processedConvs === convRows.length) {
      yield { done: processedConvs, total: convRows.length };
    }
    const folder = String(c.folder_relpath || "").replace(/\\/g, "/").replace(/^\/+/, "");
    const top = folder.split("/")[0] || "";
    if (!folder || top.startsWith("_")) continue;

    const msgs = c.messages;

    const dateStr =
      toTaipeiDate(String(c.created_at || c.updated_at || "")) ||
      toTaipeiDate(String(msgs[0]?.eff_ts || "")) ||
      "0000-01-01";
    const year = /^\d{4}/.test(dateStr) ? dateStr.slice(0, 4) : "0000";

    const shardEntry: ViewerShardEntry = {
      id: Number(c.id),
      folder_relpath: folder,
      title: String(c.title || ""),
      platform: String(c.platform || ""),
      account_id: String(c.account_id || "default"),
      date: dateStr,
      messages: msgs.map((m, idx) => ({
        idx: typeof m.seq === "number" ? m.seq : idx,
        role: String(m.role || ""),
        speaker: String(m.speaker || ""),
        created_at: String(m.eff_ts || ""),
        text: String(m.content_md || ""),
      })),
    };

    const list = byYear.get(year) || [];
    list.push(shardEntry);
    byYear.set(year, list);
  }

  const writtenFiles = new Set<string>();
  const shardsMeta: ViewerShardMeta[] = [];

  for (const year of Array.from(byYear.keys()).sort().reverse()) {
    const yearEntries = byYear.get(year) || [];
    const wholeYearPayload: ViewerShardFile = {
      schema_version: ARCHIVE_SCHEMA_VERSION,
      shard_id: year,
      year,
      entries: yearEntries,
    };
    const wholeJson = JSON.stringify(wholeYearPayload);
    const wholeBytes = Buffer.byteLength(wholeJson, "utf8");

    if (wholeBytes <= maxBytes) {
      const filename = `${year}.json`;
      const abs = path.join(indexDir, filename);
      const tmp = `${abs}.tmp_${process.pid}`;
      fs.writeFileSync(tmp, wholeJson, "utf8");
      fs.renameSync(tmp, abs);
      writtenFiles.add(filename);
      shardsMeta.push({
        shard_id: year,
        relpath: `_viewer_index/${filename}`,
        year,
        entries_count: yearEntries.length,
        bytes: wholeBytes,
      });
      continue;
    }

    // Exceeds maxBytes: split by month (YYYY-MM.json), and further into parts if a month still exceeds maxBytes
    const byMonth = new Map<string, ViewerShardEntry[]>();
    for (const entry of yearEntries) {
      const m = /^\d{4}-(\d{2})/.exec(entry.date)?.[1] || "00";
      const list = byMonth.get(m) || [];
      list.push(entry);
      byMonth.set(m, list);
    }

    for (const month of Array.from(byMonth.keys()).sort().reverse()) {
      const monthEntries = byMonth.get(month) || [];
      const parts = splitEntriesToMaxBytes(`${year}-${month}`, year, month, monthEntries, maxBytes);
      for (const p of parts) {
        const filename = `${p.shardId}.json`;
        const abs = path.join(indexDir, filename);
        const tmp = `${abs}.tmp_${process.pid}`;
        fs.writeFileSync(tmp, p.json, "utf8");
        fs.renameSync(tmp, abs);
        writtenFiles.add(filename);
        shardsMeta.push({
          shard_id: p.shardId,
          relpath: `_viewer_index/${filename}`,
          year,
          month,
          entries_count: p.entriesCount,
          bytes: p.bytes,
        });
      }
    }
  }

  // Remove stale shard JSON files from previous generations
  try {
    for (const f of fs.readdirSync(indexDir)) {
      if (f.endsWith(".json") && !writtenFiles.has(f)) {
        fs.rmSync(path.join(indexDir, f), { force: true });
      }
    }
  } catch {
    // ignore cleanup error
  }

  return shardsMeta;
}

export function writeViewerSearchShards(
  storage: ArchiveStorage,
  options?: { maxShardBytes?: number }
): ViewerShardMeta[] {
  const gen = buildViewerSearchShards(storage, options);
  let step = gen.next();
  while (!step.done) step = gen.next();
  return step.value;
}

/**
 * Async variant that yields to the event loop between batches so the
 * progress endpoint stays responsive during generation.
 */
export async function writeViewerSearchShardsAsync(
  storage: ArchiveStorage,
  options?: { maxShardBytes?: number; onProgress?: JobProgressReport }
): Promise<ViewerShardMeta[]> {
  const gen = buildViewerSearchShards(storage, options);
  let step = gen.next();
  while (!step.done) {
    options?.onProgress?.({
      phase: "建立搜尋索引",
      done: step.value.done,
      total: step.value.total,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    step = gen.next();
  }
  return step.value;
}

/**
 * P3-1 + U1: Generates a completely self-contained, zero-server, zero-CDN HTML archive browser
 * (`AI_Archive/offline_viewer.html`) designed to open directly via `file://` decades from now,
 * paired with sharded full-text search indices in `_viewer_index/`.
 */
export function generateOfflineViewerHtml(
  storage: ArchiveStorage,
  shards: ViewerShardMeta[] = []
): {
  html: string;
  entries_count: number;
  generated_at: string;
} {
  const generatedAt = utcNowIso();
  const entries = storage
    .listAllConversationIndexEntries()
    .filter((e) => {
      const top = String(e.folder_relpath || "").replace(/\\/g, "/").replace(/^\/+/, "").split("/")[0] || "";
      return !top.startsWith("_");
    });
  const stats = storage.getStats();
  const payload = {
    generated_at: generatedAt,
    stats: {
      total_conversations: stats.total_conversations,
      total_messages: stats.total_messages,
      total_assets: stats.total_assets,
    },
    platform_labels: PLATFORM_LABELS,
    viewer_shards: shards,
    entries,
  };

  const embeddedJson = safeJsonForInlineScript(payload);
  const searchCoreJs = getViewerSearchCoreSource();

  const html = `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Life Archive 離線封存瀏覽器（免伺服器）</title>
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
    <h1>Life Archive 離線封存瀏覽器</h1>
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
      <div style="display:flex;gap:6px;">
        <input type="search" id="searchInput" style="flex:1;" placeholder="搜尋標題、訊息內文、平台、帳號、日期…">
        <button type="button" id="btnFulltextSearch" title="讀取 _viewer_index 分片搜尋所有訊息內文">搜全文</button>
        <button type="button" id="btnCancelSearch" class="hidden">取消</button>
      </div>
      <div id="fulltextStatus" class="sub hidden"></div>
      <div class="tabs" id="channelTabs">
        <button type="button" class="tab active" data-channel="">全部</button>
        <button type="button" class="tab" data-channel="ai">AI 對話</button>
        <button type="button" class="tab" data-channel="social">社群通訊</button>
        <button type="button" class="tab" data-channel="activity">活動紀錄</button>
        <button type="button" class="tab" data-channel="notes">個人筆記</button>
      </div>
      <div style="display:flex;gap:6px;">
        <select id="platformFilter" style="flex:1;"><option value="">全部平台</option></select>
        <select id="yearFilter" style="width:94px;"><option value="">全部年份</option></select>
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
  const ENTRIES = (Array.isArray(DATA.entries) ? DATA.entries : []).filter(function (e) {
    const top = String((e && e.folder_relpath) || "").replace(/\\\\/g, "/").replace(/^\\/+/, "").split("/")[0] || "";
    return !top.startsWith("_");
  });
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

  const SHARDS = DATA.viewer_shards || [];
  const yearFilter = document.getElementById("yearFilter");
  const btnFulltextSearch = document.getElementById("btnFulltextSearch");
  const btnCancelSearch = document.getElementById("btnCancelSearch");
  const fulltextStatus = document.getElementById("fulltextStatus");
  let activeYear = "";
  let fulltextResults = null; // Map<convId, ViewerSearchMatch> | null
  let searchRunSeq = 0;

  ${searchCoreJs}

  function filteredEntries() {
    const q = queryText.trim().toLowerCase();
    return ENTRIES.filter(function (e) {
      if (activeChannel && e.channel_type !== activeChannel) return false;
      if (activePlatform && e.platform !== activePlatform) return false;
      if (activeYear) {
        const y = String(e.created_at || e.updated_at || "").slice(0, 4);
        if (y !== activeYear) return false;
      }
      if (fulltextResults && q) {
        return fulltextResults.has(e.id);
      }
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

  async function runFulltextShardSearch() {
    const q = searchInput.value.trim();
    if (!q) {
      fulltextResults = null;
      fulltextStatus.classList.add("hidden");
      renderList();
      return;
    }
    if (!dirHandle && !fallbackFileMap) {
      fulltextStatus.textContent = "請先點擊上方「選擇 AI_Archive 資料夾」以載入 _viewer_index 全文分片。";
      fulltextStatus.classList.remove("hidden");
      return;
    }
    const targetShards = SHARDS.filter(function (s) {
      return !activeYear || s.year === activeYear;
    });
    if (!targetShards.length) {
      fulltextStatus.textContent = "目前沒有可搜尋的 _viewer_index 分片檔案。";
      fulltextStatus.classList.remove("hidden");
      return;
    }

    const mySeq = ++searchRunSeq;
    const hitMap = new Map();
    fulltextResults = hitMap;
    btnCancelSearch.classList.remove("hidden");
    fulltextStatus.classList.remove("hidden");
    fulltextStatus.textContent = "全文搜尋中（0 / " + targetShards.length + " 分片）…";

    const allowedIds = new Set(
      ENTRIES.filter(function (e) {
        if (activeChannel && e.channel_type !== activeChannel) return false;
        if (activePlatform && e.platform !== activePlatform) return false;
        return true;
      }).map(function (e) { return e.id; })
    );

    let totalMsgHits = 0;
    for (let i = 0; i < targetShards.length; i += 1) {
      if (mySeq !== searchRunSeq) return; // cancelled
      const shard = targetShards[i];
      fulltextStatus.textContent =
        "全文搜尋中（" + (i + 1) + " / " + targetShards.length + "：" + shard.shard_id + "）…";
      const file = await readRelativeFile(shard.relpath);
      if (mySeq !== searchRunSeq) return;
      if (file) {
        try {
          const parsed = JSON.parse(await file.text());
          const shardEntries = (parsed.entries || []).filter(function (se) {
            return allowedIds.has(se.id);
          });
          const matches = searchViewerShardEntries(shardEntries, q, { maxMatchesPerConv: 3 });
          for (const m of matches) {
            hitMap.set(m.id, m);
            totalMsgHits += m.total_message_hits;
          }
        } catch {
          // ignore malformed shard
        }
      }
      renderList();
      await new Promise(function (r) { setTimeout(r, 0); });
    }

    if (mySeq !== searchRunSeq) return;
    btnCancelSearch.classList.add("hidden");
    fulltextStatus.textContent =
      "全文搜尋完成：命中 " + hitMap.size + " 篇對話（" + totalMsgHits + " 則訊息）";
    renderList();
  }

  function renderList() {
    const list = filteredEntries();
    matchCount.textContent = "共 " + list.length + " 篇";
    const slice = list.slice(0, visibleLimit);
    convList.innerHTML = slice.map(function (e) {
      const cls = "item" + (e.id === selectedId ? " active" : "");
      const platLabel = LABELS[e.platform] || e.platform;
      const sens = e.has_sensitive ? '<span class="badge sens">敏感</span>' : "";
      const ftMatch = fulltextResults ? fulltextResults.get(e.id) : null;
      const snippetHtml = ftMatch && ftMatch.matched_messages && ftMatch.matched_messages.length
        ? '<div class="item-preview"><strong>命中 ' + ftMatch.total_message_hits + ' 則：</strong>' + escapeHtml(ftMatch.matched_messages[0].snippet) + "</div>"
        : (e.preview ? '<div class="item-preview">' + escapeHtml(e.preview) + "</div>" : "");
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
        snippetHtml +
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

  // Populate summary, platform select, and year select
  summaryLine.textContent =
    "產生時間：" + (DATA.generated_at || "") +
    " ｜ 對話：" + (DATA.stats ? DATA.stats.total_conversations : ENTRIES.length) +
    " 篇 ｜ 訊息：" + (DATA.stats ? DATA.stats.total_messages : 0) +
    " 則 ｜ 附件：" + (DATA.stats ? DATA.stats.total_assets : 0) +
    " 個 ｜ 全文分片：" + SHARDS.length + " 片";

  const platSet = Array.from(new Set(ENTRIES.map(function (e) { return e.platform; }))).sort();
  for (const p of platSet) {
    const opt = document.createElement("option");
    opt.value = p;
    opt.textContent = LABELS[p] ? LABELS[p] + " (" + p + ")" : p;
    platformFilter.appendChild(opt);
  }

  const yearSet = Array.from(new Set(SHARDS.map(function (s) { return s.year; }).filter(Boolean))).sort().reverse();
  for (const yr of yearSet) {
    const opt = document.createElement("option");
    opt.value = yr;
    opt.textContent = yr + " 年";
    yearFilter.appendChild(opt);
  }

  searchInput.addEventListener("input", function () {
    queryText = searchInput.value;
    fulltextResults = null;
    fulltextStatus.classList.add("hidden");
    visibleLimit = 80;
    renderList();
  });

  searchInput.addEventListener("keydown", function (ev) {
    if (ev.key === "Enter" && (dirHandle || fallbackFileMap)) {
      ev.preventDefault();
      void runFulltextShardSearch();
    }
  });

  btnFulltextSearch.addEventListener("click", function () {
    void runFulltextShardSearch();
  });

  btnCancelSearch.addEventListener("click", function () {
    searchRunSeq += 1;
    btnCancelSearch.classList.add("hidden");
    fulltextStatus.textContent = "已取消全文搜尋";
  });

  platformFilter.addEventListener("change", function () {
    activePlatform = platformFilter.value;
    visibleLimit = 80;
    renderList();
  });

  yearFilter.addEventListener("change", function () {
    activeYear = yearFilter.value;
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
      const subRel = slash > 0 ? rel.slice(slash + 1) : rel;
      if (slash > 0) rootName = rel.slice(0, slash);
      const topDir = subRel.split("/")[0] || "";
      if (topDir.startsWith("_") && topDir !== "_assets" && topDir !== "_viewer_index") {
        continue;
      }
      map.set(subRel, f);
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

export async function writeOfflineViewerAsync(
  storage: ArchiveStorage,
  options?: { maxShardBytes?: number; onProgress?: JobProgressReport }
): Promise<OfflineViewerWriteResult> {
  options?.onProgress?.({ phase: "建立搜尋索引", done: 0, total: 0 });
  const shards = await writeViewerSearchShardsAsync(storage, options);
  options?.onProgress?.({ phase: "產生離線瀏覽器頁面", done: 0, total: 0 });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const { html, entries_count, generated_at } = generateOfflineViewerHtml(storage, shards);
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
    shards_count: shards.length,
    shards,
    generated_at,
  };
}

export function writeOfflineViewer(
  storage: ArchiveStorage,
  options?: { maxShardBytes?: number }
): OfflineViewerWriteResult {
  const shards = writeViewerSearchShards(storage, options);
  const { html, entries_count, generated_at } = generateOfflineViewerHtml(storage, shards);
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
    shards_count: shards.length,
    shards,
    generated_at,
  };
}
