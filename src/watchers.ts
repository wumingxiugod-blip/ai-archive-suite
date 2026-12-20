import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import AdmZip from "adm-zip";
import { ArchiveStorage, shortHash } from "./storage.ts";
import type { JobProgressReport } from "./job_progress.ts";
import type { MessageInput } from "./storage.ts";

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

/**
 * C4: Zero-dependency .docx plain-text extractor using AdmZip + word/document.xml parsing.
 */
export function extractDocxText(filePath: string): string {
  const zip = new AdmZip(filePath);
  const docEntry = zip.getEntry("word/document.xml");
  if (!docEntry) return "";
  const xml = docEntry.getData().toString("utf8");

  const paragraphs: string[] = [];
  const pMatches = xml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g);
  for (const m of pMatches) {
    const inner = m[1]
      .replace(/<w:tab\b[^>]*\/>/g, "\t")
      .replace(/<w:(?:br|cr)\b[^>]*\/>/g, "\n");
    const runs: string[] = [];
    for (const tMatch of inner.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)) {
      runs.push(decodeXmlEntities(tMatch[1]));
    }
    const line = runs.join("").trimEnd();
    if (line.trim()) paragraphs.push(line);
  }
  return paragraphs.join("\n\n").trim();
}

const NOTES_IGNORED_DIRS = new Set([".git", "node_modules", ".obsidian", ".trash", "__pycache__"]);
const NOTES_EXTENSIONS = new Set([".md", ".txt", ".docx"]);
const MAX_NOTE_FILE_BYTES = 10 * 1024 * 1024; // 10 MB per note file

/**
 * C4: Scans configured personal writing/notes directories for .md, .txt, and .docx files,
 * archiving them as the `notes` platform with stable `platform_msg_id` so every revision
 * automatically preserves full `previous_versions` history.
 */
export async function scanNotesDirectoriesDetailed(
  storage: ArchiveStorage,
  dirs: string[],
  stampCache?: Map<string, string>
): Promise<WatcherScanResult> {
  const validDirs = (dirs || []).map((d) => String(d || "").trim()).filter((d) => d && !d.includes("\0"));
  if (validDirs.length === 0) return emptyResult("skipped");
  const out = emptyResult("ok");
  const resolvedArchive = path.resolve(storage.archive_dir);

  for (const dir of validDirs) {
    const rootDir = path.resolve(dir);
    if (!fs.existsSync(rootDir)) continue;
    // Never watch inside AI_Archive itself to avoid circular self-archiving
    const relToArchive = path.relative(resolvedArchive, rootDir);
    if (relToArchive === "" || (!relToArchive.startsWith("..") && !path.isAbsolute(relToArchive))) {
      continue;
    }

    const walk = async (curDir: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(curDir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        if (entry.name.startsWith(".") || entry.name.startsWith("~$")) continue;
        const fullPath = path.join(curDir, entry.name);
        if (entry.isDirectory()) {
          if (!NOTES_IGNORED_DIRS.has(entry.name)) {
            await walk(fullPath);
          }
          continue;
        }
        if (!entry.isFile()) continue;

        const ext = path.extname(entry.name).toLowerCase();
        if (!NOTES_EXTENSIONS.has(ext)) continue;

        try {
          const stat = fs.statSync(fullPath);
          if (stat.size === 0 || stat.size > MAX_NOTE_FILE_BYTES) continue;
          out.scanned_files += 1;

          const cacheKey = `notes:${fullPath}`;
          const stamp = `${Math.trunc(stat.mtimeMs)}:${stat.size}`;
          if (stampCache && stampCache.get(cacheKey) === stamp) {
            out.unchanged += 1;
            continue;
          }

          await yieldEventLoop();

          let content = "";
          if (ext === ".docx") {
            content = extractDocxText(fullPath);
          } else {
            content = fs.readFileSync(fullPath, "utf8").replace(/^\uFEFF/, "").trim();
          }
          if (!content) {
            if (stampCache) stampCache.set(cacheKey, stamp);
            continue;
          }

          const relFromRoot = path.relative(rootDir, fullPath).replace(/\\/g, "/");
          const stableKey = `${path.basename(rootDir)}/${relFromRoot}`;
          const extId = `note_${shortHash(stableKey, 16)}`;
          const msgId = `note_body_${shortHash(stableKey, 12)}`;
          const title = relFromRoot.replace(/\.(md|txt|docx)$/i, "");
          const createdIso = (stat.birthtimeMs > 0 ? stat.birthtime : stat.mtime)
            .toISOString()
            .replace(/\.\d{3}Z$/, "Z");
          const updatedIso = stat.mtime.toISOString().replace(/\.\d{3}Z$/, "Z");

          const res = await storage.upsertConversation({
            platform: "notes",
            account_id: path.basename(rootDir) || "default",
            external_id: extId,
            title,
            messages: [
              {
                role: "user",
                speaker: "Me",
                content,
                created_at: updatedIso,
                timestamp_source: "source",
                platform_msg_id: msgId,
              },
            ],
            source_type: "notes_watcher",
            created_at: createdIso,
            updated_at: updatedIso,
          });
          tallyUpsert(out, res.status);
          if (stampCache) stampCache.set(cacheKey, stamp);
        } catch {
          // Skip unreadable or temporarily locked note file
        }
      }
    };

    await walk(rootDir);
  }

  return out;
}

