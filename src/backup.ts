import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import { isPathInsideGitRepo, sanitizeConfigForBackup } from "./config.ts";
import type { MirrorDbPolicy } from "./config.ts";
import { ARCHIVE_SCHEMA_VERSION } from "./schema_doc.ts";
import { ensureSoftwareSnapshot } from "./software_snapshot.ts";
import { writeStandaloneRestoreTool } from "./standalone_restore.ts";
import { writeOfflineViewer } from "./static_viewer.ts";
import { ArchiveStorage, CONSISTENCY_MARKER_SQL, describeStorageError, utcNowIso } from "./storage.ts";
import type { IntegrityCheckResult } from "./storage.ts";
import { toTaipeiDate, todayTaipei } from "./time.ts";
import type { JobProgressReport } from "./job_progress.ts";
import { preserveExistingReplicaFile, pruneBackupVersions } from "./versioning.ts";

export interface ManifestFileEntry {
  path: string;
  size_bytes: number;
  sha256: string;
}

export interface BackupManifest {
  backup_format: "ai-archive-suite-backup-v3";
  schema_version: number;
  created_at: string;
  integrity: IntegrityCheckResult;
  stats: {
    total_conversations: number;
    deleted_conversations: number;
    total_messages: number;
    deleted_messages: number;
    total_events: number;
    total_assets: number;
  };
  includes_config: boolean;
  config_sanitized: boolean;
  includes_sensitive_encrypted_bundle: boolean;
  files_count: number;
  total_bytes: number;
  files: ManifestFileEntry[];
}

export interface DirectoryBackupResult {
  ok: boolean;
  destination: string;
  manifest_path: string;
  files_count: number;
  copied_files: number;
  skipped_unchanged: number;
  versioned_files?: number;
  archived_orphans?: number;
  mirror_db_policy?: MirrorDbPolicy;
  db_snapshot_skipped?: boolean;
  total_bytes: number;
  integrity: IntegrityCheckResult;
  encrypted_sensitive_count: number;
  ran_at: string;
  error?: string;
}

export interface DecryptDrillResult {
  ok: boolean;
  target_path: string;
  conversation_count: number;
  sample_titles: string[];
  checked_at: string;
  error?: string;
}

export interface ReplicaVerifyResult {
  ok: boolean;
  destination: string;
  manifest_found: boolean;
  verified_files: number;
  missing_files: string[];
  corrupted_files: Array<{ path: string; expected_sha256: string; actual_sha256: string }>;
  checked_at: string;
  error?: string;
}

export interface ReplicaRepairResult {
  ok: boolean;
  destination: string;
  repaired_files: Array<{ path: string; repaired_from: string; sha256: string }>;
  unrepairable_files: Array<{ path: string; expected_sha256: string; reason: string }>;
  post_verify: ReplicaVerifyResult;
  repaired_at: string;
}

export interface StreamZipResult {
  filename: string;
  integrity: IntegrityCheckResult;
  files_count: number;
  total_bytes: number;
  manifest: BackupManifest;
}

interface SourceFileDescriptor {
  relPath: string;
  absPath?: string;
  buffer?: Buffer;
  immutableHint?: boolean;
}

/**
 * Streams a file in 64 KB chunks to compute SHA-256, CRC-32, and byte size without loading into RAM.
 */
export async function hashFileStream(
  filePath: string,
  options?: { maxBytes?: number }
): Promise<{ sha256: string; crc32: number; size_bytes: number }> {
  const sha = crypto.createHash("sha256");
  let crc = 0;
  let sizeBytes = 0;
  const maxBytes = options?.maxBytes;
  if (maxBytes === 0) {
    return { sha256: sha.digest("hex"), crc32: 0, size_bytes: 0 };
  }
  const rs = fs.createReadStream(filePath, {
    highWaterMark: 64 * 1024,
    ...(typeof maxBytes === "number" && maxBytes > 0
      ? { start: 0, end: maxBytes - 1 }
      : {}),
  });
  for await (const chunk of rs) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    sha.update(buf);
    crc = zlib.crc32(buf, crc);
    sizeBytes += buf.length;
  }
  return {
    sha256: sha.digest("hex"),
    crc32: crc >>> 0,
    size_bytes: sizeBytes,
  };
}

function hashBuffer(buf: Buffer): { sha256: string; crc32: number; size_bytes: number } {
  return {
    sha256: crypto.createHash("sha256").update(buf).digest("hex"),
    crc32: zlib.crc32(buf) >>> 0,
    size_bytes: buf.length,
  };
}

/** Thrown when archive data changed during a backup freeze; caller retries. */
export class BackupDataChangedError extends Error {
  constructor(detail: string) {
    super(`備份期間資料有寫入（${detail}），為避免產出時間不一致的備份已中止該次嘗試。`);
    this.name = "BackupDataChangedError";
  }
}

/**
 * Temp dir on the same disk as the archive (sibling of archive_dir), falling
 * back to os.tmpdir(). DB snapshots/rebuild DBs are GB-scale; /tmp is often a
 * small tmpfs and SQLITE_FULL there used to surface as a fake rollback error.
 */
const STALE_TEMP_MS = 24 * 3600_000;

/** Remove our own stale temp dirs (>24h) left by crashes/power loss. */
function cleanupStaleTempDirs(parentDir: string): void {
  try {
    for (const name of fs.readdirSync(parentDir)) {
      if (!name.startsWith(".ai-archive-")) continue;
      const full = path.join(parentDir, name);
      try {
        const st = fs.statSync(full);
        if (st.isDirectory() && Date.now() - st.mtimeMs > STALE_TEMP_MS) {
          fs.rmSync(full, { recursive: true, force: true });
        }
      } catch {
        // ignore individual failures
      }
    }
  } catch {
    // parent unreadable; mkdtemp below will surface the real error/fallback
  }
}

export async function makeTempDirNear(archiveDir: string, prefix: string): Promise<string> {
  const parent = path.dirname(path.resolve(archiveDir));
  cleanupStaleTempDirs(parent);
  try {
    return await fsp.mkdtemp(path.join(parent, prefix));
  } catch (err) {
    console.warn(
      `[ai-archive] 無法在封存同磁碟建立暫存目錄（${parent}），退回系統暫存：${err instanceof Error ? err.message : String(err)}`
    );
    return fsp.mkdtemp(path.join(os.tmpdir(), prefix.replace(/^\./, "")));
  }
}

export function makeTempDirNearSync(archiveDir: string, prefix: string): string {
  const parent = path.dirname(path.resolve(archiveDir));
  cleanupStaleTempDirs(parent);
  try {
    return fs.mkdtempSync(path.join(parent, prefix));
  } catch (err) {
    console.warn(
      `[ai-archive] 無法在封存同磁碟建立暫存目錄（${parent}），退回系統暫存：${err instanceof Error ? err.message : String(err)}`
    );
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix.replace(/^\./, "")));
  }
}

interface FrozenSource extends SourceFileDescriptor {
  sha256: string;
  crc32: number;
  size_bytes: number;
  mtimeMs?: number;
  ino?: number;
}

/**
 * Freeze = record size/mtime/ino and hash exactly the frozen byte range.
 * Appends after the freeze (e.g. _audit_events.jsonl) are excluded by the
 * byte limit; in-place changes are caught by re-stat / stream hash checks.
 */
async function freezeSources(sources: SourceFileDescriptor[]): Promise<FrozenSource[]> {
  const out: FrozenSource[] = [];
  for (const src of sources) {
    if (src.buffer) {
      out.push({ ...src, ...hashBuffer(src.buffer) });
      continue;
    }
    const before = await fsp.stat(src.absPath!);
    const info = await hashFileStream(src.absPath!, { maxBytes: before.size });
    if (info.size_bytes !== before.size) {
      throw new BackupDataChangedError(`${src.relPath} 讀取中被截斷`);
    }
    const after = await fsp.stat(src.absPath!);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino) {
      throw new BackupDataChangedError(`${src.relPath} 在凍結期間被修改`);
    }
    out.push({
      ...src,
      ...info,
      mtimeMs: before.mtimeMs,
      ino: before.ino,
    });
  }
  return out;
}

/** Re-collect and confirm the frozen file set is still exactly what is on disk. */
async function assertFrozenUnchanged(
  archiveDir: string,
  frozen: FrozenSource[],
  excludeResolvedDirs: string[] = []
): Promise<void> {
  const frozenFiles = new Map(
    frozen.filter((f) => f.absPath && f.relPath !== "archive.db").map((f) => [f.relPath, f])
  );
  const current = await collectArchiveFilesAsync(archiveDir, excludeResolvedDirs);
  const currentPaths = new Set(current.map((c) => c.relPath));
  for (const rel of frozenFiles.keys()) {
    if (!currentPaths.has(rel)) {
      throw new BackupDataChangedError(`${rel} 在備份期間消失`);
    }
  }
  for (const cur of current) {
    const f = frozenFiles.get(cur.relPath);
    if (!f) {
      throw new BackupDataChangedError(`新增檔案 ${cur.relPath}`);
    }
    const st = await fsp.stat(cur.absPath!);
    if (st.size !== f.size_bytes || st.mtimeMs !== f.mtimeMs || st.ino !== f.ino) {
      throw new BackupDataChangedError(`${cur.relPath} 在備份期間被修改`);
    }
  }
}

type ConsistencyMarker = ReturnType<ArchiveStorage["getConsistencyMarker"]>;

function markersEqual(a: ConsistencyMarker, b: ConsistencyMarker): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((k) => a[k] === b[k]);
}

