import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { importArchiveFile } from "./importers.ts";
import type { JobProgressReport } from "./job_progress.ts";
import { ArchiveStorage, sanitizeAccountId, utcNowIso } from "./storage.ts";

export const INBOX_SUPPORTED_EXTS = new Set([".zip", ".json", ".txt", ".html", ".htm", ".ics"]);

export interface InboxTrackedFile {
  size: number;
  firstStableMs: number;
}

export interface InboxScanResult {
  inbox_dir: string;
  scanned_files: number;
  imported_files: string[];
  skipped_duplicates: string[];
  waiting_settle: string[];
  failed_files: Array<{ file: string; moved_to: string; error: string }>;
}

export function resolveInboxDir(archiveDir: string, configuredInboxDir?: string): string {
  const custom = String(configuredInboxDir || "").trim();
  if (custom) return path.resolve(custom);
  return path.join(path.resolve(archiveDir), "_inbox");
}

export function isInboxTempOrIgnoredFile(filename: string): boolean {
  const name = String(filename || "").trim();
  if (!name || name.startsWith(".") || name.startsWith("~$")) return true;
  const lower = name.toLowerCase();
  if (
    lower.endsWith(".crdownload") ||
    lower.endsWith(".part") ||
    lower.endsWith(".tmp") ||
    lower.endsWith(".download")
  ) {
    return true;
  }
  return false;
}