export async function scanNotesDirectories(
  storage: ArchiveStorage,
  dirs: string[],
  stampCache?: Map<string, string>
): Promise<number> {
  const res = await scanNotesDirectoriesDetailed(storage, dirs, stampCache);
  return res.created + res.updated;
}

function appDataRoots(): string[] {
  const home = os.homedir();
  const candidates: string[] = [];
  if (process.platform === "win32") {
    if (process.env.APPDATA) candidates.push(process.env.APPDATA);
    if (process.env.LOCALAPPDATA) candidates.push(process.env.LOCALAPPDATA);
  } else if (process.platform === "darwin") {
    candidates.push(path.join(home, "Library", "Application Support"));
  } else {
    candidates.push(path.join(home, ".config"));
    candidates.push(path.join(home, ".local", "share"));
  }
  return candidates.filter((p) => fs.existsSync(p));
}

export interface WatcherScanResult {
  status: "ok" | "path_not_found" | "skipped";
  created: number;
  updated: number;
  unchanged: number;
  scanned_files: number;
}

function emptyResult(status: WatcherScanResult["status"] = "ok"): WatcherScanResult {
  return { status, created: 0, updated: 0, unchanged: 0, scanned_files: 0 };
}

function tallyUpsert(target: WatcherScanResult, status: string): void {
  if (status === "created") target.created += 1;
  else if (status === "updated") target.updated += 1;
  else target.unchanged += 1;
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function statStamp(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${Math.trunc(st.mtimeMs)}:${st.size}`;
  } catch {
    return "";
  }
}

const ANTIGRAVITY_INTERNAL_DIRS = new Set([
  "brain",
  "builtin",
  "cache",
  "conversations",
  "knowledge",
  "mcp",
  "plugin_data",
  "presence",
  "scratch",
  "sidecar_data",
  "annotations",
  "bin",
  "lib",
  "daemon",
  "crashes",
  "chapter_titles",
  "node_modules",
]);

function buildAntigravityConvStamp(
  convDir: string,
  transcriptPath: string,
  fullPath: string,
  title: string
): string {
  const parts = [`t=${title}`, `tr=${statStamp(transcriptPath)}`, `tf=${statStamp(fullPath)}`];
  try {
    const entries = fs
      .readdirSync(convDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".md"))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      parts.push(`md:${e.name}=${statStamp(path.join(convDir, e.name))}`);
    }
  } catch {
    // ignore unreadable directory
  }
  return parts.join("|");
}

function listWorkspaceStorageDbs(appName: string, customBase?: string): { foundRoot: boolean; dbs: string[] } {
  const dbs: string[] = [];
  let foundRoot = false;
  const bases = customBase
    ? [customBase]
    : appDataRoots().map((r) => path.join(r, appName, "User"));

  for (const base of bases) {
    if (!fs.existsSync(base)) continue;
    foundRoot = true;
    const wsCandidates = [
      path.join(base, "workspaceStorage"),
      path.join(base, "User", "workspaceStorage"),
      base,
    ];
    const seen = new Set<string>();
    for (const wsRoot of wsCandidates) {
      if (!fs.existsSync(wsRoot)) continue;
      try {
        for (const entry of fs.readdirSync(wsRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const dbPath = path.join(wsRoot, entry.name, "state.vscdb");
          if (fs.existsSync(dbPath) && !seen.has(dbPath)) {
            seen.add(dbPath);
            dbs.push(dbPath);
          }
        }
      } catch {
        // Ignore permission issues
      }
    }
    const globalDb = path.join(base, "globalStorage", "state.vscdb");
    if (fs.existsSync(globalDb) && !seen.has(globalDb)) {
      dbs.push(globalDb);
    }
  }
  return { foundRoot, dbs };
}

function copySqliteAndReadRows<T>(
  dbPath: string,
  queryFn: (db: DatabaseSync) => T,
  fallback: T
): T {
  if (!fs.existsSync(dbPath)) return fallback;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-arch-sqlite-"));
  const tmpCopy = path.join(tmpDir, path.basename(dbPath));
  try {
    fs.copyFileSync(dbPath, tmpCopy);
    for (const sfx of ["-wal", "-shm"]) {
      const side = `${dbPath}${sfx}`;
      if (fs.existsSync(side)) {
        try {
          fs.copyFileSync(side, `${tmpCopy}${sfx}`);
        } catch {
          // Ignore transient WAL/SHM copy error
        }
      }
    }
    const db = new DatabaseSync(tmpCopy, { readOnly: true });
    try {
      return queryFn(db);
    } finally {
      db.close();
    }
  } catch {
    return fallback;
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
}

function readStateDbPairs(dbPath: string): Array<{ table: string; key: string; value: string }> {
  return copySqliteAndReadRows(
    dbPath,
    (db) => {
      const tables = new Set(
        (
          db
            .prepare("SELECT name FROM sqlite_master WHERE type='table'")
            .all() as Array<Record<string, unknown>>
        ).map((r) => String(r.name || ""))
      );
      const out: Array<{ table: string; key: string; value: string }> = [];
      for (const tbl of ["ItemTable", "cursorDiskKV"]) {
        if (!tables.has(tbl)) continue;
        const rows = db.prepare(`SELECT key, value FROM ${tbl}`).all() as Array<
          Record<string, unknown>
        >;
        for (const r of rows) {
          const rawVal = r.value;
          const strVal = Buffer.isBuffer(rawVal)
            ? rawVal.toString("utf8")
            : String(rawVal ?? "");
          out.push({ table: tbl, key: String(r.key ?? ""), value: strVal });
        }
      }
      return out;
    },
    []
  );
}

function extractCursorBubbleText(bubble: Record<string, unknown>): string {
  let txt = String(bubble.text || bubble.rawText || "").trim();
  if (!txt && typeof bubble.richText === "string" && !bubble.richText.trim().startsWith("{")) {
    txt = bubble.richText.trim();
  }
  const blocks = (bubble.codeBlocks || bubble.suggestedCodeBlocks || []) as unknown[];
  if (Array.isArray(blocks)) {
    for (const rawCb of blocks) {
      if (!rawCb || typeof rawCb !== "object") continue;
      const cb = rawCb as Record<string, unknown>;
      const code = String(cb.content || cb.code || "").trim();
      const lang = String(cb.languageId || cb.language || "").trim();
      if (code && !txt.includes(code)) {
        txt = `${txt}\n\n\`\`\`${lang}\n${code}\n\`\`\``.trim();
      }
    }
  }
  return txt;
}

