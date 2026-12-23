import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cors from "cors";
import express from "express";
import multer from "multer";
import {
  migrateArchiveDirectory,
  repairReplica,
  streamArchiveBackupZip,
  verifyEncryptedBackupDecrypt,
} from "./src/backup.ts";
import {
  archiveDirSourceLabel,
  CONFIG_PATH,
  detectArchiveDirMismatch,
  isLoopbackHttpUrl,
  loadConfig,
  loadConfigWithMeta,
  saveConfig,
} from "./src/config.ts";
import type { AppConfig, ArchiveDirSource, MirrorDbPolicy } from "./src/config.ts";
import { hybridSearch, reindexConversationEmbeddings } from "./src/embeddings.ts";
import { importArchiveFile } from "./src/importers.ts";
import { InboxWatcher, resolveInboxDir } from "./src/inbox.ts";
import { scanPendingAssetsForOcr } from "./src/ocr.ts";
import {
  assertSqliteFts5Available,
  checkMinimumNodeVersion,
} from "./src/runtime_check.ts";
import { MaintenanceScheduler, MIN_COMPATIBLE_EXTENSION_VERSION } from "./src/scheduler.ts";
import { ARCHIVE_SCHEMA_VERSION } from "./src/schema_doc.ts";
import { writeOfflineViewerAsync } from "./src/static_viewer.ts";
import { ArchiveStorage, utcNowIso } from "./src/storage.ts";
import { resolveRealPathInside } from "./src/storage/utils.ts";
import { probeSharpAtStartup } from "./src/storage/sharp_loader.ts";
import type { ChannelType, MessageInput, UpsertConversationParams } from "./src/storage.ts";
import { todayTaipei } from "./src/time.ts";
import { APP_VERSION } from "./src/version.ts";
import { createPreChangeSnapshot } from "./src/versioning.ts";
import { DesktopWatcherManager } from "./src/watchers.ts";
import { checkIntegrityAsync } from "./src/workers/task_worker.ts";
import {
  getYearlyReviewPath,
  listGeneratedReviewYears,
  writeYearlyReviewHtml,
} from "./src/yearly_review.ts";

export { assertSqliteFts5Available, checkMinimumNodeVersion };

export { APP_VERSION };

function verifyNodeRuntime(): void {
  const chk = checkMinimumNodeVersion(process.versions.node);
  if (!chk.ok) {
    console.error(
      `[Life Archive] 需要 Node.js >= ${chk.required}（目前為 ${chk.current}），否則內建 node:sqlite 無法啟用 FTS5 全文檢索。`
    );
    process.exit(1);
  }
  assertSqliteFts5Available();
}

function isLoopbackHost(host: string): boolean {
  const h = (host || "").trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

export function isAllowedHostHeader(
  rawHostHeader: string | undefined,
  expectedPortOrStrict: number | boolean
): boolean {
  if (expectedPortOrStrict === false) return true;
  if (!rawHostHeader) return false;
  const trimmed = rawHostHeader.trim().toLowerCase();
  let hostOnly = trimmed;
  let portPart = "";
  const ipv6Match = /^\[([^\]]+)\](?::(\d+))?$/.exec(trimmed);
  if (ipv6Match) {
    hostOnly = ipv6Match[1];
    portPart = ipv6Match[2] || "";
  } else {
    const colonIdx = trimmed.lastIndexOf(":");
    if (colonIdx > 0 && /^\d+$/.test(trimmed.slice(colonIdx + 1))) {
      hostOnly = trimmed.slice(0, colonIdx);
      portPart = trimmed.slice(colonIdx + 1);
    }
  }
  const isLoop = hostOnly === "127.0.0.1" || hostOnly === "localhost" || hostOnly === "::1";
  if (!isLoop) return false;
  if (typeof expectedPortOrStrict === "number" && expectedPortOrStrict > 0) {
    return portPart === String(expectedPortOrStrict);
  }
  return true;
}

function extractExtensionId(origin: string): string | null {
  const match = /^chrome-extension:\/\/([a-z0-9_-]{8,64})$/i.exec(origin.trim());
  return match ? match[1].toLowerCase() : null;
}

function isAllowedLoopbackOrigin(origin: string): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin.trim());
}

function safeTimingEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sanitizeIncomingMessages(rawMessages: unknown): MessageInput[] {
  if (!Array.isArray(rawMessages)) return [];
  return rawMessages
    .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"))
    .map((m) => {
      const cleanAtts = Array.isArray(m.attachments)
        ? (m.attachments as Array<Record<string, unknown>>)
            .filter((a) => Boolean(a && typeof a === "object"))
            .map((a) => ({
              // Security: NEVER allow untrusted HTTP callers to specify local_path
              data_url: typeof a.data_url === "string" ? a.data_url : undefined,
              mime: typeof a.mime === "string" ? a.mime : undefined,
              filename: typeof a.filename === "string" ? a.filename : undefined,
              alt: typeof a.alt === "string" ? a.alt : undefined,
              original_url: typeof a.original_url === "string" ? a.original_url : undefined,
              relpath: typeof a.relpath === "string" ? a.relpath : undefined,
              sha256: typeof a.sha256 === "string" ? a.sha256 : undefined,
            }))
        : undefined;
      return {
        role: typeof m.role === "string" ? m.role : undefined,
        speaker: typeof m.speaker === "string" ? m.speaker : undefined,
        content: typeof m.content === "string" ? m.content : undefined,
        content_md: typeof m.content_md === "string" ? m.content_md : undefined,
        created_at: typeof m.created_at === "string" ? m.created_at : undefined,
        timestamp_source:
          m.timestamp_source === "source" || m.timestamp_source === "captured"
            ? m.timestamp_source
            : undefined,
        platform_msg_id: typeof m.platform_msg_id === "string" ? m.platform_msg_id : undefined,
        model_name: typeof m.model_name === "string" ? m.model_name : undefined,
        citations: Array.isArray(m.citations) ? (m.citations as MessageInput["citations"]) : undefined,
        attachments: cleanAtts,
      };
    });
}

function parsePathList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map((s) => String(s || "").trim())
      .filter((s) => Boolean(s) && !s.includes("\0"));
  }
  if (typeof raw === "string") {
    return raw
      .split(/[\r\n]+/)
      .map((s) => s.trim())
      .filter((s) => Boolean(s) && !s.includes("\0"));
  }
  return [];
}

