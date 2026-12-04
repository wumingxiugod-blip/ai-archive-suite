import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AppConfig } from "./config.ts";
import { ArchiveStorage, guessMimeFromFilename } from "./storage.ts";
import type { AttachmentInput, MessageInput } from "./storage.ts";

export interface WatcherScanResult {
  status: string;
  path?: string;
  scanned_files?: number;
  created?: number;
  updated?: number;
  unchanged?: number;
  error?: string;
}

function safeCopyAndReadSqliteKv(dbPath: string): Record<string, string> {
  if (!fs.existsSync(dbPath)) return {};
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-archive-vscdb-"));
  const dstDb = path.join(tmpDir, "state.vscdb");
  const result: Record<string, string> = {};
  let conn: DatabaseSync | null = null;
  try {
    fs.copyFileSync(dbPath, dstDb);
    for (const suffix of ["-wal", "-shm"]) {
      const side = `${dbPath}${suffix}`;
      if (fs.existsSync(side)) {
        try {
          fs.copyFileSync(side, `${dstDb}${suffix}`);
        } catch {
          // ignore locked sidecar
        }
      }
    }
    conn = new DatabaseSync(dstDb, { readOnly: true });
    for (const tbl of ["ItemTable", "cursorDiskKV"]) {
      try {
        const rows = conn.prepare(`SELECT key, value FROM ${tbl}`).all() as Array<
          Record<string, unknown>
        >;
        for (const r of rows) {
          if (r.value !== null && r.value !== undefined) {
            result[`${tbl}::${String(r.key)}`] = String(r.value);
          }
        }
      } catch {
        // table may not exist in this DB
      }
    }
  } catch {
    return {};
  } finally {
    if (conn) {
      try {
        conn.close();
      } catch {
        // ignore
      }
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  return result;
}

function walkFiles(dir: string, predicate: (fp: string) => boolean, maxDepth = 5): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;

  const visit = (cur: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        visit(full, depth + 1);
      } else if (ent.isFile() && predicate(full)) {
        out.push(full);
      }
    }
  };

  visit(dir, 0);
  return out;
}

function tsToIsoSafe(val: unknown): string {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    const ms = val > 1e12 ? val : val * 1000;
    return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  if (typeof val === "string" && val.trim()) return val.trim();
  return "";
}

async function scanCursor(rootPath: string, storage: ArchiveStorage): Promise<WatcherScanResult> {
  if (!rootPath || !fs.existsSync(rootPath)) {
    return { status: "path_not_found", path: rootPath };
  }
  const dbFiles = walkFiles(rootPath, (fp) => path.basename(fp) === "state.vscdb", 4);
  let created = 0;
  let updated = 0;
  let unchanged = 0;

  for (const dbFile of dbFiles) {
    const kv = safeCopyAndReadSqliteKv(dbFile);
    const parentName = path.basename(path.dirname(dbFile));
    for (const [k, rawVal] of Object.entries(kv)) {
      if (
        !k.includes("aiService.prompts") &&
        !k.includes("aiService.generations") &&
        !k.includes("composerData") &&
        !k.includes("workbench.panel.aichat")
      ) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawVal);
      } catch {
        continue;
      }

      const tabs: Array<Record<string, unknown>> = [];
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (Array.isArray(obj.tabs)) {
          tabs.push(
            ...obj.tabs.filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
          );
        } else if (Array.isArray(obj.conversation) || Array.isArray(obj.bubbles)) {
          tabs.push(obj);
        }
      }

      for (const tab of tabs) {
        const rawBubbles = (tab.bubbles || tab.conversation || []) as unknown[];
        const messages: MessageInput[] = [];
        for (const b of rawBubbles) {
          if (!b || typeof b !== "object") continue;
          const bObj = b as Record<string, unknown>;
          const bType = String(bObj.type || "").toLowerCase();
          const role = bType === "user" || bObj.type === 1 ? "user" : "assistant";
          const text = String(bObj.text || bObj.rawText || bObj.content || "").trim();
          if (!text) continue;
          messages.push({
            role,
            content: text,
            created_at: tsToIsoSafe(bObj.timestamp || bObj.createdAt),
          });
        }
        if (messages.length === 0) continue;
        const extId = String(tab.tabId || tab.composerId || `${parentName}_${k}`);
        const title = String(tab.chatTitle || tab.name || messages[0].content?.slice(0, 50) || "Cursor Chat");
        const res = await storage.upsertConversation({
          platform: "cursor",
          external_id: extId,
          title,
          messages,
          source_type: "desktop",
        });
        if (res.status === "created") created += 1;
        else if (res.status === "updated") updated += 1;
        else if (res.status === "unchanged") unchanged += 1;
      }
    }
  }

  return {
    status: "ok",
    path: rootPath,
    scanned_files: dbFiles.length,
    created,
    updated,
    unchanged,
  };
}