function normalizeIsoTs(val: unknown): string {
  if (val === null || val === undefined || val === "") return "";
  if (typeof val === "number") {
    if (!Number.isFinite(val) || val <= 0) return "";
    const ms = val > 1e12 ? val : val * 1000;
    return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  const s = String(val).trim();
  if (/^\d+$/.test(s)) return normalizeIsoTs(Number(s));
  return s;
}

export async function scanCursor(
  storage: ArchiveStorage,
  customPath?: string,
  stampCache?: Map<string, string>
): Promise<WatcherScanResult> {
  const { foundRoot, dbs } = listWorkspaceStorageDbs("Cursor", customPath || undefined);
  if (!foundRoot) return emptyResult("path_not_found");
  const cursorStamp = stampCache
    ? dbs.map((p) => `${p}=${statStamp(p)}|${statStamp(`${p}-wal`)}`).join(";")
    : "";
  const cacheKey = `cursor:${customPath || "__default__"}`;
  if (stampCache && cursorStamp && stampCache.get(cacheKey) === cursorStamp) {
    const cachedOut = emptyResult("ok");
    cachedOut.scanned_files = dbs.length;
    cachedOut.unchanged = Number(stampCache.get(`${cacheKey}:count`) || "0");
    return cachedOut;
  }
  const out = await scanCursorImpl(storage, dbs);
  if (stampCache && cursorStamp) {
    stampCache.set(cacheKey, cursorStamp);
    stampCache.set(`${cacheKey}:count`, String(out.created + out.updated + out.unchanged));
  }
  return out;
}

async function scanCursorImpl(storage: ArchiveStorage, dbs: string[]): Promise<WatcherScanResult> {
  const out = emptyResult("ok");
  const composerTitles = new Map<string, string>();
  const composers = new Map<string, { dbPath: string; comp: Record<string, unknown> }>();
  const bubblesByComposer = new Map<string, Map<string, Record<string, unknown>>>();

  for (const dbPath of dbs) {
    await yieldEventLoop();
    out.scanned_files += 1;
    const pairs = readStateDbPairs(dbPath);
    for (const { key, value } of pairs) {
      if (
        key === "workbench.panel.aichat.view.aichat.chatdata" ||
        key.includes("aichat") ||
        key === "composer.composerData"
      ) {
        let data: unknown;
        try {
          data = JSON.parse(value);
        } catch {
          continue;
        }
        if (!data || typeof data !== "object") continue;
        const obj = data as Record<string, unknown>;
        if (Array.isArray(obj.allComposers)) {
          for (const rawItem of obj.allComposers) {
            if (!rawItem || typeof rawItem !== "object") continue;
            const item = rawItem as Record<string, unknown>;
            if (item.composerId && item.name) {
              composerTitles.set(String(item.composerId), String(item.name));
            }
          }
        }
        const tabs = (obj.tabs || obj.allComposers || []) as unknown[];
        if (!Array.isArray(tabs)) continue;
        for (const rawTab of tabs) {
          if (!rawTab || typeof rawTab !== "object") continue;
          const tab = rawTab as Record<string, unknown>;
          const tabId = String(tab.tabId || tab.composerId || "");
          const title = String(tab.chatTitle || tab.name || "Cursor Chat").trim() || "Cursor Chat";
          const bubbles = (tab.bubbles || tab.conversation || []) as unknown[];
          if (!Array.isArray(bubbles) || bubbles.length === 0) continue;

          const messages: MessageInput[] = [];
          for (const rawB of bubbles) {
            if (!rawB || typeof rawB !== "object") continue;
            const b = rawB as Record<string, unknown>;
            const rawType = String(b.type || b.role || "").toLowerCase();
            const role =
              rawType === "user" || rawType === "human" || b.type === 1 ? "user" : "assistant";
            const text = extractCursorBubbleText(b);
            if (text) {
              messages.push({
                role,
                content: text,
                created_at: normalizeIsoTs(b.timestamp || tab.lastSendTime),
              });
            }
          }

          if (messages.length > 0) {
            const res = await storage.upsertConversation({
              platform: "cursor",
              external_id: tabId || shortHash(`${dbPath}:${title}`, 12),
              title,
              messages,
              source_type: "desktop",
            });
            tallyUpsert(out, res.status);
          }
        }
      } else if (key.startsWith("composerData:")) {
        const cid = key.slice("composerData:".length);
        try {
          const obj = JSON.parse(value);
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            composers.set(cid, { dbPath, comp: obj as Record<string, unknown> });
          }
        } catch {
          // ignore invalid JSON
        }
      } else if (key.startsWith("bubbleId:")) {
        const parts = key.split(":");
        if (parts.length >= 3) {
          const cid = parts[1];
          const bid = parts.slice(2).join(":");
          try {
            const obj = JSON.parse(value);
            if (obj && typeof obj === "object" && !Array.isArray(obj)) {
              let bmap = bubblesByComposer.get(cid);
              if (!bmap) {
                bmap = new Map();
                bubblesByComposer.set(cid, bmap);
              }
              bmap.set(bid, obj as Record<string, unknown>);
            }
          } catch {
            // ignore invalid JSON
          }
        }
      }
    }
  }

  for (const [cid, { comp }] of composers.entries()) {
    const headers = Array.isArray(comp.fullConversationHeadersOnly)
      ? comp.fullConversationHeadersOnly
      : [];
    const orderedBubbles: Array<Record<string, unknown>> = [];
    const bmap = bubblesByComposer.get(cid);
    if (headers.length > 0 && bmap) {
      for (const h of headers) {
        if (h && typeof h === "object" && (h as Record<string, unknown>).bubbleId) {
          const b = bmap.get(String((h as Record<string, unknown>).bubbleId));
          if (b) orderedBubbles.push(b);
        }
      }
    }
    if (orderedBubbles.length === 0 && Array.isArray(comp.conversation)) {
      for (const b of comp.conversation) {
        if (b && typeof b === "object") orderedBubbles.push(b as Record<string, unknown>);
      }
    }
    if (orderedBubbles.length === 0) continue;

    let title = String(comp.name || composerTitles.get(cid) || "").trim();
    if (!title) {
      const firstUser = orderedBubbles.find(
        (b) =>
          (b.type === 1 || String(b.type || b.role || "").toLowerCase() === "user") &&
          extractCursorBubbleText(b)
      );
      const firstTxt = firstUser ? extractCursorBubbleText(firstUser) : "";
      title = firstTxt ? firstTxt.split(/\r?\n/)[0].slice(0, 60) : `Cursor ${cid.slice(0, 8)}`;
    }

    const compTs = normalizeIsoTs(comp.createdAt);
    const messages: MessageInput[] = [];
    for (const b of orderedBubbles) {
      const txt = extractCursorBubbleText(b);
      if (!txt) continue;
      const rawType = String(b.type || b.role || "").toLowerCase();
      const role = rawType === "user" || rawType === "human" || b.type === 1 ? "user" : "assistant";
      messages.push({
        role,
        content: txt,
        created_at: normalizeIsoTs(b.createdAt || b.timestamp || compTs),
      });
    }

    if (messages.length > 0) {
      const res = await storage.upsertConversation({
        platform: "cursor",
        external_id: `cursor_composer_${cid}`,
        title,
        messages,
        source_type: "desktop",
        created_at: compTs,
      });
      tallyUpsert(out, res.status);
    }
  }
  return out;
}