export function createApp(options?: {
  config?: AppConfig;
  configPath?: string;
  storage?: ArchiveStorage;
  watcherMgr?: DesktopWatcherManager;
  host?: string;
  port?: number;
  enableWatcher?: boolean;
  strictLoopback?: boolean;
  projectRoot?: string;
  archiveDirSource?: ArchiveDirSource;
  onAfterMigrationPhase1?: () => void | Promise<void>;
  onShutdownRequest?: () => void;
}) {
  const configPath = options?.configPath || CONFIG_PATH;
  const loadedMeta = options?.config
    ? { config: options.config, archive_dir_source: options.archiveDirSource || ("config_file" as ArchiveDirSource) }
    : loadConfigWithMeta(configPath, { projectRoot: options?.projectRoot });
  let cfg: AppConfig = loadedMeta.config;
  const archiveDirSource: ArchiveDirSource = options?.archiveDirSource || loadedMeta.archive_dir_source;
  const effectiveHost = options?.host || cfg.host || "127.0.0.1";
  const effectivePort = options?.port ?? 0;
  const strictLoopback = options?.strictLoopback ?? isLoopbackHost(effectiveHost);

  const storage =
    options?.storage ||
    new ArchiveStorage({
      archive_dir: cfg.archive_dir,
      convert_images_to_webp: cfg.convert_images_to_webp,
      keep_original_images: cfg.keep_original_images,
      webp_quality: cfg.webp_quality,
      save_raw_json: cfg.save_raw_json,
    });

  // R6: Maintenance lock & post-migration read-only state (503 until restart)
  let migrationWriteLocked = false;
  let migrationPendingRestart: {
    source_dir: string;
    target_dir: string;
    migrated_at: string;
  } | null = null;
  const isWriteBlocked = () => migrationWriteLocked || migrationPendingRestart !== null;

  const watcher =
    options?.watcherMgr || new DesktopWatcherManager(cfg, storage, { isPaused: isWriteBlocked });
  watcher.setPauseGuard(isWriteBlocked);
  const scheduler = new MaintenanceScheduler(storage, () => cfg, configPath, {
    projectRoot: options?.projectRoot,
    isWriteLocked: isWriteBlocked,
  });
  // Jobs carrying parameters must not silently join an in-flight run
  // with different parameters; reject with 409 instead.
  const rejectIfJobRunning = (
    res: express.Response,
    key: string,
    label: string
  ): boolean => {
    if (!scheduler.jobs.isRunning(key)) return false;
    res.status(409).json({ detail: `${label}正在進行中，請等它完成再試。` });
    return true;
  };
  const inboxWatcher = new InboxWatcher(
    storage,
    () => resolveInboxDir(storage.archive_dir, cfg.inbox_dir),
    () => Math.max(1, cfg.inbox_settle_seconds || 30) * 1000,
    { isPaused: isWriteBlocked }
  );

  const getAllowedExtIds = (): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (val: string) => {
      const cleaned = val.trim().toLowerCase();
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        out.push(cleaned);
      }
    };
    if (Array.isArray(cfg.allowed_extension_ids)) {
      for (const id of cfg.allowed_extension_ids) add(String(id || ""));
    }
    if (typeof cfg.allowed_extension_id === "string" && cfg.allowed_extension_id) {
      for (const part of cfg.allowed_extension_id.split(",")) add(part);
    }
    return out;
  };

  const hasValidApiToken = (req: express.Request): boolean => {
    const headerToken = String(req.headers["x-archive-token"] || "").trim();
    const authHeader = String(req.headers.authorization || "").trim();
    const bearerToken = authHeader.toLowerCase().startsWith("bearer ")
      ? authHeader.slice(7).trim()
      : "";
    const candidate = headerToken || bearerToken;
    return Boolean(candidate) && safeTimingEqual(candidate, cfg.api_token);
  };

  // True only when the request Origin is a Chrome extension that has
  // already been pinned during pairing. Before pairing (empty allow
  // list) no extension origin counts as trusted here.
  const isPinnedExtensionOrigin = (req: express.Request): boolean => {
    const extId = extractExtensionId(String(req.headers.origin || ""));
    if (!extId) return false;
    const allowedList = getAllowedExtIds();
    return allowedList.length > 0 && allowedList.includes(extId);
  };

  // Extension-version events are writes, so only record them for
  // authenticated callers: a valid API token (the extension sends the
  // version header on its token-bearing API calls) or the already
  // pinned extension probing /api/health. Unauthenticated probes must
  // not be able to forge version history or trigger outdated warnings.
  const mayRecordExtensionVersion = (req: express.Request): boolean =>
    hasValidApiToken(req) || isPinnedExtensionOrigin(req);

  const app = express();
  app.disable("x-powered-by");

  // 1. DNS Rebinding protection: enforce loopback Host header (and exact port when known) when bound locally
  app.use((req, res, next) => {
    const hostCheckArg: number | boolean = strictLoopback
      ? effectivePort > 0
        ? effectivePort
        : true
      : false;
    if (!isAllowedHostHeader(req.headers.host, hostCheckArg)) {
      res.status(403).json({ detail: "Forbidden Host header" });
      return;
    }
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (strictLoopback) {
      res.setHeader("X-Frame-Options", "DENY");
    }
    next();
  });

  // 2. Scoped CORS: allow loopback origins and pinned Chrome extension origin
  const isOriginAllowed = (origin: string | undefined): boolean => {
    if (!origin) return true;
    if (!strictLoopback) return true;
    if (isAllowedLoopbackOrigin(origin)) return true;
    const extId = extractExtensionId(origin);
    if (!extId) return false;
    const allowedList = getAllowedExtIds();
    if (allowedList.length > 0) {
      return allowedList.includes(extId);
    }
    return true;
  };

  app.use(
    cors({
      origin: (origin, callback) => {
        if (isOriginAllowed(origin)) {
          callback(null, true);
        } else {
          callback(null, false);
        }
      },
      credentials: false,
      allowedHeaders: ["Content-Type", "X-Archive-Token", "X-Extension-Version", "Authorization"],
      exposedHeaders: [
        "X-Record-Count",
        "X-Excluded-Sensitive",
        "X-Backup-Files",
        "X-Integrity-Ok",
        "Content-Disposition",
      ],
    })
  );

  // S4: Record extension version from authenticated callers only (valid
  // token or pinned extension origin); see mayRecordExtensionVersion.
  app.use((req, _res, next) => {
    const extVer = String(req.headers["x-extension-version"] || "").trim();
    if (extVer && !isWriteBlocked() && mayRecordExtensionVersion(req)) {
      storage.recordExtensionVersion(extVer);
    }
    next();
  });

  // R6: Block all mutating API requests with HTTP 503 + Retry-After during migration lock or after migration until restart
  app.use("/api", (req, res, next) => {
    const isMutating =
      req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS";
    if (!isMutating) {
      next();
      return;
    }
    if (migrationPendingRestart) {
      res.setHeader("Retry-After", "30");
      res.status(503).json({
        detail: `封存資料夾已搬移至 ${migrationPendingRestart.target_dir}，在重新啟動伺服器前已鎖定為唯讀，請立即重啟伺服器。`,
        code: "archive_migration_restart_required",
        restart_required: true,
        target_dir: migrationPendingRestart.target_dir,
        retry_after: 30,
      });
      return;
    }
    if (migrationWriteLocked) {
      res.setHeader("Retry-After", "5");
      res.status(503).json({
        detail: "正在搬移封存資料夾，暫停寫入以確保一致性，請稍後重試。",
        code: "archive_migration_in_progress",
        retry_after: 5,
      });
      return;
    }
    next();
  });

  app.use(express.json({ limit: "60mb" }));

  // A3: Disk-backed upload storage supporting large official exports (up to 4 GB)
  const uploadTmpDir = path.join(os.tmpdir(), "ai-archive-uploads");
  fs.mkdirSync(uploadTmpDir, { recursive: true });
  const upload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => cb(null, uploadTmpDir),
      filename: (_req, file, cb) => {
        const ext = path.extname(file.originalname || "").replace(/[^a-zA-Z0-9.]/g, "").slice(0, 10);
        cb(null, `upload_${Date.now()}_${crypto.randomBytes(6).toString("hex")}${ext}`);
      },
    }),
    limits: { fileSize: 4 * 1024 * 1024 * 1024 },
  });

  const requireApiToken: express.RequestHandler = (req, res, next) => {
    if (!hasValidApiToken(req)) {
      res.status(401).json({ detail: "Unauthorized: missing or invalid X-Archive-Token" });
      return;
    }
    next();
  };

  // ==================== Health & Auth Bootstrap ====================

  app.get("/api/health", (req, res) => {
    const queryExtVer = String(req.query.extension_version || "").trim();
    if (queryExtVer && !isWriteBlocked() && mayRecordExtensionVersion(req)) {
      storage.recordExtensionVersion(queryExtVer);
    }
    const extInfo = storage.getLatestExtensionVersion();
    res.json({
      status: "ok",
      version: APP_VERSION,
      schema_version: ARCHIVE_SCHEMA_VERSION,
      extension_version: extInfo?.version || null,
      extension_version_recorded_at: extInfo?.recorded_at || null,
      min_compatible_extension_version: MIN_COMPATIBLE_EXTENSION_VERSION,
      integrity_ok: storage.lastIntegrityCheck.ok,
      db_integrity_ok: storage.lastIntegrityCheck.ok,
      archive_dir_source: archiveDirSource,
      migration_pending_restart: migrationPendingRestart,
    });
  });

  const handleAuthTokenBootstrap: express.RequestHandler = (req, res) => {
    // Token bootstrap is loopback-only. Origin is forgeable by any
    // non-browser client, so on a non-loopback binding (e.g. a 0.0.0.0
    // preview) a LAN request could otherwise claim the first-extension
    // pin and receive the API token. Refuse before reading Origin and
    // before any pairing ID is written, for both GET and POST.
    if (!strictLoopback) {
      res.status(403).json({
        detail:
          "Token bootstrap is disabled on non-loopback bindings. Restart bound to 127.0.0.1 to pair the extension.",
      });
      return;
    }
    const origin = String(req.headers.origin || "");
    const extId = extractExtensionId(origin);
    if (!extId) {
      res.status(403).json({
        detail: "Token bootstrap is restricted to the pinned Chrome extension origin.",
      });
      return;
    }

    const allowedList = getAllowedExtIds();
    if (allowedList.length > 0) {
      if (!allowedList.includes(extId)) {
        res.status(403).json({
          detail:
            "此擴充功能 ID 不在允許清單中。如需授權，請於本機儀表板「儲存設定」中更新允許的擴充 ID。",
        });
        return;
      }
    } else if (cfg.auto_pin_first_extension !== false) {
      cfg.allowed_extension_ids = [extId];
      cfg.allowed_extension_id = extId;
      saveConfig(cfg, configPath);
    }

    res.json({
      api_token: cfg.api_token,
      token: cfg.api_token,
      pinned_extension_id: extId,
      extension_id: extId,
      pinned: true,
    });
  };

  // Chromium MV3 extensions with host_permissions omit Origin on GET, so POST is preferred and GET kept for compatibility
  app.post("/api/auth/token", handleAuthTokenBootstrap);
  app.get("/api/auth/token", handleAuthTokenBootstrap);

  // Graceful shutdown for the tray daemon: token-authenticated and
  // loopback-only, so a stray web page or LAN client cannot stop the
  // archive server. The tray waits for health to drop, then falls back
  // to taskkill /F only if this does not take effect.
  app.post("/api/shutdown", requireApiToken, (req, res) => {
    const remote = String(req.socket?.remoteAddress || "");
    const isLoopbackRemote =
      remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
    if (!isLoopbackRemote) {
      res.status(403).json({ detail: "Shutdown is restricted to loopback clients." });
      return;
    }
    res.json({ ok: true, shutting_down: true });
    if (options?.onShutdownRequest) {
      // Let the response flush before tearing the server down.
      setTimeout(() => {
        try {
          options.onShutdownRequest?.();
        } catch {
          // Shutdown hook must never crash the request path.
        }
      }, 50);
    }
  });

  // ==================== Integrity, Backup & Maintenance (F1, F2, A1, A4, B2, B3) ====================

  app.get("/api/integrity", requireApiToken, async (_req, res) => {
    const result = await scheduler.jobs.run("integrity", "完整性校檢中", () =>
      checkIntegrityAsync(storage)
    );
    res.status(result.ok ? 200 : 500).json(result);
  });

  // F1 + F2: Async streaming full-archive ZIP backup directly to HTTP response
  app.get("/api/backup", requireApiToken, async (req, res) => {
    try {
      const stamp = utcNowIso().replace(/[-:]/g, "").replace("T", "-").replace("Z", "");
      const filename = `ai-archive-backup-${stamp}.zip`;
      const encryptSensitive = req.query.encrypt_sensitive === "1";
      const passphrase = encryptSensitive ? process.env.ARCHIVE_BACKUP_PASSPHRASE || "" : "";

      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.setHeader("X-Integrity-Ok", storage.lastIntegrityCheck.ok ? "true" : "false");

      if (scheduler.jobs.isRunning("backup-zip")) {
        res.status(409).json({ detail: "ZIP 備份正在產生中，請等它完成再試。" });
        return;
      }
      await scheduler.jobs.run("backup-zip", "收集檔案清單", (report) =>
        streamArchiveBackupZip(storage, res, {
          configPath,
          encryptSensitive: Boolean(encryptSensitive && passphrase),
          passphrase,
          onProgress: report,
        })
      );
      res.end();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        res.status(500).json({ detail: `備份建立失敗：${msg}` });
      } else {
        res.end();
      }
    }
  });

  // A4: Trigger async streaming multi-location directory mirror backup
  app.post("/api/backup/run", requireApiToken, async (req, res) => {
    if (rejectIfJobRunning(res, "backup-run", "異地備份")) return;
    try {
      const body = (req.body || {}) as {
        destinations?: string[];
        encrypt_sensitive?: boolean;
        passphrase?: string;
      };
      const dests = Array.isArray(body.destinations)
        ? parsePathList(body.destinations)
        : cfg.backup_destinations;
      if (dests.length === 0) {
        res.status(400).json({
          detail: "尚未設定異地備份目標資料夾，請先在「儲存設定」中新增至少一個備份路徑。",
        });
        return;
      }
      const result = await scheduler.runMultiLocationBackup({
        destinations: dests,
        encryptSensitive: body.encrypt_sensitive,
        passphrase: typeof body.passphrase === "string" ? body.passphrase : undefined,
      });
      res.status(result.ok ? 200 : 207).json(result);
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  // A4 + M6 + S2: Verify SHA-256 manifests (+ auto-repair + replica rebuild check) across all backup replicas
  app.post("/api/backup/verify", requireApiToken, async (req, res) => {
    if (rejectIfJobRunning(res, "backup-verify", "副本校驗")) return;
    try {
      const body = (req.body || {}) as { destinations?: string[]; auto_repair?: boolean };
      const dests = Array.isArray(body.destinations)
        ? parsePathList(body.destinations)
        : cfg.backup_destinations;
      const result = await scheduler.verifyAllReplicas(dests, {
        autoRepair: body.auto_repair !== false,
      });
      res.json(result);
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  // M6: Manual trigger to repair a specific backup replica from active source or sibling replicas
  app.post("/api/backup/repair", requireApiToken, async (req, res) => {
    if (rejectIfJobRunning(res, "backup-repair", "副本修復")) return;
    try {
      const body = (req.body || {}) as { destination?: string; other_destinations?: string[] };
      const dest = String(body.destination || "").trim();
      if (!dest) {
        res.status(400).json({ detail: "請指定要修復的備份副本路徑。" });
        return;
      }
      const others = Array.isArray(body.other_destinations)
        ? parsePathList(body.other_destinations)
        : cfg.backup_destinations.filter((d) => path.resolve(d) !== path.resolve(dest));
      const result = await scheduler.jobs.run("backup-repair", "修復損壞檔案", (report) =>
        repairReplica(storage, dest, {
          otherDestinations: others,
          configPath,
          recordRun: true,
          onProgress: report,
        })
      );
      res.status(result.ok ? 200 : 207).json(result);
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  // U3: Manual trigger to scan official export _inbox/ immediately
  app.post("/api/inbox/scan", requireApiToken, async (_req, res) => {
    try {
      const result = await scheduler.jobs.run("inbox-scan", "掃描收件匣檔案", (report) =>
        inboxWatcher.scanNow(undefined, report)
      );
      res.json({ status: "ok", ...result });
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  // LINE 本機媒體備份：手動觸發（adb 需手機接線；dry_run 只統計不複製）
  app.post("/api/line-backup/scan", requireApiToken, async (req, res) => {
    try {
      const body = (req.body || {}) as { adb?: boolean; dry_run?: boolean };
      const result = await scheduler.runLineBackupNow({
        adb: Boolean(body.adb),
        dryRun: Boolean(body.dry_run),
      });
      res.json({ status: "ok", ...result });
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  // U2: "On This Day" (那年今天)
  app.get("/api/memories/on-this-day", requireApiToken, (req, res) => {
    const dateParam = String(req.query.date || "").trim() || undefined;
    res.json(storage.getOnThisDayMemories(dateParam));
  });

  // U2: Yearly reviews list, manual generate, and static HTML viewer
  app.get("/api/reviews", requireApiToken, (_req, res) => {
    res.json({
      available_years: storage.getAvailableArchiveYears(),
      generated_years: listGeneratedReviewYears(storage.archive_dir),
    });
  });

  app.post("/api/reviews/generate", requireApiToken, async (req, res) => {
    if (rejectIfJobRunning(res, "yearly-review", "年度回顧產生")) return;
    try {
      const body = (req.body || {}) as { year?: number };
      const fallbackYear = Number(todayTaipei().slice(0, 4)) - 1;
      const yr = Number(body.year || fallbackYear);
      if (!Number.isInteger(yr) || yr < 1970 || yr > 2200) {
        res.status(400).json({ detail: "年份格式無效" });
        return;
      }
      const generated = await scheduler.jobs.run("yearly-review", "彙整年度資料", async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        return writeYearlyReviewHtml(storage, yr);
      });
      storage.recordMaintenanceRun({
        task_type: "yearly_review",
        status: "ok",
        summary: `已產生 ${yr} 年度回顧離線網頁（${generated.rel_path}）`,
        details: { year: yr, rel_path: generated.rel_path },
      });
      res.json({ ok: true, ...generated });
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get("/api/reviews/:year", requireApiToken, (req, res) => {
    const yr = Number(req.params.year);
    if (!Number.isInteger(yr) || yr < 1970 || yr > 2200) {
      res.status(400).json({ detail: "年份格式無效" });
      return;
    }
    const reviewPath = getYearlyReviewPath(storage.archive_dir, yr);
    if (!fs.existsSync(reviewPath)) {
      res.status(404).json({ detail: `尚未產生 ${yr} 年度回顧` });
      return;
    }
    // Symlink/junction guard: _reviews/<year>.html must really live in
    // _reviews, not point at an arbitrary file outside the archive.
    const realReviewPath = resolveRealPathInside(
      path.join(path.resolve(storage.archive_dir), "_reviews"),
      reviewPath
    );
    if (!realReviewPath || !fs.statSync(realReviewPath).isFile()) {
      res.status(404).json({ detail: `尚未產生 ${yr} 年度回顧` });
      return;
    }
    res.type("text/html; charset=utf-8").send(fs.readFileSync(realReviewPath, "utf8"));
  });

  // P3-6: Encrypted sensitive backup decrypt drill (never logs or echoes passphrase)
  app.post("/api/backup/verify-decrypt", requireApiToken, async (req, res) => {
    if (rejectIfJobRunning(res, "decrypt-drill", "解密演練")) return;
    try {
      const body = (req.body || {}) as { destination?: string; passphrase?: string };
      const dest = String(body.destination || "").trim();
      const pass = typeof body.passphrase === "string" ? body.passphrase : "";
      if (!dest) {
        res.status(400).json({ detail: "請提供備份目錄或 sensitive_encrypted.enc.json 路徑。" });
        return;
      }
      if (!pass) {
        res.status(400).json({ detail: "請輸入解密密碼。" });
        return;
      }
      const result = await scheduler.jobs.run("decrypt-drill", "讀取加密備份", (report) =>
        verifyEncryptedBackupDecrypt(dest, pass, report)
      );
      res.status(result.ok ? 200 : 400).json(result);
    } catch {
      res.status(500).json({ detail: "解密演練執行失敗。" });
    }
  });

  // P3-1: Generate zero-server AI_Archive/offline_viewer.html
  app.post("/api/backup/offline-viewer", requireApiToken, async (_req, res) => {
    try {
      const result = await scheduler.jobs.run("offline-viewer", "建立搜尋索引", (report) =>
        writeOfflineViewerAsync(storage, { onProgress: report })
      );
      res.json(result);
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  // A1 + A4 + B2 + B3: Unified maintenance, health & alert status
  app.get("/api/maintenance/status", requireApiToken, (_req, res) => {
    res.json({
      ...scheduler.getMaintenanceStatus(),
      archive_dir_source: archiveDirSource,
      archive_dir_source_label: archiveDirSourceLabel(archiveDirSource),
      migration_in_progress: migrationWriteLocked,
      migration_pending_restart: migrationPendingRestart,
    });
  });

  // P3-5: Cross-platform duplicate / similar conversation candidates
  app.get("/api/maintenance/duplicates", requireApiToken, (req, res) => {
    const limit = Number(req.query.limit ?? 50);
    res.json({ items: storage.findDuplicateOrSimilarConversations(limit) });
  });

  // Strict id: only a positive integer number or pure-digit string.
  // Number(true)===1 / Number([2])===2 must not slip through.
  const parseStrictId = (v: unknown): number | null => {
    if (typeof v === "number") return Number.isInteger(v) && v > 0 ? v : null;
    if (typeof v === "string" && /^\d+$/.test(v.trim())) {
      const n = Number(v.trim());
      return Number.isInteger(n) && n > 0 ? n : null;
    }
    return null;
  };

  // Manual duplicate review: side-by-side content comparison
  app.get("/api/maintenance/duplicates/compare", requireApiToken, (req, res) => {
    const a = parseStrictId(req.query.a);
    const b = parseStrictId(req.query.b);
    if (a === null || b === null || a === b) {
      res.status(400).json({ detail: "請提供有效的 a 與 b 對話 id" });
      return;
    }
    try {
      res.json(storage.compareConversations(a, b));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(msg.includes("找不到") ? 404 : msg.includes("自身") ? 400 : 500).json({ detail: msg });
    }
  });

  // Manual duplicate review: mark a pair as "not a duplicate" (persisted)
  app.post("/api/maintenance/duplicates/ignore", requireApiToken, (req, res) => {
    const body = (req.body || {}) as { a?: number; b?: number; id_a?: number; id_b?: number };
    const a = parseStrictId(body.a ?? body.id_a);
    const b = parseStrictId(body.b ?? body.id_b);
    if (a === null || b === null || a === b) {
      res.status(400).json({ detail: "請提供有效的 a 與 b 對話 id" });
      return;
    }
    try {
      res.json({ status: "ignored", ...storage.ignoreDuplicatePair(a, b) });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(msg.includes("找不到") ? 404 : msg.includes("自身") ? 400 : 500).json({ detail: msg });
    }
  });

  // Rebuild-verify manual review details (missing folders, surrogate events)
  app.get("/api/maintenance/rebuild-review", requireApiToken, (_req, res) => {
    try {
      res.json(storage.getRebuildReviewDetails());
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/maintenance/rebuild-review/repair-missing-folders", requireApiToken, (req, res) => {
    const body = (req.body || {}) as { conversation_ids?: unknown; conversation_id?: unknown };
    const rawIds = Array.isArray(body.conversation_ids)
      ? body.conversation_ids
      : body.conversation_id !== undefined
        ? [body.conversation_id]
        : [];
    const parsed = rawIds.map((v) => parseStrictId(v));
    if (parsed.length === 0 || parsed.some((v) => v === null)) {
      res.status(400).json({ detail: "請提供有效的 conversation_ids（正整數）" });
      return;
    }
    const ids = [...new Set(parsed as number[])];
    try {
      res.json({ status: "ok", ...storage.repairMissingConversationFolders(ids) });
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/maintenance/rebuild-review/repair-audit-surrogates", requireApiToken, (_req, res) => {
    try {
      res.json({ status: "ok", ...storage.repairAuditSurrogates() });
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  // A1 + P1-2: Run worker-backed temp-DB rebuild verification comparing disk folders vs live archive.db
  const handleRebuildVerify: express.RequestHandler = async (_req, res) => {
    try {
      const result = await scheduler.runRebuildVerificationAsync();
      res.json(result);
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  };
  app.get("/api/maintenance/rebuild-verify/progress", requireApiToken, (_req, res) => {
    res.json(scheduler.getRebuildVerifyProgress());
  });
  // Shared job progress: ?key=<job> for one job, no key for all jobs.
  app.get("/api/jobs/progress", requireApiToken, (req, res) => {
    const key = String(req.query.key || "").trim();
    if (key) {
      res.json(scheduler.jobs.get(key));
      return;
    }
    res.json({ jobs: scheduler.jobs.all() });
  });
  app.post("/api/maintenance/rebuild-verify", requireApiToken, handleRebuildVerify);
  app.post("/api/maintenance/verify-rebuild", requireApiToken, handleRebuildVerify);

  // A4: Mark storage media as migrated (resets 5-year media migration reminder)
  app.post("/api/maintenance/mark-migrated", requireApiToken, (_req, res) => {
    cfg.last_media_migration_at = todayTaipei();
    saveConfig(cfg, configPath);
    res.json({ status: "ok", last_media_migration_at: cfg.last_media_migration_at });
  });

  // M4 + R6: Safe two-phase SHA-256 verified archive folder migration with write-lock & post-move 503 mode
  app.post("/api/archive/move", requireApiToken, async (req, res) => {
    if (rejectIfJobRunning(res, "archive-move", "封存搬移")) return;
    const body = (req.body || {}) as { target_dir?: string };
    const targetDir = String(body.target_dir || "").trim();
    if (!targetDir) {
      res.status(400).json({ detail: "請輸入目標封存資料夾路徑。" });
      return;
    }
    try {
      const result = await scheduler.jobs.run("archive-move", "列出封存檔案", (report) =>
        migrateArchiveDirectory(storage, targetDir, {
          onProgress: report,
        onAfterPhase1: options?.onAfterMigrationPhase1,
        onEnterWriteLock: async () => {
          migrationWriteLocked = true;
          await Promise.all([watcher.waitUntilIdle(), inboxWatcher.waitUntilIdle()]);
        },
        onSuccessUnderLock: (resObj) => {
          // Enter post-migration read-only mode BEFORE releasing migrationWriteLocked (zero race window)
          migrationPendingRestart = {
            source_dir: resObj.source_dir,
            target_dir: resObj.target_dir,
            migrated_at: resObj.migrated_at,
          };
        },
        onLeaveWriteLock: () => {
          migrationWriteLocked = false;
        },
          updateConfig: (nextArchiveDir) => {
            cfg.archive_dir = nextArchiveDir;
            saveConfig(cfg, configPath);
          },
        })
      );
      res.json(result);
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  // B2: Record adapter health event (e.g. 0 messages captured on a supported chat URL)
  app.post("/api/health/adapter-event", requireApiToken, (req, res) => {
    const body = (req.body || {}) as {
      platform?: string;
      account_id?: string;
      event_type?: string;
      message_count?: number;
      url?: string;
      detail?: string;
    };
    if (!body.platform) {
      res.status(400).json({ detail: "Missing platform" });
      return;
    }
    storage.recordAdapterEvent({
      platform: body.platform,
      account_id: body.account_id,
      event_type: body.event_type || "zero_messages",
      message_count: body.message_count ?? 0,
      url: body.url,
      detail: body.detail,
    });
    res.json({ status: "recorded" });
  });

  // A3: List raw official import vault records
  app.get("/api/imports/raw", requireApiToken, (req, res) => {
    const limit = Number(req.query.limit ?? 50);
    res.json({ items: storage.listRawImports(limit) });
  });

  // P0-7: One-click reparse from _imports_raw/ vault using latest parser
  app.post("/api/imports/raw/:id/reparse", requireApiToken, async (req, res) => {
    if (rejectIfJobRunning(res, "import", "匯入／重解析")) return;
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ detail: "Invalid raw import id" });
      return;
    }
    const rec = storage.getRawImport(id);
    if (!rec) {
      res.status(404).json({ detail: "找不到對應的原始匯入檔紀錄" });
      return;
    }
    const resolvedVaultRoot = path.resolve(storage.imports_raw_dir);
    const vaultPath = path.resolve(storage.archive_dir, ...String(rec.vault_relpath || "").split("/"));
    if (vaultPath !== resolvedVaultRoot && !vaultPath.startsWith(resolvedVaultRoot + path.sep)) {
      res.status(403).json({ detail: "原始匯入檔路徑超出 _imports_raw 安全範圍" });
      return;
    }
    if (!fs.existsSync(vaultPath)) {
      res.status(404).json({ detail: "磁碟上找不到對應的原始匯入檔案" });
      return;
    }
    // Symlink/junction guard, same as assets: a link inside the vault
    // must not make reparse read a file outside it.
    const absPath = resolveRealPathInside(resolvedVaultRoot, vaultPath);
    if (!absPath || !fs.statSync(absPath).isFile()) {
      res.status(403).json({ detail: "原始匯入檔路徑超出 _imports_raw 安全範圍" });
      return;
    }
    try {
      const body = (req.body || {}) as { self_names?: string; platform?: string };
      const platformArg = typeof body.platform === "string" && body.platform.trim() ? body.platform.trim() : rec.platform || "auto";
      const selfNames = typeof body.self_names === "string" ? body.self_names.trim() : "";
      // M2: Snapshot existing text files before reparsing from _imports_raw vault
      const affectedFolders = storage.getConversationFolderRelpaths({
        platform: platformArg,
        account_id: rec.account_id || "default",
      });
      if (affectedFolders.length > 0) {
        createPreChangeSnapshot(storage.archive_dir, "reparse_vault", affectedFolders);
      }
      const summary = await scheduler.jobs.run("import", "解析並匯入檔案", (report) =>
        importArchiveFile(
          storage,
          absPath,
          rec.original_filename,
          platformArg,
          rec.account_id || "default",
          selfNames,
          { vaultRaw: false, onProgress: report }
        )
      );
      storage.updateRawImportReparsed(id, {
        platform: summary.platform,
        created_count: summary.created,
        updated_count: summary.updated,
        unchanged_count: summary.unchanged,
        skipped_count: summary.skipped,
      });
      res.json({ ok: true, status: "ok", id, raw_import_id: id, summary });
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  // ==================== Stats & Settings ====================

  app.get("/api/stats", requireApiToken, (_req, res) => {
    const stats = storage.getStats();
    const allowedExtIds = (cfg.allowed_extension_id || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    res.json({
      ...stats,
      settings: {
        convert_images_to_webp: cfg.convert_images_to_webp,
        keep_original_images: cfg.keep_original_images,
        webp_quality: cfg.webp_quality,
        save_raw_json: cfg.save_raw_json,
        desktop_poll_interval_sec: cfg.desktop_scan_interval_sec,
        allowed_extension_ids: allowedExtIds,
        backup_destinations: cfg.backup_destinations,
        backup_interval_hours: cfg.backup_interval_hours,
        verify_interval_days: cfg.verify_interval_days,
        backup_encrypt_sensitive: cfg.backup_encrypt_sensitive,
        mirror_db_policy: cfg.mirror_db_policy || "weekly",
        mirror_prune_orphans: Boolean(cfg.mirror_prune_orphans),
        backup_version_daily_days: cfg.backup_version_daily_days ?? 30,
        backup_version_quarterly_keep: cfg.backup_version_quarterly_keep !== false,
        backup_version_db_max_keep: cfg.backup_version_db_max_keep ?? 3,
        heartbeat_url: cfg.heartbeat_url || "",
        alert_file_path: cfg.alert_file_path || "",
        alert_renotify_hours: cfg.alert_renotify_hours ?? 24,
        inbox_dir: cfg.inbox_dir || "",
        inbox_settle_seconds: cfg.inbox_settle_seconds ?? 30,
        line_backup_enabled: Boolean(cfg.line_backup_enabled),
        line_backup_dest: cfg.line_backup_dest || "",
        line_backup_interval_hours: cfg.line_backup_interval_hours ?? 24,
        line_backup_include_encrypted: cfg.line_backup_include_encrypted !== false,
        line_backup_db_snapshot: cfg.line_backup_db_snapshot !== false,
        line_backup_min_kb: cfg.line_backup_min_kb ?? 10,
        line_backup_dir: cfg.line_backup_dir || "",
        line_backup_txt_dir: cfg.line_backup_txt_dir || "",
        on_this_day_tray_notify: Boolean(cfg.on_this_day_tray_notify),
        enable_asset_ocr: Boolean(cfg.enable_asset_ocr),
        semantic_search_enabled: Boolean(cfg.semantic_search_enabled),
        embedding_endpoint: cfg.embedding_endpoint || "http://127.0.0.1:11434/api/embeddings",
        embedding_model: cfg.embedding_model || "",
        platform_stale_days: cfg.platform_stale_days,
        export_reminder_days: cfg.export_reminder_days,
        notes_watch_dirs: cfg.notes_watch_dirs,
      },
    });
  });

  // P3-6: Analytics, activity heatmap & platform/hour/word-count breakdown
  app.get("/api/stats/analytics", requireApiToken, (req, res) => {
    res.json(
      storage.getAnalytics({
        start_date: String(req.query.start_date || "") || undefined,
        end_date: String(req.query.end_date || "") || undefined,
      })
    );
  });

  // P3-2: Local asset text extraction & optional Windows OCR
  app.post("/api/ocr/scan", requireApiToken, async (req, res) => {
    try {
      const body = (req.body || {}) as { enable_image_ocr?: boolean; limit?: number };
      const enableImageOcr =
        typeof body.enable_image_ocr === "boolean"
          ? body.enable_image_ocr
          : Boolean(cfg.enable_asset_ocr);
      const result = await scheduler.jobs.run("ocr-scan", "擷取附件文字", (report) =>
        scanPendingAssetsForOcr(storage, {
          enableImageOcr,
          limit: typeof body.limit === "number" ? body.limit : 100,
          onProgress: report,
        })
      );
      res.json({ status: "ok", ...result });
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  // P3-4: Reindex local loopback conversation embeddings
  app.post("/api/embeddings/reindex", requireApiToken, async (req, res) => {
    try {
      const body = (req.body || {}) as { limit?: number };
      const result = await scheduler.jobs.run("embeddings-reindex", "建立語意索引", (report) =>
        reindexConversationEmbeddings(
          storage,
          {
            enabled: Boolean(cfg.semantic_search_enabled),
            endpoint: cfg.embedding_endpoint || "http://127.0.0.1:11434/api/embeddings",
            model: cfg.embedding_model || "",
          },
          { limit: typeof body.limit === "number" ? body.limit : 100, onProgress: report }
        )
      );
      res.status(result.ok ? 200 : 400).json(result);
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  // P3-4: Dedicated search endpoint supporting optional hybrid semantic search
  app.get("/api/search", requireApiToken, async (req, res) => {
    const q = String(req.query.q || "").trim();
    const platform = String(req.query.platform || "") || undefined;
    const limit = Math.max(1, Math.min(100, Number(req.query.limit ?? 30)));
    const wantSemantic = req.query.semantic === "1" || req.query.semantic === "true";
    if (!q) {
      res.json({ query: "", mode: "fts_only", hits: [] });
      return;
    }
    if (wantSemantic) {
      const result = await hybridSearch(
        storage,
        q,
        {
          enabled: Boolean(cfg.semantic_search_enabled),
          endpoint: cfg.embedding_endpoint || "http://127.0.0.1:11434/api/embeddings",
          model: cfg.embedding_model || "",
        },
        { platform, limit }
      );
      res.json(result);
      return;
    }
    const ftsRes = storage.listConversations({ query: q, platform: platform || "", limit, offset: 0 });
    res.json({ query: q, mode: "fts_only", hits: ftsRes.items });
  });

  app.post("/api/settings", requireApiToken, (req, res) => {
    const body = (req.body || {}) as Partial<AppConfig> & {
      desktop_poll_interval_sec?: number;
      allowed_extension_ids?: string[];
    };
    if (typeof body.embedding_endpoint === "string" && body.embedding_endpoint.trim()) {
      if (!isLoopbackHttpUrl(body.embedding_endpoint.trim())) {
        res.status(400).json({
          detail: "本機語意向量端點僅允許 loopback 位址（127.0.0.1 / localhost / ::1）",
        });
        return;
      }
      cfg.embedding_endpoint = body.embedding_endpoint.trim();
    }
    if (typeof body.embedding_model === "string") {
      cfg.embedding_model = body.embedding_model.trim().slice(0, 120);
    }
    if (typeof body.semantic_search_enabled === "boolean") {
      cfg.semantic_search_enabled = body.semantic_search_enabled;
    }
    if (typeof body.enable_asset_ocr === "boolean") {
      cfg.enable_asset_ocr = body.enable_asset_ocr;
    }
    if (
      body.mirror_db_policy === "always" ||
      body.mirror_db_policy === "weekly" ||
      body.mirror_db_policy === "skip"
    ) {
      cfg.mirror_db_policy = body.mirror_db_policy as MirrorDbPolicy;
    }
    if (typeof body.mirror_prune_orphans === "boolean") {
      cfg.mirror_prune_orphans = body.mirror_prune_orphans;
    }
    if (typeof body.backup_version_daily_days === "number" && Number.isFinite(body.backup_version_daily_days)) {
      cfg.backup_version_daily_days = Math.max(1, Math.min(3650, Math.round(body.backup_version_daily_days)));
    }
    if (typeof body.backup_version_quarterly_keep === "boolean") {
      cfg.backup_version_quarterly_keep = body.backup_version_quarterly_keep;
    }
    if (typeof body.backup_version_db_max_keep === "number" && Number.isFinite(body.backup_version_db_max_keep)) {
      cfg.backup_version_db_max_keep = Math.max(1, Math.min(100, Math.round(body.backup_version_db_max_keep)));
    }
    if (typeof body.heartbeat_url === "string") {
      const trimmedHb = body.heartbeat_url.trim();
      if (trimmedHb) {
        try {
          const parsed = new URL(trimmedHb);
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            res.status(400).json({ detail: "外部心跳網址僅支援 http:// 或 https://" });
            return;
          }
          cfg.heartbeat_url = trimmedHb;
        } catch {
          res.status(400).json({ detail: "外部心跳網址格式無效" });
          return;
        }
      } else {
        cfg.heartbeat_url = "";
      }
    }
    if (typeof body.alert_file_path === "string") {
      cfg.alert_file_path = body.alert_file_path.trim();
    }
    if (typeof body.alert_renotify_hours === "number" && Number.isFinite(body.alert_renotify_hours)) {
      cfg.alert_renotify_hours = Math.max(1, Math.min(720, Math.round(body.alert_renotify_hours)));
    }
    if (typeof body.inbox_dir === "string") {
      cfg.inbox_dir = body.inbox_dir.trim();
    }
    if (typeof body.inbox_settle_seconds === "number" && Number.isFinite(body.inbox_settle_seconds)) {
      cfg.inbox_settle_seconds = Math.max(1, Math.min(3600, Math.round(body.inbox_settle_seconds)));
    }
    if (typeof body.on_this_day_tray_notify === "boolean") {
      cfg.on_this_day_tray_notify = body.on_this_day_tray_notify;
    }
    if (typeof body.line_backup_enabled === "boolean") {
      cfg.line_backup_enabled = body.line_backup_enabled;
    }
    if (typeof body.line_backup_dest === "string") {
      cfg.line_backup_dest = body.line_backup_dest.trim();
    }
    if (typeof body.line_backup_interval_hours === "number" && Number.isFinite(body.line_backup_interval_hours)) {
      cfg.line_backup_interval_hours = Math.max(1, Math.min(720, Math.round(body.line_backup_interval_hours)));
    }
    if (typeof body.line_backup_include_encrypted === "boolean") {
      cfg.line_backup_include_encrypted = body.line_backup_include_encrypted;
    }
    if (typeof body.line_backup_db_snapshot === "boolean") {
      cfg.line_backup_db_snapshot = body.line_backup_db_snapshot;
    }
    if (typeof body.line_backup_min_kb === "number" && Number.isFinite(body.line_backup_min_kb)) {
      cfg.line_backup_min_kb = Math.max(0, Math.min(102400, Math.round(body.line_backup_min_kb)));
    }
    if (typeof body.line_backup_dir === "string") {
      cfg.line_backup_dir = body.line_backup_dir.trim();
    }
    if (typeof body.line_backup_txt_dir === "string") {
      cfg.line_backup_txt_dir = body.line_backup_txt_dir.trim();
    }
    if (typeof body.convert_images_to_webp === "boolean") {
      cfg.convert_images_to_webp = body.convert_images_to_webp;
      storage.convert_images_to_webp = cfg.convert_images_to_webp;
    }
    if (typeof body.keep_original_images === "boolean") {
      cfg.keep_original_images = body.keep_original_images;
      storage.keep_original_images = cfg.keep_original_images;
    }
    if (typeof body.webp_quality === "number") {
      cfg.webp_quality = Math.max(50, Math.min(100, Math.round(body.webp_quality)));
      storage.webp_quality = cfg.webp_quality;
    }
    if (typeof body.save_raw_json === "boolean") {
      cfg.save_raw_json = body.save_raw_json;
      storage.save_raw_json = cfg.save_raw_json;
    }
    const scanInterval = body.desktop_scan_interval_sec ?? body.desktop_poll_interval_sec;
    if (typeof scanInterval === "number" && Number.isFinite(scanInterval)) {
      cfg.desktop_scan_interval_sec = Math.max(10, Math.min(3600, Math.round(scanInterval)));
    }
    if (typeof body.watch_desktop_apps === "boolean") {
      cfg.watch_desktop_apps = body.watch_desktop_apps;
    }
    if (Array.isArray(body.allowed_extension_ids)) {
      const ids = body.allowed_extension_ids
        .map((s) => String(s || "").trim().toLowerCase())
        .filter((s) => /^[a-z0-9_-]{8,64}$/i.test(s));
      cfg.allowed_extension_ids = ids;
      cfg.allowed_extension_id = ids.join(",");
    } else if (typeof body.allowed_extension_id === "string") {
      const ids = body.allowed_extension_id
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter((s) => /^[a-z0-9_-]{8,64}$/i.test(s));
      cfg.allowed_extension_ids = ids;
      cfg.allowed_extension_id = ids.join(",");
    }
    if (body.backup_destinations !== undefined) {
      cfg.backup_destinations = parsePathList(body.backup_destinations);
    }
    if (typeof body.backup_interval_hours === "number" && Number.isFinite(body.backup_interval_hours)) {
      cfg.backup_interval_hours = Math.max(1, Math.min(720, Math.round(body.backup_interval_hours)));
    }
    if (typeof body.verify_interval_days === "number" && Number.isFinite(body.verify_interval_days)) {
      cfg.verify_interval_days = Math.max(1, Math.min(365, Math.round(body.verify_interval_days)));
    }
    if (typeof body.backup_encrypt_sensitive === "boolean") {
      cfg.backup_encrypt_sensitive = body.backup_encrypt_sensitive;
    }
    if (typeof body.platform_stale_days === "number" && Number.isFinite(body.platform_stale_days)) {
      cfg.platform_stale_days = Math.max(1, Math.min(365, Math.round(body.platform_stale_days)));
    }
    if (typeof body.export_reminder_days === "number" && Number.isFinite(body.export_reminder_days)) {
      cfg.export_reminder_days = Math.max(7, Math.min(730, Math.round(body.export_reminder_days)));
    }
    if (body.notes_watch_dirs !== undefined) {
      cfg.notes_watch_dirs = parsePathList(body.notes_watch_dirs);
    }

    saveConfig(cfg, configPath);
    res.json({
      status: "ok",
      config: {
        convert_images_to_webp: cfg.convert_images_to_webp,
        keep_original_images: cfg.keep_original_images,
        webp_quality: cfg.webp_quality,
        save_raw_json: cfg.save_raw_json,
        desktop_scan_interval_sec: cfg.desktop_scan_interval_sec,
        watch_desktop_apps: cfg.watch_desktop_apps,
        allowed_extension_id: cfg.allowed_extension_id,
        backup_destinations: cfg.backup_destinations,
        backup_interval_hours: cfg.backup_interval_hours,
        verify_interval_days: cfg.verify_interval_days,
        backup_encrypt_sensitive: cfg.backup_encrypt_sensitive,
        mirror_db_policy: cfg.mirror_db_policy || "weekly",
        mirror_prune_orphans: Boolean(cfg.mirror_prune_orphans),
        backup_version_daily_days: cfg.backup_version_daily_days ?? 30,
        backup_version_quarterly_keep: cfg.backup_version_quarterly_keep !== false,
        backup_version_db_max_keep: cfg.backup_version_db_max_keep ?? 3,
        heartbeat_url: cfg.heartbeat_url || "",
        alert_file_path: cfg.alert_file_path || "",
        alert_renotify_hours: cfg.alert_renotify_hours ?? 24,
        inbox_dir: cfg.inbox_dir || "",
        inbox_settle_seconds: cfg.inbox_settle_seconds ?? 30,
        line_backup_enabled: Boolean(cfg.line_backup_enabled),
        line_backup_dest: cfg.line_backup_dest || "",
        line_backup_interval_hours: cfg.line_backup_interval_hours ?? 24,
        line_backup_include_encrypted: cfg.line_backup_include_encrypted !== false,
        line_backup_db_snapshot: cfg.line_backup_db_snapshot !== false,
        line_backup_min_kb: cfg.line_backup_min_kb ?? 10,
        line_backup_dir: cfg.line_backup_dir || "",
        line_backup_txt_dir: cfg.line_backup_txt_dir || "",
        on_this_day_tray_notify: Boolean(cfg.on_this_day_tray_notify),
        enable_asset_ocr: Boolean(cfg.enable_asset_ocr),
        semantic_search_enabled: Boolean(cfg.semantic_search_enabled),
        embedding_endpoint: cfg.embedding_endpoint,
        embedding_model: cfg.embedding_model,
        platform_stale_days: cfg.platform_stale_days,
        export_reminder_days: cfg.export_reminder_days,
        notes_watch_dirs: cfg.notes_watch_dirs,
      },
    });
  });

  // ==================== Ingest & Reconcile ====================

  app.post("/api/ingest", requireApiToken, async (req, res) => {
    try {
      const payload = (req.body || {}) as Partial<UpsertConversationParams>;
      if (!payload.platform) {
        res.status(400).json({ detail: "Missing platform" });
        return;
      }
      const cleanMessages = sanitizeIncomingMessages(payload.messages);
      if (cleanMessages.length === 0) {
        // B2: Automatically log zero-message capture events for adapter health monitoring
        storage.recordAdapterEvent({
          platform: payload.platform,
          account_id: payload.account_id,
          event_type: "zero_messages",
          message_count: 0,
          url: payload.url,
          detail: "Ingest payload contained 0 valid messages",
        });
      }
      const result = await storage.upsertConversation({
        platform: payload.platform,
        external_id: payload.external_id,
        title: payload.title,
        messages: cleanMessages,
        url: payload.url,
        source_type: payload.source_type || "web",
        model_name: typeof payload.model_name === "string" ? payload.model_name : undefined,
        system_prompt: typeof payload.system_prompt === "string" ? payload.system_prompt : undefined,
        custom_instructions:
          typeof payload.custom_instructions === "string" ? payload.custom_instructions : undefined,
        project_name: typeof payload.project_name === "string" ? payload.project_name : undefined,
        model_params:
          payload.model_params && typeof payload.model_params === "object"
            ? payload.model_params
            : undefined,
        branches: Array.isArray(payload.branches) ? payload.branches : undefined,
        created_at: payload.created_at,
        updated_at: payload.updated_at,
        account_id: payload.account_id || "default",
        is_partial_snapshot: Boolean(payload.is_partial_snapshot),
        is_streaming: Boolean(payload.is_streaming),
        deletion_cooldown_strikes:
          typeof payload.deletion_cooldown_strikes === "number"
            ? payload.deletion_cooldown_strikes
            : undefined,
      });
      res.json(result);
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/reconcile/sidebar", requireApiToken, (req, res) => {
    const body = (req.body || {}) as {
      platform?: string;
      account_id?: string;
      visible_external_ids?: string[];
      threshold?: number;
      sidebar_complete?: boolean;
      is_filtered?: boolean;
      is_collapsed?: boolean;
    };
    if (!body.platform) {
      res.status(400).json({ detail: "Missing platform" });
      return;
    }
    const result = storage.reconcilePlatformConversations({
      platform: body.platform,
      account_id: body.account_id || "default",
      visible_external_ids: Array.isArray(body.visible_external_ids) ? body.visible_external_ids : [],
      threshold: typeof body.threshold === "number" ? body.threshold : 2,
      sidebar_complete: Boolean(body.sidebar_complete),
      is_filtered: Boolean(body.is_filtered),
      is_collapsed: Boolean(body.is_collapsed),
    });
    res.json(result);
  });

  // ==================== Conversations & Events ====================

  // P0-3: Return archived external_ids for incremental sidebar batch backup (registered before :id)
  app.get("/api/conversations/external-ids", requireApiToken, (req, res) => {
    const platform = String(req.query.platform || "").trim();
    const accountId = String(req.query.account_id || "").trim();
    if (!platform) {
      res.status(400).json({ detail: "Missing platform query parameter" });
      return;
    }
    const conversations = storage.listExternalConversationMeta(platform, accountId || undefined);
    res.json({
      platform,
      account_id: accountId || "all",
      // external_ids kept for older extension versions.
      external_ids: conversations.map((c) => c.external_id),
      conversations,
    });
  });

  app.get("/api/conversations", requireApiToken, (req, res) => {
    const platform = String(req.query.platform || "");
    const accountId = String(req.query.account_id || "");
    const rawChannel = String(req.query.channel_type || "").trim();
    const channelType: ChannelType | "" =
      rawChannel === "ai" || rawChannel === "social" || rawChannel === "activity" || rawChannel === "notes"
        ? rawChannel
        : "";
    const startDate = String(req.query.start_date || "");
    const endDate = String(req.query.end_date || "");
    const lifeStageIdRaw = req.query.life_stage_id ? Number(req.query.life_stage_id) : undefined;
    const lifeStageId =
      lifeStageIdRaw && Number.isInteger(lifeStageIdRaw) && lifeStageIdRaw > 0
        ? lifeStageIdRaw
        : undefined;
    const q = String(req.query.q || "");
    const includeDeleted = req.query.include_deleted === "1" || req.query.include_deleted === "true";
    const sensitiveOnly = req.query.sensitive_only === "1" || req.query.sensitive_only === "true";
    const limit = Number(req.query.limit ?? 50);
    const offset = Number(req.query.offset ?? 0);
    res.json(
      storage.listConversations({
        platform,
        account_id: accountId,
        channel_type: channelType,
        start_date: startDate,
        end_date: endDate,
        life_stage_id: lifeStageId,
        query: q,
        include_deleted: includeDeleted,
        sensitive_only: sensitiveOnly,
        limit,
        offset,
      })
    );
  });

  app.get("/api/conversations/:id", requireApiToken, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ detail: "Invalid conversation id" });
      return;
    }
    const eventsLimit =
      req.query.events_limit !== undefined ? Number(req.query.events_limit) : undefined;
    const eventsOffset =
      req.query.events_offset !== undefined ? Number(req.query.events_offset) : undefined;
    const conv = storage.getConversation(id, { eventsLimit, eventsOffset });
    if (!conv) {
      res.status(404).json({ detail: "Conversation not found" });
      return;
    }
    res.json(conv);
  });

  // P0-6 + P3-5: Merge two conversations cleanly while deduplicating messages
  app.post("/api/conversations/:id/merge", requireApiToken, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ detail: "Invalid conversation id" });
      return;
    }
    const body = (req.body || {}) as { target_id?: number; source_id?: number };
    let targetId = id;
    let sourceId = Number(body.source_id);
    if (body.target_id !== undefined) {
      sourceId = id;
      targetId = Number(body.target_id);
    }
    if (!Number.isInteger(sourceId) || sourceId <= 0 || !Number.isInteger(targetId) || targetId <= 0) {
      res.status(400).json({ detail: "請提供有效的 source_id 或 target_id" });
      return;
    }
    if (sourceId === targetId) {
      res.status(400).json({ detail: "來源與目標對話不可相同" });
      return;
    }
    try {
      const merged = storage.mergeConversations(sourceId, targetId);
      res.json({ status: "merged", ...merged });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(msg.includes("找不到") ? 404 : 400).json({ detail: msg });
    }
  });

  // P3-5: Link two conversations as cross-platform related
  app.post("/api/conversations/:id/relate", requireApiToken, (req, res) => {
    const id = Number(req.params.id);
    const relatedId = Number((req.body as { related_id?: number } | undefined)?.related_id);
    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(relatedId) || relatedId <= 0 || id === relatedId) {
      res.status(400).json({ detail: "請提供有效的 related_id" });
      return;
    }
    try {
      const linked = storage.linkRelatedConversations(id, relatedId);
      res.json({ status: "related", conversation_id: id, related_id: relatedId, ...linked });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(msg.includes("找不到") ? 404 : 400).json({ detail: msg });
    }
  });

  app.delete("/api/conversations/:id", requireApiToken, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ detail: "Invalid conversation id" });
      return;
    }
    const conv = storage.softDeleteConversation(id);
    if (!conv) {
      res.status(404).json({ detail: "Conversation not found" });
      return;
    }
    res.json({ status: "soft_deleted", conversation: conv });
  });

  app.post("/api/conversations/:id/restore", requireApiToken, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ detail: "Invalid conversation id" });
      return;
    }
    const conv = storage.restoreConversation(id);
    if (!conv) {
      res.status(404).json({ detail: "Conversation not found" });
      return;
    }
    res.json({ status: "restored", conversation: conv });
  });

  app.get("/api/events", requireApiToken, (req, res) => {
    const convIdRaw = req.query.conversation_id;
    const conversationId =
      convIdRaw !== undefined && convIdRaw !== "" ? Number(convIdRaw) : undefined;
    const eventType = String(req.query.event_type || "");
    const platform = String(req.query.platform || "");
    const accountId = String(req.query.account_id || "");
    const limit = Number(req.query.limit ?? 100);
    const offset = Number(req.query.offset ?? 0);
    res.json(
      storage.listEvents({
        conversation_id: Number.isInteger(conversationId) ? conversationId : undefined,
        event_type: eventType,
        platform,
        account_id: accountId,
        limit,
        offset,
      })
    );
  });

  app.get("/api/export/events", requireApiToken, (req, res) => {
    const convIdRaw = req.query.conversation_id;
    const conversationId =
      convIdRaw !== undefined && convIdRaw !== "" ? Number(convIdRaw) : undefined;
    const eventType = String(req.query.event_type || "");
    const platform = String(req.query.platform || "");
    const accountId = String(req.query.account_id || "");
    const { filename, content, recordCount } = storage.exportEventsJsonl({
      conversation_id: Number.isInteger(conversationId) ? conversationId : undefined,
      event_type: eventType,
      platform,
      account_id: accountId,
    });
    res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("X-Record-Count", String(recordCount));
    res.send(content);
  });

  // ==================== C1: Date Timeline (Asia/Taipei) ====================

  app.get("/api/timeline/days", requireApiToken, (req, res) => {
    const filterOpts = {
      start_date: String(req.query.start_date || "") || undefined,
      end_date: String(req.query.end_date || "") || undefined,
      platform: String(req.query.platform || "") || undefined,
      account_id: String(req.query.account_id || "") || undefined,
    };
    const days = storage.listTimelineDays({
      ...filterOpts,
      limit: req.query.limit !== undefined ? Number(req.query.limit) : undefined,
      offset: req.query.offset !== undefined ? Number(req.query.offset) : undefined,
    });
    const total = storage.countTimelineDays(filterOpts);
    res.json({ timezone: "Asia/Taipei", total, items: days });
  });

  app.get("/api/timeline/messages", requireApiToken, (req, res) => {
    const result = storage.getTimelineMessages({
      date: String(req.query.date || "") || undefined,
      start_date: String(req.query.start_date || "") || undefined,
      end_date: String(req.query.end_date || "") || undefined,
      platform: String(req.query.platform || "") || undefined,
      account_id: String(req.query.account_id || "") || undefined,
      limit: req.query.limit !== undefined ? Number(req.query.limit) : undefined,
      offset: req.query.offset !== undefined ? Number(req.query.offset) : undefined,
    });
    res.json({ timezone: "Asia/Taipei", ...result });
  });

  // ==================== C2: Life Stages ====================

  app.get("/api/life-stages", requireApiToken, (_req, res) => {
    res.json({ items: storage.listLifeStages() });
  });

  app.post("/api/life-stages", requireApiToken, (req, res) => {
    try {
      const body = (req.body || {}) as {
        name?: string;
        start_date?: string;
        end_date?: string;
        color?: string;
        note?: string;
      };
      const created = storage.createLifeStage({
        name: body.name || "",
        start_date: body.start_date || "",
        end_date: body.end_date || "",
        color: body.color,
        note: body.note,
      });
      res.status(201).json(created);
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  app.put("/api/life-stages/:id", requireApiToken, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ detail: "Invalid life stage id" });
      return;
    }
    try {
      const updated = storage.updateLifeStage(id, req.body || {});
      if (!updated) {
        res.status(404).json({ detail: "Life stage not found" });
        return;
      }
      res.json(updated);
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete("/api/life-stages/:id", requireApiToken, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ detail: "Invalid life stage id" });
      return;
    }
    const ok = storage.deleteLifeStage(id);
    if (!ok) {
      res.status(404).json({ detail: "Life stage not found" });
      return;
    }
    res.json({ status: "deleted", id });
  });

  // ==================== C3: People Directory ====================

  app.get("/api/people", requireApiToken, (_req, res) => {
    res.json({ items: storage.listPeople() });
  });

  app.get("/api/people/suggestions", requireApiToken, (req, res) => {
    const limit = Number(req.query.limit ?? 20);
    res.json({ items: storage.getPeopleSuggestions(limit) });
  });

  // P0-6: Batch reclassify speaker names as Self (user) or Other (assistant)
  app.post("/api/people/reclassify-self", requireApiToken, (req, res) => {
    const body = (req.body || {}) as {
      platform?: string;
      speaker_names?: string[];
      is_self?: boolean;
    };
    const names = Array.isArray(body.speaker_names)
      ? body.speaker_names.map((s) => String(s || "").trim()).filter(Boolean)
      : [];
    if (!names.length) {
      res.status(400).json({ detail: "請提供至少一個發言者名稱 (speaker_names)" });
      return;
    }
    const result = storage.reclassifySelfSpeaker({
      platform: typeof body.platform === "string" ? body.platform.trim() : "",
      speaker_names: names,
      is_self: body.is_self !== false,
    });
    res.json({ status: "ok", ...result });
  });

  app.post("/api/people", requireApiToken, (req, res) => {
    try {
      const body = (req.body || {}) as {
        display_name?: string;
        note?: string;
        is_self?: boolean;
        aliases?: Array<{ platform: string; speaker_name: string }>;
      };
      const created = storage.createPerson({
        display_name: body.display_name || "",
        note: body.note,
        is_self: Boolean(body.is_self),
        aliases: Array.isArray(body.aliases) ? body.aliases : [],
      });
      res.status(201).json(created);
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  app.put("/api/people/:id", requireApiToken, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ detail: "Invalid person id" });
      return;
    }
    try {
      const updated = storage.updatePerson(id, req.body || {});
      if (!updated) {
        res.status(404).json({ detail: "Person not found" });
        return;
      }
      res.json(updated);
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete("/api/people/:id", requireApiToken, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ detail: "Invalid person id" });
      return;
    }
    const ok = storage.deletePerson(id);
    if (!ok) {
      res.status(404).json({ detail: "Person not found" });
      return;
    }
    res.json({ status: "deleted", id });
  });

  // ==================== Assets, Import (A3), Desktop/Notes Scan (C4), Streaming Corpus ETL (B4+C2+C5) ====================

  app.get("/api/assets/*assetPath", requireApiToken, (req, res) => {
    const rawParam = (req.params as Record<string, string | string[]>).assetPath;
    const assetPath = Array.isArray(rawParam) ? rawParam.join("/") : String(rawParam || "");
    const resolved = storage.resolveAssetFile(assetPath);
    if (!resolved) {
      res.status(404).json({ detail: "Asset not found" });
      return;
    }
    res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.type(resolved.mime).sendFile(resolved.filePath);
  });

  app.post("/api/import", requireApiToken, upload.single("file"), async (req, res) => {
    if (rejectIfJobRunning(res, "import", "匯入")) return;
    const filePath = req.file?.path;
    try {
      if (!req.file || !filePath) {
        res.status(400).json({ detail: "請選擇要匯入的檔案。" });
        return;
      }
      const platform = String(req.body?.platform || "auto");
      const accountId = String(req.body?.account_id || "default");
      const selfNames = String(req.body?.self_names || "");
      const summary = await scheduler.jobs.run("import", "解析並匯入檔案", (report) =>
        importArchiveFile(
          storage,
          filePath,
          req.file!.originalname || "upload.json",
          platform,
          accountId,
          selfNames,
          { onProgress: report }
        )
      );
      res.json({ status: "ok", summary });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) });
    } finally {
      if (filePath) {
        await fsp.rm(filePath, { force: true }).catch(() => {});
      }
    }
  });

  app.post("/api/desktop/scan", requireApiToken, async (_req, res) => {
    const results = await scheduler.jobs.run("desktop-scan", "掃描桌面與筆記", (report) =>
      watcher.scanAll(report)
    );
    res.json({ status: "ok", synced: results });
  });

  // B4 + C2 + C5: True streaming JSONL corpus export
  app.get("/api/export/corpus", requireApiToken, async (req, res) => {
    try {
      const mode = req.query.mode === "self_only" ? "self_only" : "all";
      const platform = String(req.query.platform || "");
      const accountId = String(req.query.account_id || "");
      const startDate = String(req.query.start_date || "") || undefined;
      const endDate = String(req.query.end_date || "") || undefined;
      const lifeStageIdRaw = req.query.life_stage_id ? Number(req.query.life_stage_id) : undefined;
      const lifeStageId =
        lifeStageIdRaw && Number.isInteger(lifeStageIdRaw) && lifeStageIdRaw > 0
          ? lifeStageIdRaw
          : undefined;
      const excludeSensitive =
        req.query.exclude_sensitive === undefined
          ? true
          : req.query.exclude_sensitive !== "0" && req.query.exclude_sensitive !== "false";
      const redactPrivacy =
        req.query.redact_privacy === "1" || req.query.redact_privacy === "true";

      const filename = mode === "self_only" ? "corpus_self_only.jsonl" : "corpus_all.jsonl";
      res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);

      if (scheduler.jobs.isRunning("export-corpus")) {
        res.status(409).json({ detail: "語料匯出正在進行中，請等它完成再試。" });
        return;
      }
      await scheduler.jobs.run("export-corpus", "匯出語料", (report) =>
        storage.streamCorpusJsonl(res, {
          mode,
          platform,
          account_id: accountId,
          start_date: startDate,
          end_date: endDate,
          life_stage_id: lifeStageId,
          exclude_sensitive: excludeSensitive,
          redact_privacy: redactPrivacy,
          onProgress: report,
        })
      );
      res.end();
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({ detail: err instanceof Error ? err.message : String(err) });
      } else {
        res.end();
      }
    }
  });

  // ==================== Dashboard HTML (strict nonce CSP) ====================

  const publicDir = path.resolve(process.cwd(), "public");
  const indexHtmlPath = path.join(publicDir, "index.html");

  app.get("/", (_req, res) => {
    if (!fs.existsSync(indexHtmlPath)) {
      res.status(404).send("Dashboard index.html not found");
      return;
    }
    const nonce = crypto.randomBytes(16).toString("base64");
    const frameAncestors = strictLoopback ? "'none'" : "*";
    res.setHeader(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        `script-src 'nonce-${nonce}'`,
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' blob: data:",
        "media-src 'self' blob:",
        "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'self'",
        `frame-ancestors ${frameAncestors}`,
      ].join("; ")
    );
    const rawHtml = fs.readFileSync(indexHtmlPath, "utf8");
    // Never embed the API token in HTML when bound to a non-loopback
    // address (npm run dev:preview on 0.0.0.0): anyone who can reach
    // the page could otherwise read the token out of the markup.
    const tokenMeta = strictLoopback
      ? `<meta name="ai-archive-token" content="${cfg.api_token}" />`
      : "";
    const injectedHtml = rawHtml
      .replace("</head>", tokenMeta ? `  ${tokenMeta}\n</head>` : "</head>")
      .replace("<script>", `<script nonce="${nonce}">`);
    res.type("text/html; charset=utf-8").send(injectedHtml);
  });

  // Symlink guard for static files: express.static only checks the
  // string path, so a link planted inside public/ could otherwise
  // serve files outside it without authentication.
  app.use((req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      next();
      return;
    }
    let decoded = "";
    try {
      decoded = decodeURIComponent(req.path);
    } catch {
      next();
      return;
    }
    const candidate = path.resolve(publicDir, `.${decoded}`);
    if (
      candidate.startsWith(publicDir + path.sep) &&
      fs.existsSync(candidate) &&
      !resolveRealPathInside(publicDir, candidate)
    ) {
      res.status(404).send("Not found");
      return;
    }
    next();
  });
  app.use(express.static(publicDir, { index: false }));

  return { app, storage, watcher, scheduler, inboxWatcher, config: cfg };
}

export function createArchiveApp(options?: Parameters<typeof createApp>[0]) {
  return createApp(options).app;
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  verifyNodeRuntime();
  const { config: cfg, archive_dir_source: archiveDirSource } = loadConfigWithMeta(CONFIG_PATH);
  const host = process.env.HOST || cfg.host || "127.0.0.1";
  const port = Number(process.env.PORT || cfg.port || 18765);
  let httpServer: ReturnType<typeof app.listen> | null = null;
  let shuttingDown = false;
  const gracefulShutdown = (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Life Archive] 收到關閉訊號 (${reason})，停止接受新連線並等待進行中寫入完成...`);
    // Hard deadline: never hang forever on a stuck connection; the tray
    // falls back to taskkill /F after its own wait, this is the last line.
    const forceTimer = setTimeout(() => {
      console.error("[Life Archive] 優雅關閉逾時，強制結束。");
      process.exit(1);
    }, 10_000);
    forceTimer.unref();
    try { scheduler.stop(); } catch { /* ignore */ }
    try { watcher.stop(); } catch { /* ignore */ }
    try { inboxWatcher.stop(); } catch { /* ignore */ }
    const finish = () => {
      try { storage.close(); } catch { /* ignore */ }
      clearTimeout(forceTimer);
      console.log("[Life Archive] 已優雅關閉。");
      process.exit(0);
    };
    if (httpServer) {
      httpServer.close(() => finish());
      // Drop idle keep-alive sockets so close() is not blocked by them;
      // in-flight requests still run to completion.
      httpServer.closeIdleConnections?.();
    } else {
      finish();
    }
  };
  const { app, storage, watcher, scheduler, inboxWatcher } = createApp({
    config: cfg,
    configPath: CONFIG_PATH,
    archiveDirSource,
    host,
    port,
    strictLoopback: isLoopbackHost(host),
    onShutdownRequest: () => gracefulShutdown("POST /api/shutdown"),
  });
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));
  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));

  if (cfg.desktop_watch_enabled && cfg.watch_desktop_apps) {
    watcher.start();
  }
  inboxWatcher.start();
  scheduler.start();
  probeSharpAtStartup(); // 啟動時探測一次，sharp_unavailable 警示不必等到第一張圖片

  httpServer = app.listen(port, host, () => {
    console.log("=".repeat(64));
    console.log(`Life Archive Suite v${APP_VERSION}（終身封存版 · Node.js + SQLite）已啟動！`);
    console.log(`儀表板網址：http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`);
    console.log(`資料夾位置：${storage.archive_dir}（${archiveDirSourceLabel(archiveDirSource)}）`);
    console.log(`資料庫完整性：${storage.lastIntegrityCheck.ok ? "正常 (ok)" : `異常 (${storage.lastIntegrityCheck.messages.join("; ")})`}`);
    const mismatch = detectArchiveDirMismatch(storage.archive_dir);
    if (mismatch) {
      console.error(
        `[CRITICAL] 偵測到兩處封存資料夾！目前使用：${mismatch.active_dir}（約 ${mismatch.active_conversations} 篇），但專案目錄內仍有既有資料：${mismatch.project_archive_dir}（約 ${mismatch.project_conversations} 篇）。請確認 config.json 的 archive_dir 以避免資料分岔！`
      );
    }
    if (!isLoopbackHost(host)) {
      console.warn(
        `[安全提醒] 目前綁定於非本機位址 (${host})，已放寬 Host/CORS 檢查以相容預覽環境；存放真實私人封存資料時請務必僅綁定 127.0.0.1。`
      );
    }
    console.log("=".repeat(64));
  });
}