async function scanCodex(rootPath: string, storage: ArchiveStorage): Promise<WatcherScanResult> {
  if (!rootPath || !fs.existsSync(rootPath)) {
    return { status: "path_not_found", path: rootPath };
  }
  const sessionsDir = fs.existsSync(path.join(rootPath, "sessions"))
    ? path.join(rootPath, "sessions")
    : rootPath;
  const jsonlFiles = walkFiles(sessionsDir, (fp) => fp.endsWith(".jsonl"), 5);
  let created = 0;
  let updated = 0;
  let unchanged = 0;

  for (const fp of jsonlFiles) {
    let raw: string;
    try {
      raw = fs.readFileSync(fp, "utf8");
    } catch {
      continue;
    }
    const messages: MessageInput[] = [];
    let firstTs = "";
    let lastTs = "";
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const payload =
        obj.payload && typeof obj.payload === "object"
          ? (obj.payload as Record<string, unknown>)
          : obj;
      const roleRaw = String(payload.role || obj.role || "").toLowerCase();
      if (!["user", "assistant"].includes(roleRaw)) continue;

      let text = "";
      if (typeof payload.content === "string") {
        text = payload.content.trim();
      } else if (Array.isArray(payload.content)) {
        text = payload.content
          .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object"))
          .map((c) => String(c.text || c.input_text || c.output_text || ""))
          .filter(Boolean)
          .join("\n\n")
          .trim();
      }
      if (!text) continue;
      const ts = tsToIsoSafe(obj.timestamp || payload.timestamp);
      if (ts && !firstTs) firstTs = ts;
      if (ts) lastTs = ts;
      messages.push({ role: roleRaw, content: text, created_at: ts });
    }
    if (messages.length === 0) continue;

    const extId = path.basename(fp, ".jsonl");
    const firstUser = messages.find((m) => m.role === "user");
    const title = (firstUser?.content || extId).split(/\r?\n/)[0].slice(0, 60);
    const res = await storage.upsertConversation({
      platform: "codex",
      external_id: extId,
      title,
      messages,
      source_type: "desktop",
      created_at: firstTs,
      updated_at: lastTs || firstTs,
    });
    if (res.status === "created") created += 1;
    else if (res.status === "updated") updated += 1;
    else if (res.status === "unchanged") unchanged += 1;
  }

  return {
    status: "ok",
    path: rootPath,
    scanned_files: jsonlFiles.length,
    created,
    updated,
    unchanged,
  };
}