function parseJsonlSafe(filePath: string, maxBytes = 64 * 1024 * 1024): Array<Record<string, unknown>> {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size === 0 || stat.size > maxBytes) return [];
    const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
    const out: Array<Record<string, unknown>> = [];
    for (const ln of lines) {
      const trimmed = ln.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          out.push(parsed as Record<string, unknown>);
        }
      } catch {
        // skip malformed line
      }
    }
    return out;
  } catch {
    return [];
  }
}

function loadAntigravitySummaries(root: string): Map<string, { title: string; parentId: string }> {
  const sdb = path.join(root, "conversation_summaries.db");
  return copySqliteAndReadRows(
    sdb,
    (db) => {
      const map = new Map<string, { title: string; parentId: string }>();
      const rows = db
        .prepare("SELECT conversation_id, title, parent_conversation_id FROM conversation_summaries")
        .all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        const cid = String(r.conversation_id || "").trim();
        if (!cid) continue;
        map.set(cid, {
          title: String(r.title || "").trim(),
          parentId: String(r.parent_conversation_id || "").trim(),
        });
      }
      return map;
    },
    new Map<string, { title: string; parentId: string }>()
  );
}

export async function scanAntigravity(
  storage: ArchiveStorage,
  customPath?: string,
  stampCache?: Map<string, string>
): Promise<WatcherScanResult> {
  const home = os.homedir();
  const candidates = customPath
    ? [customPath]
    : [
        path.join(home, ".gemini", "antigravity"),
        ...appDataRoots().map((r) => path.join(r, "Antigravity")),
      ];
  const existing = candidates.filter((p) => fs.existsSync(p));
  if (existing.length === 0) return emptyResult("path_not_found");

  const out = emptyResult("ok");

  for (const base of existing) {
    // 1) Scan Antigravity brain/<cid>/ (.system_generated/logs/transcript.jsonl + *.md artifacts)
    const brainDir = path.join(base, "brain");
    if (fs.existsSync(brainDir)) {
      const summaries = loadAntigravitySummaries(base);
      let convDirs: fs.Dirent[] = [];
      try {
        convDirs = fs.readdirSync(brainDir, { withFileTypes: true });
      } catch {
        convDirs = [];
      }

      for (const d of convDirs) {
        if (!d.isDirectory()) continue;
        const cid = d.name;
        const meta = summaries.get(cid);
        if (meta?.parentId) {
          // Skip spawned subagent conversations so parent-AI briefs are not misattributed as human user messages
          continue;
        }
        const convDir = path.join(brainDir, cid);
        const transcriptPath = path.join(convDir, ".system_generated", "logs", "transcript.jsonl");
        const fullPath = path.join(convDir, ".system_generated", "logs", "transcript_full.jsonl");
        const convCacheKey = `ag_brain:${convDir}`;
        const convStamp = stampCache
          ? buildAntigravityConvStamp(convDir, transcriptPath, fullPath, meta?.title || "")
          : "";
        if (stampCache && convStamp && stampCache.get(convCacheKey) === convStamp) {
          out.scanned_files += Number(stampCache.get(`${convCacheKey}:scanned`) || "0");
          if (stampCache.get(`${convCacheKey}:msgs`) === "1") {
            out.unchanged += 1;
          }
          continue;
        }
        await yieldEventLoop();
        const scannedBefore = out.scanned_files;
        const messages: MessageInput[] = [];

        if (fs.existsSync(transcriptPath)) {
          out.scanned_files += 1;
          const steps = parseJsonlSafe(transcriptPath);
          const needsFull = steps.some(
            (s) =>
              (s.type === "USER_INPUT" || s.type === "PLANNER_RESPONSE") &&
              Array.isArray(s.truncated_fields) &&
              s.truncated_fields.includes("content")
          );
          const fullByStep = new Map<unknown, Record<string, unknown>>();
          if (needsFull && fs.existsSync(fullPath)) {
            for (const fsStep of parseJsonlSafe(fullPath)) {
              if (fsStep.step_index !== undefined && fsStep.step_index !== null) {
                fullByStep.set(fsStep.step_index, fsStep);
              }
            }
          }

          for (const rawStep of steps) {
            const stype = String(rawStep.type || "");
            if (stype !== "USER_INPUT" && stype !== "PLANNER_RESPONSE") continue;
            const step =
              Array.isArray(rawStep.truncated_fields) &&
              rawStep.truncated_fields.includes("content") &&
              rawStep.step_index !== undefined &&
              fullByStep.has(rawStep.step_index)
                ? fullByStep.get(rawStep.step_index)!
                : rawStep;

            if (stype === "USER_INPUT") {
              const src = String(step.source || "");
              if (src && src !== "USER_EXPLICIT") continue;
            }
            const text = typeof step.content === "string" ? step.content.trim() : "";
            if (!text) continue;
            messages.push({
              role: stype === "USER_INPUT" ? "user" : "assistant",
              content: text,
              created_at: normalizeIsoTs(step.created_at),
              platform_msg_id:
                step.step_index !== undefined ? `ag_step_${step.step_index}` : undefined,
            });
          }
        }

        // Include generated Markdown artifacts inside brain/<cid>/*.md
        try {
          const mdFiles = fs
            .readdirSync(convDir, { withFileTypes: true })
            .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".md"))
            .sort((a, b) => a.name.localeCompare(b.name));
          for (const mf of mdFiles) {
            const mdPath = path.join(convDir, mf.name);
            out.scanned_files += 1;
            const txt = fs.readFileSync(mdPath, "utf8").trim();
            if (!txt) continue;
            const mtime = fs
              .statSync(mdPath)
              .mtime.toISOString()
              .replace(/\.\d{3}Z$/, "Z");
            messages.push({
              role: "assistant",
              content: `### \`${mf.name}\`\n\n${txt}`,
              created_at: mtime,
              platform_msg_id: `ag_md_${mf.name}`,
            });
          }
        } catch {
          // ignore unreadable artifact
        }

        if (messages.length > 0) {
          const res = await storage.upsertConversation({
            platform: "antigravity",
            external_id: `ag_${cid}`,
            title: meta?.title || `Antigravity ${cid.slice(0, 8)}`,
            messages,
            source_type: "desktop",
          });
          tallyUpsert(out, res.status);
        }
        if (stampCache && convStamp) {
          stampCache.set(convCacheKey, convStamp);
          stampCache.set(`${convCacheKey}:scanned`, String(out.scanned_files - scannedBefore));
          stampCache.set(`${convCacheKey}:msgs`, messages.length > 0 ? "1" : "0");
        }
      }
    }

    // 2) Fallback: standalone JSON session files (skipping .system_generated / builtin / internal dirs)
    const walkJson = async (dir: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (ANTIGRAVITY_INTERNAL_DIRS.has(entry.name)) continue;
          await walkJson(full);
          continue;
        }
        if (!entry.name.endsWith(".json")) continue;
        out.scanned_files += 1;
        try {
          const stat = fs.statSync(full);
          if (stat.size > 15 * 1024 * 1024) continue;
          const jsonStamp = `${Math.trunc(stat.mtimeMs)}:${stat.size}`;
          const jsonKey = `ag_json:${full}`;
          if (stampCache && stampCache.get(jsonKey) === jsonStamp) {
            if (stampCache.get(`${jsonKey}:msgs`) === "1") {
              out.unchanged += 1;
            }
            continue;
          }
          await yieldEventLoop();
          const data = JSON.parse(fs.readFileSync(full, "utf8")) as Record<string, unknown>;
          const messages: MessageInput[] = [];
          if (data && typeof data === "object" && !Array.isArray(data)) {
            const rawMsgs = data.messages || data.turns || data.history;
            if (Array.isArray(rawMsgs) && rawMsgs.length > 0) {
              for (const rawM of rawMsgs) {
                if (!rawM || typeof rawM !== "object") continue;
                const m = rawM as Record<string, unknown>;
                const roleRaw = String(m.role || m.author || "assistant").toLowerCase();
                const role = roleRaw.includes("user") || roleRaw.includes("human") ? "user" : "assistant";
                const text = String(m.content || m.text || "").trim();
                if (text) messages.push({ role, content: text });
              }
            }
          }

          if (messages.length > 0) {
            const res = await storage.upsertConversation({
              platform: "antigravity",
              external_id: String(data.id || path.parse(full).name),
              title: String(data.title || path.parse(full).name),
              messages,
              source_type: "desktop",
            });
            tallyUpsert(out, res.status);
          }
          if (stampCache) {
            stampCache.set(jsonKey, jsonStamp);
            stampCache.set(`${jsonKey}:msgs`, messages.length > 0 ? "1" : "0");
          }
        } catch {
          // Ignore malformed files
        }
      }
    };

    await walkJson(base);
  }
  return out;
}

