import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Writable } from "node:stream";
import { getDefaultArchiveDir } from "../config.ts";
import {
  detectSensitivePatterns,
  sanitizeBranches,
  sanitizeCitations,
  sanitizeModelParams,
} from "../detectors.ts";
import { ARCHIVE_SCHEMA_VERSION, ensureFutureMeReadme } from "../schema_doc.ts";
import { parseTimestampMs, toTaipeiDate } from "../time.ts";
import type { PersistedLifeStage, PersistedPerson } from "../user_metadata.ts";
import { createPreChangeSnapshot } from "../versioning.ts";
import type { StorageContext } from "./context.ts";
import * as corpusAnalytics from "./corpus_analytics.ts";
import * as maintenance from "./maintenance.ts";
import { writeConversationFiles } from "./markdown.ts";
import type { WriteFilesInput } from "./markdown.ts";
import * as peopleStages from "./people_stages.ts";
import * as queries from "./queries.ts";
import * as review from "./review.ts";
import { toDeletedMessage, toStoredMessage } from "./row_mappers.ts";
import { initArchiveDb } from "./schema.ts";
import { getSharp } from "./sharp_loader.ts";
import * as timelineMemories from "./timeline_memories.ts";
import type {
  AttachmentInput,
  AuditEvent,
  AuditEventType,
  ChannelType,
  ConversationBranch,
  DeletedMessageRecord,
  IntegrityCheckResult,
  LifeStageRecord,
  MaintenanceRunRecord,
  MessageVersion,
  PersistedAuditEvent,
  PersonRecord,
  RawImportRecord,
  ReconcileSidebarParams,
  ReconcileSidebarResult,
  SpeakerSuggestion,
  StoredAttachmentMeta,
  StoredConversation,
  StoredMessage,
  TimelineDaySummary,
  UpsertConversationParams,
  UpsertResult,
} from "./types.ts";
import {
  attachmentSignature,
  guessExtension,
  guessMimeFromFilename,
  inferChannelType,
  isPrefixContinuation,
  looseMatchKey,
  matchMessageIndices,
  MAX_PREVIOUS_VERSIONS,
  messageMatchKeys,
  normalizeForLooseMatch,
  normalizeLoneSurrogates,
  parseIsoMs,
  parseJsonSafe,
  resolveRealPathInside,
  sanitizeAccountId,
  sanitizeExternalUrl,
  sanitizeFilename,
  safePreview,
  shortHash,
  sniffMimeFromBytes,
  stripSnippetSentinels,
  utcNowIso,
  writeFileAtomic,
  rollbackQuietly,
  CONSISTENCY_MARKER_SQL,
} from "./utils.ts";

export class ArchiveStorage {
  archive_dir: string;
  assets_dir: string;
  imports_raw_dir: string;
  audit_log_path: string;
  db_path: string;
  convert_images_to_webp: boolean;
  keep_original_images: boolean;
  webp_quality: number;
  save_raw_json: boolean;
  schema_version: number;
  is_read_only: boolean;
  lastIntegrityCheck: IntegrityCheckResult;

  private db: DatabaseSync;
  private skip_audit_log_write: boolean;
  private skip_fts_index: boolean;
  // Short-TTL read cache for expensive dashboard scans (analytics,
  // duplicates, rebuild-review). Invalidated by any DB write on this
  // connection (total_changes) or another connection (data_version),
  // plus explicit clears after filesystem-only repairs.
  private readCache = new Map<
    string,
    { at: number; totalChanges: number; dataVersion: number; value: unknown }
  >();

  private cachedRead<T>(key: string, ttlMs: number, fn: () => T): T {
    let totalChanges = -1;
    let dataVersion = -1;
    try {
      const row = this.db
        .prepare("SELECT total_changes() AS c")
        .get() as { c: number } | undefined;
      totalChanges = Number(row?.c ?? -1);
      const dv = this.db.prepare("PRAGMA data_version").get() as
        | Record<string, unknown>
        | undefined;
      dataVersion = Number(Object.values(dv || {})[0] ?? -1);
    } catch {
      return fn();
    }
    const hit = this.readCache.get(key);
    if (
      hit &&
      Date.now() - hit.at < ttlMs &&
      hit.totalChanges === totalChanges &&
      hit.dataVersion === dataVersion
    ) {
      return structuredClone(hit.value) as T;
    }
    const value = fn();
    // Re-read counters after computing: writes during the scan must not
    // be cached as if they were included.
    try {
      const row = this.db
        .prepare("SELECT total_changes() AS c")
        .get() as { c: number } | undefined;
      const dv = this.db.prepare("PRAGMA data_version").get() as
        | Record<string, unknown>
        | undefined;
      if (
        Number(row?.c ?? -1) === totalChanges &&
        Number(Object.values(dv || {})[0] ?? -1) === dataVersion
      ) {
        this.readCache.set(key, {
          at: Date.now(),
          totalChanges,
          dataVersion,
          value: structuredClone(value),
        });
      }
    } catch {
      /* cache is best-effort */
    }
    return value;
  }

  private clearReadCache(): void {
    this.readCache.clear();
  }

  constructor(options?: {
    archive_dir?: string;
    db_path?: string;
    convert_images_to_webp?: boolean;
    keep_original_images?: boolean;
    webp_quality?: number;
    save_raw_json?: boolean;
    skip_readme_write?: boolean;
    skip_audit_log_write?: boolean;
    skip_startup_integrity_check?: boolean;
    skip_user_metadata_sync?: boolean;
    skip_fts_index?: boolean;
    read_only?: boolean;
  }) {
    this.archive_dir = path.resolve(options?.archive_dir || getDefaultArchiveDir());
    this.assets_dir = path.join(this.archive_dir, "_assets");
    this.imports_raw_dir = path.join(this.archive_dir, "_imports_raw");
    this.audit_log_path = path.join(this.archive_dir, "_audit_events.jsonl");
    this.db_path = path.resolve(options?.db_path || path.join(this.archive_dir, "archive.db"));
    this.schema_version = ARCHIVE_SCHEMA_VERSION;
    this.is_read_only = Boolean(options?.read_only);
    this.skip_audit_log_write = this.is_read_only || Boolean(options?.skip_audit_log_write);
    this.skip_fts_index = Boolean(options?.skip_fts_index);

    this.convert_images_to_webp = options?.convert_images_to_webp ?? true;
    this.keep_original_images = options?.keep_original_images ?? true;
    this.webp_quality = options?.webp_quality ?? 88;
    this.save_raw_json = options?.save_raw_json ?? true;

    const getDbSize = (): number => {
      try {
        return fs.statSync(this.db_path).size;
      } catch {
        return 0;
      }
    };

    if (this.is_read_only) {
      if (!fs.existsSync(this.db_path)) {
        throw new Error(`找不到封存資料庫：${this.db_path}`);
      }
      this.db = new DatabaseSync(this.db_path, { readOnly: true });
      this.db.exec("PRAGMA busy_timeout=5000;");
      this.lastIntegrityCheck = {
        ok: true,
        messages: ["skipped"],
        checked_at: utcNowIso(),
        db_size_bytes: getDbSize(),
      };
      return;
    }

    fs.mkdirSync(this.archive_dir, { recursive: true });
    fs.mkdirSync(this.assets_dir, { recursive: true });
    fs.mkdirSync(path.dirname(this.db_path), { recursive: true });

    this.db = new DatabaseSync(this.db_path);
    initArchiveDb(this.db, { skipFtsIndex: this.skip_fts_index });
    this.lastIntegrityCheck = options?.skip_startup_integrity_check
      ? {
          ok: true,
          messages: ["skipped"],
          checked_at: utcNowIso(),
          db_size_bytes: getDbSize(),
        }
      : this.checkStartupIntegrity();

    if (!this.skip_audit_log_write) {
      this.backfillAuditLogIfNeeded();
    }

    if (!options?.skip_user_metadata_sync) {
      maintenance.syncUserMetadataOnStartup(this.getCtx());
    }

    if (!options?.skip_readme_write) {
      ensureFutureMeReadme(this.archive_dir);
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // ignore if already closed
    }
  }

  private checkStartupIntegrity(): IntegrityCheckResult {
    const checkedAt = utcNowIso();
    let dbSize = 0;
    try {
      dbSize = fs.statSync(this.db_path).size;
    } catch {
      dbSize = 0;
    }
    const STARTUP_FULL_CHECK_MAX_BYTES = 64 * 1024 * 1024;
    if (dbSize <= STARTUP_FULL_CHECK_MAX_BYTES) {
      return this.checkIntegrity();
    }
    try {
      this.db.prepare("SELECT COUNT(*) AS cnt FROM sqlite_master").get();
      const result: IntegrityCheckResult = {
        ok: true,
        messages: ["ok (startup quick-check; click 立即檢查完整性 for full PRAGMA integrity_check)"],
        checked_at: checkedAt,
        db_size_bytes: dbSize,
      };
      this.lastIntegrityCheck = result;
      return result;
    } catch (err) {
      const result: IntegrityCheckResult = {
        ok: false,
        messages: [err instanceof Error ? err.message : String(err)],
        checked_at: checkedAt,
        db_size_bytes: dbSize,
      };
      this.lastIntegrityCheck = result;
      return result;
    }
  }

  checkIntegrity(): IntegrityCheckResult {
    const checkedAt = utcNowIso();
    let dbSize = 0;
    try {
      dbSize = fs.statSync(this.db_path).size;
    } catch {
      dbSize = 0;
    }
    try {
      const rows = this.db.prepare("PRAGMA integrity_check;").all() as Array<Record<string, unknown>>;
      const messages = rows.map((r) => String(Object.values(r)[0] ?? "")).filter(Boolean);
      const ok = messages.length === 1 && messages[0].toLowerCase() === "ok";
      const result: IntegrityCheckResult = {
        ok,
        messages: messages.length > 0 ? messages : ["unknown"],
        checked_at: checkedAt,
        db_size_bytes: dbSize,
      };
      this.lastIntegrityCheck = result;
      return result;
    } catch (err) {
      const result: IntegrityCheckResult = {
        ok: false,
        messages: [err instanceof Error ? err.message : String(err)],
        checked_at: checkedAt,
        db_size_bytes: dbSize,
      };
      this.lastIntegrityCheck = result;
      return result;
    }
  }

