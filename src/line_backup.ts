import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * LINE 本機媒體自動備份（整合自 line_backup.py，2026-12-12 實機驗證）。
 *
 * 背景：LINE 官方雲端備份（Google Drive / iCloud）是加密隱藏封裝檔，
 * 無法下載解密；聊天匯出 txt 只含文字。電腦版 LINE 的聊天媒體在
 * %LOCALAPPDATA%\LINE\Cache，多為 .eimg 加密縮圖；Data 多為貼圖與
 * .edb 加密資料庫。本模組增量備份本機拿得到的部分：
 *   - 明文圖片/影片/語音/檔案（檔頭判斷，無副檔名也可）
 *   - .eimg 等加密快取原檔冷備份（includeEncrypted，未來解密用）
 *   - .edb 資料庫快照（dbSnapshot）
 *   - Android 手機媒體（adb，Pictures/LINE 等明文資料夾）
 * 只讀來源、永遠不刪來源；sha256 去重，狀態存在目的地。
 */

export interface LineBackupOptions {
  destDir: string;
  lineDir?: string;
  includeEncrypted?: boolean;
  dbSnapshot?: boolean;
  minKb?: number;
  dryRun?: boolean;
  adb?: boolean;
  adbPath?: string;
  txtDir?: string;
  inboxDir?: string;
}

export interface LineBackupStats {
  scanned: number;
  copied: number;
  copied_bytes: number;
  duplicates: number;
  skipped_small: number;
  skipped_unknown: number;
  skipped_program: number;
  errors: number;
  by_category: Record<string, number>;
  unknown_kinds: Record<string, number>;
}

export interface LineBackupResult {
  ok: boolean;
  dest_dir: string;
  line_dir: string | null;
  dry_run: boolean;
  stats: LineBackupStats;
  notes: string[];
}

const STATE_NAME = ".line_backup_state.json";
const MANIFEST_NAME = "manifest.jsonl";

const KNOWN_EXTS: Record<string, string> = {
  ".jpg": "images", ".jpeg": "images", ".png": "images", ".gif": "images",
  ".webp": "images", ".bmp": "images", ".heic": "images",
  ".mp4": "videos", ".mov": "videos", ".webm": "videos", ".mkv": "videos",
  ".avi": "videos", ".3gp": "videos",
  ".m4a": "audio", ".mp3": "audio", ".ogg": "audio", ".wav": "audio", ".aac": "audio",
  ".pdf": "files", ".zip": "files", ".docx": "files", ".xlsx": "files", ".pptx": "files",
};

const SKIP_EXTS = new Set([
  ".msix", ".msixbundle", ".appx", ".exe", ".dll", ".pak",
  ".log", ".ini", ".json", ".xml", ".db", ".db-wal", ".db-shm",
]);
const SKIP_NAME_PREFIXES = [
  "update_log", "opensource_notice", "splashscreen",
  "square150x150logo", "square310x310logo", "storelogo",
];
const SKIP_DIRS = new Set(["bin", "qmlcache"]);

const ADB_DIRS = [
  "/sdcard/Pictures/LINE",
  "/sdcard/Movies/LINE",
  "/sdcard/DCIM/LINE",
  "/sdcard/Download/LINE",
  "/sdcard/Android/data/jp.naver.line.android/storage/mo",
];

export function sniffMedia(head: Buffer): { ext: string; category: string } | null {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return { ext: ".jpg", category: "images" };
  }
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { ext: ".png", category: "images" };
  }
  const ascii = (a: number, b: number) => head.subarray(a, b).toString("latin1");
  if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") return { ext: ".gif", category: "images" };
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return { ext: ".webp", category: "images" };
  if (ascii(0, 2) === "BM") return { ext: ".bmp", category: "images" };
  if (head.length >= 12 && ascii(4, 8) === "ftyp") {
    const brand = ascii(8, 12);
    if (brand === "M4A " || brand === "M4B ") return { ext: ".m4a", category: "audio" };
    if (brand === "qt  ") return { ext: ".mov", category: "videos" };
    return { ext: ".mp4", category: "videos" };
  }
  if (head.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) {
    return { ext: ".webm", category: "videos" };
  }
  if (ascii(0, 3) === "ID3" || (head[0] === 0xff && [0xfb, 0xf3, 0xf2].includes(head[1]))) {
    return { ext: ".mp3", category: "audio" };
  }
  if (ascii(0, 4) === "OggS") return { ext: ".ogg", category: "audio" };
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return { ext: ".wav", category: "audio" };
  if (ascii(0, 4) === "%PDF") return { ext: ".pdf", category: "files" };
  if (head.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    return { ext: ".zip", category: "files" };
  }
  return null;
}