// Codex injects system context as leading "user" messages in every rollout
// (<environment_context>, AGENTS.md instructions, ...). Using the first one
// as the conversation title makes every Codex conversation share the same
// title, so title extraction must skip injected blocks and use the first
// real user prompt.
const CODEX_INJECTED_BLOCK_TAGS = [
  "environment_context",
  "user_instructions",
  "system_instructions",
  "developer_instructions",
  "permissions_instructions",
  "collaboration_mode",
  "skills_instructions",
  "apps_instructions",
  "plugins_instructions",
  "instructions",
];
const CODEX_INJECTED_OPEN_RES = CODEX_INJECTED_BLOCK_TAGS.map((tag) => ({
  tag,
  open: new RegExp(`^<${tag}(?:\\s[^>]*)?>`, "i"),
}));

/**
 * Strips leading injected-context blocks from a Codex user message and
 * returns the remaining real prompt text ("" when the message is purely
 * injected context). Block matching counts nesting depth so a literal
 * closing tag inside the injected text cannot end the block early.
 */
export function stripCodexInjectedContext(text: string): string {
  let rest = String(text || "").trim();
  for (;;) {
    const before = rest;
    // "# AGENTS.md instructions for <path>" header: only strip when it
    // really is the injected header (has "for <path>" or is followed by
    // an <INSTRUCTIONS> block), never a user's own sentence.
    rest = rest
      .replace(/^#\s*AGENTS\.md instructions for [^\n]*\n?/i, "")
      .replace(/^AGENTS\.md instructions for [^\n]*\n?/i, "")
      .replace(/^#?\s*AGENTS\.md instructions[^\n]*\n(?=\s*<INSTRUCTIONS>)/i, "")
      .trimStart();
    for (const { tag, open } of CODEX_INJECTED_OPEN_RES) {
      const openMatch = open.exec(rest);
      if (!openMatch) continue;
      const tokenRe = new RegExp(`<${tag}(?:\\s[^>]*)?>|</${tag}>`, "gi");
      tokenRe.lastIndex = openMatch[0].length;
      let depth = 1;
      let endIndex = -1;
      let m: RegExpExecArray | null;
      while ((m = tokenRe.exec(rest)) !== null) {
        if (m[0].startsWith("</")) {
          depth -= 1;
          if (depth === 0) {
            endIndex = tokenRe.lastIndex;
            break;
          }
        } else {
          depth += 1;
        }
      }
      if (endIndex === -1) return ""; // unclosed injected block
      rest = rest.slice(endIndex).trimStart();
    }
    if (rest === before) break;
  }
  return rest.trim();
}

export async function scanCodex(
  storage: ArchiveStorage,
  customPath?: string,
  stampCache?: Map<string, string>
): Promise<WatcherScanResult> {
  const candidates = customPath
    ? [path.join(customPath, "sessions"), customPath]
    : [path.join(os.homedir(), ".codex", "sessions")];
  const sessionsDir = candidates.find((p) => fs.existsSync(p));
  if (!sessionsDir) return emptyResult("path_not_found");

  const out = emptyResult("ok");
  const walkJsonl = async (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walkJsonl(full);
        continue;
      }
      if (!entry.name.endsWith(".jsonl")) continue;
      out.scanned_files += 1;
      try {
        const stamp = statStamp(full);
        const cacheKey = `codex:${full}`;
        if (stampCache && stamp && stampCache.get(cacheKey) === stamp) {
          if (stampCache.get(`${cacheKey}:msgs`) === "1") {
            out.unchanged += 1;
          }
          continue;
        }
        await yieldEventLoop();
        const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
        const messages: MessageInput[] = [];
        let firstPrompt = "";

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          let obj: Record<string, unknown>;
          try {
            obj = JSON.parse(line);
          } catch {
            continue;
          }
          const payload =
            obj.payload && typeof obj.payload === "object"
              ? (obj.payload as Record<string, unknown>)
              : obj;
          const rawRole = String(payload.role || obj.role || "").toLowerCase();
          if (rawRole !== "user" && rawRole !== "assistant") continue;

          const content = payload.content ?? obj.content ?? "";
          let text = "";
          if (Array.isArray(content)) {
            text = content
              .map((c) => {
                if (typeof c === "string") return c;
                if (c && typeof c === "object") {
                  const co = c as Record<string, unknown>;
                  return String(co.text || co.input_text || co.output_text || "");
                }
                return "";
              })
              .filter(Boolean)
              .join("\n")
              .trim();
          } else {
            text = String(content).trim();
          }

          if (text) {
            if (rawRole === "user" && !firstPrompt) {
              const realPrompt = stripCodexInjectedContext(text);
              if (realPrompt) {
                firstPrompt = realPrompt.split(/\r?\n/)[0].slice(0, 60);
              }
            }
            messages.push({
              role: rawRole,
              content: text,
              created_at: String(obj.timestamp || ""),
            });
          }
        }

        if (messages.length > 0) {
          const stem = path.parse(full).name;
          const res = await storage.upsertConversation({
            platform: "codex",
            external_id: stem,
            title: firstPrompt || `Codex ${stem}`,
            messages,
            source_type: "desktop",
          });
          tallyUpsert(out, res.status);
        }
        if (stampCache && stamp) {
          stampCache.set(cacheKey, stamp);
          stampCache.set(`${cacheKey}:msgs`, messages.length > 0 ? "1" : "0");
        }
      } catch {
        // Ignore unreadable files
      }
    }
  };

  await walkJsonl(sessionsDir);
  return out;
}