  /**
   * Creates an online WAL-safe SQLite snapshot at snapshotPath via VACUUM INTO.
   */
  createVacuumSnapshot(snapshotPath: string): void {
    const escapedSnapshotPath = path.resolve(snapshotPath).replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escapedSnapshotPath}';`);
  }

  /**
   * Cheap write-activity marker for backup consistency checks: row counts and
   * max ids. Any conversation/message/event/asset write during a backup
   * freeze changes at least one field (edits record audit events).
   */
  getConsistencyMarker(): Record<string, number | string> {
    const row = this.db.prepare(CONSISTENCY_MARKER_SQL).get() as Record<string, unknown>;
    const out: Record<string, number | string> = {};
    for (const [k, v] of Object.entries(row || {})) {
      out[k] = typeof v === "number" ? v : String(v ?? "");
    }
    return out;
  }

  private getCtx(): StorageContext {
    return {
      db: this.db,
      archive_dir: this.archive_dir,
      assets_dir: this.assets_dir,
      imports_raw_dir: this.imports_raw_dir,
      audit_log_path: this.audit_log_path,
      db_path: this.db_path,
      save_raw_json: this.save_raw_json,
      is_read_only: this.is_read_only,
      skip_fts_index: this.skip_fts_index,
      lastIntegrityCheck: this.lastIntegrityCheck,
      recordEvent: (e) => this.recordEvent(e),
      replaceConversationMessages: (id, a, d) => this.replaceConversationMessages(id, a, d),
      updateFts: (id, p, ac, t, a, d, b, sp, o) => this.updateFts(id, p, ac, t, a, d, b, sp, o),
      writeFiles: (c) => this.writeFiles(c),
      getConversation: (id, o) => this.getConversation(id, o),
      getLifeStage: (id) => this.getLifeStage(id),
      listLifeStages: () => this.listLifeStages(),
      listPeople: () => this.listPeople(),
      getThirdPartyPrivacyNames: () => this.getThirdPartyPrivacyNames(),
      persistLifeStagesMetadata: () => maintenance.persistLifeStagesMetadata(this.getCtx()),
      persistPeopleMetadata: () => maintenance.persistPeopleMetadata(this.getCtx()),
      exportLifeStagesForMetadata: () => this.exportLifeStagesForMetadata(),
      exportPeopleForMetadata: () => this.exportPeopleForMetadata(),
      importRebuiltUserMetadata: (i) => this.importRebuiltUserMetadata(i),
      recordMaintenanceRun: (i) => this.recordMaintenanceRun(i),
      getLatestExtensionVersion: () => this.getLatestExtensionVersion(),
      getRawImport: (id) => this.getRawImport(id),
      recordAdapterEvent: (i) => this.recordAdapterEvent(i),
    };
  }

  private backfillAuditLogIfNeeded(): void {
    try {
      if (fs.existsSync(this.audit_log_path)) return;
      const rows = this.db
        .prepare(
          `SELECT e.event_type, e.occurred_at, e.recorded_at, e.last_seen_at,
                  e.platform, e.account_id, COALESCE(c.external_id, '') AS external_id,
                  e.conversation_title, e.role, e.speaker, e.seq,
                  e.content_preview, e.previous_content, e.new_content
           FROM audit_events e
           LEFT JOIN conversations c ON c.id = e.conversation_id
           ORDER BY e.id ASC`
        )
        .all() as Array<Record<string, unknown>>;
      if (rows.length === 0) return;
      const lines = rows.map((r) =>
        JSON.stringify({
          schema_version: ARCHIVE_SCHEMA_VERSION,
          event_type: String(r.event_type || ""),
          occurred_at: String(r.occurred_at || ""),
          recorded_at: String(r.recorded_at || ""),
          last_seen_at: String(r.last_seen_at || ""),
          platform: String(r.platform || ""),
          account_id: String(r.account_id || "default"),
          external_id: String(r.external_id || ""),
          conversation_title: String(r.conversation_title || ""),
          role: String(r.role || ""),
          speaker: String(r.speaker || ""),
          seq: Number(r.seq ?? -1),
          content_preview: String(r.content_preview || ""),
          previous_content: String(r.previous_content || ""),
          new_content: String(r.new_content || ""),
        } satisfies PersistedAuditEvent)
      );
      writeFileAtomic(this.audit_log_path, `${lines.join("\n")}\n`);
    } catch {
      // Non-fatal if archive_dir is temporarily read-only
    }
  }

  private recordEvent(event: Omit<AuditEvent, "id" | "recorded_at">): void {
    // Normalize lone surrogates before writing to BOTH SQLite and the
    // JSONL audit log, otherwise the DB stores U+FFFD while the JSONL
    // keeps \uXXXX escapes and rebuild dedup sees them as different events.
    const n = (v: string | undefined) =>
      v === undefined ? v : normalizeLoneSurrogates(v);
    event = {
      ...event,
      event_type: normalizeLoneSurrogates(event.event_type || "") as typeof event.event_type,
      occurred_at: normalizeLoneSurrogates(event.occurred_at || ""),
      last_seen_at: n(event.last_seen_at),
      platform: normalizeLoneSurrogates(event.platform || ""),
      account_id: normalizeLoneSurrogates(event.account_id || ""),
      conversation_title: normalizeLoneSurrogates(event.conversation_title || ""),
      role: n(event.role),
      speaker: n(event.speaker),
      content_preview: n(event.content_preview),
      previous_content: n(event.previous_content),
      new_content: n(event.new_content),
    };
    const recordedAt = utcNowIso();
    this.db
      .prepare(
        `INSERT INTO audit_events
        (event_type, occurred_at, recorded_at, last_seen_at, conversation_id, platform, account_id, conversation_title, role, speaker, seq, content_preview, previous_content, new_content)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        event.event_type,
        event.occurred_at,
        recordedAt,
        event.last_seen_at || "",
        event.conversation_id,
        event.platform,
        event.account_id,
        event.conversation_title,
        event.role || "",
        event.speaker || "",
        event.seq ?? -1,
        event.content_preview || "",
        event.previous_content || "",
        event.new_content || ""
      );

    if (!this.skip_audit_log_write) {
      try {
        let externalId = "";
        if (event.conversation_id > 0) {
          const crow = this.db
            .prepare("SELECT external_id FROM conversations WHERE id = ?")
            .get(event.conversation_id) as Record<string, unknown> | undefined;
          if (crow?.external_id) externalId = String(crow.external_id);
        }
        const persisted: PersistedAuditEvent = {
          schema_version: ARCHIVE_SCHEMA_VERSION,
          event_type: event.event_type,
          occurred_at: event.occurred_at,
          recorded_at: recordedAt,
          last_seen_at: event.last_seen_at || "",
          platform: event.platform,
          account_id: event.account_id,
          external_id: normalizeLoneSurrogates(externalId),
          conversation_title: event.conversation_title,
          role: event.role || "",
          speaker: event.speaker || "",
          seq: event.seq ?? -1,
          content_preview: event.content_preview || "",
          previous_content: event.previous_content || "",
          new_content: event.new_content || "",
        };
        fs.appendFileSync(this.audit_log_path, `${JSON.stringify(persisted)}\n`, "utf8");
      } catch {
        // Non-fatal if disk audit log cannot be appended
      }
    }
  }

  async storeAssetBytes(
    rawBytes: Buffer,
    mime = "image/png",
    filename = "",
    alt = ""
  ): Promise<StoredAttachmentMeta | null> {
    if (!rawBytes || rawBytes.length === 0) return null;

    // Always deduplicate by bit-exact original SHA-256 (A2)
    const digest = crypto.createHash("sha256").update(rawBytes).digest("hex");
    const existing = this.db
      .prepare(
        "SELECT sha256, relpath, thumb_relpath, original_mime, stored_mime, width, height, size_bytes FROM assets WHERE sha256 = ?"
      )
      .get(digest) as Record<string, unknown> | undefined;

    if (existing) {
      const thumbRel = String(existing.thumb_relpath || "");
      return {
        sha256: String(existing.sha256),
        relpath: String(existing.relpath),
        ...(thumbRel ? { thumb_relpath: thumbRel } : {}),
        mime: String(existing.stored_mime || mime),
        width: Number(existing.width || 0),
        height: Number(existing.height || 0),
        size_bytes: Number(existing.size_bytes || 0),
        alt: alt || filename || "image",
        deduplicated: true,
      };
    }

    let storedBytes = rawBytes;
    const sniffed = sniffMimeFromBytes(rawBytes);
    const originalMime =
      mime ||
      (filename ? guessMimeFromFilename(filename) : "") ||
      sniffed?.mime ||
      "application/octet-stream";
    let storedMime = originalMime;
    if (!storedMime || storedMime === "application/octet-stream") {
      storedMime = sniffed?.mime || "application/octet-stream";
    } else if (
      sniffed &&
      sniffed.mime !== "application/zip" &&
      storedMime !== sniffed.mime &&
      (storedMime.startsWith("image/") || storedMime.startsWith("audio/"))
    ) {
      storedMime = sniffed.mime;
    }
    let ext = guessExtension(storedMime, filename);
    let width = 0;
    let height = 0;
    let thumbRelpath = "";

    const isRasterImage =
      storedMime.startsWith("image/") &&
      storedMime !== "image/svg+xml";

    if (isRasterImage) {
      try {
        const sharpFn = await getSharp();
        if (sharpFn) {
          const meta = await sharpFn(rawBytes, { animated: true }).metadata();
          width = meta.width || 0;
          height = meta.height || 0;
          const isAnimated = (meta.pages || 1) > 1;
          const isConvertible =
            this.convert_images_to_webp &&
            !isAnimated &&
            storedMime !== "image/webp" &&
            storedMime !== "image/gif";

          if (isConvertible) {
            const webpBuf = await sharpFn(rawBytes)
              .webp({ quality: this.webp_quality, effort: 4 })
              .toBuffer();
            if (this.keep_original_images) {
              // A2: Preserve original bytes bit-for-bit; write WebP ONLY as a derived thumbnail
              if (webpBuf.length > 0) {
                const thumbsDir = path.join(this.assets_dir, "thumbs");
                fs.mkdirSync(thumbsDir, { recursive: true });
                const thumbFile = path.join(thumbsDir, `${digest}.webp`);
                if (!fs.existsSync(thumbFile)) {
                  writeFileAtomic(thumbFile, webpBuf);
                }
                thumbRelpath = `_assets/thumbs/${digest}.webp`;
              }
            } else if (webpBuf.length > 0 && webpBuf.length < rawBytes.length) {
              storedBytes = webpBuf;
              storedMime = "image/webp";
              ext = ".webp";
            }
          }
        }
      } catch {
        // Keep original bytes if image metadata/conversion fails
      }
    }

    const subdir = path.join(this.assets_dir, digest.slice(0, 2));
    fs.mkdirSync(subdir, { recursive: true });
    const outFile = path.join(subdir, `${digest}${ext}`);
    if (!fs.existsSync(outFile)) {
      writeFileAtomic(outFile, storedBytes);
    }

    const relpath = `_assets/${digest.slice(0, 2)}/${digest}${ext}`;
    const now = utcNowIso();

    this.db
      .prepare(
        `INSERT OR IGNORE INTO assets
        (sha256, relpath, thumb_relpath, original_mime, stored_mime, width, height, size_bytes, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        digest,
        relpath,
        thumbRelpath,
        originalMime,
        storedMime,
        width,
        height,
        storedBytes.length,
        now
      );

    return {
      sha256: digest,
      relpath,
      ...(thumbRelpath ? { thumb_relpath: thumbRelpath } : {}),
      mime: storedMime,
      width,
      height,
      size_bytes: storedBytes.length,
      alt: alt || filename || "image",
      deduplicated: false,
    };
  }

  async storeAssetDataUrl(
    dataUrl: string,
    filename = "",
    alt = ""
  ): Promise<StoredAttachmentMeta | null> {
    if (!dataUrl) return null;
    let mime = "image/png";
    let b64Part = dataUrl;
    if (dataUrl.startsWith("data:")) {
      const match = /^data:([^;]+);base64,([\s\S]*)$/.exec(dataUrl);
      if (!match) return null;
      mime = match[1].trim();
      b64Part = match[2];
    }
    try {
      const raw = Buffer.from(b64Part, "base64");
      if (raw.length === 0) return null;
      return await this.storeAssetBytes(raw, mime, filename, alt);
    } catch {
      return null;
    }
  }

  resolveAssetFile(assetPath: string): { filePath: string; mime: string } | null {
    let clean = assetPath.replace(/^\/+/, "");
    if (!clean || clean.includes("..")) return null;
    if (clean.startsWith("_assets/")) {
      clean = clean.slice("_assets/".length);
    }
    const target = path.resolve(this.assets_dir, clean);
    const rootResolved = path.resolve(this.assets_dir);
    if (!target.startsWith(rootResolved + path.sep) || !fs.existsSync(target)) {
      return null;
    }
    // Symlink/junction guard: a link inside _assets must not serve files
    // outside it, even to a request carrying a valid token.
    const realTarget = resolveRealPathInside(rootResolved, target);
    if (!realTarget) return null;
    try {
      if (!fs.statSync(realTarget).isFile()) return null;
    } catch {
      return null;
    }
    const rel = `_assets/${clean.replace(/\\/g, "/")}`;
    const row = this.db
      .prepare("SELECT stored_mime FROM assets WHERE relpath = ?")
      .get(rel) as Record<string, unknown> | undefined;
    const mime = row?.stored_mime ? String(row.stored_mime) : guessMimeFromFilename(realTarget);
    return { filePath: realTarget, mime };
  }

  async upsertConversation(params: UpsertConversationParams): Promise<UpsertResult> {
    if (this.is_read_only) throw new Error("ArchiveStorage is opened in read-only mode");
    const platformKey =
      (params.platform || "").toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") ||
      "unknown";
    let acctKey = sanitizeAccountId(params.account_id);
    const cleanTitle = (params.title || "Untitled Conversation").trim() || "Untitled Conversation";
    const url = sanitizeExternalUrl(params.url);
    const sourceType = params.source_type || "web";
    const explicitExtId = (params.external_id || "").trim();
    const extId =
      explicitExtId || shortHash(`${platformKey}:${acctKey}:${cleanTitle}:${url}`, 16);

    const now = utcNowIso();
    const createdAt = params.created_at || now;
    const updatedAt = params.updated_at || now;

    let existingRow = this.db
      .prepare(
        "SELECT * FROM conversations WHERE platform = ? AND account_id = ? AND external_id = ?"
      )
      .get(platformKey, acctKey, extId) as Record<string, unknown> | undefined;

    // Account-identity fallback: some platforms (Kimi/Muse) cannot read the
    // account email in-page, so account_id drifts between "default" and a
    // real id across captures of the SAME conversation (same platform +
    // external_id). Without this, each drift creates a duplicate row.
    // Conservative gates, all required:
    //  - explicit external_id (never the synthesized title hash);
    //  - identity strength: one side has a weak account (default/unknown)
    //    OR the external_id is a long unique token (UUID-like, >=32 chars);
    //  - content evidence: >=80% of the smaller side's messages (exact /
    //    normalized role+text multiset) are contained in the other side,
    //    or a shared
    //    platform_msg_id. Insufficient evidence keeps creating a new row.
    // Soft-deleted candidates are excluded: fallback never resurrects.
    if (!existingRow && explicitExtId) {
      const isWeakAccount = (a: string) => a === "default" || a === "unknown" || a === "";
      const longUniqueExtId = /^(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9_-]{32,}$/.test(explicitExtId);
      const candidates = this.db
        .prepare(
          `SELECT * FROM conversations
           WHERE platform = ? AND external_id = ? AND account_id != ? AND is_deleted = 0
           ORDER BY message_count DESC, id ASC`
        )
        .all(platformKey, extId, acctKey) as Array<Record<string, unknown>>;
      // Exact + normalized match keys: a re-capture with full/half-width
      // punctuation or different markdown packaging still counts as
      // content evidence (short messages only match exactly).
      const incomingKeys: ReturnType<typeof messageMatchKeys>[] = [];
      const incomingPlatformMsgIds = new Set<string>();
      for (const m of params.messages || []) {
        const text = String(m.content || "").trim() || String(m.content_md || "").trim();
        if (text) {
          incomingKeys.push(
            messageMatchKeys({
              role: String(m.role || "assistant"),
              content_md: text,
              platform: platformKey,
            })
          );
        }
        const pmidIn = String(m.platform_msg_id || "").trim();
        if (pmidIn.length >= 12) incomingPlatformMsgIds.add(pmidIn);
      }
      let best: { row: Record<string, unknown>; overlap: number } | null = null;
      for (const cand of candidates) {
        const candAcct = String(cand.account_id || "default");
        if (!isWeakAccount(acctKey) && !isWeakAccount(candAcct) && !longUniqueExtId) continue;
        const candMsgs = this.db
          .prepare(
            "SELECT role, content_md, platform_msg_id FROM messages WHERE conversation_id = ? AND is_deleted = 0"
          )
          .all(Number(cand.id)) as Array<Record<string, unknown>>;
        const candKeys: ReturnType<typeof messageMatchKeys>[] = [];
        let sharedPlatformMsgId = false;
        for (const cm of candMsgs) {
          const text = String(cm.content_md || "").trim();
          if (text) {
            candKeys.push(
              messageMatchKeys({
                role: String(cm.role || "assistant"),
                content_md: text,
                // Candidates are queried with platform = platformKey.
                platform: String(cand.platform || platformKey),
              })
            );
          }
          const pmid = String(cm.platform_msg_id || "").trim();
          if (pmid && incomingPlatformMsgIds.has(pmid)) sharedPlatformMsgId = true;
        }
        const overlap = matchMessageIndices(incomingKeys, candKeys).size;
        const candTextCount = candMsgs.filter((cm) => String(cm.content_md || "").trim()).length;
        const smaller = Math.min(incomingKeys.length, candTextCount);
        const contained = smaller > 0 && overlap >= Math.ceil(smaller * 0.8);
        const singleIdentical =
          smaller === 1 &&
          overlap === 1 &&
          String(cand.title || "") === cleanTitle &&
          (longUniqueExtId || (incomingKeys[0]?.exact || "").length >= 10);
        if (!sharedPlatformMsgId && !contained) continue;
        if (smaller === 1 && !singleIdentical && !sharedPlatformMsgId) continue;
        const score = overlap + (contained ? 100000 : 0);
        if (!best || score > best.overlap) best = { row: cand, overlap: score };
      }
      if (best) {
        existingRow = best.row;
        const candAcct = String(best.row.account_id || "default");
        // Prefer the non-weak account; never downgrade a real id to
        // default, and never flip ownership between two real accounts
        // (keep the existing row's account to avoid A<->B ping-pong).
        if (isWeakAccount(acctKey) && !isWeakAccount(candAcct)) acctKey = candAcct;
        else if (!isWeakAccount(acctKey) && !isWeakAccount(candAcct)) acctKey = candAcct;
      }
    }

    let targetFolderRelpath: string;
    if (existingRow) {
      targetFolderRelpath = String(existingRow.folder_relpath);
    } else {
      const datePrefix = createdAt.length >= 10 ? createdAt.slice(0, 10) : now.slice(0, 10);
      const folderName = `${datePrefix}_${sanitizeFilename(cleanTitle)}_${shortHash(extId, 6)}`;
      targetFolderRelpath =
        acctKey === "default"
          ? `${platformKey}/${folderName}`
          : `${platformKey}/${acctKey}/${folderName}`;
    }

    const depth = targetFolderRelpath.split("/").filter(Boolean).length;
    const relPrefix = "../".repeat(depth);

    const normalizedMsgs: StoredMessage[] = [];
    for (const msg of params.messages || []) {
      const role = String(msg.role || "assistant").trim().toLowerCase();
      const speaker = String(msg.speaker || "").trim();
      let contentMd = String(msg.content ?? msg.content_md ?? "").trim();
      const rawCreated = String(msg.created_at || "").trim();
      const storedAttachments: StoredAttachmentMeta[] = [];

      for (const att of msg.attachments || []) {
        if (!att || typeof att !== "object") continue;
        let meta: StoredAttachmentMeta | null = null;
        if (att.data_url) {
          meta = await this.storeAssetDataUrl(att.data_url, att.filename || "", att.alt || "");
        } else if (att.raw_bytes) {
          meta = await this.storeAssetBytes(
            att.raw_bytes,
            att.mime || "",
            att.filename || "",
            att.alt || ""
          );
        } else if (att.local_path && fs.existsSync(att.local_path)) {
          const rawFile = fs.readFileSync(att.local_path);
          const fname = path.basename(att.local_path);
          meta = await this.storeAssetBytes(
            rawFile,
            att.mime || guessMimeFromFilename(fname),
            fname,
            att.alt || fname
          );
        } else if (att.relpath) {
          meta = {
            sha256: att.sha256 || "",
            relpath: att.relpath,
            mime: att.mime || "image/png",
            width: 0,
            height: 0,
            size_bytes: 0,
            alt: att.alt || "image",
          };
        }
        if (meta) {
          const origUrl = att.original_url || "";
          if (origUrl && contentMd.includes(origUrl)) {
            contentMd = contentMd.split(origUrl).join(`${relPrefix}${meta.relpath}`);
          }
          storedAttachments.push(meta);
        }
      }

      if (!contentMd && storedAttachments.length === 0) continue;

      const msgHash = shortHash(
        JSON.stringify({
          attachments: storedAttachments.map((a) => a.sha256 || a.relpath),
          content_md: contentMd,
          role,
          speaker,
        }),
        16
      );

      // Determine timestamp_source: explicit DOM/import source > captured fallback
      let timestampSource: "source" | "captured";
      if (!rawCreated) {
        timestampSource = "captured";
      } else if (msg.timestamp_source === "source" || msg.timestamp_source === "captured") {
        timestampSource = msg.timestamp_source;
      } else {
        timestampSource = sourceType === "web" || sourceType === "web_captured" ? "captured" : "source";
      }

      const modelName = String(msg.model_name || "").trim().slice(0, 120);
      const citations = sanitizeCitations(msg.citations);
      const sensitiveTags = detectSensitivePatterns(contentMd);

      normalizedMsgs.push({
        seq: normalizedMsgs.length,
        role,
        speaker,
        content_md: contentMd,
        created_at: rawCreated || now,
        first_seen_at: now,
        last_seen_at: now,
        timestamp_source: timestampSource,
        ...(msg.platform_msg_id ? { platform_msg_id: String(msg.platform_msg_id).trim() } : {}),
        ...(modelName ? { model_name: modelName } : {}),
        ...(citations.length > 0 ? { citations } : {}),
        ...(sensitiveTags.length > 0 ? { sensitive_tags: sensitiveTags } : {}),
        attachments: storedAttachments,
        msg_hash: msgHash,
      });
    }

    if (normalizedMsgs.length === 0) {
      return { status: "skipped", reason: "no_messages" };
    }

    const incomingModelName = String(params.model_name || "").trim().slice(0, 120);
    const incomingSystemPrompt = String(params.system_prompt || "").trim();
    const incomingCustomInstructions = String(params.custom_instructions || "").trim();
    const incomingProjectName = String(params.project_name || "").trim().slice(0, 160);
    const incomingModelParams = sanitizeModelParams(params.model_params);
    const incomingBranches = sanitizeBranches(params.branches);

    const existingModelName = existingRow ? String(existingRow.model_name || "") : "";
    const existingSystemPrompt = existingRow ? String(existingRow.system_prompt || "") : "";
    const existingCustomInstructions = existingRow ? String(existingRow.custom_instructions || "") : "";
    const existingProjectName = existingRow ? String(existingRow.project_name || "") : "";
    const existingModelParams = existingRow
      ? sanitizeModelParams(parseJsonSafe<Record<string, unknown>>(existingRow.model_params_json, {}))
      : {};
    const existingBranches = existingRow
      ? sanitizeBranches(parseJsonSafe<ConversationBranch[]>(existingRow.branches_json, []))
      : [];

    const inferredModelFromMsgs =
      normalizedMsgs.find((m) => m.model_name)?.model_name || "";
    const mergedModelName = incomingModelName || existingModelName || inferredModelFromMsgs;
    const mergedSystemPrompt = incomingSystemPrompt || existingSystemPrompt;
    const mergedCustomInstructions = incomingCustomInstructions || existingCustomInstructions;
    const mergedProjectName = incomingProjectName || existingProjectName;
    const mergedModelParams = {
      ...existingModelParams,
      ...incomingModelParams,
    };
    const mergedBranches =
      incomingBranches.length > 0 ? incomingBranches : existingBranches;

    const collectSensitiveTypes = (
      active: StoredMessage[],
      deleted: DeletedMessageRecord[],
      branches: ConversationBranch[],
      sysPrompt: string,
      custInstr: string
    ): string[] => {
      const tags = new Set<string>();
      for (const m of active) {
        for (const t of m.sensitive_tags || []) tags.add(t);
      }
      for (const dm of deleted) {
        for (const t of dm.sensitive_tags || []) tags.add(t);
      }
      for (const b of branches) {
        for (const bm of b.messages) {
          for (const t of bm.sensitive_tags || []) tags.add(t);
        }
      }
      for (const t of detectSensitivePatterns(sysPrompt)) tags.add(t);
      for (const t of detectSensitivePatterns(custInstr)) tags.add(t);
      return Array.from(tags).sort();
    };

    const computeContentHash = (
      msgs: StoredMessage[],
      meta: {
        modelName: string;
        systemPrompt: string;
        customInstructions: string;
        projectName: string;
        modelParams: Record<string, string | number | boolean>;
        branches: ConversationBranch[];
      }
    ) =>
      shortHash(
        JSON.stringify({
          title: cleanTitle,
          account_id: acctKey,
          model_name: meta.modelName,
          system_prompt: meta.systemPrompt,
          custom_instructions: meta.customInstructions,
          project_name: meta.projectName,
          model_params: meta.modelParams,
          branches_count: meta.branches.length,
          branches_ids: meta.branches.map((b) => `${b.branch_id}:${b.messages.length}`),
          msgs: msgs.map(
            (m) =>
              `${m.msg_hash}:${m.missing_strikes || 0}:${m.partial_missing_strikes || 0}:${m.model_name || ""}:${(m.citations || []).length}`
          ),
        }),
        24
      );

    const metaBundle = {
      modelName: mergedModelName,
      systemPrompt: mergedSystemPrompt,
      customInstructions: mergedCustomInstructions,
      projectName: mergedProjectName,
      modelParams: mergedModelParams,
      branches: mergedBranches,
    };
    const incomingContentHash = computeContentHash(normalizedMsgs, metaBundle);

    // Fast path: identical content hash, not deleted, no pending strikes, and no timestamp upgrades needed
    if (
      existingRow &&
      String(existingRow.content_hash) === incomingContentHash &&
      Number(existingRow.is_deleted || 0) === 0
    ) {
      const convIdFast = Number(existingRow.id);
      const pendingStrikesRow = this.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = ? AND is_deleted = 0 AND (missing_strikes > 0 OR partial_missing_strikes > 0)"
        )
        .get(convIdFast) as Record<string, unknown>;
      const hasPendingStrikes = Number(pendingStrikesRow?.cnt || 0) > 0;

      const incomingHasSourceTs = normalizedMsgs.some((m) => m.timestamp_source === "source");
      let needsTsEnrichment = false;
      if (incomingHasSourceTs) {
        const existingCaptured = this.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = ? AND is_deleted = 0 AND timestamp_source = 'captured'"
          )
          .get(convIdFast) as Record<string, unknown>;
        needsTsEnrichment = Number(existingCaptured?.cnt || 0) > 0;
      }

      if (!hasPendingStrikes && !needsTsEnrichment) {
        this.db.exec("BEGIN IMMEDIATE;");
        try {
          this.db
            .prepare("UPDATE conversations SET last_seen_at = ?, sidebar_missing_strikes = 0 WHERE id = ?")
            .run(now, convIdFast);
          this.db
            .prepare("UPDATE messages SET last_seen_at = ? WHERE conversation_id = ? AND is_deleted = 0")
            .run(now, convIdFast);
          this.db.exec("COMMIT;");
        } catch (err) {
          rollbackQuietly(this.db);
          throw err;
        }
        // Compensation: content hash matched, but the on-disk folder may
        // be missing (e.g. an earlier writeFiles was interrupted after
        // COMMIT). Rewrite the disk files so rebuild_verify can see it.
        try {
          const folderRel = String(existingRow.folder_relpath || "");
          const absDir = folderRel
            ? review.resolveInsideArchive(this.getCtx(), folderRel)
            : null;
          const hasDiskFile =
            absDir !== null &&
            absDir !== path.resolve(this.archive_dir) &&
            fs.existsSync(path.join(absDir, "raw.json")) &&
            fs.existsSync(path.join(absDir, "conversation.md"));
          if (absDir !== null && absDir !== path.resolve(this.archive_dir) && !hasDiskFile) {
            const existingConv = this.getConversation(convIdFast, { eventsLimit: 1 });
            if (existingConv) {
              this.writeFiles({
                folder_relpath: existingConv.folder_relpath,
                platform: existingConv.platform,
                account_id: existingConv.account_id,
                external_id: existingConv.external_id,
                title: existingConv.title,
                url: existingConv.url,
                source_type: existingConv.source_type,
                model_name: existingConv.model_name,
                system_prompt: existingConv.system_prompt,
                custom_instructions: existingConv.custom_instructions,
                project_name: existingConv.project_name,
                model_params: existingConv.model_params,
                has_sensitive: existingConv.has_sensitive,
                sensitive_types: existingConv.sensitive_types,
                branches: existingConv.branches,
                created_at: existingConv.created_at,
                updated_at: existingConv.updated_at,
                last_seen_at: now,
                is_deleted: existingConv.is_deleted,
                deleted_at: existingConv.deleted_at,
                messages: existingConv.messages,
                deleted_messages: existingConv.deleted_messages,
              });
            }
          }
        } catch {
          // Non-fatal: rebuild review UI can still repair missing folders.
        }
        return {
          status: "unchanged",
          conversation_id: convIdFast,
          platform: platformKey,
          account_id: acctKey,
          folder_relpath: String(existingRow.folder_relpath),
          message_count: normalizedMsgs.length,
          has_sensitive: Number(existingRow.has_sensitive || 0) === 1,
          sensitive_types: parseJsonSafe<string[]>(existingRow.sensitive_types_json, []),
          branch_count: mergedBranches.length,
        };
      }
    }

    if (existingRow) {
      const convId = Number(existingRow.id);
      const prevActiveRows = this.db
        .prepare(
          "SELECT * FROM messages WHERE conversation_id = ? AND is_deleted = 0 ORDER BY seq ASC"
        )
        .all(convId) as Array<Record<string, unknown>>;
      const prevDeletedRows = this.db
        .prepare(
          "SELECT * FROM messages WHERE conversation_id = ? AND is_deleted = 1 ORDER BY deleted_at ASC, seq ASC"
        )
        .all(convId) as Array<Record<string, unknown>>;

      const prevMsgs = prevActiveRows.map(toStoredMessage);
      const deletedMsgs: DeletedMessageRecord[] = prevDeletedRows.map(toDeletedMessage);

      const prevByPlatformId = new Map<string, StoredMessage>();
      const prevQueuesByHash = new Map<string, StoredMessage[]>();
      const prevQueuesByLoose = new Map<string, StoredMessage[]>();
      for (const pm of prevMsgs) {
        if (pm.platform_msg_id) {
          prevByPlatformId.set(pm.platform_msg_id, pm);
        }
        const hList = prevQueuesByHash.get(pm.msg_hash) || [];
        hList.push(pm);
        prevQueuesByHash.set(pm.msg_hash, hList);

        const lKey = looseMatchKey(pm);
        const lList = prevQueuesByLoose.get(lKey) || [];
        lList.push(pm);
        prevQueuesByLoose.set(lKey, lList);
      }

      const matchedPrev = new Set<StoredMessage>();
      const matchedNextIndices = new Set<number>();
      const matchedPrevSeqByNextIdx = new Map<number, number>();
      let enrichedCount = 0;
      let editedCount = 0;
      let deletedCount = 0;
      let pendingDeletionStrikes = 0;

      const applyMatchedPrevious = (nm: StoredMessage, prev: StoredMessage) => {
        nm.first_seen_at = prev.first_seen_at || prev.created_at || now;
        nm.last_seen_at = now;
        nm.missing_strikes = 0;
        nm.partial_missing_strikes = 0;
        nm.pending_deletion = false;
        if (!nm.platform_msg_id && prev.platform_msg_id) {
          nm.platform_msg_id = prev.platform_msg_id;
        }
        if (!nm.model_name && prev.model_name) {
          nm.model_name = prev.model_name;
        }
        if ((!nm.citations || nm.citations.length === 0) && prev.citations && prev.citations.length > 0) {
          nm.citations = prev.citations;
        }
        if (prev.edited_at) nm.edited_at = prev.edited_at;
        if (prev.previous_versions && prev.previous_versions.length > 0) {
          nm.previous_versions = prev.previous_versions.slice(-MAX_PREVIOUS_VERSIONS);
        }
        // Upgrade "captured" -> "source" when official import or real platform API provides exact time;
        // NEVER downgrade an existing "source" timestamp to a "captured" one.
        if (prev.timestamp_source === "captured" && nm.timestamp_source === "source" && nm.created_at) {
          enrichedCount += 1;
          this.recordEvent({
            event_type: "timestamp_enriched",
            occurred_at: nm.created_at,
            conversation_id: convId,
            platform: platformKey,
            account_id: acctKey,
            conversation_title: cleanTitle,
            role: nm.role,
            speaker: nm.speaker,
            seq: nm.seq,
            content_preview: `以精確來源時間補齊：${prev.created_at} → ${nm.created_at}`,
          });
        } else if (prev.timestamp_source === "source" || nm.timestamp_source === "captured") {
          nm.created_at = prev.created_at;
          nm.timestamp_source = prev.timestamp_source;
        }
      };

      const recordEditOrStream = (nm: StoredMessage, prevSlot: StoredMessage) => {
        applyMatchedPrevious(nm, prevSlot);
        const elapsedMs = Math.abs(parseIsoMs(now) - parseIsoMs(prevSlot.last_seen_at || prevSlot.first_seen_at));
        const isStreamingGrowth =
          nm.role === "assistant" &&
          isPrefixContinuation(prevSlot.content_md, nm.content_md) &&
          (params.is_streaming || elapsedMs <= 120_000);

        if (isStreamingGrowth) {
          // Pure streaming continuation of the same assistant response: update text in-place without fake edit spam
          return;
        }

        nm.edited_at = now;
        const versions = [
          ...(prevSlot.previous_versions || []),
          {
            content_md: prevSlot.content_md,
            edited_at: now,
            msg_hash: prevSlot.msg_hash,
          },
        ];
        nm.previous_versions = versions.slice(-MAX_PREVIOUS_VERSIONS);
        editedCount += 1;
        this.recordEvent({
          event_type: "message_edited",
          occurred_at: now,
          last_seen_at: prevSlot.last_seen_at || prevSlot.first_seen_at,
          conversation_id: convId,
          platform: platformKey,
          account_id: acctKey,
          conversation_title: cleanTitle,
          role: nm.role,
          speaker: nm.speaker,
          seq: nm.seq,
          content_preview: safePreview(nm.content_md, 140),
          previous_content: prevSlot.content_md,
          new_content: nm.content_md,
        });
      };

      // Pass 0: stable platform_msg_id match (highest priority)
      normalizedMsgs.forEach((nm, idx) => {
        if (!nm.platform_msg_id) return;
        const prev = prevByPlatformId.get(nm.platform_msg_id);
        if (prev && !matchedPrev.has(prev)) {
          matchedPrev.add(prev);
          matchedNextIndices.add(idx);
          matchedPrevSeqByNextIdx.set(idx, prev.seq);
          if (prev.msg_hash !== nm.msg_hash) {
            recordEditOrStream(nm, prev);
          } else {
            applyMatchedPrevious(nm, prev);
          }
        }
      });

      // Pass 1a: exact msg_hash match
      normalizedMsgs.forEach((nm, idx) => {
        if (matchedNextIndices.has(idx)) return;
        const q = prevQueuesByHash.get(nm.msg_hash);
        if (q) {
          const prev = q.find((candidate) => !matchedPrev.has(candidate));
          if (prev) {
            matchedPrev.add(prev);
            matchedNextIndices.add(idx);
            matchedPrevSeqByNextIdx.set(idx, prev.seq);
            applyMatchedPrevious(nm, prev);
          }
        }
      });

      // Pass 1b: attachment-aware loose role+normalized-text+attachments match
      normalizedMsgs.forEach((nm, idx) => {
        if (matchedNextIndices.has(idx)) return;
        const q = prevQueuesByLoose.get(looseMatchKey(nm));
        if (q) {
          const prev = q.find((candidate) => !matchedPrev.has(candidate));
          if (prev) {
            matchedPrev.add(prev);
            matchedNextIndices.add(idx);
            matchedPrevSeqByNextIdx.set(idx, prev.seq);
            applyMatchedPrevious(nm, prev);
          }
        }
      });

      const mergeMode = params.merge_mode || "replace";
      const isAdditiveMerge = mergeMode === "merge_preserve" || mergeMode === "append_window";

      // Pass 2a: streaming prefix continuation match (even if seq shifted) — skip for additive imports
      if (!isAdditiveMerge) {
        normalizedMsgs.forEach((nm, idx) => {
          if (matchedNextIndices.has(idx)) return;
          if (nm.role !== "assistant") return;
          const candidate = prevMsgs.find(
            (pm) =>
              !matchedPrev.has(pm) &&
              pm.role === "assistant" &&
              (!pm.platform_msg_id || !nm.platform_msg_id || pm.platform_msg_id === nm.platform_msg_id) &&
              isPrefixContinuation(pm.content_md, nm.content_md)
          );
          if (candidate) {
            matchedPrev.add(candidate);
            matchedNextIndices.add(idx);
            matchedPrevSeqByNextIdx.set(idx, candidate.seq);
            recordEditOrStream(nm, candidate);
          }
        });
      }

      const unmatchedPrevBySeqRole = new Map<string, StoredMessage>();
      for (const pm of prevMsgs) {
        if (!matchedPrev.has(pm)) {
          unmatchedPrevBySeqRole.set(`${pm.seq}::${pm.role}`, pm);
        }
      }

      // Pass 2b: edits (same seq + role with shift/ID guard) and genuinely new additions
      const sameLength = normalizedMsgs.length === prevMsgs.length;
      normalizedMsgs.forEach((nm, idx) => {
        if (matchedNextIndices.has(idx)) return;
        const slotKey = `${nm.seq}::${nm.role}`;
        const prevSlot = isAdditiveMerge ? undefined : unmatchedPrevBySeqRole.get(slotKey);
        const idsConflict = Boolean(
          prevSlot &&
            prevSlot.platform_msg_id &&
            nm.platform_msg_id &&
            prevSlot.platform_msg_id !== nm.platform_msg_id
        );
        const prevNeighborAligned =
          idx === 0 || matchedPrevSeqByNextIdx.get(idx - 1) === (prevSlot ? prevSlot.seq - 1 : -99);
        const nextNeighborAligned =
          idx === normalizedMsgs.length - 1 ||
          matchedPrevSeqByNextIdx.get(idx + 1) === (prevSlot ? prevSlot.seq + 1 : -99);
        const hasRealNeighbor = normalizedMsgs.length > 1 && matchedPrevSeqByNextIdx.size > 0;
        const boundedSlot = sameLength || (hasRealNeighbor && prevNeighborAligned && nextNeighborAligned);

        if (prevSlot && !idsConflict && boundedSlot) {
          matchedPrev.add(prevSlot);
          unmatchedPrevBySeqRole.delete(slotKey);
          matchedNextIndices.add(idx);
          matchedPrevSeqByNextIdx.set(idx, prevSlot.seq);
          recordEditOrStream(nm, prevSlot);
        } else {
          this.recordEvent({
            event_type: "message_added",
            occurred_at: nm.created_at || now,
            conversation_id: convId,
            platform: platformKey,
            account_id: acctKey,
            conversation_title: cleanTitle,
            role: nm.role,
            speaker: nm.speaker,
            seq: nm.seq,
            content_preview: safePreview(nm.content_md, 140),
            new_content: nm.content_md,
          });
        }
      });

      // Detect partial / virtual-scrolled snapshots (Item B) & active streaming (Item A)
      const firstPrevUnmatchedWhileLaterMatched =
        prevMsgs.length >= 4 &&
        !matchedPrev.has(prevMsgs[0]) &&
        Array.from(matchedPrev).some((pm) => pm.seq >= 2);
      const sharpDropInCount =
        prevMsgs.length >= 4 && normalizedMsgs.length < Math.ceil(prevMsgs.length * 0.5);
      const isPartialSnapshot = Boolean(
        params.is_partial_snapshot ||
          params.is_streaming ||
          firstPrevUnmatchedWhileLaterMatched ||
          sharpDropInCount
      );

      // Pass 3: merge_mode protection (append_window / merge_preserve), partial-snapshot preservation, OR 2-strike deletion cooldown
      const cooldownStrikes = Math.max(
        1,
        params.deletion_cooldown_strikes ?? (sourceType === "import" ? 1 : 2)
      );

      let minIncomingMs = Number.POSITIVE_INFINITY;
      for (const nm of normalizedMsgs) {
        const tsMs = parseTimestampMs(nm.created_at);
        if (tsMs !== null && tsMs < minIncomingMs) minIncomingMs = tsMs;
      }

      const matchedPrevSeqs = Array.from(matchedPrev).map((pm) => pm.seq);
      const minMatchedPrevSeq = matchedPrevSeqs.length > 0 ? Math.min(...matchedPrevSeqs) : -1;
      const maxMatchedPrevSeq = matchedPrevSeqs.length > 0 ? Math.max(...matchedPrevSeqs) : -1;

      let finalActiveMsgs: StoredMessage[] = [...normalizedMsgs];
      const preservedPendingMsgs: StoredMessage[] = [];

      for (const pm of prevMsgs) {
        if (matchedPrev.has(pm)) continue;

        if (mergeMode === "merge_preserve") {
          // Discord official self-only package merge protection: never soft-delete unmatched existing messages
          preservedPendingMsgs.push(pm);
          continue;
        }

        if (mergeMode === "append_window") {
          // LINE incremental export protection: preserve older history (and any unmatched message) without false deletions
          const pmMs = parseTimestampMs(pm.created_at || pm.first_seen_at);
          if (pmMs === null || !Number.isFinite(minIncomingMs) || pmMs <= minIncomingMs) {
            preservedPendingMsgs.push(pm);
            continue;
          }
          // Even inside the window, LINE exports can omit messages or differ slightly — preserve without false deletion
          preservedPendingMsgs.push(pm);
          continue;
        }

        if (isPartialSnapshot) {
          // Only accumulate suspected-deletion strikes if the missing message sits strictly INSIDE
          // the currently visible viewport range (never for messages scrolled above or below the viewport).
          const insideVisibleSpan =
            !params.is_streaming &&
            matchedPrevSeqs.length >= 2 &&
            pm.seq > minMatchedPrevSeq &&
            pm.seq < maxMatchedPrevSeq;
          if (insideVisibleSpan) {
            preservedPendingMsgs.push({
              ...pm,
              partial_missing_strikes: (pm.partial_missing_strikes || 0) + 1,
              pending_deletion: true,
            });
            pendingDeletionStrikes += 1;
          } else {
            preservedPendingMsgs.push(pm);
          }
          continue;
        }

        // Full snapshot: if message already had suspected absence while scrolled, accelerate confirmation
        const partialBoost = (pm.partial_missing_strikes || 0) >= 1 ? 1 : 0;
        const nextStrikes = (pm.missing_strikes || 0) + 1 + partialBoost;
        if (nextStrikes < cooldownStrikes) {
          preservedPendingMsgs.push({
            ...pm,
            missing_strikes: nextStrikes,
            pending_deletion: true,
          });
          pendingDeletionStrikes += 1;
        } else {
          deletedMsgs.push({
            ...pm,
            missing_strikes: 0,
            partial_missing_strikes: 0,
            pending_deletion: false,
            deleted_at: now,
          });
          deletedCount += 1;
          this.recordEvent({
            event_type: "message_deleted",
            occurred_at: now,
            last_seen_at: pm.last_seen_at || pm.first_seen_at || pm.created_at,
            conversation_id: convId,
            platform: platformKey,
            account_id: acctKey,
            conversation_title: cleanTitle,
            role: pm.role,
            speaker: pm.speaker,
            seq: pm.seq,
            content_preview: safePreview(pm.content_md, 140),
            previous_content: pm.content_md,
          });
        }
      }

      if (preservedPendingMsgs.length > 0) {
        if (mergeMode === "merge_preserve" || mergeMode === "append_window") {
          const combined = [
            ...preservedPendingMsgs.map((msg, i) => ({
              tsMs: parseTimestampMs(msg.created_at || msg.first_seen_at) ?? Number.MAX_SAFE_INTEGER,
              tieGroup: 0,
              tieIdx: msg.seq ?? i,
              msg,
            })),
            ...normalizedMsgs.map((msg, i) => ({
              tsMs: parseTimestampMs(msg.created_at || msg.first_seen_at) ?? Number.MAX_SAFE_INTEGER,
              tieGroup: 1,
              tieIdx: i,
              msg,
            })),
          ];
          combined.sort((a, b) => a.tsMs - b.tsMs || a.tieGroup - b.tieGroup || a.tieIdx - b.tieIdx);
          finalActiveMsgs = combined.map((entry, idx) => ({
            ...entry.msg,
            seq: idx,
          }));
        } else {
          // Merge preserved messages back in sequence order so partial snapshots / cooldown holds never drop context
          const mergedWithOrder: Array<{ orderKey: number; subOrder: number; msg: StoredMessage }> = [];
          for (const pm of preservedPendingMsgs) {
            mergedWithOrder.push({ orderKey: pm.seq, subOrder: 0, msg: pm });
          }
          normalizedMsgs.forEach((nm, idx) => {
            const matchedPrevSeq = matchedPrevSeqByNextIdx.get(idx);
            const orderKey = matchedPrevSeq !== undefined ? matchedPrevSeq : prevMsgs.length + idx;
            mergedWithOrder.push({ orderKey, subOrder: 1, msg: nm });
          });
          mergedWithOrder.sort((a, b) => a.orderKey - b.orderKey || a.subOrder - b.subOrder);
          finalActiveMsgs = mergedWithOrder.map((entry, idx) => ({
            ...entry.msg,
            seq: idx,
          }));
        }
      }

      const finalContentHash = computeContentHash(finalActiveMsgs, metaBundle);
      const mergedSensitiveTypes = collectSensitiveTypes(
        finalActiveMsgs,
        deletedMsgs,
        mergedBranches,
        mergedSystemPrompt,
        mergedCustomInstructions
      );
      const hasSensitive = mergedSensitiveTypes.length > 0;

      const wasDeleted = Number(existingRow.is_deleted || 0) === 1;
      if (wasDeleted) {
        this.recordEvent({
          event_type: "conversation_restored",
          occurred_at: now,
          conversation_id: convId,
          platform: platformKey,
          account_id: acctKey,
          conversation_title: cleanTitle,
        });
      }

      // Preserve earliest created_at (e.g. if official import has earlier historical created_at)
      const existingCreated = String(existingRow.created_at || "");
      const mergedCreatedAt =
        sourceType === "import" && params.created_at && (!existingCreated || params.created_at < existingCreated)
          ? params.created_at
          : existingCreated || createdAt;
      const mergedUrl = url || String(existingRow.url || "");
      const mergedSourceType =
        String(existingRow.source_type) === "web" && sourceType === "import"
          ? "web+import"
          : String(existingRow.source_type) === "import" && sourceType === "web"
            ? "web+import"
            : sourceType;

      this.db.exec("BEGIN IMMEDIATE;");
      try {
        this.db
          .prepare(
            `UPDATE conversations
             SET account_id = ?, title = ?, url = ?, source_type = ?,
                 model_name = ?, system_prompt = ?, custom_instructions = ?, project_name = ?,
                 model_params_json = ?, has_sensitive = ?, sensitive_types_json = ?, branches_json = ?,
                 created_at = ?, updated_at = ?, last_seen_at = ?,
                 sidebar_missing_strikes = 0, is_deleted = 0, deleted_at = '',
                 message_count = ?, deleted_message_count = ?, content_hash = ?
             WHERE id = ?`
          )
          .run(
            acctKey,
            cleanTitle,
            mergedUrl,
            mergedSourceType,
            mergedModelName,
            mergedSystemPrompt,
            mergedCustomInstructions,
            mergedProjectName,
            JSON.stringify(mergedModelParams),
            hasSensitive ? 1 : 0,
            JSON.stringify(mergedSensitiveTypes),
            JSON.stringify(mergedBranches),
            mergedCreatedAt,
            updatedAt,
            now,
            finalActiveMsgs.length,
            deletedMsgs.length,
            finalContentHash,
            convId
          );

        this.replaceConversationMessages(convId, finalActiveMsgs, deletedMsgs);
        this.updateFts(
          convId,
          platformKey,
          acctKey,
          cleanTitle,
          finalActiveMsgs,
          deletedMsgs,
          mergedBranches,
          mergedSystemPrompt,
          {
            isNew: false,
            oldPlatform: String(existingRow.platform || platformKey),
            oldTitle: String(existingRow.title || ""),
          }
        );
        this.db.exec("COMMIT;");
      } catch (err) {
        rollbackQuietly(this.db);
        throw err;
      }

      this.writeFiles({
        folder_relpath: targetFolderRelpath,
        platform: platformKey,
        account_id: acctKey,
        external_id: extId,
        title: cleanTitle,
        url: mergedUrl,
        source_type: mergedSourceType,
        model_name: mergedModelName,
        system_prompt: mergedSystemPrompt,
        custom_instructions: mergedCustomInstructions,
        project_name: mergedProjectName,
        model_params: mergedModelParams,
        has_sensitive: hasSensitive,
        sensitive_types: mergedSensitiveTypes,
        branches: mergedBranches,
        created_at: mergedCreatedAt,
        updated_at: updatedAt,
        last_seen_at: now,
        is_deleted: false,
        deleted_at: "",
        messages: finalActiveMsgs,
        deleted_messages: deletedMsgs,
      });

      return {
        status: "updated",
        conversation_id: convId,
        platform: platformKey,
        account_id: acctKey,
        folder_relpath: targetFolderRelpath,
        message_count: finalActiveMsgs.length,
        enriched_timestamps: enrichedCount,
        deleted_detected: deletedCount,
        pending_deletion_strikes: pendingDeletionStrikes,
        partial_snapshot_detected: isPartialSnapshot,
        edited_detected: editedCount,
        has_sensitive: hasSensitive,
        sensitive_types: mergedSensitiveTypes,
        branch_count: mergedBranches.length,
      };
    }

    // Create brand-new conversation
    const createdSensitiveTypes = collectSensitiveTypes(
      normalizedMsgs,
      [],
      mergedBranches,
      mergedSystemPrompt,
      mergedCustomInstructions
    );
    const createdHasSensitive = createdSensitiveTypes.length > 0;

    let convId = 0;
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const insertRes = this.db
        .prepare(
          `INSERT INTO conversations
           (platform, account_id, external_id, title, url, source_type, model_name, system_prompt, custom_instructions, project_name, model_params_json, has_sensitive, sensitive_types_json, branches_json, created_at, updated_at, last_seen_at, sidebar_missing_strikes, is_deleted, deleted_at, message_count, deleted_message_count, folder_relpath, content_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, '', ?, 0, ?, ?)`
        )
        .run(
          platformKey,
          acctKey,
          extId,
          cleanTitle,
          url,
          sourceType,
          mergedModelName,
          mergedSystemPrompt,
          mergedCustomInstructions,
          mergedProjectName,
          JSON.stringify(mergedModelParams),
          createdHasSensitive ? 1 : 0,
          JSON.stringify(createdSensitiveTypes),
          JSON.stringify(mergedBranches),
          createdAt,
          updatedAt,
          now,
          normalizedMsgs.length,
          targetFolderRelpath,
          incomingContentHash
        );
      convId = Number(insertRes.lastInsertRowid);
      this.replaceConversationMessages(convId, normalizedMsgs, []);
      this.updateFts(
        convId,
        platformKey,
        acctKey,
        cleanTitle,
        normalizedMsgs,
        [],
        mergedBranches,
        mergedSystemPrompt,
        { isNew: true }
      );
      this.db.exec("COMMIT;");
    } catch (err) {
      rollbackQuietly(this.db);
      throw err;
    }

    this.recordEvent({
      event_type: "conversation_created",
      occurred_at: createdAt,
      conversation_id: convId,
      platform: platformKey,
      account_id: acctKey,
      conversation_title: cleanTitle,
      content_preview: `${normalizedMsgs.length} 則訊息`,
    });

    for (const m of normalizedMsgs) {
      this.recordEvent({
        event_type: "message_added",
        occurred_at: m.created_at || createdAt,
        conversation_id: convId,
        platform: platformKey,
        account_id: acctKey,
        conversation_title: cleanTitle,
        role: m.role,
        speaker: m.speaker,
        seq: m.seq,
        content_preview: safePreview(m.content_md, 140),
        new_content: m.content_md,
      });
    }

    this.writeFiles({
      folder_relpath: targetFolderRelpath,
      platform: platformKey,
      account_id: acctKey,
      external_id: extId,
      title: cleanTitle,
      url,
      source_type: sourceType,
      model_name: mergedModelName,
      system_prompt: mergedSystemPrompt,
      custom_instructions: mergedCustomInstructions,
      project_name: mergedProjectName,
      model_params: mergedModelParams,
      has_sensitive: createdHasSensitive,
      sensitive_types: createdSensitiveTypes,
      branches: mergedBranches,
      created_at: createdAt,
      updated_at: updatedAt,
      last_seen_at: now,
      is_deleted: false,
      deleted_at: "",
      messages: normalizedMsgs,
      deleted_messages: [],
    });

    return {
      status: "created",
      conversation_id: convId,
      platform: platformKey,
      account_id: acctKey,
      folder_relpath: targetFolderRelpath,
      message_count: normalizedMsgs.length,
      has_sensitive: createdHasSensitive,
      sensitive_types: createdSensitiveTypes,
      branch_count: mergedBranches.length,
    };
  }

  private replaceConversationMessages(
    convId: number,
    activeMsgs: StoredMessage[],
    deletedMsgs: DeletedMessageRecord[]
  ): void {
    this.db.prepare("DELETE FROM messages WHERE conversation_id = ?").run(convId);
    const ins = this.db.prepare(
      `INSERT INTO messages
       (conversation_id, seq, role, speaker, content_md, created_at, taipei_date, first_seen_at, last_seen_at, timestamp_source, platform_msg_id, model_name, citations_json, sensitive_tags_json, missing_strikes, partial_missing_strikes, edited_at, previous_versions_json, is_deleted, deleted_at, attachments_json, msg_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const m of activeMsgs) {
      const tDate = toTaipeiDate(m.created_at || m.first_seen_at) || "";
      ins.run(
        convId,
        m.seq,
        m.role,
        m.speaker,
        m.content_md,
        m.created_at,
        tDate,
        m.first_seen_at,
        m.last_seen_at || m.first_seen_at,
        m.timestamp_source,
        m.platform_msg_id || "",
        m.model_name || "",
        JSON.stringify(m.citations || []),
        JSON.stringify(m.sensitive_tags || []),
        m.missing_strikes || 0,
        m.partial_missing_strikes || 0,
        m.edited_at || "",
        JSON.stringify((m.previous_versions || []).slice(-MAX_PREVIOUS_VERSIONS)),
        0,
        "",
        JSON.stringify(m.attachments || []),
        m.msg_hash
      );
    }

    for (const dm of deletedMsgs) {
      const tDate = toTaipeiDate(dm.created_at || dm.first_seen_at) || "";
      ins.run(
        convId,
        dm.seq,
        dm.role,
        dm.speaker,
        dm.content_md,
        dm.created_at,
        tDate,
        dm.first_seen_at,
        dm.last_seen_at || dm.first_seen_at,
        dm.timestamp_source,
        dm.platform_msg_id || "",
        dm.model_name || "",
        JSON.stringify(dm.citations || []),
        JSON.stringify(dm.sensitive_tags || []),
        0,
        0,
        dm.edited_at || "",
        JSON.stringify((dm.previous_versions || []).slice(-MAX_PREVIOUS_VERSIONS)),
        1,
        dm.deleted_at,
        JSON.stringify(dm.attachments || []),
        dm.msg_hash
      );
    }
  }

  private deleteFtsRow(
    table: "conversations_fts" | "conversations_fts_trigram",
    convId: number,
    mappedRowId: number,
    hint?: { platform?: string; title?: string }
  ): void {
    if (mappedRowId > 0) {
      this.db.prepare(`DELETE FROM ${table} WHERE rowid = ?`).run(mappedRowId);
      return;
    }

    // Fast path for unmapped legacy DBs where rowid == convId
    const direct = this.db
      .prepare(`SELECT rowid, conversation_id FROM ${table} WHERE rowid = ?`)
      .get(convId) as { rowid?: number; conversation_id?: number } | undefined;
    if (direct && Number(direct.conversation_id) === convId) {
      this.db.prepare(`DELETE FROM ${table} WHERE rowid = ?`).run(convId);
      return;
    }

    // Narrow FTS5 MATCH probe for unmapped rows whose rowid drifted after prior updates
    const safePlat = /^[a-z0-9_]+$/.test(hint?.platform || "") ? hint!.platform! : "";
    const cleanTitle = stripSnippetSentinels(String(hint?.title || "")).replace(/"/g, " ").trim();
    if (safePlat && cleanTitle) {
      let matchQuery = "";
      if (table === "conversations_fts") {
        const words = (cleanTitle.match(/[a-zA-Z0-9_]{2,}/g) || [])
          .sort((a, b) => b.length - a.length)
          .slice(0, 3);
        if (words.length > 0) {
          matchQuery = `platform : "${safePlat}" AND ${words.map((w) => `title : "${w}"`).join(" AND ")}`;
        }
      } else {
        const compact = cleanTitle.replace(/\s+/g, " ").trim();
        if (compact.length >= 3) {
          const chunk = compact.slice(0, Math.min(8, compact.length)).replace(/"/g, "");
          if (chunk.length >= 3) {
            matchQuery = `platform : "${safePlat}" AND title : "${chunk}"`;
          }
        }
      }
      if (matchQuery) {
        try {
          const candidates = this.db
            .prepare(`SELECT rowid, conversation_id FROM ${table} WHERE ${table} MATCH ?`)
            .all(matchQuery) as Array<{ rowid?: number; conversation_id?: number }>;
          const matchedRowIds = candidates
            .filter((r) => Number(r.conversation_id) === convId && Number(r.rowid) > 0)
            .map((r) => Number(r.rowid));
          if (matchedRowIds.length > 0) {
            const delStmt = this.db.prepare(`DELETE FROM ${table} WHERE rowid = ?`);
            for (const rid of matchedRowIds) delStmt.run(rid);
            return;
          }
        } catch {
          // Ignore FTS query syntax errors on unusual titles and fall back safely
        }
      }
    }

    // Guaranteed-correct fallback if unmapped and hint did not locate the row
    this.db.prepare(`DELETE FROM ${table} WHERE conversation_id = ?`).run(convId);
  }

  private updateFts(
    convId: number,
    platform: string,
    accountId: string,
    title: string,
    activeMsgs: StoredMessage[],
    deletedMsgs: DeletedMessageRecord[],
    branches: ConversationBranch[] = [],
    systemPrompt = "",
    options?: { isNew?: boolean; oldPlatform?: string; oldTitle?: string }
  ): void {
    if (this.skip_fts_index) return;
    const safeTitle = stripSnippetSentinels(title);
    const branchTexts = branches.flatMap((b) => b.messages.map((bm) => bm.content_md));
    const assetHashes = new Set<string>();
    for (const m of activeMsgs) {
      for (const a of m.attachments || []) {
        if (a?.sha256) assetHashes.add(a.sha256);
      }
    }
    for (const dm of deletedMsgs) {
      for (const a of dm.attachments || []) {
        if (a?.sha256) assetHashes.add(a.sha256);
      }
    }
    const ocrTexts: string[] = [];
    if (assetHashes.size > 0) {
      const hashList = Array.from(assetHashes).slice(0, 200);
      const placeholders = hashList.map(() => "?").join(",");
      const ocrRows = this.db
        .prepare(`SELECT ocr_text FROM assets WHERE sha256 IN (${placeholders}) AND ocr_text != ''`)
        .all(...hashList) as Array<{ ocr_text?: string }>;
      for (const r of ocrRows) {
        if (r.ocr_text) ocrTexts.push(String(r.ocr_text));
      }
    }
    const fullText = stripSnippetSentinels(
      [
        systemPrompt,
        ...activeMsgs.map((m) => m.content_md),
        ...deletedMsgs.map((m) => m.content_md),
        ...branchTexts,
        ...ocrTexts,
      ]
        .filter(Boolean)
        .join("\n\n")
    );

    if (!options?.isNew) {
      const mapRow = this.db
        .prepare("SELECT fts_rowid, trigram_rowid FROM fts_row_map WHERE conversation_id = ?")
        .get(convId) as { fts_rowid?: number; trigram_rowid?: number } | undefined;
      const hint = {
        platform: options?.oldPlatform || platform,
        title: options?.oldTitle || safeTitle,
      };
      this.deleteFtsRow("conversations_fts", convId, Number(mapRow?.fts_rowid || 0), hint);
      this.deleteFtsRow("conversations_fts_trigram", convId, Number(mapRow?.trigram_rowid || 0), hint);
    }

    const ftsRes = this.db
      .prepare(
        "INSERT INTO conversations_fts (conversation_id, platform, account_id, title, full_text) VALUES (?, ?, ?, ?, ?)"
      )
      .run(convId, platform, accountId, safeTitle, fullText);
    const triRes = this.db
      .prepare(
        "INSERT INTO conversations_fts_trigram (conversation_id, platform, account_id, title, full_text) VALUES (?, ?, ?, ?, ?)"
      )
      .run(convId, platform, accountId, safeTitle, fullText);

    this.db
      .prepare(
        `INSERT INTO fts_row_map (conversation_id, fts_rowid, trigram_rowid)
         VALUES (?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET
           fts_rowid = excluded.fts_rowid,
           trigram_rowid = excluded.trigram_rowid`
      )
      .run(convId, Number(ftsRes.lastInsertRowid), Number(triRes.lastInsertRowid));
  }

  private writeFiles(conv: WriteFilesInput): void {
    writeConversationFiles(
      { db: this.db, archive_dir: this.archive_dir, save_raw_json: this.save_raw_json },
      conv
    );
  }

  softDeleteConversation(
    convId: number,
    reason?: string
  ): (StoredConversation & { events: AuditEvent[] }) | null {
    if (this.is_read_only) throw new Error("ArchiveStorage is opened in read-only mode");
    const existing = this.getConversation(convId);
    if (!existing) return null;
    if (!existing.is_deleted) {
      const now = utcNowIso();
      this.db
        .prepare(
          "UPDATE conversations SET is_deleted = 1, deleted_at = ?, sidebar_missing_strikes = 0 WHERE id = ?"
        )
        .run(now, convId);
      const preview =
        reason === "sidebar_reconcile"
          ? `偵測到平台側邊欄已移除整篇對話，自動軟刪除（原含 ${existing.message_count} 則訊息）`
          : `軟刪除整篇對話（原含 ${existing.message_count} 則訊息）`;
      this.recordEvent({
        event_type: "conversation_deleted",
        occurred_at: now,
        last_seen_at: existing.last_seen_at || existing.updated_at,
        conversation_id: existing.id,
        platform: existing.platform,
        account_id: existing.account_id,
        conversation_title: existing.title,
        content_preview: preview,
      });
      this.writeFiles({ ...existing, is_deleted: true, deleted_at: now });
    }
    return this.getConversation(convId);
  }

  reconcilePlatformConversations(params: ReconcileSidebarParams): ReconcileSidebarResult {
    const platformKey = (params.platform || "").trim().toLowerCase();
    const acctKey = sanitizeAccountId(params.account_id);
    const threshold = Math.max(1, Math.round(params.threshold ?? 2));
    const sidebarComplete = params.sidebar_complete === true;
    const visibleSet = new Set(
      (params.visible_external_ids || []).map((id) => String(id || "").trim()).filter(Boolean)
    );

    if (params.is_filtered) {
      return {
        platform: platformKey,
        account_id: acctKey,
        checked: 0,
        present: 0,
        pending_missing: 0,
        auto_deleted: 0,
        protected_older: 0,
        window_bounded: !sidebarComplete,
        deleted_ids: [],
        skipped: true,
        reason: "sidebar_filtered",
      };
    }

    if (params.is_collapsed) {
      return {
        platform: platformKey,
        account_id: acctKey,
        checked: 0,
        present: 0,
        pending_missing: 0,
        auto_deleted: 0,
        protected_older: 0,
        window_bounded: !sidebarComplete,
        deleted_ids: [],
        skipped: true,
        reason: "sidebar_collapsed",
      };
    }

    if (!platformKey || visibleSet.size === 0) {
      return {
        platform: platformKey,
        account_id: acctKey,
        checked: 0,
        present: 0,
        pending_missing: 0,
        auto_deleted: 0,
        protected_older: 0,
        window_bounded: !sidebarComplete,
        deleted_ids: [],
        skipped: true,
        reason: visibleSet.size === 0 ? "empty_visible_list" : "missing_platform",
      };
    }

    const activeConvs = this.db
      .prepare(
        `SELECT id, external_id, updated_at, last_seen_at, sidebar_missing_strikes
         FROM conversations
         WHERE platform = ? AND account_id = ? AND is_deleted = 0
           AND source_type IN ('web', 'web+import')
         ORDER BY COALESCE(NULLIF(last_seen_at, ''), updated_at) DESC, id DESC`
      )
      .all(platformKey, acctKey) as Array<Record<string, unknown>>;

    const now = utcNowIso();
    let present = 0;
    let pendingMissing = 0;
    let autoDeleted = 0;
    let protectedOlder = 0;
    const deletedIds: number[] = [];

    const markSeenStmt = this.db.prepare(
      "UPDATE conversations SET last_seen_at = ?, sidebar_missing_strikes = 0 WHERE id = ?"
    );
    const bumpStrikeStmt = this.db.prepare(
      "UPDATE conversations SET sidebar_missing_strikes = ? WHERE id = ?"
    );

    // Pass 1: Identify matched visible conversations & compute the oldest visible anchor timestamp
    const matchedIndices = new Set<number>();
    let windowOldestTs = "";
    let windowOldestId = Number.MAX_SAFE_INTEGER;

    activeConvs.forEach((row, idx) => {
      const extId = String(row.external_id || "");
      if (visibleSet.has(extId)) {
        matchedIndices.add(idx);
        const effTs = String(row.last_seen_at || row.updated_at || "");
        const rowId = Number(row.id);
        if (
          !windowOldestTs ||
          effTs < windowOldestTs ||
          (effTs === windowOldestTs && rowId < windowOldestId)
        ) {
          windowOldestTs = effTs;
          windowOldestId = rowId;
        }
        markSeenStmt.run(now, rowId);
        present += 1;
      }
    });

    // Safety guard: when the sidebar is NOT completely loaded, never strike anything if zero visible IDs match our DB
    if (!sidebarComplete && present === 0) {
      return {
        platform: platformKey,
        account_id: acctKey,
        checked: 0,
        present: 0,
        pending_missing: 0,
        auto_deleted: 0,
        protected_older: activeConvs.length,
        window_bounded: true,
        deleted_ids: [],
        skipped: true,
        reason: "no_matched_anchor_in_window",
      };
    }

    // Pass 2: Evaluate absence ONLY within the safe visible window (or full list if sidebar_complete=true)
    const maxWindowRank = Math.max(visibleSet.size, 1);
    let evaluatedCount = present;

    activeConvs.forEach((row, idx) => {
      if (matchedIndices.has(idx)) return;
      const convId = Number(row.id);

      if (!sidebarComplete) {
        const effTs = String(row.last_seen_at || row.updated_at || "");
        const isOlderThanVisibleWindow =
          !windowOldestTs ||
          effTs < windowOldestTs ||
          (effTs === windowOldestTs && convId < windowOldestId);
        const outsideTopVisibleCount = idx >= maxWindowRank;

        if (isOlderThanVisibleWindow || outsideTopVisibleCount) {
          // Conversation is older than the lowest visible sidebar item (lazy-loaded below the fold) -> protect!
          protectedOlder += 1;
          return;
        }
      }

      evaluatedCount += 1;
      const nextStrikes = Number(row.sidebar_missing_strikes || 0) + 1;
      if (nextStrikes >= threshold) {
        this.softDeleteConversation(convId, "sidebar_reconcile");
        autoDeleted += 1;
        deletedIds.push(convId);
      } else {
        bumpStrikeStmt.run(nextStrikes, convId);
        pendingMissing += 1;
      }
    });

    return {
      platform: platformKey,
      account_id: acctKey,
      checked: evaluatedCount,
      present,
      pending_missing: pendingMissing,
      auto_deleted: autoDeleted,
      protected_older: protectedOlder,
      window_bounded: !sidebarComplete,
      deleted_ids: deletedIds,
    };
  }

  restoreConversation(convId: number): (StoredConversation & { events: AuditEvent[] }) | null {
    if (this.is_read_only) throw new Error("ArchiveStorage is opened in read-only mode");
    const existing = this.getConversation(convId);
    if (!existing) return null;
    if (existing.is_deleted) {
      const now = utcNowIso();
      this.db
        .prepare(
          "UPDATE conversations SET is_deleted = 0, deleted_at = '', sidebar_missing_strikes = 0, last_seen_at = ? WHERE id = ?"
        )
        .run(now, convId);
      this.recordEvent({
        event_type: "conversation_restored",
        occurred_at: now,
        conversation_id: existing.id,
        platform: existing.platform,
        account_id: existing.account_id,
        conversation_title: existing.title,
        content_preview: `已還原對話（含 ${existing.message_count} 則訊息）`,
      });
      this.writeFiles({ ...existing, is_deleted: false, deleted_at: "" });
    }
    return this.getConversation(convId);
  }

  // ==================== Delegated Queries, Events & Stats ====================

  listConversations(options: Parameters<typeof queries.listConversations>[1]) {
    return queries.listConversations(this.getCtx(), options);
  }

  getConversation(
    convId: number,
    options?: { eventsLimit?: number; eventsOffset?: number }
  ) {
    return queries.getConversation(this.getCtx(), convId, options);
  }

  listEvents(options?: Parameters<typeof queries.listEvents>[1]) {
    return queries.listEvents(this.getCtx(), options);
  }

  exportEventsJsonl(options?: Parameters<typeof queries.exportEventsJsonl>[1]) {
    return queries.exportEventsJsonl(this.getCtx(), options);
  }

  getStats() {
    return queries.getStats(this.getCtx());
  }

  // ==================== Delegated Rebuild, Metadata & Maintenance ====================

  indexAssetRecord(rec: Parameters<typeof maintenance.indexAssetRecord>[1]) {
    return maintenance.indexAssetRecord(this.getCtx(), rec);
  }

  importRebuiltConversation(
    conv: Parameters<typeof maintenance.importRebuiltConversation>[1],
    options?: Parameters<typeof maintenance.importRebuiltConversation>[2]
  ) {
    return maintenance.importRebuiltConversation(this.getCtx(), conv, options);
  }

  /** Batch-transaction helpers for temp rebuild DBs (see rebuild.ts). */
  beginRebuildBatch(): void {
    if (!this.db.isTransaction) this.db.exec("BEGIN IMMEDIATE;");
  }

  endRebuildBatch(): void {
    if (this.db.isTransaction) this.db.exec("COMMIT;");
  }

  importRebuiltConversationInBatch(
    conv: Parameters<typeof maintenance.importRebuiltConversation>[1]
  ): number {
    this.db.exec("SAVEPOINT rebuild_conv;");
    try {
      const id = maintenance.importRebuiltConversation(this.getCtx(), conv, {
        manageTransaction: false,
      });
      this.db.exec("RELEASE rebuild_conv;");
      return id;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK TO rebuild_conv;");
        this.db.exec("RELEASE rebuild_conv;");
      } catch {
        // Outer batch rollback in caller handles catastrophic failure.
      }
      throw err;
    }
  }

  importRebuiltAuditEvents(
    events: PersistedAuditEvent[],
    onProgress?: Parameters<typeof maintenance.importRebuiltAuditEvents>[2]
  ) {
    return maintenance.importRebuiltAuditEvents(this.getCtx(), events, onProgress);
  }

  importRebuiltUserMetadata(input: {
    life_stages: PersistedLifeStage[];
    people: PersistedPerson[];
  }) {
    return maintenance.importRebuiltUserMetadata(this.getCtx(), input);
  }

  exportLifeStagesForMetadata(): PersistedLifeStage[] {
    return maintenance.exportLifeStagesForMetadata(this.getCtx());
  }

  exportPeopleForMetadata(): PersistedPerson[] {
    return maintenance.exportPeopleForMetadata(this.getCtx());
  }

  getRebuildComparisonSnapshot(
    onProgress?: Parameters<typeof maintenance.getRebuildComparisonSnapshot>[1]
  ) {
    return maintenance.getRebuildComparisonSnapshot(this.getCtx(), onProgress);
  }

  /** First differing audit event vs another storage, for verify details. */
  firstAuditEventDifference(other: ArchiveStorage): string | null {
    return maintenance.firstAuditEventDifference(this.getCtx(), other.getCtx());
  }

  recordRawImport(rec: Omit<RawImportRecord, "id">): RawImportRecord {
    return maintenance.recordRawImport(this.getCtx(), rec);
  }

  listRawImports(limit = 50): RawImportRecord[] {
    return maintenance.listRawImports(this.getCtx(), limit);
  }

  getRawImport(id: number): RawImportRecord | null {
    return maintenance.getRawImport(this.getCtx(), id);
  }

  updateRawImportReparsed(
    id: number,
    updates: Parameters<typeof maintenance.updateRawImportReparsed>[2]
  ): RawImportRecord | null {
    return maintenance.updateRawImportReparsed(this.getCtx(), id, updates);
  }

  getRawImportsSha256Map(): Map<string, string> {
    return maintenance.getRawImportsSha256Map(this.getCtx());
  }

  hasRawImportSha256(sha256: string): boolean {
    return maintenance.hasRawImportSha256(this.getCtx(), sha256);
  }

  getConversationFolderRelpaths(filter?: { platform?: string; account_id?: string }): string[] {
    return maintenance.getConversationFolderRelpaths(this.getCtx(), filter);
  }

  recordExtensionVersion(version: string): void {
    return maintenance.recordExtensionVersion(this.getCtx(), version);
  }

  getLatestExtensionVersion(): { version: string; recorded_at: string } | null {
    return maintenance.getLatestExtensionVersion(this.getCtx());
  }

  recordMaintenanceRun(input: Parameters<typeof maintenance.recordMaintenanceRun>[1]): MaintenanceRunRecord {
    return maintenance.recordMaintenanceRun(this.getCtx(), input);
  }

  getLatestMaintenanceRuns(): Record<string, MaintenanceRunRecord> {
    return maintenance.getLatestMaintenanceRuns(this.getCtx());
  }

  listMaintenanceRuns(limit = 30): MaintenanceRunRecord[] {
    return maintenance.listMaintenanceRuns(this.getCtx(), limit);
  }

  recordAdapterEvent(input: Parameters<typeof maintenance.recordAdapterEvent>[1]): void {
    return maintenance.recordAdapterEvent(this.getCtx(), input);
  }

  getCollectionHealth(options?: Parameters<typeof maintenance.getCollectionHealth>[1]) {
    return maintenance.getCollectionHealth(this.getCtx(), options);
  }

  // ==================== Delegated Life Stages & People ====================

  listLifeStages(): LifeStageRecord[] {
    return peopleStages.listLifeStages(this.getCtx());
  }

  getLifeStage(id: number): LifeStageRecord | null {
    return peopleStages.getLifeStage(this.getCtx(), id);
  }

  createLifeStage(input: Parameters<typeof peopleStages.createLifeStage>[1]): LifeStageRecord {
    return peopleStages.createLifeStage(this.getCtx(), input);
  }

  updateLifeStage(
    id: number,
    input: Parameters<typeof peopleStages.updateLifeStage>[2]
  ): LifeStageRecord | null {
    return peopleStages.updateLifeStage(this.getCtx(), id, input);
  }

  deleteLifeStage(id: number): boolean {
    return peopleStages.deleteLifeStage(this.getCtx(), id);
  }

  listPeople(): PersonRecord[] {
    return peopleStages.listPeople(this.getCtx());
  }

  createPerson(input: Parameters<typeof peopleStages.createPerson>[1]): PersonRecord {
    return peopleStages.createPerson(this.getCtx(), input);
  }

  updatePerson(
    id: number,
    input: Parameters<typeof peopleStages.updatePerson>[2]
  ): PersonRecord | null {
    return peopleStages.updatePerson(this.getCtx(), id, input);
  }

  deletePerson(id: number): boolean {
    return peopleStages.deletePerson(this.getCtx(), id);
  }

  reclassifySelfSpeaker(input: Parameters<typeof peopleStages.reclassifySelfSpeaker>[1]) {
    return peopleStages.reclassifySelfSpeaker(this.getCtx(), input);
  }

  getPeopleSuggestions(limit = 20): SpeakerSuggestion[] {
    return peopleStages.getPeopleSuggestions(this.getCtx(), limit);
  }

  getThirdPartyPrivacyNames(): string[] {
    return peopleStages.getThirdPartyPrivacyNames(this.getCtx());
  }

  // ==================== Delegated Timeline, Memories & Shards ====================

  countTimelineDays(options?: Parameters<typeof timelineMemories.countTimelineDays>[1]): number {
    return timelineMemories.countTimelineDays(this.getCtx(), options);
  }

  listTimelineDays(
    options?: Parameters<typeof timelineMemories.listTimelineDays>[1]
  ): TimelineDaySummary[] {
    return timelineMemories.listTimelineDays(this.getCtx(), options);
  }

  getTimelineMessages(options: Parameters<typeof timelineMemories.getTimelineMessages>[1]) {
    return timelineMemories.getTimelineMessages(this.getCtx(), options);
  }

  getOnThisDayMemories(dateStr?: string) {
    return timelineMemories.getOnThisDayMemories(this.getCtx(), dateStr);
  }

  getAvailableArchiveYears(): number[] {
    return timelineMemories.getAvailableArchiveYears(this.getCtx());
  }

  listActiveConversationsForViewerShards() {
    return timelineMemories.listActiveConversationsForViewerShards(this.getCtx());
  }

  listMessagesForTaipeiDateRange(startDate: string, endDate: string) {
    return timelineMemories.listMessagesForTaipeiDateRange(this.getCtx(), startDate, endDate);
  }

  // ==================== Delegated Corpus, Merge, OCR, Embeddings & Analytics ====================

  async streamCorpusJsonl(
    writable: Writable,
    options?: Parameters<typeof corpusAnalytics.streamCorpusJsonl>[2]
  ) {
    return corpusAnalytics.streamCorpusJsonl(this.getCtx(), writable, options);
  }

  exportCorpusJsonl(options?: Parameters<typeof corpusAnalytics.exportCorpusJsonl>[1]) {
    return corpusAnalytics.exportCorpusJsonl(this.getCtx(), options);
  }

  listExternalIds(platform: string, accountId?: string): string[] {
    return corpusAnalytics.listExternalIds(this.getCtx(), platform, accountId);
  }

  listExternalConversationMeta(platform: string, accountId?: string) {
    return corpusAnalytics.listExternalConversationMeta(this.getCtx(), platform, accountId);
  }

  mergeConversations(sourceId: number, targetId: number) {
    return corpusAnalytics.mergeConversations(this.getCtx(), sourceId, targetId);
  }

  linkRelatedConversations(idA: number, idB: number) {
    return corpusAnalytics.linkRelatedConversations(this.getCtx(), idA, idB);
  }

  findDuplicateOrSimilarConversations(limit = 40) {
    return this.cachedRead(`duplicates:${limit}`, 30_000, () =>
      corpusAnalytics.findDuplicateOrSimilarConversations(this.getCtx(), limit)
    );
  }

  compareConversations(idA: number, idB: number) {
    return review.compareConversations(this.getCtx(), idA, idB);
  }

  ignoreDuplicatePair(idA: number, idB: number) {
    return review.ignoreDuplicatePair(this.getCtx(), idA, idB);
  }

  getRebuildReviewDetails() {
    return this.cachedRead("rebuild-review", 30_000, () =>
      review.getRebuildReviewDetails(this.getCtx())
    );
  }

  repairMissingConversationFolders(conversationIds: number[]) {
    const result = review.repairMissingConversationFolders(this.getCtx(), conversationIds);
    this.clearReadCache();
    return result;
  }

  repairAuditSurrogates() {
    const result = review.repairAuditSurrogates(this.getCtx());
    this.clearReadCache();
    return result;
  }

  listPendingOcrAssets(limit = 50) {
    return corpusAnalytics.listPendingOcrAssets(this.getCtx(), limit);
  }

  updateAssetOcr(sha256: string, ocrText: string, status: string): number {
    return corpusAnalytics.updateAssetOcr(this.getCtx(), sha256, ocrText, status);
  }

  saveConversationEmbedding(
    input: Parameters<typeof corpusAnalytics.saveConversationEmbedding>[1]
  ): void {
    return corpusAnalytics.saveConversationEmbedding(this.getCtx(), input);
  }

  listConversationEmbeddings(model?: string) {
    return corpusAnalytics.listConversationEmbeddings(this.getCtx(), model);
  }

  listConversationsForEmbedding(model: string, limit = 200) {
    return corpusAnalytics.listConversationsForEmbedding(this.getCtx(), model, limit);
  }

  listAllConversationIndexEntries() {
    return corpusAnalytics.listAllConversationIndexEntries(this.getCtx());
  }

  getAnalytics(options?: { start_date?: string; end_date?: string }) {
    const key = `analytics:${options?.start_date || ""}:${options?.end_date || ""}`;
    return this.cachedRead(key, 30_000, () =>
      corpusAnalytics.getAnalytics(this.getCtx(), options)
    );
  }
}