export function resolveLineDesktopDir(
  override?: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir()
): string | null {
  const candidates: string[] = [];
  if (override && override.trim()) candidates.push(override.trim());
  if (env.LOCALAPPDATA) candidates.push(path.join(env.LOCALAPPDATA, "LINE"));
  candidates.push(path.join(homeDir, "AppData", "Local", "LINE"));
  candidates.push(path.join(homeDir, "Library", "Containers", "jp.naver.line.mac", "Data"));
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) return cand;
    } catch {
      // ignore
    }
  }
  return null;
}

function safeStem(name: string): string {
  const stem = path.parse(name).name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim().replace(/[. ]+$/, "");
  return (stem || "file").slice(0, 60);
}

async function sha256Of(filePath: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

interface BackupState {
  hashes: Record<string, string>;
  seen: Record<string, string>;
}

class LineBackupRunner {
  private dest: string;
  private dryRun: boolean;
  private minBytes: number;
  private includeEncrypted: boolean;
  private state: BackupState;
  private manifestRows: Record<string, unknown>[] = [];
  stats: LineBackupStats = {
    scanned: 0, copied: 0, copied_bytes: 0, duplicates: 0,
    skipped_small: 0, skipped_unknown: 0, skipped_program: 0, errors: 0,
    by_category: {}, unknown_kinds: {},
  };

  constructor(dest: string, opts: { dryRun: boolean; minKb: number; includeEncrypted: boolean }) {
    this.dest = path.resolve(dest);
    this.dryRun = opts.dryRun;
    this.minBytes = Math.max(0, opts.minKb) * 1024;
    this.includeEncrypted = opts.includeEncrypted;
    this.state = this.loadState();
  }

  private loadState(): BackupState {
    const statePath = path.join(this.dest, STATE_NAME);
    try {
      const raw = JSON.parse(fs.readFileSync(statePath, "utf8")) as Partial<BackupState>;
      return { hashes: raw.hashes || {}, seen: raw.seen || {} };
    } catch {
      return { hashes: {}, seen: {} };
    }
  }

  async saveState(): Promise<void> {
    if (this.dryRun) return;
    await fsp.mkdir(this.dest, { recursive: true });
    const statePath = path.join(this.dest, STATE_NAME);
    const tmp = `${statePath}.tmp_${process.pid}`;
    await fsp.writeFile(tmp, JSON.stringify(this.state, null, 1), "utf8");
    await fsp.rename(tmp, statePath);
    if (this.manifestRows.length > 0) {
      const lines = this.manifestRows.map((r) => JSON.stringify(r)).join("\n") + "\n";
      await fsp.appendFile(path.join(this.dest, MANIFEST_NAME), lines, "utf8");
    }
  }

  async consider(filePath: string, sourceLabel: string): Promise<void> {
    let st: fs.Stats;
    try {
      st = await fsp.stat(filePath);
    } catch {
      return;
    }
    if (!st.isFile()) return;
    this.stats.scanned += 1;
    const nameLower = path.basename(filePath).toLowerCase();
    let ext = path.extname(filePath).toLowerCase();
    if (SKIP_EXTS.has(ext) || SKIP_NAME_PREFIXES.some((p) => nameLower.startsWith(p))) {
      this.stats.skipped_program += 1;
      return;
    }
    const seenKey = `${sourceLabel}|${filePath}|${st.size}|${Math.floor(st.mtimeMs / 1000)}`;
    if (this.state.seen[seenKey]) {
      this.stats.duplicates += 1;
      return;
    }
    if (st.size < this.minBytes) {
      this.stats.skipped_small += 1;
      return;
    }

    let category: string | undefined = KNOWN_EXTS[ext];
    if (!category && this.includeEncrypted && ext === ".eimg") {
      category = "encrypted_cache";
    }
    if (!category) {
      let head: Buffer;
      try {
        const fh = await fsp.open(filePath, "r");
        try {
          const buf = Buffer.alloc(16);
          const { bytesRead } = await fh.read(buf, 0, 16, 0);
          head = buf.subarray(0, bytesRead);
        } finally {
          await fh.close();
        }
      } catch {
        this.stats.errors += 1;
        return;
      }
      const hit = sniffMedia(head);
      if (hit) {
        ext = hit.ext;
        category = hit.category;
      } else if (this.includeEncrypted && ext === "" && sourceLabel === "desktop-cache") {
        ext = ".bin";
        category = "encrypted_cache";
      } else {
        this.stats.skipped_unknown += 1;
        const kind = ext || `檔頭 ${head.subarray(0, 4).toString("hex")}`;
        this.stats.unknown_kinds[kind] = (this.stats.unknown_kinds[kind] || 0) + 1;
        return;
      }
    }

    let digest: string;
    try {
      digest = await sha256Of(filePath);
    } catch {
      this.stats.errors += 1;
      return;
    }
    this.state.seen[seenKey] = digest;
    if (this.state.hashes[digest]) {
      this.stats.duplicates += 1;
      return;
    }

    const when = st.mtime;
    const yyyy = String(when.getFullYear());
    const yyyymm = `${yyyy}-${String(when.getMonth() + 1).padStart(2, "0")}`;
    const rel = category === "encrypted_cache"
      ? path.join("encrypted_cache", `${digest.slice(0, 8)}_${safeStem(filePath)}${ext}`)
      : path.join(yyyy, yyyymm, category, `${digest.slice(0, 8)}_${safeStem(filePath)}${ext}`);
    const target = path.join(this.dest, rel);
    if (!this.dryRun) {
      try {
        await fsp.mkdir(path.dirname(target), { recursive: true });
        await fsp.copyFile(filePath, target);
        await fsp.utimes(target, st.atime, st.mtime).catch(() => undefined);
      } catch {
        this.stats.errors += 1;
        return;
      }
    }
    this.state.hashes[digest] = rel;
    this.stats.copied += 1;
    this.stats.copied_bytes += st.size;
    this.stats.by_category[category] = (this.stats.by_category[category] || 0) + 1;
    this.manifestRows.push({
      sha256: digest,
      source: filePath,
      source_label: sourceLabel,
      dest: rel,
      category,
      size: st.size,
      mtime: when.toISOString(),
      backed_up_at: new Date().toISOString(),
    });
  }

  async scanDir(root: string, label: string): Promise<void> {
    const stack: string[] = [root];
    while (stack.length > 0) {
      const dir = stack.pop() as string;
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          const lower = entry.name.toLowerCase();
          if (SKIP_DIRS.has(lower) || lower.startsWith("qtpipelinecache")) continue;
          if (path.resolve(full) === this.dest) continue;
          stack.push(full);
        } else if (entry.isFile()) {
          await this.consider(full, label);
        }
      }
    }
  }
}