export async function scanVsCodeCopilot(
  storage: ArchiveStorage,
  customPath?: string,
  stampCache?: Map<string, string>
): Promise<WatcherScanResult> {
  const roots = customPath
    ? [
        path.join(customPath, "workspaceStorage"),
        path.join(customPath, "User", "workspaceStorage"),
        customPath,
      ]
    : appDataRoots().map((r) => path.join(r, "Code", "User", "workspaceStorage"));

  const existingRoots = roots.filter((p) => fs.existsSync(p));
  if (existingRoots.length === 0) return emptyResult("path_not_found");

  const out = emptyResult("ok");
  const seenFiles = new Set<string>();
  for (const wsRoot of existingRoots) {
    let dirs: fs.Dirent[];
    try {
      dirs = fs.readdirSync(wsRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const sessionsDir = path.join(wsRoot, d.name, "chatSessions");
      if (!fs.existsSync(sessionsDir)) continue;

      let files: fs.Dirent[];
      try {
        files = fs.readdirSync(sessionsDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith(".json")) continue;
        const full = path.join(sessionsDir, f.name);
        if (seenFiles.has(full)) continue;
        seenFiles.add(full);
        out.scanned_files += 1;
        try {
          const stamp = statStamp(full);
          const cacheKey = `copilot:${full}`;
          if (stampCache && stamp && stampCache.get(cacheKey) === stamp) {
            if (stampCache.get(`${cacheKey}:msgs`) === "1") {
              out.unchanged += 1;
            }
            continue;
          }
          await yieldEventLoop();
          const data = JSON.parse(fs.readFileSync(full, "utf8")) as Record<string, unknown>;
          const requests = Array.isArray(data.requests) ? data.requests : [];

          const messages: MessageInput[] = [];
          let title = String(data.customTitle || "").trim();
          if (requests.length > 0) {
            for (const rawReq of requests) {
              if (!rawReq || typeof rawReq !== "object") continue;
              const req = rawReq as Record<string, unknown>;
              const msgObj = (req.message as Record<string, unknown>) || {};
              const userText = String(msgObj.text || "").trim();
              if (userText) {
                if (!title) title = userText.split(/\r?\n/)[0].slice(0, 60);
                messages.push({ role: "user", content: userText });
              }

              const respParts = Array.isArray(req.response) ? req.response : [];
              const botChunks: string[] = [];
              for (const part of respParts) {
                if (part && typeof part === "object") {
                  const p = part as Record<string, unknown>;
                  if (typeof p.value === "string" && p.value.trim()) {
                    botChunks.push(p.value.trim());
                  }
                }
              }
              if (botChunks.length > 0) {
                messages.push({ role: "assistant", content: botChunks.join("\n\n") });
              }
            }
          }

          if (messages.length > 0) {
            const stem = path.parse(full).name;
            const res = await storage.upsertConversation({
              platform: "copilot",
              external_id: String(data.sessionId || stem),
              title: title || `VS Code Copilot ${stem.slice(0, 8)}`,
              messages,
              source_type: "desktop",
            });
            tallyUpsert(out, res.status);
          }
          if (stampCache && stamp) {
            stampCache.set(cacheKey, stamp);
            stampCache.set(`${cacheKey}:msgs`, messages.length > 0 ? "1" : "0");
          }
        } catch {
          // Ignore unreadable session files
        }
      }
    }
  }
  return out;
}

export class DesktopWatcherManager {
  private config: import("./config.ts").AppConfig;
  private storage: ArchiveStorage;
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private activeScan: Promise<Record<string, WatcherScanResult>> | null = null;
  private stampCache = new Map<string, string>();
  private isPaused?: () => boolean;

  constructor(
    config: import("./config.ts").AppConfig,
    storage: ArchiveStorage,
    options?: { isPaused?: () => boolean }
  ) {
    this.config = config;
    this.storage = storage;
    this.isPaused = options?.isPaused;
  }

  setPauseGuard(isPaused: () => boolean): void {
    this.isPaused = isPaused;
  }

  async waitUntilIdle(): Promise<void> {
    if (this.activeScan) {
      try {
        await this.activeScan;
      } catch {
        // ignore scan error
      }
    }
  }

  async scanAll(onProgress?: JobProgressReport): Promise<Record<string, WatcherScanResult>> {
    if (this.isPaused?.()) return {};
    if (this.activeScan) return this.activeScan;
    this.activeScan = this.runScanAll(onProgress).finally(() => {
      this.activeScan = null;
    });
    return this.activeScan;
  }

  private async runScanAll(
    onProgress?: JobProgressReport
  ): Promise<Record<string, WatcherScanResult>> {
    const dp = this.config.desktop_paths || { cursor: "", antigravity: "", codex: "", vscode_copilot: "" };
    const notesDirs = this.config.notes_watch_dirs || [];
    const steps: Array<[string, string, () => Promise<WatcherScanResult>]> = [
      ["notes", "筆記", () => scanNotesDirectoriesDetailed(this.storage, notesDirs, this.stampCache)],
      ["cursor", "Cursor", () => scanCursor(this.storage, dp.cursor || undefined, this.stampCache)],
      ["antigravity", "Antigravity", () => scanAntigravity(this.storage, dp.antigravity || undefined, this.stampCache)],
      ["codex", "Codex", () => scanCodex(this.storage, dp.codex || undefined, this.stampCache)],
      ["copilot", "VS Code Copilot", () => scanVsCodeCopilot(this.storage, dp.vscode_copilot || undefined, this.stampCache)],
    ];
    const results: Record<string, WatcherScanResult> = {};
    for (let i = 0; i < steps.length; i += 1) {
      const [key, label, run] = steps[i];
      onProgress?.({ phase: `掃描 ${label}`, done: i, total: steps.length });
      results[key] = await run();
    }
    onProgress?.({ phase: "掃描完成", done: steps.length, total: steps.length });
    const total = Object.values(results).reduce((a, b) => a + b.created + b.updated, 0);
    if (total > 0) {
      console.log("[Life Archive] 桌面／筆記監控同步完成：", results);
    }
    return results;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const intervalSec = Math.max(30, this.config.desktop_scan_interval_sec || 120);
    const scheduleNext = (delayMs: number) => {
      if (!this.started) return;
      this.timer = setTimeout(() => {
        void tick();
      }, delayMs);
      this.timer.unref();
    };
    const tick = async () => {
      if (!this.started) return;
      try {
        await this.scanAll();
      } catch (err) {
        console.error("[Life Archive] 桌面監控掃描錯誤：", err);
      } finally {
        if (this.started) {
          scheduleNext(intervalSec * 1000);
        }
      }
    };
    scheduleNext(3000);
  }

  stop(): void {
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
