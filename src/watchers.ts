import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import AdmZip from "adm-zip";
import { ArchiveStorage, shortHash } from "./storage.ts";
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
export async function scanNotesDirectories(
  storage: ArchiveStorage,
  dirs: string[]
): Promise<number> {
  let count = 0;
  const resolvedArchive = path.resolve(storage.archive_dir);

  for (const rawDir of dirs || []) {
    const dir = String(rawDir || "").trim();
    if (!dir || dir.includes("\0")) continue;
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

          let content = "";
          if (ext === ".docx") {
            content = extractDocxText(fullPath);
          } else {
            content = fs.readFileSync(fullPath, "utf8").replace(/^\uFEFF/, "").trim();
          }
          if (!content) continue;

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
          if (res.status === "created" || res.status === "updated") {
            count += 1;
          }
        } catch {
          // Skip unreadable or temporarily locked note file
        }
      }
    };

    await walk(rootDir);
  }

  return count;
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

function readStateDbValues(dbPath: string, keyLike: string): Array<[string, string]> {
  const tmpCopy = path.join(
    os.tmpdir(),
    `ai_arch_${shortHash(dbPath, 8)}_${Date.now()}.vscdb`
  );
  try {
    fs.copyFileSync(dbPath, tmpCopy);
    const db = new DatabaseSync(tmpCopy, { open: true });
    try {
      const rows = db
        .prepare("SELECT key, value FROM ItemTable WHERE key LIKE ?")
        .all(keyLike) as Array<Record<string, unknown>>;
      return rows.map((r) => [String(r.key ?? ""), String(r.value ?? "")]);
    } finally {
      db.close();
    }
  } catch {
    return [];
  } finally {
    try {
      if (fs.existsSync(tmpCopy)) fs.unlinkSync(tmpCopy);
    } catch {
      // Ignore cleanup errors
    }
  }
}

export async function scanCursor(storage: ArchiveStorage, customPath?: string): Promise<WatcherScanResult> {
  const { foundRoot, dbs } = listWorkspaceStorageDbs("Cursor", customPath || undefined);
  if (!foundRoot) return emptyResult("path_not_found");
  const out = emptyResult("ok");
  for (const dbPath of dbs) {
    out.scanned_files += 1;
    const pairs = [
      ...readStateDbValues(dbPath, "%aichat%"),
      ...readStateDbValues(dbPath, "%composer%"),
    ];
    for (const [, rawVal] of pairs) {
      let data: unknown;
      try {
        data = JSON.parse(rawVal);
      } catch {
        continue;
      }
      if (!data || typeof data !== "object") continue;
      const obj = data as Record<string, unknown>;
      const tabs = (obj.tabs || obj.allComposers || []) as unknown[];
      if (!Array.isArray(tabs)) continue;

      for (const rawTab of tabs) {
        if (!rawTab || typeof rawTab !== "object") continue;
        const tab = rawTab as Record<string, unknown>;
        const tabId = String(tab.tabId || tab.composerId || "");
        const title = String(tab.chatTitle || tab.name || "Cursor Chat").trim() || "Cursor Chat";
        const bubbles = (tab.bubbles || tab.conversation || []) as unknown[];
        if (!Array.isArray(bubbles)) continue;

        const messages: MessageInput[] = [];
        for (const rawB of bubbles) {
          if (!rawB || typeof rawB !== "object") continue;
          const b = rawB as Record<string, unknown>;
          const rawType = String(b.type || b.role || "").toLowerCase();
          const role =
            rawType === "user" || rawType === "human" || b.type === 1 ? "user" : "assistant";
          const text = String(b.text || b.rawText || b.content || "").trim();
          if (text) messages.push({ role, content: text });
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
    }
  }
  return out;
}

export async function scanAntigravity(storage: ArchiveStorage, customPath?: string): Promise<WatcherScanResult> {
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
  const walkJson = async (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walkJson(full);
        continue;
      }
      if (!entry.name.endsWith(".json")) continue;
      out.scanned_files += 1;
      try {
        const stat = fs.statSync(full);
        if (stat.size > 15 * 1024 * 1024) continue;
        const data = JSON.parse(fs.readFileSync(full, "utf8")) as Record<string, unknown>;
        if (!data || typeof data !== "object" || Array.isArray(data)) continue;
        const rawMsgs = data.messages || data.turns || data.history;
        if (!Array.isArray(rawMsgs) || rawMsgs.length === 0) continue;

        const messages: MessageInput[] = [];
        for (const rawM of rawMsgs) {
          if (!rawM || typeof rawM !== "object") continue;
          const m = rawM as Record<string, unknown>;
          const roleRaw = String(m.role || m.author || "assistant").toLowerCase();
          const role = roleRaw.includes("user") || roleRaw.includes("human") ? "user" : "assistant";
          const text = String(m.content || m.text || "").trim();
          if (text) messages.push({ role, content: text });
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
      } catch {
        // Ignore malformed files
      }
    }
  };

  for (const base of existing) {
    await walkJson(base);
  }
  return out;
}

export async function scanCodex(storage: ArchiveStorage, customPath?: string): Promise<WatcherScanResult> {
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
              firstPrompt = text.split(/\r?\n/)[0].slice(0, 60);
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
      } catch {
        // Ignore unreadable files
      }
    }
  };

  await walkJsonl(sessionsDir);
  return out;
}

export async function scanVsCodeCopilot(storage: ArchiveStorage, customPath?: string): Promise<WatcherScanResult> {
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
          const data = JSON.parse(fs.readFileSync(full, "utf8")) as Record<string, unknown>;
          const requests = Array.isArray(data.requests) ? data.requests : [];
          if (requests.length === 0) continue;

          const messages: MessageInput[] = [];
          let title = String(data.customTitle || "").trim();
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
  private running = false;

  constructor(config: import("./config.ts").AppConfig, storage: ArchiveStorage) {
    this.config = config;
    this.storage = storage;
  }

  async scanAll(): Promise<Record<string, WatcherScanResult>> {
    const dp = this.config.desktop_paths || { cursor: "", antigravity: "", codex: "", vscode_copilot: "" };
    const notesDirs = this.config.notes_watch_dirs || [];
    const notesCount = notesDirs.length > 0 ? await scanNotesDirectories(this.storage, notesDirs) : 0;
    const results: Record<string, WatcherScanResult> = {
      cursor: await scanCursor(this.storage, dp.cursor || undefined),
      antigravity: await scanAntigravity(this.storage, dp.antigravity || undefined),
      codex: await scanCodex(this.storage, dp.codex || undefined),
      copilot: await scanVsCodeCopilot(this.storage, dp.vscode_copilot || undefined),
      notes: {
        status: notesDirs.length > 0 ? "ok" : "skipped",
        created: notesCount,
        updated: 0,
        unchanged: 0,
        scanned_files: notesCount,
      },
    };
    const total = Object.values(results).reduce((a, b) => a + b.created + b.updated, 0);
    if (total > 0) {
      console.log("[AI Archive] 桌面／筆記監控同步完成：", results);
    }
    return results;
  }

  start(): void {
    if (this.timer) return;
    const intervalSec = Math.max(30, this.config.desktop_scan_interval_sec || 120);
    const tick = async () => {
      if (this.running) return;
      this.running = true;
      try {
        await this.scanAll();
      } catch (err) {
        console.error("[AI Archive] 桌面監控掃描錯誤：", err);
      } finally {
        this.running = false;
      }
    };
    setTimeout(tick, 3000).unref();
    this.timer = setInterval(tick, intervalSec * 1000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