async function snapshotLineDb(
  lineDir: string,
  dest: string,
  dryRun: boolean,
  notes: string[]
): Promise<void> {
  const dbExts = new Set([".db", ".db-wal", ".db-shm", ".edb", ".edb-wal", ".edb-shm"]);
  const found: string[] = [];
  const stack = [lineDir];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name.toLowerCase())) stack.push(full);
      } else if (entry.isFile() && dbExts.has(path.extname(entry.name).toLowerCase())) {
        found.push(full);
      }
    }
  }
  if (found.length === 0) {
    notes.push("找不到 LINE 資料庫檔（.edb/.db），略過快照");
    return;
  }
  const today = new Date();
  const stamp = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  const snapDir = path.join(dest, "db_snapshots", stamp);
  let copied = 0;
  for (const filePath of found) {
    const rel = path.relative(lineDir, filePath);
    if (dryRun) {
      copied += 1;
      continue;
    }
    try {
      const target = path.join(snapDir, rel);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.copyFile(filePath, target);
      copied += 1;
    } catch {
      notes.push(`db 快照失敗（LINE 可能正在使用）：${rel}`);
    }
  }
  notes.push(`db 快照 ${copied} 檔 -> db_snapshots/${stamp}（加密格式，僅保存）`);
}

async function adbPullMedia(
  dest: string,
  adbPath: string,
  notes: string[]
): Promise<string | null> {
  let devicesOut = "";
  try {
    const { stdout } = await execFileAsync(adbPath, ["devices"], { timeout: 30_000 });
    devicesOut = stdout;
  } catch {
    notes.push("找不到 adb 或執行失敗；請安裝 Android platform-tools 並加入 PATH");
    return null;
  }
  const ready = devicesOut
    .split(/\r?\n/)
    .slice(1)
    .some((ln) => ln.trim().endsWith("\tdevice") || ln.trim().endsWith(" device"));
  if (!ready) {
    notes.push("adb 沒有已授權的手機；接 USB、開 USB 偵錯並在手機上允許");
    return null;
  }
  const staging = path.join(dest, "_adb_staging");
  await fsp.mkdir(staging, { recursive: true });
  for (const remote of ADB_DIRS) {
    try {
      await execFileAsync(adbPath, ["shell", "test", "-d", remote], { timeout: 30_000 });
    } catch {
      notes.push(`手機上沒有 ${remote}（或權限不足），略過`);
      continue;
    }
    const local = path.join(staging, remote.replace(/^\//, "").replace(/\//g, "_"));
    try {
      await execFileAsync(adbPath, ["pull", "-a", remote, local], { timeout: 30 * 60_000 });
    } catch (err) {
      notes.push(`adb pull ${remote} 失敗：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return staging;
}

/**
 * 把手機「傳送聊天記錄」匯出的 [LINE]*.txt 同步到 ai-archive _inbox，
 * 由既有 LINE txt 匯入器自動匯入成可搜尋對話。只複製新增/變更的檔
 * （hash 記錄在目的地狀態檔），不刪來源。
 */
export async function syncLineTxtToInbox(
  txtDir: string,
  inboxDir: string,
  destDir: string,
  dryRun: boolean,
  notes: string[]
): Promise<number> {
  if (!fs.existsSync(txtDir)) {
    notes.push(`LINE txt 資料夾不存在：${txtDir}`);
    return 0;
  }
  const statePath = path.join(destDir, ".line_txt_sync_state.json");
  let state: Record<string, string> = {};
  try {
    state = JSON.parse(fs.readFileSync(statePath, "utf8")) as Record<string, string>;
  } catch {
    state = {};
  }
  let synced = 0;
  const entries = await fsp.readdir(txtDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".txt")) continue;
    const full = path.join(txtDir, entry.name);
    let digest: string;
    try {
      digest = await sha256Of(full);
    } catch {
      continue;
    }
    if (state[entry.name] === digest) continue;
    if (!dryRun) {
      await fsp.mkdir(inboxDir, { recursive: true });
      await fsp.copyFile(full, path.join(inboxDir, entry.name));
    }
    state[entry.name] = digest;
    synced += 1;
  }
  if (!dryRun && synced > 0) {
    await fsp.mkdir(destDir, { recursive: true });
    await fsp.writeFile(statePath, JSON.stringify(state, null, 1), "utf8");
  }
  if (synced > 0) notes.push(`LINE 對話 txt 同步 ${synced} 檔到 _inbox，將自動匯入`);
  return synced;
}

export async function runLineBackup(options: LineBackupOptions): Promise<LineBackupResult> {
  const dest = path.resolve(options.destDir);
  const dryRun = Boolean(options.dryRun);
  const notes: string[] = [];
  const runner = new LineBackupRunner(dest, {
    dryRun,
    minKb: options.minKb ?? 10,
    includeEncrypted: options.includeEncrypted ?? true,
  });

  const lineDir = resolveLineDesktopDir(options.lineDir);
  if (lineDir) {
    let scannedAny = false;
    for (const sub of ["Data", "Cache"]) {
      const subDir = path.join(lineDir, sub);
      if (fs.existsSync(subDir)) {
        await runner.scanDir(subDir, `desktop-${sub.toLowerCase()}`);
        scannedAny = true;
      }
    }
    if (!scannedAny) {
      await runner.scanDir(lineDir, "desktop-cache");
    }
    if (options.dbSnapshot ?? true) {
      await snapshotLineDb(lineDir, dest, dryRun, notes);
    }
  } else {
    notes.push("找不到電腦版 LINE 資料夾（%LOCALAPPDATA%\\LINE）；電腦版有安裝並登入過嗎？");
  }

  if (options.adb) {
    const staging = await adbPullMedia(dest, options.adbPath || "adb", notes);
    if (staging) {
      await runner.scanDir(staging, "android-adb");
    }
  }

  if (options.txtDir && options.inboxDir) {
    await syncLineTxtToInbox(options.txtDir, options.inboxDir, dest, dryRun, notes);
  }

  await runner.saveState();
  return {
    ok: runner.stats.errors === 0,
    dest_dir: dest,
    line_dir: lineDir,
    dry_run: dryRun,
    stats: runner.stats,
    notes,
  };
}