/** Marker + manifest stats read from the snapshot DB itself (same instant). */
function readSnapshotMarkerAndStats(snapshotPath: string): {
  marker: ConsistencyMarker;
  stats: BackupManifest["stats"];
  integrity: IntegrityCheckResult;
} {
  const db = new DatabaseSync(snapshotPath, { readOnly: true });
  try {
    const one = (sql: string) => db.prepare(sql).get() as Record<string, unknown>;
    const markerRow = one(CONSISTENCY_MARKER_SQL);
    const marker: ConsistencyMarker = {};
    for (const [k, v] of Object.entries(markerRow || {})) {
      marker[k] = typeof v === "number" ? v : String(v ?? "");
    }
    const conv = one(
      `SELECT SUM(CASE WHEN is_deleted = 0 THEN 1 ELSE 0 END) AS active_cnt,
              SUM(CASE WHEN is_deleted = 1 THEN 1 ELSE 0 END) AS del_cnt
       FROM conversations`
    );
    const msg = one(
      `SELECT SUM(CASE WHEN is_deleted = 0 THEN 1 ELSE 0 END) AS active_cnt,
              SUM(CASE WHEN is_deleted = 1 THEN 1 ELSE 0 END) AS del_cnt
       FROM messages`
    );
    const n = (r: Record<string, unknown>, k: string) => Number(r?.[k] || 0);
    let integrity: IntegrityCheckResult;
    try {
      const rows = db.prepare("PRAGMA integrity_check;").all() as Array<Record<string, unknown>>;
      const messages = rows.map((r) => String(Object.values(r)[0] ?? "")).filter(Boolean);
      integrity = {
        ok: messages.length === 1 && messages[0].toLowerCase() === "ok",
        messages: messages.length > 0 ? messages : ["unknown"],
        checked_at: utcNowIso(),
        db_size_bytes: fs.statSync(snapshotPath).size,
      };
    } catch (err) {
      integrity = {
        ok: false,
        messages: [describeStorageError(err, "快照完整性檢查失敗")],
        checked_at: utcNowIso(),
        db_size_bytes: 0,
      };
    }
    return {
      marker,
      integrity,
      stats: {
        total_conversations: n(conv, "active_cnt"),
        deleted_conversations: n(conv, "del_cnt"),
        total_messages: n(msg, "active_cnt"),
        deleted_messages: n(msg, "del_cnt"),
        total_events: Number(marker.events || 0),
        total_assets: Number(marker.assets || 0),
      },
    };
  } finally {
    db.close();
  }
}

function isPathInsideOrEqual(candidate: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function validateBackupDestination(archiveDir: string, destinationDir: string): string {
  const trimmed = String(destinationDir || "").trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("備份目標路徑無效。");
  }
  const resolvedDest = path.resolve(trimmed);
  if (isPathInsideOrEqual(resolvedDest, archiveDir)) {
    throw new Error("備份目標不可設在 AI_Archive 資料夾內部，以避免遞迴複製。");
  }
  return resolvedDest;
}

export const BACKUP_EXCLUDED_TOP_DIRS = new Set([
  "_pre_change_snapshots",
  "_inbox",
  "_versions",
  "_archived_removed",
]);

export const BACKUP_EXCLUDED_TOP_FILES = new Set([
  "archive.db",
  "archive.db-wal",
  "archive.db-shm",
  "archive.db-journal",
  "!AI_Archive需要處理.txt",
  // A raw config.json sitting in the archive root (e.g. left behind by
  // extracting a backup into AI_Archive/) must never be collected: the
  // sanitized config is injected separately, and collecting the raw
  // copy would leak api_token/heartbeat_url and duplicate the entry.
  "config.json",
  ".env",
  ".env.local",
  ".env.production",
]);

const CONTENT_ADDRESSED_ASSET_RE = /^_assets\/([a-f0-9]{2})\/([a-f0-9]{64})\.[^/]+$/i;

/**
 * M6: Extracts the authoritative SHA-256 embedded in a content-addressed `_assets/<xx>/<sha256>.<ext>` path.
 * Explicitly excludes `_assets/thumbs/...` because thumbnail filenames carry the original image's SHA-256,
 * NOT the thumbnail's own `.webp` bytes.
 */
export function extractAssetFilenameSha256(relPath: string): string | null {
  const norm = String(relPath || "").replace(/\\/g, "/");
  if (norm.startsWith("_assets/thumbs/")) return null;
  const m = CONTENT_ADDRESSED_ASSET_RE.exec(norm);
  if (!m) return null;
  const prefix = m[1].toLowerCase();
  const sha = m[2].toLowerCase();
  if (!sha.startsWith(prefix)) return null;
  return sha;
}

/**
 * Recursively lists ALL archival files inside archiveDir (conversation.md, raw.json, _assets/,
 * _imports_raw/, _user_metadata/, _software/, _tools/, _viewer_index/, _reviews/,
 * README_FOR_FUTURE_ME.md, etc.), excluding live SQLite files (handled via VACUUM INTO)
 * and local-only/replica-only underscore directories.
 */
export async function collectArchiveFilesAsync(
  archiveDir: string,
  excludeResolvedDirs: string[] = []
): Promise<SourceFileDescriptor[]> {
  const results: SourceFileDescriptor[] = [];

  const walk = async (dirPath: string, relPrefix: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.name === "." || entry.name === "..") continue;
      if (!relPrefix && entry.isFile() && BACKUP_EXCLUDED_TOP_FILES.has(entry.name)) continue;
      if (!relPrefix && entry.isDirectory() && BACKUP_EXCLUDED_TOP_DIRS.has(entry.name)) continue;

      const absPath = path.join(dirPath, entry.name);
      if (excludeResolvedDirs.some((ex) => isPathInsideOrEqual(absPath, ex))) {
        continue;
      }

      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(absPath, relPath);
      } else if (entry.isFile()) {
        const immutableHint =
          relPath.startsWith("_assets/") || relPath.startsWith("_imports_raw/");
        results.push({ relPath, absPath, immutableHint });
      }
    }
  };

  await walk(archiveDir, "");
  return results;
}

function buildSanitizedConfigBuffer(configPath?: string): Buffer | null {
  if (!configPath || !fs.existsSync(configPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
    const sanitized = sanitizeConfigForBackup(parsed);
    return Buffer.from(`${JSON.stringify(sanitized, null, 2)}\n`, "utf8");
  } catch {
    return null;
  }
}

export interface EncryptedSensitiveEnvelope {
  format: "ai-archive-sensitive-aes256gcm-v1";
  algorithm: "aes-256-gcm";
  kdf: "scrypt";
  kdf_params: { N: number; r: number; p: number; keylen: number };
  created_at: string;
  conversation_count: number;
  salt_b64: string;
  iv_b64: string;
  auth_tag_b64: string;
  ciphertext_b64: string;
}

/**
 * Encrypts ONLY the sensitive conversation subset using AES-256-GCM + scrypt (A4).
 * Standard envelope with plaintext salt/iv/authTag so it can be decrypted decades later without this app.
 */
export function encryptSensitiveSubset(
  payload: unknown,
  passphrase: string,
  conversationCount: number
): Buffer {
  if (!passphrase || passphrase.length < 8) {
    throw new Error("加密敏感子集需要至少 8 字元的密碼（passphrase）。");
  }
  const N = 16384;
  const r = 8;
  const p = 1;
  const keylen = 32;
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, keylen, { N, r, p });
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload, null, 2), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const envelope: EncryptedSensitiveEnvelope = {
    format: "ai-archive-sensitive-aes256gcm-v1",
    algorithm: "aes-256-gcm",
    kdf: "scrypt",
    kdf_params: { N, r, p, keylen },
    created_at: utcNowIso(),
    conversation_count: conversationCount,
    salt_b64: salt.toString("base64"),
    iv_b64: iv.toString("base64"),
    auth_tag_b64: authTag.toString("base64"),
    ciphertext_b64: encrypted.toString("base64"),
  };
  return Buffer.from(`${JSON.stringify(envelope, null, 2)}\n`, "utf8");
}

export function decryptSensitiveBundle<T = unknown>(
  envelopeRaw: Buffer | string,
  passphrase: string
): T {
  const parsed = JSON.parse(
    Buffer.isBuffer(envelopeRaw) ? envelopeRaw.toString("utf8") : envelopeRaw
  ) as EncryptedSensitiveEnvelope;
  if (parsed.format !== "ai-archive-sensitive-aes256gcm-v1") {
    throw new Error("不支援的加密備份格式。");
  }
  const { N = 16384, r = 8, p = 1, keylen = 32 } = parsed.kdf_params || {};
  const salt = Buffer.from(parsed.salt_b64, "base64");
  const iv = Buffer.from(parsed.iv_b64, "base64");
  const authTag = Buffer.from(parsed.auth_tag_b64, "base64");
  const ciphertext = Buffer.from(parsed.ciphertext_b64, "base64");
  const key = crypto.scryptSync(passphrase, salt, keylen, { N, r, p });
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(decrypted.toString("utf8")) as T;
}

function collectSensitivePayload(storage: ArchiveStorage): { count: number; conversations: unknown[] } {
  const list = storage.listConversations({ sensitive_only: true, include_deleted: true, limit: 200 });
  const convs: unknown[] = [];
  let offset = 0;
  while (true) {
    const page = storage.listConversations({
      sensitive_only: true,
      include_deleted: true,
      limit: 200,
      offset,
    });
    for (const item of page.items) {
      const full = storage.getConversation(item.id);
      if (full) convs.push(full);
    }
    if (offset + page.items.length >= page.total || page.items.length === 0) break;
    offset += page.items.length;
  }
  return { count: Math.max(list.total, convs.length), conversations: convs };
}

/**
 * Writes data to a Writable stream respecting backpressure.
 */
async function writeStreamChunk(stream: Writable, chunk: Buffer): Promise<void> {
  if (!stream.write(chunk)) {
    await once(stream, "drain");
  }
}

function dosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getFullYear());
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  return { dosTime, dosDate };
}

/**
 * ZIP64 support for the backup writer.
 *
 * Classic ZIP stores entry sizes, local-header offsets and the central
 * directory location in 32-bit fields (entry count in 16-bit). Once a backup
 * grows past 4 GiB those fields must saturate at 0xFFFFFFFF (count: 0xFFFF)
 * and the real 64-bit values move into a ZIP64 extra field (header ID 0x0001)
 * plus, when the central directory itself overflows, a ZIP64 end-of-central-
 * directory record and locator. Truncating with `>>> 0` instead corrupts the
 * directory: readers then compute bogus offsets (observed in the 2026-12-19
 * 9.18 GB backup, where offsets wrapped every 4 GiB and Python/unzip failed).
 *
 * ZIP64 structures are only emitted when a value actually overflows, so
 * small backups keep the exact classic layout they had before.
 */
