import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import { sanitizeConfigForBackup } from "./config.ts";
import type { MirrorDbPolicy } from "./config.ts";
import { ARCHIVE_SCHEMA_VERSION } from "./schema_doc.ts";
import { writeOfflineViewer } from "./static_viewer.ts";
import { utcNowIso } from "./storage.ts";
import type { ArchiveStorage, IntegrityCheckResult } from "./storage.ts";
import { todayTaipei } from "./time.ts";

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
  filePath: string
): Promise<{ sha256: string; crc32: number; size_bytes: number }> {
  const sha = crypto.createHash("sha256");
  let crc = 0;
  let sizeBytes = 0;
  const rs = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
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

/**
 * Recursively lists ALL archival files inside archiveDir (conversation.md, raw.json, _assets/,
 * _imports_raw/, README_FOR_FUTURE_ME.md, etc.), excluding live SQLite files (handled via VACUUM INTO).
 */
async function collectArchiveFilesAsync(
  archiveDir: string,
  excludeResolvedDirs: string[] = []
): Promise<SourceFileDescriptor[]> {
  const results: SourceFileDescriptor[] = [];
  const skipTopFiles = new Set(["archive.db", "archive.db-wal", "archive.db-shm", "archive.db-journal"]);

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
      if (!relPrefix && skipTopFiles.has(entry.name)) continue;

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
  }
): Promise<StreamZipResult> {
  const integrity = storage.checkIntegrity();
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ai-archive-backup-"));
  const snapshotPath = path.join(tmpDir, "archive.db");
  const stamp = utcNowIso().replace(/[-:]/g, "").replace("T", "-").replace("Z", "");
  const filename = `ai-archive-backup-${stamp}.zip`;

  try {
    storage.createVacuumSnapshot(snapshotPath);
    try {
      writeOfflineViewer(storage);
    } catch {
      // Best-effort offline viewer refresh before archiving
    }

    const sources: SourceFileDescriptor[] = [
      { relPath: "archive.db", absPath: snapshotPath },
      ...(await collectArchiveFilesAsync(storage.archive_dir)),
    ];

    const sanitizedCfg = buildSanitizedConfigBuffer(options?.configPath);
    if (sanitizedCfg) {
      sources.push({ relPath: "config.json", buffer: sanitizedCfg });
    }

    let includesSensitiveBundle = false;
    if (options?.encryptSensitive && options?.passphrase) {
      const sensitivePayload = collectSensitivePayload(storage);
      const encBuf = encryptSensitiveSubset(
        sensitivePayload,
        options.passphrase,
        sensitivePayload.count
      );
      sources.push({ relPath: "sensitive_encrypted.enc.json", buffer: encBuf });
      includesSensitiveBundle = true;
    }

    // Pass 1 (streaming, 64 KB chunks): compute SHA-256 + CRC-32 + byte size for every file
    const hashedEntries: Array<
      SourceFileDescriptor & { sha256: string; crc32: number; size_bytes: number }
    > = [];
    let totalBytes = 0;

    for (const src of sources) {
      const info = src.buffer ? hashBuffer(src.buffer) : await hashFileStream(src.absPath!);
      hashedEntries.push({ ...src, ...info });
      totalBytes += info.size_bytes;
    }

    const stats = storage.getStats();
    const manifest: BackupManifest = {
      backup_format: "ai-archive-suite-backup-v3",
      schema_version: ARCHIVE_SCHEMA_VERSION,
      created_at: utcNowIso(),
      integrity,
      stats: {
        total_conversations: stats.total_conversations,
        deleted_conversations: stats.deleted_conversations,
        total_messages: stats.total_messages,
        deleted_messages: stats.deleted_messages,
        total_events: stats.total_events,
        total_assets: stats.total_assets,
      },
      includes_config: Boolean(sanitizedCfg),
      config_sanitized: Boolean(sanitizedCfg),
      includes_sensitive_encrypted_bundle: includesSensitiveBundle,
      files_count: hashedEntries.length,
      total_bytes: totalBytes,
      files: hashedEntries.map((e) => ({
        path: e.relPath,
        size_bytes: e.size_bytes,
        sha256: e.sha256,
      })),
    };

    const manifestBuf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    const manifestHash = hashBuffer(manifestBuf);
    const allZipEntries = [
      ...hashedEntries,
      {
        relPath: "backup_manifest.json",
        buffer: manifestBuf,
        ...manifestHash,
      },
    ];

    // Pass 2 (streaming): write ZIP local headers + streamed file payloads + central directory
    const { dosTime, dosDate } = dosDateTime(new Date());
    const centralRecords: Buffer[] = [];
    let offset = 0;

    for (const entry of allZipEntries) {
      const nameBuf = Buffer.from(entry.relPath, "utf8");
      const localHeader = Buffer.alloc(30);
      localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
      localHeader.writeUInt16LE(20, 4); // Version needed (2.0)
      localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
      localHeader.writeUInt16LE(0, 8); // Compression method 0 (STORE)
      localHeader.writeUInt16LE(dosTime, 10);
      localHeader.writeUInt16LE(dosDate, 12);
      localHeader.writeUInt32LE(entry.crc32 >>> 0, 14);
      localHeader.writeUInt32LE(entry.size_bytes >>> 0, 18);
      localHeader.writeUInt32LE(entry.size_bytes >>> 0, 22);
      localHeader.writeUInt16LE(nameBuf.length, 26);
      localHeader.writeUInt16LE(0, 28); // Extra length

      const localHeaderOffset = offset;
      await writeStreamChunk(outputStream, localHeader);
      await writeStreamChunk(outputStream, nameBuf);
      offset += localHeader.length + nameBuf.length;

      if (entry.buffer) {
        if (entry.buffer.length > 0) {
          await writeStreamChunk(outputStream, entry.buffer);
          offset += entry.buffer.length;
        }
      } else if (entry.absPath) {
        const rs = fs.createReadStream(entry.absPath, { highWaterMark: 64 * 1024 });
        for await (const chunk of rs) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          await writeStreamChunk(outputStream, buf);
          offset += buf.length;
        }
      }

      const central = Buffer.alloc(46 + nameBuf.length);
      central.writeUInt32LE(0x02014b50, 0); // Central directory header signature
      central.writeUInt16LE(20, 4); // Version made by
      central.writeUInt16LE(20, 6); // Version needed
      central.writeUInt16LE(0x0800, 8); // UTF-8 flag
      central.writeUInt16LE(0, 10); // Method 0 (STORE)
      central.writeUInt16LE(dosTime, 12);
      central.writeUInt16LE(dosDate, 14);
      central.writeUInt32LE(entry.crc32 >>> 0, 16);
      central.writeUInt32LE(entry.size_bytes >>> 0, 20);
      central.writeUInt32LE(entry.size_bytes >>> 0, 24);
      central.writeUInt16LE(nameBuf.length, 28);
      central.writeUInt16LE(0, 30); // Extra length
      central.writeUInt16LE(0, 32); // Comment length
      central.writeUInt16LE(0, 34); // Disk start
      central.writeUInt16LE(0, 36); // Internal attrs
      central.writeUInt32LE(0, 38); // External attrs
      central.writeUInt32LE(localHeaderOffset >>> 0, 42);
      nameBuf.copy(central, 46);
      centralRecords.push(central);
    }

    const centralOffset = offset;
    let centralSize = 0;
    for (const rec of centralRecords) {
      await writeStreamChunk(outputStream, rec);
      centralSize += rec.length;
    }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); // End of central directory signature
    eocd.writeUInt16LE(0, 4); // Disk number
    eocd.writeUInt16LE(0, 6); // Start disk
    eocd.writeUInt16LE(allZipEntries.length, 8);
    eocd.writeUInt16LE(allZipEntries.length, 10);
    eocd.writeUInt32LE(centralSize >>> 0, 12);
    eocd.writeUInt32LE(centralOffset >>> 0, 16);
    eocd.writeUInt16LE(0, 20); // Comment length
    await writeStreamChunk(outputStream, eocd);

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
  }
): Promise<DirectoryBackupResult> {
  const ranAt = utcNowIso();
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

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ai-archive-mirror-"));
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
      // No existing manifest or unreadable; fall back to direct destination hashing / full copy
    }

    const sources: SourceFileDescriptor[] = [];
    let dbSnapshotSkipped = false;
    let preservedDbEntry: ManifestFileEntry | null = null;

    if (dbPolicy === "skip") {
      dbSnapshotSkipped = true;
    } else if (dbPolicy === "weekly") {
      const existingDestDb = path.join(resolvedDest, "archive.db");
      let reusedWeekly = false;
      try {
        const st = await fsp.stat(existingDestDb);
        const ageMs = Date.now() - st.mtimeMs;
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
        storage.createVacuumSnapshot(snapshotPath);
        sources.push({ relPath: "archive.db", absPath: snapshotPath, immutableHint: false });
      }
    } else {
      storage.createVacuumSnapshot(snapshotPath);
      sources.push({ relPath: "archive.db", absPath: snapshotPath, immutableHint: false });
    }

    try {
      writeOfflineViewer(storage);
    } catch {
      // Best-effort offline viewer refresh before mirroring
    }

    sources.push(...(await collectArchiveFilesAsync(storage.archive_dir, [resolvedDest])));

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
    let totalBytes = 0;

    for (const src of sources) {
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

      if (dstStat && dstStat.size === srcStat.size) {
        if (src.immutableHint) {
          // Content-addressed immutable file (_assets/, _imports_raw/): exact size match is already identical.
          needsCopy = false;
          if (prevEntry && prevEntry.size_bytes === srcStat.size) {
            reusedInfo = { sha256: prevEntry.sha256, size_bytes: srcStat.size };
          } else {
            reusedInfo = await hashFileStream(destPath);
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

    if (preservedDbEntry) {
      manifestFiles.unshift(preservedDbEntry);
      skippedUnchanged += 1;
      totalBytes += preservedDbEntry.size_bytes;
    }

    let archivedOrphans = 0;
    if (pruneOrphans) {
      const expectedPaths = new Set<string>([
        ...manifestFiles.map((f) => f.path),
        "backup_manifest.json",
      ]);
      const dateFolder = todayTaipei();
      const archiveRemovedRoot = path.join(resolvedDest, "_archived_removed", dateFolder);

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
          if (rel === "_archived_removed" || rel.startsWith("_archived_removed/")) continue;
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

    const stats = storage.getStats();
    const manifest: BackupManifest = {
      backup_format: "ai-archive-suite-backup-v3",
      schema_version: ARCHIVE_SCHEMA_VERSION,
      created_at: ranAt,
      integrity,
      stats: {
        total_conversations: stats.total_conversations,
        deleted_conversations: stats.deleted_conversations,
        total_messages: stats.total_messages,
        deleted_messages: stats.deleted_messages,
        total_events: stats.total_events,
        total_assets: stats.total_assets,
      },
      includes_config: Boolean(sanitizedCfg),
      config_sanitized: Boolean(sanitizedCfg),
      includes_sensitive_encrypted_bundle: encryptedSensitiveCount > 0 || Boolean(options?.encryptSensitive && options?.passphrase),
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
 * A4: Verifies every file listed in a backup destination's backup_manifest.json via streaming SHA-256.
 * Detects missing files and bit-rot / corruption.
 */
export async function verifyBackupReplica(destinationDir: string): Promise<ReplicaVerifyResult> {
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

    for (const entry of files) {
      const rel = String(entry.path || "").replace(/\\/g, "/");
      if (!rel || rel.includes("..")) continue;
      const target = path.resolve(resolvedDest, ...rel.split("/"));
      if (!target.startsWith(resolvedDest + path.sep) && target !== resolvedDest) continue;

      if (!fs.existsSync(target)) {
        missingFiles.push(rel);
        continue;
      }

      const actual = await hashFileStream(target);
      if (actual.sha256 !== entry.sha256) {
        corruptedFiles.push({
          path: rel,
          expected_sha256: entry.sha256,
          actual_sha256: actual.sha256,
        });
      } else {
        verifiedFiles += 1;
      }
    }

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

/**
 * P3-6: Decrypt Drill for encrypted sensitive backup bundles.
 * Never logs, persists, or echoes the passphrase.
 */
export async function verifyEncryptedBackupDecrypt(
  targetPathOrDir: string,
  passphrase: string
): Promise<DecryptDrillResult> {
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