async function scanAntigravity(
  rootPath: string,
  storage: ArchiveStorage
): Promise<WatcherScanResult> {
  if (!rootPath || !fs.existsSync(rootPath)) {
    return { status: "path_not_found", path: rootPath };
  }
  const brainDir = fs.existsSync(path.join(rootPath, "brain"))
    ? path.join(rootPath, "brain")
    : rootPath;
  let dirs: fs.Dirent[];
  try {
    dirs = fs.readdirSync(brainDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return { status: "path_not_found", path: brainDir };
  }

  let created = 0;
  let updated = 0;
  let unchanged = 0;

  for (const dirEnt of dirs) {
    const sessDir = path.join(brainDir, dirEnt.name);
    const mdFiles = walkFiles(sessDir, (fp) => fp.endsWith(".md"), 2);
    const imgFiles = walkFiles(
      sessDir,
      (fp) => /\.(png|jpe?g|webp|gif)$/i.test(fp),
      2
    );
    if (mdFiles.length === 0 && imgFiles.length === 0) continue;

    const messages: MessageInput[] = [];
    for (const mf of mdFiles) {
      try {
        const content = fs.readFileSync(mf, "utf8").trim();
        if (!content) continue;
        const stat = fs.statSync(mf);
        messages.push({
          role: "assistant",
          speaker: path.basename(mf),
          content,
          created_at: stat.mtime.toISOString().replace(/\.\d{3}Z$/, "Z"),
        });
      } catch {
        continue;
      }
    }
    if (imgFiles.length > 0) {
      const atts: AttachmentInput[] = imgFiles.map((imgPath) => ({
        local_path: imgPath,
        mime: guessMimeFromFilename(imgPath),
        filename: path.basename(imgPath),
        alt: path.basename(imgPath),
      }));
      if (messages.length > 0) {
        messages[messages.length - 1].attachments = atts;
      } else {
        messages.push({ role: "assistant", content: "Antigravity Media", attachments: atts });
      }
    }
    if (messages.length === 0) continue;

    const res = await storage.upsertConversation({
      platform: "antigravity",
      external_id: dirEnt.name,
      title: `Antigravity Session ${dirEnt.name.slice(0, 12)}`,
      messages,
      source_type: "desktop",
    });
    if (res.status === "created") created += 1;
    else if (res.status === "updated") updated += 1;
    else if (res.status === "unchanged") unchanged += 1;
  }

  return {
    status: "ok",
    path: brainDir,
    scanned_files: dirs.length,
    created,
    updated,
    unchanged,
  };
}

async function scanCopilotDesktop(
  rootPath: string,
  storage: ArchiveStorage
): Promise<WatcherScanResult> {
  if (!rootPath || !fs.existsSync(rootPath)) {
    return { status: "path_not_found", path: rootPath };
  }
  const wsDir = fs.existsSync(path.join(rootPath, "workspaceStorage"))
    ? path.join(rootPath, "workspaceStorage")
    : rootPath;
  const sessionFiles = walkFiles(
    wsDir,
    (fp) => fp.endsWith(".json") && fp.replace(/\\/g, "/").includes("/chatSessions/"),
    4
  );

  let created = 0;
  let updated = 0;
  let unchanged = 0;

  for (const fp of sessionFiles) {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(fs.readFileSync(fp, "utf8")) as Record<string, unknown>;
    } catch {
      continue;
    }
    const requests = Array.isArray(data.requests) ? data.requests : [];
    const messages: MessageInput[] = [];
    for (const rawReq of requests) {
      if (!rawReq || typeof rawReq !== "object") continue;
      const req = rawReq as Record<string, unknown>;
      const msgObj = (req.message as Record<string, unknown>) || {};
      const userText = String(msgObj.text || "").trim();
      const ts = tsToIsoSafe(req.timestamp);
      if (userText) {
        messages.push({ role: "user", content: userText, created_at: ts });
      }
      const respParts = Array.isArray(req.response) ? req.response : [];
      const assistantText = respParts
        .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object"))
        .map((p) => String(p.value || ""))
        .filter(Boolean)
        .join("\n")
        .trim();
      if (assistantText) {
        messages.push({ role: "assistant", content: assistantText, created_at: ts });
      }
    }
    if (messages.length === 0) continue;

    const extId = String(data.sessionId || path.basename(fp, ".json"));
    const title = String(data.customTitle || messages[0].content?.slice(0, 60) || "VS Code Copilot Chat");
    const res = await storage.upsertConversation({
      platform: "copilot",
      external_id: extId,
      title,
      messages,
      source_type: "desktop",
      created_at: tsToIsoSafe(data.creationDate),
      updated_at: tsToIsoSafe(data.lastMessageDate || data.creationDate),
    });
    if (res.status === "created") created += 1;
    else if (res.status === "updated") updated += 1;
    else if (res.status === "unchanged") unchanged += 1;
  }

  return {
    status: "ok",
    path: rootPath,
    scanned_files: sessionFiles.length,
    created,
    updated,
    unchanged,
  };
}

export class DesktopWatcherManager {
  config: AppConfig;
  storage: ArchiveStorage;
  lastScanSummary: Record<string, WatcherScanResult> = {};
  private timer: NodeJS.Timeout | null = null;
  private scanning = false;

  constructor(config: AppConfig, storage: ArchiveStorage) {
    this.config = config;
    this.storage = storage;
  }

  async scanAll(): Promise<Record<string, WatcherScanResult>> {
    if (this.scanning) return this.lastScanSummary;
    this.scanning = true;
    try {
      const paths = this.config.desktop_paths;
      const summary: Record<string, WatcherScanResult> = {};
      summary.cursor = await scanCursor(paths.cursor, this.storage).catch((err) => ({
        status: "error",
        error: String(err),
      }));
      summary.antigravity = await scanAntigravity(paths.antigravity, this.storage).catch((err) => ({
        status: "error",
        error: String(err),
      }));
      summary.codex = await scanCodex(paths.codex, this.storage).catch((err) => ({
        status: "error",
        error: String(err),
      }));
      summary.copilot = await scanCopilotDesktop(paths.vscode_copilot, this.storage).catch(
        (err) => ({ status: "error", error: String(err) })
      );
      this.lastScanSummary = summary;
      return summary;
    } finally {
      this.scanning = false;
    }
  }

  startBackground(): void {
    this.stop();
    if (!this.config.desktop_watch_enabled) return;
    const intervalMs = Math.max(10, this.config.desktop_poll_interval_sec || 30) * 1000;
    void this.scanAll();
    this.timer = setInterval(() => {
      void this.scanAll();
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