const ZIP64_U32_SATURATED = 0xffffffff;
const ZIP64_U16_SATURATED = 0xffff;

function zip64ExtraField(values: bigint[]): Buffer {
  const extra = Buffer.alloc(4 + values.length * 8);
  extra.writeUInt16LE(0x0001, 0); // ZIP64 extended information extra field
  extra.writeUInt16LE(values.length * 8, 2);
  values.forEach((value, i) => extra.writeBigUInt64LE(value, 4 + i * 8));
  return extra;
}

export interface ZipEntryHeaderInput {
  nameBuf: Buffer;
  crc32: number;
  sizeBytes: number;
  dosTime: number;
  dosDate: number;
}

/** Local file header + filename (+ ZIP64 extra when the entry size overflows). */
export function buildZipLocalHeader(input: ZipEntryHeaderInput): Buffer {
  const { nameBuf, crc32, sizeBytes, dosTime, dosDate } = input;
  const sizeNeedsZip64 = sizeBytes >= ZIP64_U32_SATURATED;
  const extra = sizeNeedsZip64
    ? zip64ExtraField([BigInt(sizeBytes), BigInt(sizeBytes)]) // uncompressed, compressed (STORE)
    : Buffer.alloc(0);

  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0); // Local file header signature
  header.writeUInt16LE(sizeNeedsZip64 ? 45 : 20, 4); // Version needed (4.5 for ZIP64)
  header.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
  header.writeUInt16LE(0, 8); // Compression method 0 (STORE)
  header.writeUInt16LE(dosTime, 10);
  header.writeUInt16LE(dosDate, 12);
  header.writeUInt32LE(crc32 >>> 0, 14);
  header.writeUInt32LE(sizeNeedsZip64 ? ZIP64_U32_SATURATED : sizeBytes, 18);
  header.writeUInt32LE(sizeNeedsZip64 ? ZIP64_U32_SATURATED : sizeBytes, 22);
  header.writeUInt16LE(nameBuf.length, 26);
  header.writeUInt16LE(extra.length, 28);
  return Buffer.concat([header, nameBuf, extra]);
}

/** Central directory record for one entry (+ ZIP64 extra for overflowing fields). */
export function buildZipCentralRecord(
  input: ZipEntryHeaderInput & { localHeaderOffset: number }
): Buffer {
  const { nameBuf, crc32, sizeBytes, dosTime, dosDate, localHeaderOffset } = input;
  const sizeNeedsZip64 = sizeBytes >= ZIP64_U32_SATURATED;
  const offsetNeedsZip64 = localHeaderOffset >= ZIP64_U32_SATURATED;
  // ZIP64 extra values appear in fixed order (uncompressed size, compressed
  // size, local header offset, disk start) and only for saturated fields.
  const extraValues: bigint[] = [];
  if (sizeNeedsZip64) extraValues.push(BigInt(sizeBytes), BigInt(sizeBytes));
  if (offsetNeedsZip64) extraValues.push(BigInt(localHeaderOffset));
  const extra = extraValues.length > 0 ? zip64ExtraField(extraValues) : Buffer.alloc(0);
  const version = extraValues.length > 0 ? 45 : 20;

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); // Central directory header signature
  central.writeUInt16LE(version, 4); // Version made by
  central.writeUInt16LE(version, 6); // Version needed
  central.writeUInt16LE(0x0800, 8); // UTF-8 flag
  central.writeUInt16LE(0, 10); // Method 0 (STORE)
  central.writeUInt16LE(dosTime, 12);
  central.writeUInt16LE(dosDate, 14);
  central.writeUInt32LE(crc32 >>> 0, 16);
  central.writeUInt32LE(sizeNeedsZip64 ? ZIP64_U32_SATURATED : sizeBytes, 20);
  central.writeUInt32LE(sizeNeedsZip64 ? ZIP64_U32_SATURATED : sizeBytes, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt16LE(extra.length, 30);
  central.writeUInt16LE(0, 32); // Comment length
  central.writeUInt16LE(0, 34); // Disk start
  central.writeUInt16LE(0, 36); // Internal attrs
  central.writeUInt32LE(0, 38); // External attrs
  central.writeUInt32LE(offsetNeedsZip64 ? ZIP64_U32_SATURATED : localHeaderOffset, 42);
  return Buffer.concat([central, nameBuf, extra]);
}

/**
 * End records: classic EOCD only, or ZIP64 EOCD + locator + saturated classic
 * EOCD when the entry count, central directory size, or its offset overflow.
 */
export function buildZipEndRecords(input: {
  entryCount: number;
  centralSize: number;
  centralOffset: number;
}): Buffer {
  const { entryCount, centralSize, centralOffset } = input;
  const countNeedsZip64 = entryCount >= ZIP64_U16_SATURATED;
  const sizeNeedsZip64 = centralSize >= ZIP64_U32_SATURATED;
  const offsetNeedsZip64 = centralOffset >= ZIP64_U32_SATURATED;

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of central directory signature
  eocd.writeUInt16LE(0, 4); // Disk number
  eocd.writeUInt16LE(0, 6); // Start disk
  eocd.writeUInt16LE(countNeedsZip64 ? ZIP64_U16_SATURATED : entryCount, 8);
  eocd.writeUInt16LE(countNeedsZip64 ? ZIP64_U16_SATURATED : entryCount, 10);
  eocd.writeUInt32LE(sizeNeedsZip64 ? ZIP64_U32_SATURATED : centralSize, 12);
  eocd.writeUInt32LE(offsetNeedsZip64 ? ZIP64_U32_SATURATED : centralOffset, 16);
  eocd.writeUInt16LE(0, 20); // Comment length

  if (!countNeedsZip64 && !sizeNeedsZip64 && !offsetNeedsZip64) {
    return eocd;
  }

  const zip64Eocd = Buffer.alloc(56);
  zip64Eocd.writeUInt32LE(0x06064b50, 0); // ZIP64 end of central directory signature
  zip64Eocd.writeBigUInt64LE(44n, 4); // Size of this record after this field
  zip64Eocd.writeUInt16LE(45, 12); // Version made by
  zip64Eocd.writeUInt16LE(45, 14); // Version needed
  zip64Eocd.writeUInt32LE(0, 16); // Disk number
  zip64Eocd.writeUInt32LE(0, 20); // Disk with central directory start
  zip64Eocd.writeBigUInt64LE(BigInt(entryCount), 24); // Entries on this disk
  zip64Eocd.writeBigUInt64LE(BigInt(entryCount), 32); // Total entries
  zip64Eocd.writeBigUInt64LE(BigInt(centralSize), 40);
  zip64Eocd.writeBigUInt64LE(BigInt(centralOffset), 48);

  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0); // ZIP64 end of central directory locator
  locator.writeUInt32LE(0, 4); // Disk with ZIP64 EOCD
  locator.writeBigUInt64LE(BigInt(centralOffset + centralSize), 8); // Offset of ZIP64 EOCD
  locator.writeUInt32LE(1, 16); // Total disks

  return Buffer.concat([zip64Eocd, locator, eocd]);
}

/**
 * F1 + F2: Streams a complete backup ZIP directly to any Writable stream (HTTP response or file)
 * using PKZIP Store mode (method 0) + async fs.createReadStream chunks so peak memory stays flat
 * even for multi-GB archives and the event loop remains responsive for /api/health.
 */