function hashFileSync(filePath: string): string {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(64 * 1024);
  try {
    for (;;) {
      const read = fs.readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      hash.update(read === buf.length ? buf : buf.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function moveToFailedDir(inboxDir: string, filePath: string, filename: string): string {
  const failedDir = path.join(inboxDir, "_failed");
  fs.mkdirSync(failedDir, { recursive: true });
  let target = path.join(failedDir, filename);
  if (fs.existsSync(target)) {
    const ext = path.extname(filename);
    const stem = filename.slice(0, filename.length - ext.length);
    target = path.join(failedDir, `${stem}_${Date.now()}${ext}`);
  }
  try {
    fs.renameSync(filePath, target);
  } catch {
    fs.copyFileSync(filePath, target);
    fs.rmSync(filePath, { force: true });
  }
  return target;
}

export function listInboxFailedFiles(inboxDir: string): string[] {
  const failedDir = path.join(path.resolve(inboxDir), "_failed");
  if (!fs.existsSync(failedDir)) return [];
  try {
    return fs
      .readdirSync(failedDir, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * U3: Scans `_inbox/` (plus 1 level of `<account_id>/` subdirectories) for official export files.
 * - Skips temporary/incomplete downloads (`.crdownload`, `.part`, `.tmp`, `~$*`).
 * - Waits until a file's byte size has remained unchanged for `settleMs` (default 30,000 ms).
 * - Deduplicates via SHA-256 against `raw_imports`: duplicates are silently removed without re-importing.
 * - Imports via `importArchiveFile(..., { vaultRaw: true })`: on success deletes inbox file (original is in `_imports_raw/`);
 *   on error or unrecognized format moves file to `_inbox/_failed/` and records a warning maintenance run.
 */
export async function scanInboxOnce(
  storage: ArchiveStorage,
  inboxDir: string,
  options?: {
    settleMs?: number;
    nowMs?: number;
    sizeTracker?: Map<string, InboxTrackedFile>;
    onProgress?: JobProgressReport;
  }
): Promise<InboxScanResult> {
  const resolvedInbox = path.resolve(inboxDir);
  const settleMs = Math.max(0, options?.settleMs ?? 30_000);
  const nowMs = typeof options?.nowMs === "number" ? options.nowMs : Date.now();
  const tracker = options?.sizeTracker ?? new Map<string, InboxTrackedFile>();

  const result: InboxScanResult = {
    inbox_dir: resolvedInbox,
    scanned_files: 0,
    imported_files: [],
    skipped_duplicates: [],
    waiting_settle: [],
    failed_files: [],
  };

  if (!fs.existsSync(resolvedInbox)) {
    return result;
  }

  // Collect candidate files from root and optional 1-level `<account_id>/` folders
  const candidates: Array<{ absPath: string; filename: string; accountId: string }> = [];
  let topEntries: fs.Dirent[];
  try {
    topEntries = fs.readdirSync(resolvedInbox, { withFileTypes: true });
  } catch {
    return result;
  }

  for (const entry of topEntries) {
    if (entry.name === "_failed" || entry.name.startsWith(".")) continue;
    const full = path.join(resolvedInbox, entry.name);
    if (entry.isFile()) {
      if (isInboxTempOrIgnoredFile(entry.name)) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!INBOX_SUPPORTED_EXTS.has(ext)) continue;
      candidates.push({ absPath: full, filename: entry.name, accountId: "default" });
    } else if (entry.isDirectory() && !entry.name.startsWith("_")) {
      const accountId = sanitizeAccountId(entry.name);
      let subEntries: fs.Dirent[];
      try {
        subEntries = fs.readdirSync(full, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const sub of subEntries) {
        if (!sub.isFile() || isInboxTempOrIgnoredFile(sub.name)) continue;
        const ext = path.extname(sub.name).toLowerCase();
        if (!INBOX_SUPPORTED_EXTS.has(ext)) continue;
        candidates.push({
          absPath: path.join(full, sub.name),
          filename: sub.name,
          accountId,
        });
      }
    }
  }

  const activePaths = new Set(candidates.map((c) => c.absPath));
  for (const trackedPath of Array.from(tracker.keys())) {
    if (!activePaths.has(trackedPath)) {
      tracker.delete(trackedPath);
    }
  }

  options?.onProgress?.({ phase: "掃描收件匣檔案", done: 0, total: candidates.length });
  for (const item of candidates) {
    options?.onProgress?.({
      phase: `處理 ${item.filename}`,
      done: result.scanned_files,
      total: candidates.length,
    });
    result.scanned_files += 1;
    let st: fs.Stats;
    try {
      st = fs.statSync(item.absPath);
      if (!st.isFile()) continue;
    } catch {
      continue;
    }

    // Wait for file size to stabilize for `settleMs`
    if (settleMs > 0) {
      const prev = tracker.get(item.absPath);
      if (!prev || prev.size !== st.size) {
        tracker.set(item.absPath, { size: st.size, firstStableMs: nowMs });
        result.waiting_settle.push(item.filename);
        continue;
      }
      if (nowMs - prev.firstStableMs < settleMs) {
        result.waiting_settle.push(item.filename);
        continue;
      }
    }

    tracker.delete(item.absPath);

    // Check SHA-256 deduplication against raw_imports vault
    let fileSha = "";
    try {
      fileSha = hashFileSync(item.absPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const movedTo = moveToFailedDir(resolvedInbox, item.absPath, item.filename);
      result.failed_files.push({ file: item.filename, moved_to: movedTo, error: msg });
      continue;
    }

    if (storage.hasRawImportSha256(fileSha)) {
      try {
        fs.rmSync(item.absPath, { force: true });
      } catch {
        // ignore
      }
      result.skipped_duplicates.push(item.filename);
      continue;
    }

    try {
      const summary = await importArchiveFile(
        storage,
        item.absPath,
        item.filename,
        "auto",
        item.accountId,
        "",
        { vaultRaw: true }
      );
      const recognized =
        summary.created > 0 ||
        summary.updated > 0 ||
        summary.unchanged > 0 ||
        (summary.platform !== "unknown" && summary.skipped === 0);

      if (!recognized) {
        const errMsg = "無法辨識此匯出檔格式或未解析出任何對話";
        const movedTo = moveToFailedDir(resolvedInbox, item.absPath, item.filename);
        result.failed_files.push({ file: item.filename, moved_to: movedTo, error: errMsg });
        storage.recordMaintenanceRun({
          task_type: "inbox_import",
          status: "warning",
          summary: `收件匣檔案無法匯入，已移至 _failed/：${item.filename}（${errMsg}）`,
          details: { file: item.filename, moved_to: movedTo, error: errMsg, summary },
          ran_at: utcNowIso(),
        });
        continue;
      }

      // Imported cleanly and original is vaulted in _imports_raw/ — remove from _inbox/
      try {
        fs.rmSync(item.absPath, { force: true });
      } catch {
        // ignore
      }
      result.imported_files.push(item.filename);
      storage.recordMaintenanceRun({
        task_type: "inbox_import",
        status: "ok",
        summary: `已自動從收件匣匯入 ${item.filename}（平台：${summary.platform}，新增 ${summary.created}、更新 ${summary.updated}、未變動 ${summary.unchanged}）`,
        details: { file: item.filename, account_id: item.accountId, summary },
        ran_at: utcNowIso(),
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const movedTo = moveToFailedDir(resolvedInbox, item.absPath, item.filename);
      result.failed_files.push({ file: item.filename, moved_to: movedTo, error: errMsg });
      storage.recordMaintenanceRun({
        task_type: "inbox_import",
        status: "warning",
        summary: `收件匣檔案匯入失敗，已移至 _failed/：${item.filename}（${errMsg}）`,
        details: { file: item.filename, moved_to: movedTo, error: errMsg },
        ran_at: utcNowIso(),
      });
    }
  }

  return result;
}

export class InboxWatcher {
  private storage: ArchiveStorage;
  private getInboxDir: () => string;
  private getSettleMs: () => number;
  private isPaused?: () => boolean;
  private watcher: fs.FSWatcher | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private tracker = new Map<string, InboxTrackedFile>();
  private activeScan: Promise<InboxScanResult> | null = null;

  constructor(
    storage: ArchiveStorage,
    getInboxDir: () => string,
    getSettleMs: () => number,
    options?: { isPaused?: () => boolean }
  ) {
    this.storage = storage;
    this.getInboxDir = getInboxDir;
    this.getSettleMs = getSettleMs;
    this.isPaused = options?.isPaused;
  }

  ensureDir(): string {
    const dir = this.getInboxDir();
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      // ignore if path temporarily unavailable (e.g., unmounted cloud/network drive)
    }
    return dir;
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

  async scanNow(nowMs?: number, onProgress?: JobProgressReport): Promise<InboxScanResult> {
    if (this.activeScan || this.isPaused?.()) {
      return {
        inbox_dir: this.getInboxDir(),
        scanned_files: 0,
        imported_files: [],
        skipped_duplicates: [],
        waiting_settle: [],
        failed_files: [],
      };
    }
    const run = (async () => {
      const dir = this.ensureDir();
      return await scanInboxOnce(this.storage, dir, {
        settleMs: this.getSettleMs(),
        nowMs,
        sizeTracker: this.tracker,
        onProgress,
      });
    })();
    this.activeScan = run.finally(() => {
      this.activeScan = null;
    });
    return this.activeScan;
  }

  start(): void {
    const dir = this.ensureDir();
    // Initial scan shortly after startup
    setTimeout(() => {
      void this.scanNow();
    }, 3000).unref();

    // Watch inbox directory (best-effort; periodic 30-min sweep in scheduler handles network/cloud drives)
    try {
      this.watcher = fs.watch(dir, { persistent: false }, () => {
        if (this.debounceTimer) clearTimeout(this.debounceTimer);
        this.debounceTimer = setTimeout(() => {
          void this.scanNow();
        }, Math.min(10_000, Math.max(1000, this.getSettleMs() / 3)));
        this.debounceTimer.unref();
      });
    } catch {
      this.watcher = null;
    }
  }

  stop(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // ignore
      }
      this.watcher = null;
    }
  }
}