export async function streamArchiveBackupZip(
  storage: ArchiveStorage,
  outputStream: Writable,
  options?: {
    configPath?: string;
    encryptSensitive?: boolean;
    passphrase?: string;
    /** Freeze attempts before giving up (default 3). */
    maxFreezeAttempts?: number;
    /** Test/extension hook: runs after files are frozen, before DB snapshot. */
    onBeforeDbSnapshot?: (attempt: number) => void | Promise<void>;
    onProgress?: JobProgressReport;
  }
): Promise<StreamZipResult> {
  const tmpDir = await makeTempDirNear(storage.archive_dir, ".ai-archive-backup-");
  const stamp = utcNowIso().replace(/[-:]/g, "").replace("T", "-").replace("Z", "");
  const filename = `ai-archive-backup-${stamp}.zip`;
  const maxAttempts = Math.max(1, options?.maxFreezeAttempts ?? 3);

  try {
    // Refresh derived files BEFORE freezing so their writes are part of the
    // frozen instant, not a change during it.
    try {
      writeOfflineViewer(storage);
    } catch {
      // Best-effort offline viewer refresh before archiving
    }
    try {
      writeStandaloneRestoreTool(storage.archive_dir);
    } catch {
      // Best-effort standalone restore tool refresh before archiving
    }
    try {
      ensureSoftwareSnapshot(storage.archive_dir);
    } catch {
      // Best-effort software snapshot refresh before archiving
    }

    // Consistency strategy (no write lock, writes keep flowing):
    // 1. Record a DB write marker, then freeze+hash every archive file
    //    (byte-limited, so later jsonl appends are excluded).
    // 2. VACUUM the DB snapshot LAST.
    // 3. Verify snapshot marker == start marker and the file set is
    //    unchanged; any write during the freeze retries the whole freeze.
    // 4. Stream exactly the frozen bytes, verifying SHA-256 per entry;
    //    a mid-stream change aborts instead of emitting an inconsistent zip.
    let frozen: FrozenSource[] | null = null;
    let snapshotPath = "";
    let snapshotStats: BackupManifest["stats"] | null = null;
    let integrity: IntegrityCheckResult | null = null;
    let includesSensitiveBundle = false;
    let lastChanged: BackupDataChangedError | null = null;

    for (let attempt = 1; attempt <= maxAttempts && !frozen; attempt += 1) {
      try {
        options?.onProgress?.({ phase: "收集檔案清單", done: 0, total: 0 });
        const markerStart = storage.getConsistencyMarker();
        const fileSources = await collectArchiveFilesAsync(storage.archive_dir);
        const sanitizedCfg = buildSanitizedConfigBuffer(options?.configPath);
        if (sanitizedCfg) {
          fileSources.push({ relPath: "config.json", buffer: sanitizedCfg });
        }
        includesSensitiveBundle = false;
        const frozenFiles = await freezeSources(fileSources);
        if (options?.onBeforeDbSnapshot) {
          await options.onBeforeDbSnapshot(attempt);
        }
        snapshotPath = path.join(tmpDir, `archive-attempt${attempt}.db`);
        try {
          storage.createVacuumSnapshot(snapshotPath);
        } catch (err) {
          throw new Error(describeStorageError(err, "建立 archive.db 快照失敗"), { cause: err });
        }
        const snap = readSnapshotMarkerAndStats(snapshotPath);
        if (!markersEqual(markerStart, snap.marker)) {
          throw new BackupDataChangedError("資料庫在凍結期間有新寫入");
        }
        await assertFrozenUnchanged(storage.archive_dir, frozenFiles);
        const dbInfo = await hashFileStream(snapshotPath);
        frozen = [
          { relPath: "archive.db", absPath: snapshotPath, ...dbInfo },
          ...frozenFiles,
        ];
        // Sensitive subset is read from the snapshot DB itself, same instant.
        if (options?.encryptSensitive && options?.passphrase) {
          const snapStorage = new ArchiveStorage({
            archive_dir: storage.archive_dir,
            db_path: snapshotPath,
            read_only: true,
          });
          try {
            const sensitivePayload = collectSensitivePayload(snapStorage);
            const encBuf = encryptSensitiveSubset(
              sensitivePayload,
              options.passphrase,
              sensitivePayload.count
            );
            frozen.push({
              relPath: "sensitive_encrypted.enc.json",
              buffer: encBuf,
              ...hashBuffer(encBuf),
            });
            includesSensitiveBundle = true;
          } finally {
            snapStorage.close();
          }
        }
        snapshotStats = snap.stats;
        integrity = snap.integrity;
      } catch (err) {
        if (err instanceof BackupDataChangedError) {
          lastChanged = err;
          // Drop this attempt's snapshot immediately; keeping every retry's
          // multi-GB DB around can itself exhaust the disk.
          if (snapshotPath) {
            await fsp.rm(snapshotPath, { force: true }).catch(() => {});
            snapshotPath = "";
          }
          frozen = null;
          continue;
        }
        throw err;
      }
    }
    if (!frozen || !snapshotStats || !integrity) {
      throw new Error(
        `備份期間資料持續寫入，${maxAttempts} 次凍結嘗試都無法取得一致快照，已中止備份（未產出不一致的 zip）。請稍後再試。最後原因：${lastChanged?.message || "unknown"}`
      );
    }

    const totalBytes = frozen.reduce((sum, e) => sum + e.size_bytes, 0);
    const manifest: BackupManifest = {
      backup_format: "ai-archive-suite-backup-v3",
      schema_version: ARCHIVE_SCHEMA_VERSION,
      created_at: utcNowIso(),
      integrity,
      stats: snapshotStats,
      includes_config: frozen.some((e) => e.relPath === "config.json"),
      config_sanitized: frozen.some((e) => e.relPath === "config.json"),
      includes_sensitive_encrypted_bundle: includesSensitiveBundle,
      files_count: frozen.length,
      total_bytes: totalBytes,
      files: frozen.map((e) => ({
        path: e.relPath,
        size_bytes: e.size_bytes,
        sha256: e.sha256,
      })),
    };

    const manifestBuf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    const manifestHash = hashBuffer(manifestBuf);
    const allZipEntries: FrozenSource[] = [
      ...frozen,
      {
        relPath: "backup_manifest.json",
        buffer: manifestBuf,
        ...manifestHash,
      },
    ];

    // Stream ZIP: exactly the frozen byte range per entry, hash-verified.
    const { dosTime, dosDate } = dosDateTime(new Date());
    const centralRecords: Buffer[] = [];
    let offset = 0;

    let zippedEntries = 0;
    for (const entry of allZipEntries) {
      if (zippedEntries % 25 === 0) {
        options?.onProgress?.({ phase: "打包 ZIP", done: zippedEntries, total: allZipEntries.length });
      }
      zippedEntries += 1;
      const nameBuf = Buffer.from(entry.relPath, "utf8");
      const localHeaderOffset = offset;
      const localHeader = buildZipLocalHeader({
        nameBuf,
        crc32: entry.crc32,
        sizeBytes: entry.size_bytes,
        dosTime,
        dosDate,
      });
      await writeStreamChunk(outputStream, localHeader);
      offset += localHeader.length;

      if (entry.buffer) {
        if (entry.buffer.length > 0) {
          await writeStreamChunk(outputStream, entry.buffer);
          offset += entry.buffer.length;
        }
      } else if (entry.absPath) {
        const sha = crypto.createHash("sha256");
        let written = 0;
        if (entry.size_bytes > 0) {
          const rs = fs.createReadStream(entry.absPath, {
            highWaterMark: 64 * 1024,
            start: 0,
            end: entry.size_bytes - 1,
          });
          for await (const chunk of rs) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            sha.update(buf);
            written += buf.length;
            await writeStreamChunk(outputStream, buf);
            offset += buf.length;
          }
        }
        if (written !== entry.size_bytes || sha.digest("hex") !== entry.sha256) {
          throw new BackupDataChangedError(
            `${entry.relPath} 在寫出期間被修改，zip 已中止（不完整，請重新備份）`
          );
        }
      }

      centralRecords.push(
        buildZipCentralRecord({
          nameBuf,
          crc32: entry.crc32,
          sizeBytes: entry.size_bytes,
          dosTime,
          dosDate,
          localHeaderOffset,
        })
      );
    }

    const centralOffset = offset;
    let centralSize = 0;
    for (const rec of centralRecords) {
      await writeStreamChunk(outputStream, rec);
      centralSize += rec.length;
    }

    await writeStreamChunk(
      outputStream,
      buildZipEndRecords({
        entryCount: allZipEntries.length,
        centralSize,
        centralOffset,
      })
    );

    return {
      filename,
      integrity,
      files_count: allZipEntries.length,
      total_bytes: totalBytes + manifestBuf.length,
      manifest,
    };
  } finally {
    try {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
}

/**
 * F1 + F2 + A4: Async streaming directory mirror backup directly to disk (external drive / cloud sync folder).
 * Never buffers entire files or archives in memory; skips immutable content-addressed assets already mirrored
 * at exact size; generates a complete SHA-256 backup_manifest.json for quarterly bit-rot verification.
 */
export async function runDirectoryMirrorBackup(
  storage: ArchiveStorage,
  destinationDir: string,
  options?: {
    configPath?: string;
    encryptSensitive?: boolean;
    passphrase?: string;
    mirrorDbPolicy?: MirrorDbPolicy;
    mirrorPruneOrphans?: boolean;
    nowMs?: number;
    versionDailyDays?: number;
    versionQuarterlyKeep?: boolean;
    versionDbMaxKeep?: number;
    includeSoftwareSnapshot?: boolean;
    /** Test/extension hook: runs after copying, before the consistency gate. */
    onBeforeConsistencyGate?: () => void | Promise<void>;
    onProgress?: JobProgressReport;
  }
): Promise<DirectoryBackupResult> {
  const effectiveNowMs =
    typeof options?.nowMs === "number" && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const ranAt = new Date(effectiveNowMs).toISOString().replace(/\.\d{3}Z$/, "Z");
  const backupTaipeiDate = toTaipeiDate(ranAt) || todayTaipei();
  const integrity = storage.checkIntegrity();
  const dbPolicy: MirrorDbPolicy = options?.mirrorDbPolicy || "always";
  const pruneOrphans = Boolean(options?.mirrorPruneOrphans);
  let resolvedDest: string;
  try {
    resolvedDest = validateBackupDestination(storage.archive_dir, destinationDir);
  } catch (err) {
    return {
      ok: false,
      destination: destinationDir,
      manifest_path: "",
      files_count: 0,
      copied_files: 0,
      skipped_unchanged: 0,
      versioned_files: 0,
      archived_orphans: 0,
      mirror_db_policy: dbPolicy,
      db_snapshot_skipped: false,
      total_bytes: 0,
      integrity,
      encrypted_sensitive_count: 0,
      ran_at: ranAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const tmpDir = await makeTempDirNear(storage.archive_dir, ".ai-archive-mirror-");
  const snapshotPath = path.join(tmpDir, "archive.db");

  try {
    await fsp.mkdir(resolvedDest, { recursive: true });

    const manifestPath = path.join(resolvedDest, "backup_manifest.json");
    const prevManifestMap = new Map<string, ManifestFileEntry>();
    try {
      const prevRaw = await fsp.readFile(manifestPath, "utf8");
      const prevParsed = JSON.parse(prevRaw) as Partial<BackupManifest>;
      if (Array.isArray(prevParsed.files)) {
        for (const f of prevParsed.files) {
          if (f && typeof f.path === "string" && typeof f.sha256 === "string") {
            prevManifestMap.set(f.path, f);
          }
        }
      }
    } catch {
      // No existing manifest or unreadable; fall back to verified source-vs-destination hashing
    }

    const rawImportsShaMap = storage.getRawImportsSha256Map();
    const sources: SourceFileDescriptor[] = [];
    let dbSnapshotSkipped = false;
    let preservedDbEntry: ManifestFileEntry | null = null;
    // DB snapshot is taken AFTER files are copied (see below) so DB, jsonl
    // and conversation files share one instant; marker detects mid-copy writes.
    let needDbSnapshot = false;
    let snapshotStats: BackupManifest["stats"] | null = null;

    if (dbPolicy === "skip") {
      dbSnapshotSkipped = true;
    } else if (dbPolicy === "weekly") {
      const existingDestDb = path.join(resolvedDest, "archive.db");
      let reusedWeekly = false;
      try {
        const st = await fsp.stat(existingDestDb);
        const ageMs = effectiveNowMs - st.mtimeMs;
        if (st.isFile() && st.size > 0 && ageMs >= 0 && ageMs < 7 * 86400_000) {
          const prevDb = prevManifestMap.get("archive.db");
          if (prevDb && prevDb.size_bytes === st.size) {
            preservedDbEntry = { path: "archive.db", size_bytes: st.size, sha256: prevDb.sha256 };
          } else {
            const hashed = await hashFileStream(existingDestDb);
            preservedDbEntry = { path: "archive.db", size_bytes: hashed.size_bytes, sha256: hashed.sha256 };
          }
          reusedWeekly = true;
          dbSnapshotSkipped = true;
        }
      } catch {
        reusedWeekly = false;
      }
      if (!reusedWeekly) {
        needDbSnapshot = true;
      }
    } else {
      needDbSnapshot = true;
    }

    // Refresh offline viewer + sharded full-text index (U1), standalone restore tool (M5c), and software snapshot (M5b)
    try {
      writeOfflineViewer(storage);
    } catch {
      // Best-effort offline viewer refresh before mirroring
    }
    try {
      writeStandaloneRestoreTool(storage.archive_dir);
    } catch {
      // Best-effort standalone restore script refresh
    }
    if (options?.includeSoftwareSnapshot !== false) {
      try {
        ensureSoftwareSnapshot(storage.archive_dir, { nowMs: effectiveNowMs });
      } catch {
        // Best-effort software snapshot bundle
      }
    }

    const markerStart = storage.getConsistencyMarker();
    const statsAtStart = storage.getStats();
    sources.push(...(await collectArchiveFilesAsync(storage.archive_dir, [resolvedDest])));
    const sourceStatMap = new Map<string, { size: number; mtimeMs: number; ino: number }>();
    for (const src of sources) {
      if (!src.absPath) continue;
      const st = await fsp.stat(src.absPath);
      sourceStatMap.set(src.relPath, { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino });
    }

    const sanitizedCfg = buildSanitizedConfigBuffer(options?.configPath);
    if (sanitizedCfg) {
      sources.push({ relPath: "config.json", buffer: sanitizedCfg, immutableHint: false });
    }

    let encryptedSensitiveCount = 0;
    if (options?.encryptSensitive && options?.passphrase) {
      const sensitivePayload = collectSensitivePayload(storage);
      const encBuf = encryptSensitiveSubset(
        sensitivePayload,
        options.passphrase,
        sensitivePayload.count
      );
      sources.push({ relPath: "sensitive_encrypted.enc.json", buffer: encBuf, immutableHint: false });
      encryptedSensitiveCount = sensitivePayload.count;
    }

    const manifestFiles: ManifestFileEntry[] = [];
    let copiedFiles = 0;
    let skippedUnchanged = 0;
    let versionedFiles = 0;
    let totalBytes = 0;

    let processedSources = 0;
    for (const src of sources) {
      if (processedSources % 25 === 0) {
        options?.onProgress?.({ phase: "複製檔案", done: processedSources, total: sources.length });
      }
      processedSources += 1;
      const destPath = path.join(resolvedDest, ...src.relPath.split("/"));
      await fsp.mkdir(path.dirname(destPath), { recursive: true });

      const prevEntry = prevManifestMap.get(src.relPath);
      let dstStat: fs.Stats | null = null;
      try {
        const st = await fsp.stat(destPath);
        if (st.isFile()) dstStat = st;
      } catch {
        dstStat = null;
      }

      if (src.buffer) {
        const info = hashBuffer(src.buffer);
        let unchanged = false;
        if (dstStat && dstStat.size === info.size_bytes) {
          if (prevEntry && prevEntry.size_bytes === info.size_bytes && prevEntry.sha256 === info.sha256) {
            unchanged = true;
          } else {
            const dstInfo = await hashFileStream(destPath);
            if (dstInfo.sha256 === info.sha256) unchanged = true;
          }
        }

        if (unchanged) {
          skippedUnchanged += 1;
        } else {
          // M2: Preserve overwritten replica file into _versions/<taipeiDate>/<relPath>
          if (dstStat) {
            const saved = await preserveExistingReplicaFile(resolvedDest, src.relPath, destPath, backupTaipeiDate);
            if (saved) versionedFiles += 1;
          }
          const tmpTarget = `${destPath}.tmp_${process.pid}`;
          await fsp.writeFile(tmpTarget, src.buffer);
          await fsp.rename(tmpTarget, destPath);
          copiedFiles += 1;
        }
        totalBytes += info.size_bytes;
        manifestFiles.push({ path: src.relPath, size_bytes: info.size_bytes, sha256: info.sha256 });
        continue;
      }

      const srcStat = await fsp.stat(src.absPath!);
      let needsCopy = true;
      let reusedInfo: { sha256: string; size_bytes: number } | null = null;
      const authoritativeSha =
        extractAssetFilenameSha256(src.relPath) || rawImportsShaMap.get(src.relPath) || null;

      if (dstStat && dstStat.size === srcStat.size) {
        if (src.immutableHint) {
          // M6: When previous manifest exists AND agrees with any authoritative hash, fast-skip.
          // When NO previous manifest exists (or manifest hash disagrees with authoritative hash),
          // NEVER trust destPath blindly — verify BOTH source and destination hashes!
          if (
            prevEntry &&
            prevEntry.size_bytes === srcStat.size &&
            (!authoritativeSha || prevEntry.sha256 === authoritativeSha)
          ) {
            needsCopy = false;
            reusedInfo = { sha256: prevEntry.sha256, size_bytes: srcStat.size };
          } else {
            const srcInfo = await hashFileStream(src.absPath!);
            const dstInfo = await hashFileStream(destPath);
            if (
              dstInfo.sha256 === srcInfo.sha256 &&
              (!authoritativeSha || dstInfo.sha256 === authoritativeSha)
            ) {
              needsCopy = false;
              reusedInfo = srcInfo;
            } else {
              // Corrupted destination (or mismatch against source/authoritative hash): overwrite from source
              needsCopy = true;
            }
          }
        } else {
          // Mutable file (conversation.md, raw.json, _audit_events.jsonl, archive.db, README):
          // compare source SHA-256 against previous manifest (or existing dest file if no manifest).
          const srcInfo = await hashFileStream(src.absPath!);
          if (prevEntry && prevEntry.size_bytes === srcInfo.size_bytes && prevEntry.sha256 === srcInfo.sha256) {
            needsCopy = false;
            reusedInfo = srcInfo;
          } else if (!prevEntry) {
            const dstInfo = await hashFileStream(destPath);
            if (dstInfo.sha256 === srcInfo.sha256) {
              needsCopy = false;
              reusedInfo = srcInfo;
            }
          }
        }
      }

      if (needsCopy) {
        // M2: Before overwriting an existing destination file, preserve it in _versions/<taipeiDate>/<relPath>
        if (dstStat) {
          const saved = await preserveExistingReplicaFile(resolvedDest, src.relPath, destPath, backupTaipeiDate);
          if (saved) versionedFiles += 1;
        }
        // Atomic-ish stream copy while computing SHA-256 in a single streaming pass!
        const sha = crypto.createHash("sha256");
        const tmpTarget = `${destPath}.tmp_${process.pid}`;
        let writtenBytes = 0;
        const rs = fs.createReadStream(src.absPath!, { highWaterMark: 64 * 1024 });
        const ws = fs.createWriteStream(tmpTarget);
        rs.on("data", (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          sha.update(buf);
          writtenBytes += buf.length;
        });
        await pipeline(rs, ws);
        const expectedBytes = sourceStatMap.get(src.relPath)?.size ?? srcStat.size;
        if (writtenBytes !== expectedBytes) {
          await fsp.rm(tmpTarget, { force: true }).catch(() => {});
          throw new BackupDataChangedError(
            `${src.relPath} 複製期間大小改變（預期 ${expectedBytes}，實際 ${writtenBytes}）`
          );
        }
        // If destination was read-only (e.g., _imports_raw 0o444), ensure replace succeeds
        try {
          await fsp.chmod(destPath, 0o644);
        } catch {
          // ignore if not existing
        }
        await fsp.rename(tmpTarget, destPath);
        if (src.relPath.startsWith("_imports_raw/")) {
          try {
            await fsp.chmod(destPath, 0o444);
          } catch {
            // ignore on platforms without POSIX mode
          }
        }
        copiedFiles += 1;
        totalBytes += writtenBytes;
        manifestFiles.push({
          path: src.relPath,
          size_bytes: writtenBytes,
          sha256: sha.digest("hex"),
        });
      } else {
        const info = reusedInfo || (await hashFileStream(destPath));
        skippedUnchanged += 1;
        totalBytes += info.size_bytes;
        manifestFiles.push({
          path: src.relPath,
          size_bytes: info.size_bytes,
          sha256: info.sha256,
        });
      }
    }

    options?.onProgress?.({ phase: "一致性檢查", done: sources.length, total: sources.length });
    if (preservedDbEntry) {
      manifestFiles.unshift(preservedDbEntry);
      skippedUnchanged += 1;
      totalBytes += preservedDbEntry.size_bytes;
    }

    if (options?.onBeforeConsistencyGate) {
      await options.onBeforeConsistencyGate();
    }
    // Consistency gate: source must not have changed while copying, and the
    // DB snapshot (taken now, last) must match the marker from copy start.
    // On mismatch we fail explicitly WITHOUT updating the manifest; already
    // copied files are re-verified/repaired by the next run.
    {
      const current = await collectArchiveFilesAsync(storage.archive_dir, [resolvedDest]);
      const currentPaths = new Set(current.map((c) => c.relPath));
      for (const rel of sourceStatMap.keys()) {
        if (!currentPaths.has(rel)) throw new BackupDataChangedError(`${rel} 在備份期間消失`);
      }
      for (const cur of current) {
        const before = sourceStatMap.get(cur.relPath);
        if (!before) throw new BackupDataChangedError(`新增檔案 ${cur.relPath}`);
        const st = await fsp.stat(cur.absPath!);
        if (st.size !== before.size || st.mtimeMs !== before.mtimeMs || st.ino !== before.ino) {
          throw new BackupDataChangedError(`${cur.relPath} 在備份期間被修改`);
        }
      }
    }
    if (!needDbSnapshot && !markersEqual(markerStart, storage.getConsistencyMarker())) {
      throw new BackupDataChangedError("資料庫在鏡像複製期間有新寫入，請重跑備份");
    }
    if (needDbSnapshot) {
      try {
        storage.createVacuumSnapshot(snapshotPath);
      } catch (err) {
        throw new Error(describeStorageError(err, "建立 archive.db 快照失敗"), { cause: err });
      }
      const snap = readSnapshotMarkerAndStats(snapshotPath);
      if (!markersEqual(markerStart, snap.marker)) {
        throw new BackupDataChangedError("資料庫在鏡像複製期間有新寫入，請重跑備份");
      }
      snapshotStats = snap.stats;
      const destDbPath = path.join(resolvedDest, "archive.db");
      let destDbStat: fs.Stats | null = null;
      try {
        const st = await fsp.stat(destDbPath);
        if (st.isFile()) destDbStat = st;
      } catch {
        destDbStat = null;
      }
      const dbInfo = await hashFileStream(snapshotPath);
      const prevDbEntry = prevManifestMap.get("archive.db");
      const dbUnchanged =
        destDbStat !== null &&
        destDbStat.size === dbInfo.size_bytes &&
        prevDbEntry !== undefined &&
        prevDbEntry.sha256 === dbInfo.sha256;
      if (dbUnchanged) {
        skippedUnchanged += 1;
      } else {
        if (destDbStat) {
          const saved = await preserveExistingReplicaFile(
            resolvedDest,
            "archive.db",
            destDbPath,
            backupTaipeiDate
          );
          if (saved) versionedFiles += 1;
        }
        const tmpDbTarget = `${destDbPath}.tmp_${process.pid}`;
        try {
          await fsp.copyFile(snapshotPath, tmpDbTarget);
          await fsp.rename(tmpDbTarget, destDbPath);
        } catch (err) {
          await fsp.rm(tmpDbTarget, { force: true }).catch(() => {});
          throw new Error(describeStorageError(err, "寫入鏡像 archive.db 失敗"), { cause: err });
        }
        copiedFiles += 1;
      }
      totalBytes += dbInfo.size_bytes;
      manifestFiles.unshift({
        path: "archive.db",
        size_bytes: dbInfo.size_bytes,
        sha256: dbInfo.sha256,
      });
    }

    // M2: Enforce _versions/ retention policy
    await pruneBackupVersions(resolvedDest, {
      nowMs: effectiveNowMs,
      dailyDays: options?.versionDailyDays ?? 30,
      quarterlyKeep: options?.versionQuarterlyKeep ?? true,
      dbMaxKeep: options?.versionDbMaxKeep ?? 3,
    });

    let archivedOrphans = 0;
    if (pruneOrphans) {
      const expectedPaths = new Set<string>([
        ...manifestFiles.map((f) => f.path),
        "backup_manifest.json",
      ]);
      const archiveRemovedRoot = path.join(resolvedDest, "_archived_removed", backupTaipeiDate);

      const walkDest = async (curDir: string) => {
        let entries: fs.Dirent[];
        try {
          entries = await fsp.readdir(curDir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          const full = path.join(curDir, entry.name);
          const rel = path.relative(resolvedDest, full).replace(/\\/g, "/");
          // M2: Protect both _archived_removed and _versions from orphan pruning
          if (
            rel === "_archived_removed" ||
            rel.startsWith("_archived_removed/") ||
            rel === "_versions" ||
            rel.startsWith("_versions/")
          ) {
            continue;
          }
          if (entry.isDirectory()) {
            await walkDest(full);
            continue;
          }
          if (!entry.isFile()) continue;
          if (expectedPaths.has(rel)) continue;
          // Safely relocate orphan file into _archived_removed/<YYYY-MM-DD>/ — never hard-delete
          const target = path.join(archiveRemovedRoot, ...rel.split("/"));
          await fsp.mkdir(path.dirname(target), { recursive: true });
          try {
            await fsp.chmod(full, 0o644);
          } catch {
            // ignore
          }
          try {
            await fsp.rename(full, target);
          } catch {
            await fsp.copyFile(full, target);
            await fsp.unlink(full);
          }
          archivedOrphans += 1;
        }
      };

      await walkDest(resolvedDest);
    }

    const liveStats = snapshotStats ? null : statsAtStart;
    const manifest: BackupManifest = {
      backup_format: "ai-archive-suite-backup-v3",
      schema_version: ARCHIVE_SCHEMA_VERSION,
      created_at: ranAt,
      integrity,
      stats: snapshotStats || {
        total_conversations: liveStats!.total_conversations,
        deleted_conversations: liveStats!.deleted_conversations,
        total_messages: liveStats!.total_messages,
        deleted_messages: liveStats!.deleted_messages,
        total_events: liveStats!.total_events,
        total_assets: liveStats!.total_assets,
      },
      includes_config: Boolean(sanitizedCfg),
      config_sanitized: Boolean(sanitizedCfg),
      includes_sensitive_encrypted_bundle:
        encryptedSensitiveCount > 0 || Boolean(options?.encryptSensitive && options?.passphrase),
      files_count: manifestFiles.length,
      total_bytes: totalBytes,
      files: manifestFiles,
    };

    await fsp.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

    return {
      ok: true,
      destination: resolvedDest,
      manifest_path: manifestPath,
      files_count: manifestFiles.length,
      copied_files: copiedFiles,
      skipped_unchanged: skippedUnchanged,
      versioned_files: versionedFiles,
      archived_orphans: archivedOrphans,
      mirror_db_policy: dbPolicy,
      db_snapshot_skipped: dbSnapshotSkipped,
      total_bytes: totalBytes,
      integrity,
      encrypted_sensitive_count: encryptedSensitiveCount,
      ran_at: ranAt,
    };
  } catch (err) {
    return {
      ok: false,
      destination: resolvedDest,
      manifest_path: "",
      files_count: 0,
      copied_files: 0,
      skipped_unchanged: 0,
      versioned_files: 0,
      archived_orphans: 0,
      mirror_db_policy: dbPolicy,
      db_snapshot_skipped: false,
      total_bytes: 0,
      integrity,
      encrypted_sensitive_count: 0,
      ran_at: ranAt,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

/**
 * A4 + M6: Verifies every file listed in a backup destination's backup_manifest.json via streaming SHA-256.
 * Also cross-checks content-addressed `_assets/` filenames (excluding `_assets/thumbs/`) and optional
 * `expectedHashes` (e.g. `raw_imports.sha256`) so manifest tampering/corruption cannot mask bit-rot.
 */
export async function verifyBackupReplica(
  destinationDir: string,
  options?: { expectedHashes?: Map<string, string>; onProgress?: JobProgressReport }
): Promise<ReplicaVerifyResult> {
  const checkedAt = utcNowIso();
  const resolvedDest = path.resolve(String(destinationDir || "").trim());
  const manifestPath = path.join(resolvedDest, "backup_manifest.json");

  if (!fs.existsSync(manifestPath)) {
    return {
      ok: false,
      destination: resolvedDest,
      manifest_found: false,
      verified_files: 0,
      missing_files: [],
      corrupted_files: [],
      checked_at: checkedAt,
      error: "找不到 backup_manifest.json（尚未執行過備份或備份資料夾不可存取）。",
    };
  }

  try {
    const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8")) as BackupManifest;
    const files = Array.isArray(manifest.files) ? manifest.files : [];
    const missingFiles: string[] = [];
    const corruptedFiles: Array<{ path: string; expected_sha256: string; actual_sha256: string }> = [];
    let verifiedFiles = 0;

    let processedFiles = 0;
    for (const entry of files) {
      if (processedFiles % 25 === 0) {
        options?.onProgress?.({ phase: "校驗 SHA-256", done: processedFiles, total: files.length });
      }
      processedFiles += 1;
      const rel = String(entry.path || "").replace(/\\/g, "/");
      if (!rel || rel.includes("..")) continue;
      const target = path.resolve(resolvedDest, ...rel.split("/"));
      if (!target.startsWith(resolvedDest + path.sep) && target !== resolvedDest) continue;

      if (!fs.existsSync(target)) {
        missingFiles.push(rel);
        continue;
      }

      const authoritativeSha =
        extractAssetFilenameSha256(rel) || options?.expectedHashes?.get(rel) || null;
      const expectedSha = authoritativeSha || entry.sha256;
      const actual = await hashFileStream(target);
      if (actual.sha256 !== entry.sha256 || (authoritativeSha && actual.sha256 !== authoritativeSha)) {
        corruptedFiles.push({
          path: rel,
          expected_sha256: expectedSha,
          actual_sha256: actual.sha256,
        });
      } else {
        verifiedFiles += 1;
      }
    }

    options?.onProgress?.({ phase: "校驗 SHA-256", done: files.length, total: files.length });
    const ok = missingFiles.length === 0 && corruptedFiles.length === 0;
    return {
      ok,
      destination: resolvedDest,
      manifest_found: true,
      verified_files: verifiedFiles,
      missing_files: missingFiles,
      corrupted_files: corruptedFiles,
      checked_at: checkedAt,
      ...(ok
        ? {}
        : {
            error: `發現 ${missingFiles.length} 個遺失檔案、${corruptedFiles.length} 個雜湊不符檔案`,
          }),
    };
  } catch (err) {
    return {
      ok: false,
      destination: resolvedDest,
      manifest_found: true,
      verified_files: 0,
      missing_files: [],
      corrupted_files: [],
      checked_at: checkedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function copyFileAtomicToReplica(
  srcPath: string,
  destPath: string,
  relPath: string
): Promise<void> {
  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  const tmpTarget = `${destPath}.repair_tmp_${process.pid}_${Date.now()}`;
  const rs = fs.createReadStream(srcPath, { highWaterMark: 64 * 1024 });
  const ws = fs.createWriteStream(tmpTarget);
  await pipeline(rs, ws);
  try {
    await fsp.chmod(destPath, 0o644);
  } catch {
    // ignore if missing
  }
  await fsp.rename(tmpTarget, destPath);
  if (relPath.startsWith("_imports_raw/")) {
    try {
      await fsp.chmod(destPath, 0o444);
    } catch {
      // ignore on platforms without POSIX mode
    }
  }
}

/**
 * M6: Automatically repairs missing or corrupted files in a backup replica.
 * For each damaged/missing file:
 *   1. Try active `storage.archive_dir` (file SHA-256 MUST equal expected SHA-256)
 *   2. Try each sibling destination in `otherDestinations` (file SHA-256 MUST equal expected SHA-256)
 *   3. Otherwise record in `unrepairable_files`
 * Re-verifies the replica after repair and records a `replica_repair` entry in `maintenance_runs`.
 */
export async function repairReplica(
  storage: ArchiveStorage,
  destinationDir: string,
  options?: {
    otherDestinations?: string[];
    verifyResult?: ReplicaVerifyResult;
    expectedHashes?: Map<string, string>;
    configPath?: string;
    recordRun?: boolean;
    onProgress?: JobProgressReport;
  }
): Promise<ReplicaRepairResult> {
  const repairedAt = utcNowIso();
  const resolvedDest = path.resolve(String(destinationDir || "").trim());
  const expectedHashes = new Map<string, string>(storage.getRawImportsSha256Map());
  if (options?.expectedHashes) {
    for (const [k, v] of options.expectedHashes.entries()) {
      expectedHashes.set(k, v);
    }
  }

  const initialVerify =
    options?.verifyResult || (await verifyBackupReplica(resolvedDest, { expectedHashes }));

  if (!initialVerify.manifest_found) {
    return {
      ok: false,
      destination: resolvedDest,
      repaired_files: [],
      unrepairable_files: [
        {
          path: "backup_manifest.json",
          expected_sha256: "",
          reason: "找不到 backup_manifest.json，無法定位預期雜湊",
        },
      ],
      post_verify: initialVerify,
      repaired_at: repairedAt,
    };
  }

  const manifestPath = path.join(resolvedDest, "backup_manifest.json");
  const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8")) as BackupManifest;
  const manifestMap = new Map<string, ManifestFileEntry>();
  for (const f of manifest.files || []) {
    if (f?.path) manifestMap.set(f.path, f);
  }

  // Collect all broken files (missing + corrupted)
  const broken = new Map<string, string>();
  for (const rel of initialVerify.missing_files) {
    const auth = extractAssetFilenameSha256(rel) || expectedHashes.get(rel);
    const exp = auth || manifestMap.get(rel)?.sha256 || "";
    broken.set(rel, exp);
  }
  for (const item of initialVerify.corrupted_files) {
    const auth = extractAssetFilenameSha256(item.path) || expectedHashes.get(item.path);
    broken.set(item.path, auth || item.expected_sha256);
  }

  const siblingDirs = Array.from(
    new Set(
      (options?.otherDestinations || [])
        .map((d) => String(d || "").trim())
        .filter(Boolean)
        .map((d) => path.resolve(d))
        .filter((d) => d !== resolvedDest && fs.existsSync(d))
    )
  );

  const repairedFiles: Array<{ path: string; repaired_from: string; sha256: string }> = [];
  const unrepairableFiles: Array<{ path: string; expected_sha256: string; reason: string }> = [];
  let manifestUpdated = false;

  let processedBroken = 0;
  for (const [relPath, expectedSha] of broken.entries()) {
    options?.onProgress?.({ phase: "修復損壞檔案", done: processedBroken, total: broken.size });
    processedBroken += 1;
    const destPath = path.resolve(resolvedDest, ...relPath.split("/"));
    if (!destPath.startsWith(resolvedDest + path.sep)) {
      unrepairableFiles.push({ path: relPath, expected_sha256: expectedSha, reason: "路徑越界" });
      continue;
    }

    let repairedFrom: string | null = null;

    // 1. Try active source archive_dir
    if (relPath === "config.json") {
      const buf = buildSanitizedConfigBuffer(options?.configPath);
      if (buf && (!expectedSha || hashBuffer(buf).sha256 === expectedSha)) {
        const tmpTarget = `${destPath}.repair_tmp_${process.pid}`;
        await fsp.writeFile(tmpTarget, buf);
        await fsp.rename(tmpTarget, destPath);
        repairedFrom = "source:config.json";
      }
    } else {
      const srcPath = path.resolve(storage.archive_dir, ...relPath.split("/"));
      if (
        srcPath.startsWith(path.resolve(storage.archive_dir) + path.sep) &&
        fs.existsSync(srcPath)
      ) {
        try {
          const st = await fsp.stat(srcPath);
          if (st.isFile()) {
            const srcHash = await hashFileStream(srcPath);
            if (expectedSha && srcHash.sha256 === expectedSha) {
              await copyFileAtomicToReplica(srcPath, destPath, relPath);
              repairedFrom = `source:${storage.archive_dir}`;
            }
          }
        } catch {
          // fall through to sibling replicas
        }
      }
    }

    // 2. Try sibling replicas if source failed or was also corrupted
    if (!repairedFrom && expectedSha) {
      for (const sibDir of siblingDirs) {
        const sibPath = path.resolve(sibDir, ...relPath.split("/"));
        if (!sibPath.startsWith(sibDir + path.sep) || !fs.existsSync(sibPath)) continue;
        try {
          const st = await fsp.stat(sibPath);
          if (!st.isFile()) continue;
          const sibHash = await hashFileStream(sibPath);
          if (sibHash.sha256 === expectedSha) {
            await copyFileAtomicToReplica(sibPath, destPath, relPath);
            repairedFrom = `replica:${sibDir}`;
            break;
          }
        } catch {
          // try next sibling
        }
      }
    }

    if (repairedFrom) {
      repairedFiles.push({ path: relPath, repaired_from: repairedFrom, sha256: expectedSha });
      const entry = manifestMap.get(relPath);
      if (entry && entry.sha256 !== expectedSha) {
        entry.sha256 = expectedSha;
        manifestUpdated = true;
      }
    } else {
      unrepairableFiles.push({
        path: relPath,
        expected_sha256: expectedSha,
        reason: "來源封存與所有其他副本皆找不到雜湊相符的完好檔案",
      });
    }
  }

  if (manifestUpdated) {
    await fsp.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  }

  options?.onProgress?.({ phase: "修復後重新校驗", done: broken.size, total: broken.size });
  const postVerify = await verifyBackupReplica(resolvedDest, {
    expectedHashes,
    onProgress: options?.onProgress,
  });
  const ok = postVerify.ok && unrepairableFiles.length === 0;

  if (options?.recordRun !== false && !storage.is_read_only) {
    storage.recordMaintenanceRun({
      task_type: "replica_repair",
      status: ok ? "ok" : "error",
      summary: ok
        ? `已自動修復副本 ${resolvedDest} 的 ${repairedFiles.length} 個檔案並通過重新校驗`
        : `副本 ${resolvedDest} 修復完成 ${repairedFiles.length} 檔，仍有 ${unrepairableFiles.length} 檔無法修復：${unrepairableFiles
            .map((u) => u.path)
            .join(", ")}`,
      details: {
        destination: resolvedDest,
        repaired_files: repairedFiles,
        unrepairable_files: unrepairableFiles,
        post_verify: postVerify,
      },
      ran_at: repairedAt,
    });
  }

  return {
    ok,
    destination: resolvedDest,
    repaired_files: repairedFiles,
    unrepairable_files: unrepairableFiles,
    post_verify: postVerify,
    repaired_at: repairedAt,
  };
}

/**
 * P3-6: Decrypt Drill for encrypted sensitive backup bundles.
 * Never logs, persists, or echoes the passphrase.
 */
export async function verifyEncryptedBackupDecrypt(
  targetPathOrDir: string,
  passphrase: string,
  onProgress?: JobProgressReport
): Promise<DecryptDrillResult> {
  onProgress?.({ phase: "讀取加密備份", done: 0, total: 0 });
  const checkedAt = utcNowIso();
  const raw = String(targetPathOrDir || "").trim();
  if (!raw || raw.includes("\0")) {
    return {
      ok: false,
      target_path: "",
      conversation_count: 0,
      sample_titles: [],
      checked_at: checkedAt,
      error: "請提供有效的備份目錄或 sensitive_encrypted.enc.json 路徑。",
    };
  }
  if (!passphrase) {
    return {
      ok: false,
      target_path: path.resolve(raw),
      conversation_count: 0,
      sample_titles: [],
      checked_at: checkedAt,
      error: "請輸入解密密碼。",
    };
  }

  let targetFile = path.resolve(raw);
  try {
    const st = await fsp.stat(targetFile);
    if (st.isDirectory()) {
      targetFile = path.join(targetFile, "sensitive_encrypted.enc.json");
    }
  } catch {
    return {
      ok: false,
      target_path: targetFile,
      conversation_count: 0,
      sample_titles: [],
      checked_at: checkedAt,
      error: "找不到指定的備份路徑或加密檔案。",
    };
  }

  if (!fs.existsSync(targetFile)) {
    return {
      ok: false,
      target_path: targetFile,
      conversation_count: 0,
      sample_titles: [],
      checked_at: checkedAt,
      error: "此備份目錄中沒有 sensitive_encrypted.enc.json。",
    };
  }

  try {
    const buf = await fsp.readFile(targetFile);
    onProgress?.({ phase: "解密中", done: 0, total: 0 });
    const parsed = decryptSensitiveBundle<{
      count?: number;
      conversations?: Array<{ title?: string }>;
    }>(buf, passphrase);
    const convs = Array.isArray(parsed?.conversations) ? parsed.conversations : [];
    const sampleTitles = convs
      .slice(0, 5)
      .map((c) => String(c?.title || "(無標題)"));
    return {
      ok: true,
      target_path: targetFile,
      conversation_count: typeof parsed?.count === "number" ? parsed.count : convs.length,
      sample_titles: sampleTitles,
      checked_at: checkedAt,
    };
  } catch {
    return {
      ok: false,
      target_path: targetFile,
      conversation_count: 0,
      sample_titles: [],
      checked_at: checkedAt,
      error: "解密失敗：密碼不正確或加密檔案已損毀。",
    };
  }
}

export interface ArchiveMigrationResult {
  ok: boolean;
  source_dir: string;
  target_dir: string;
  verified_files: number;
  total_bytes: number;
  db_integrity_ok: boolean;
  target_inside_git_repo: boolean;
  old_dir_kept: boolean;
  restart_required: boolean;
  migrated_at: string;
  phase2_synced_files?: number;
}

async function copyFilePreservingMetadata(
  srcAbs: string,
  destAbs: string
): Promise<{ sha256: string; size_bytes: number }> {
  await fsp.mkdir(path.dirname(destAbs), { recursive: true });
  const srcStat = await fsp.stat(srcAbs);
  const srcHash = await hashFileStream(srcAbs);

  // If destination already exists and is read-only (e.g. 0444 in _imports_raw), temporarily make writable
  if (fs.existsSync(destAbs)) {
    try {
      const destStat = await fsp.stat(destAbs);
      if ((destStat.mode & 0o200) === 0) {
        await fsp.chmod(destAbs, destStat.mode | 0o200);
      }
    } catch {
      // ignore chmod prep error
    }
  }

  await pipeline(
    fs.createReadStream(srcAbs, { highWaterMark: 64 * 1024 }),
    fs.createWriteStream(destAbs)
  );
  const dstHash = await hashFileStream(destAbs);
  if (srcHash.sha256 !== dstHash.sha256 || srcHash.size_bytes !== dstHash.size_bytes) {
    throw new Error(`檔案複製後 SHA-256 驗證失敗：${path.basename(srcAbs)}（已中止，原設定與舊資料夾未變更）`);
  }

  // R6(d): Preserve mtime/atime and POSIX file mode (including 0444 read-only _imports_raw files)
  try {
    await fsp.utimes(destAbs, srcStat.atime, srcStat.mtime);
  } catch {
    // best-effort on restricted filesystems
  }
  try {
    await fsp.chmod(destAbs, srcStat.mode & 0o777);
  } catch {
    // best-effort on Windows / restricted filesystems
  }

  return { sha256: dstHash.sha256, size_bytes: dstHash.size_bytes };
}

/**
 * M4 + R6: Safe two-phase SHA-256 verified migration of AI_Archive/ to a new directory.
 * Phase 1 copies files without blocking writes; Phase 2 enters a write lock, syncs any files
 * added or modified since Phase 1, takes a WAL-safe archive.db snapshot, verifies integrity,
 * preserves file mode & mtime, and writes MOVED_TO.txt / migrated_from.json breadcrumbs.
 */
export async function migrateArchiveDirectory(
  storage: ArchiveStorage,
  targetDir: string,
  options?: {
    updateConfig?: (nextArchiveDir: string) => void;
    onAfterPhase1?: () => void | Promise<void>;
    onEnterWriteLock?: () => void | Promise<void>;
    onLeaveWriteLock?: () => void;
    onSuccessUnderLock?: (result: ArchiveMigrationResult) => void;
    onProgress?: JobProgressReport;
  }
): Promise<ArchiveMigrationResult> {
  const migratedAt = utcNowIso();
  const trimmed = String(targetDir || "").trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("目標封存資料夾路徑無效。");
  }

  const sourceDir = path.resolve(storage.archive_dir);
  const resolvedTarget = path.resolve(trimmed);

  if (resolvedTarget === sourceDir) {
    throw new Error("目標路徑與目前的封存資料夾相同。");
  }
  if (isPathInsideOrEqual(resolvedTarget, sourceDir)) {
    throw new Error("目標路徑不可位於目前封存資料夾內部。");
  }
  if (isPathInsideOrEqual(sourceDir, resolvedTarget)) {
    throw new Error("目標路徑不可為目前封存資料夾的上層目錄。");
  }

  if (fs.existsSync(resolvedTarget)) {
    const stat = await fsp.stat(resolvedTarget);
    if (!stat.isDirectory()) {
      throw new Error("目標路徑已存在且不是資料夾。");
    }
    const existingEntries = await fsp.readdir(resolvedTarget);
    if (existingEntries.length > 0) {
      throw new Error("目標資料夾不是空的，請指定一個空白或尚未建立的資料夾。");
    }
  }

  await fsp.mkdir(resolvedTarget, { recursive: true });

  const skipTopFiles = new Set([
    "archive.db",
    "archive.db-wal",
    "archive.db-shm",
    "archive.db-journal",
    "MOVED_TO.txt",
    "migrated_from.json",
  ]);

  const enumerateSourceFiles = async (): Promise<Array<{ relPath: string; absPath: string }>> => {
    const out: Array<{ relPath: string; absPath: string }> = [];
    const walk = async (dirPath: string, relPrefix: string): Promise<void> => {
      const entries = await fsp.readdir(dirPath, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name === "." || entry.name === "..") continue;
        if (!relPrefix && entry.isFile() && skipTopFiles.has(entry.name)) continue;
        const absPath = path.join(dirPath, entry.name);
        const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          await fsp.mkdir(path.join(resolvedTarget, ...relPath.split("/")), { recursive: true });
          await walk(absPath, relPath);
        } else if (entry.isFile()) {
          out.push({ relPath, absPath });
        }
      }
    };
    await walk(sourceDir, "");
    return out;
  };

  // Phase 1: Bulk copy while unlocked
  options?.onProgress?.({ phase: "列出封存檔案", done: 0, total: 0 });
  const phase1Files = await enumerateSourceFiles();
  const copiedIndex = new Map<string, { sha256: string; size_bytes: number }>();

  let phase1Done = 0;
  for (const file of phase1Files) {
    if (phase1Done % 25 === 0) {
      options?.onProgress?.({ phase: "複製檔案（第一階段）", done: phase1Done, total: phase1Files.length });
    }
    phase1Done += 1;
    const destAbs = path.join(resolvedTarget, ...file.relPath.split("/"));
    const res = await copyFilePreservingMetadata(file.absPath, destAbs);
    copiedIndex.set(file.relPath, res);
  }
  options?.onProgress?.({ phase: "複製檔案（第一階段）", done: phase1Files.length, total: phase1Files.length });

  if (options?.onAfterPhase1) {
    await options.onAfterPhase1();
  }

  // Phase 2: Acquire write lock, sync delta files, snapshot archive.db, verify, write breadcrumbs
  let lockEntered = false;
  try {
    if (options?.onEnterWriteLock) {
      await options.onEnterWriteLock();
      lockEntered = true;
    }

    const phase2Files = await enumerateSourceFiles();
    let phase2SyncedFiles = 0;

    let phase2Done = 0;
    for (const file of phase2Files) {
      if (phase2Done % 25 === 0) {
        options?.onProgress?.({ phase: "同步差異檔案（第二階段）", done: phase2Done, total: phase2Files.length });
      }
      phase2Done += 1;
      const destAbs = path.join(resolvedTarget, ...file.relPath.split("/"));
      const prev = copiedIndex.get(file.relPath);
      const srcStat = await fsp.stat(file.absPath);
      let needsCopy = !prev || prev.size_bytes !== srcStat.size || !fs.existsSync(destAbs);
      if (!needsCopy && prev) {
        const freshHash = await hashFileStream(file.absPath);
        if (freshHash.sha256 !== prev.sha256) {
          needsCopy = true;
        }
      }
      if (needsCopy) {
        const res = await copyFilePreservingMetadata(file.absPath, destAbs);
        copiedIndex.set(file.relPath, res);
        phase2SyncedFiles += 1;
      }
    }

    options?.onProgress?.({ phase: "建立資料庫快照並校檢", done: phase2Files.length, total: phase2Files.length });
    // Create a clean online snapshot of archive.db and verify its SQLite integrity
    const destDbPath = path.join(resolvedTarget, "archive.db");
    storage.createVacuumSnapshot(destDbPath);
    const verifyDb = new DatabaseSync(destDbPath, { readOnly: true });
    let dbIntegrityOk = false;
    try {
      const rows = verifyDb.prepare("PRAGMA integrity_check;").all() as Array<Record<string, unknown>>;
      const msgs = rows.map((r) => String(Object.values(r)[0] ?? "")).filter(Boolean);
      dbIntegrityOk = msgs.length === 1 && msgs[0].toLowerCase() === "ok";
    } finally {
      verifyDb.close();
    }
    if (!dbIntegrityOk) {
      throw new Error("複製後的 archive.db 完整性檢查失敗（已中止，原設定與舊資料夾未變更）。");
    }
    const dbHash = await hashFileStream(destDbPath);

    let totalBytes = dbHash.size_bytes;
    for (const info of copiedIndex.values()) {
      totalBytes += info.size_bytes;
    }
    const verifiedFiles = copiedIndex.size + 1;

    // R6(e): Write migration breadcrumb files to prevent accidental deletion of the wrong folder
    const migratedFromPayload = {
      schema_version: ARCHIVE_SCHEMA_VERSION,
      migrated_at: migratedAt,
      source_dir: sourceDir,
      target_dir: resolvedTarget,
      verified_files: verifiedFiles,
      total_bytes: totalBytes,
      phase2_synced_files: phase2SyncedFiles,
    };
    await fsp.writeFile(
      path.join(resolvedTarget, "migrated_from.json"),
      `${JSON.stringify(migratedFromPayload, null, 2)}\n`,
      "utf8"
    );

    const movedNotice = [
      "Life Archive Suite — 封存資料夾已搬移（MOVED）",
      "============================================================",
      `搬移時間：${migratedAt}`,
      `舊位置（本資料夾）：${sourceDir}`,
      `新位置（正式封存）：${resolvedTarget}`,
      `已驗證檔案數：${verifiedFiles}（含 archive.db）`,
      "",
      "請注意：",
      "1. 本舊資料夾僅保留作為搬移前的安全備份，在確認新位置與伺服器重啟皆正常運作前，請勿刪除。",
      "2. 請勿誤刪新位置資料夾（內含 migrated_from.json）。",
      "",
    ].join("\n");
    await fsp.writeFile(path.join(sourceDir, "MOVED_TO.txt"), movedNotice, "utf8");

    if (options?.updateConfig) {
      options.updateConfig(resolvedTarget);
    }

    const result: ArchiveMigrationResult = {
      ok: true,
      source_dir: sourceDir,
      target_dir: resolvedTarget,
      verified_files: verifiedFiles,
      total_bytes: totalBytes,
      db_integrity_ok: dbIntegrityOk,
      target_inside_git_repo: isPathInsideGitRepo(resolvedTarget),
      old_dir_kept: true,
      restart_required: true,
      migrated_at: migratedAt,
      phase2_synced_files: phase2SyncedFiles,
    };

    if (options?.onSuccessUnderLock) {
      options.onSuccessUnderLock(result);
    }

    return result;
  } finally {
    if (lockEntered && options?.onLeaveWriteLock) {
      options.onLeaveWriteLock();
    }
  }
}

