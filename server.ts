import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import cors from "cors";
import multer from "multer";
import { DEFAULT_CONFIG_PATH, loadConfig, saveConfig } from "./src/config.ts";
import type { AppConfig } from "./src/config.ts";
import { ArchiveStorage } from "./src/storage.ts";
import type { AttachmentInput, ConversationBranch, MessageInput } from "./src/storage.ts";
import { sanitizeCitations } from "./src/detectors.ts";
import { importArchiveBytes } from "./src/importers.ts";
import { DesktopWatcherManager } from "./src/watchers.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const APP_VERSION = "2.4.0";
export const MIN_NODE_MAJOR = 22;
export const MIN_NODE_MINOR = 13;

export function checkMinimumNodeVersion(versionStr: string = process.versions.node): {
  ok: boolean;
  current: string;
  required: string;
} {
  const clean = String(versionStr || "").replace(/^v/i, "");
  const parts = clean.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const major = parts[0] || 0;
  const minor = parts[1] || 0;
  const ok =
    major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR);
  return {
    ok,
    current: clean,
    required: `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0`,
  };
}

function safeTokenEquals(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function parseExtensionOrigin(
  origin: string | undefined
): { scheme: "chrome-extension" | "moz-extension"; id: string } | null {
  const raw = String(origin || "").trim();
  const m = /^(chrome-extension|moz-extension):\/\/([a-z0-9_-]{8,64})$/i.exec(raw);
  if (!m) return null;
  return {
    scheme: m[1].toLowerCase() as "chrome-extension" | "moz-extension",
    id: m[2].toLowerCase(),
  };
}

export function isAllowedHostHeader(
  hostHeader: string | undefined,
  expectedPort: number
): boolean {
  const raw = String(hostHeader || "").trim().toLowerCase();
  if (!raw) return false;
  // Match loopback hosts only: 127.0.0.1, localhost, [::1] with optional :port
  const m = /^(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/.exec(raw);
  if (!m) return false;
  const reqPort = m[2] ? Number.parseInt(m[2], 10) : 80;
  if (!Number.isFinite(reqPort) || reqPort < 1 || reqPort > 65535) return false;
  if (expectedPort > 0) {
    return reqPort === expectedPort;
  }
  return true;
}

function sanitizeHttpAttachments(raw: unknown): AttachmentInput[] {
  if (!Array.isArray(raw)) return [];
  const safe: AttachmentInput[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    // Never accept local_path or raw_bytes from untrusted HTTP payloads (blocks local file read)
    const entry: AttachmentInput = {};
    if (typeof obj.data_url === "string" && obj.data_url.startsWith("data:")) {
      entry.data_url = obj.data_url;
    }
    if (typeof obj.mime === "string") entry.mime = obj.mime.slice(0, 120);
    if (typeof obj.filename === "string") entry.filename = obj.filename.slice(0, 200);
    if (typeof obj.alt === "string") entry.alt = obj.alt.slice(0, 500);
    if (typeof obj.original_url === "string") entry.original_url = obj.original_url.slice(0, 2000);
    if (typeof obj.relpath === "string" && obj.relpath.startsWith("_assets/") && !obj.relpath.includes("..")) {
      entry.relpath = obj.relpath;
    }
    if (typeof obj.sha256 === "string" && /^[a-f0-9]{64}$/i.test(obj.sha256)) {
      entry.sha256 = obj.sha256.toLowerCase();
    }
    if (entry.data_url || entry.relpath) {
      safe.push(entry);
    }
  }
  return safe;
}

export function createArchiveApp(options: {
  config: AppConfig;
  storage: ArchiveStorage;
  watcherMgr: DesktopWatcherManager;
  host: string;
  port: number;
  configPath?: string;
}) {
  const { config, storage, watcherMgr, host, port } = options;
  const configPath = options.configPath || DEFAULT_CONFIG_PATH;
  const isCloudPreview = host === "0.0.0.0";

  const app = express();
  app.disable("x-powered-by");

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 100 * 1024 * 1024 },
  });

  // 1. Baseline security headers on every response
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    if (!isCloudPreview) {
      res.setHeader("X-Frame-Options", "SAMEORIGIN");
    }
    next();
  });

  // 2. Host header validation in local mode to block DNS rebinding attacks
  if (!isCloudPreview) {
    app.use((req: Request, res: Response, next: NextFunction) => {
      const reqHost = req.header("host");
      if (!isAllowedHostHeader(reqHost, port)) {
        res.status(403).json({
          detail: "Forbidden: invalid Host header (DNS rebinding protection).",
        });
        return;
      }
      next();
    });
  }

  function isExtensionAllowed(extId: string): boolean {
    const allowlist = Array.isArray(config.allowed_extension_ids)
      ? config.allowed_extension_ids
      : [];
    if (allowlist.length === 0) return true;
    return allowlist.includes(extId);
  }

  function isAllowedOrigin(origin: string | undefined, req: Request): boolean {
    if (!origin) return true;
    if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin)) {
      return true;
    }
    const ext = parseExtensionOrigin(origin);
    if (ext) {
      return isExtensionAllowed(ext.id);
    }
    if (isCloudPreview) {
      // In cloud preview mode, allow only exact same-host origins (never wildcard *)
      try {
        const originHost = new URL(origin).host.toLowerCase();
        const forwardedHost = String(req.header("x-forwarded-host") || req.header("host") || "")
          .split(",")[0]
          .trim()
          .toLowerCase();
        if (forwardedHost && originHost === forwardedHost) {
          return true;
        }
      } catch {
        return false;
      }
    }
    return false;
  }

  app.use((req: Request, res: Response, next: NextFunction) => {
    const reqOrigin = req.header("origin");
    if (reqOrigin && !isAllowedOrigin(reqOrigin, req)) {
      res.status(403).json({
        detail: `Forbidden: origin '${reqOrigin}' is not allowed.`,
      });
      return;
    }
    cors({
      origin: (origin, callback) => {
        callback(null, isAllowedOrigin(origin, req));
      },
      allowedHeaders: ["Content-Type", "X-Archive-Token", "Authorization"],
    })(req, res, next);
  });

  app.use(express.json({ limit: "50mb" }));

  function requireApiToken(req: Request, res: Response, next: NextFunction): void {
    if (!config.require_api_token) {
      next();
      return;
    }
    const headerToken = (req.header("x-archive-token") || "").trim();
    const authHeader = (req.header("authorization") || "").trim();
    const bearerToken = authHeader.toLowerCase().startsWith("bearer ")
      ? authHeader.slice(7).trim()
      : "";
    const provided = headerToken || bearerToken;

    if (!safeTokenEquals(provided, config.api_token)) {
      res.status(401).json({
        detail: "Unauthorized: missing or invalid X-Archive-Token header.",
      });
      return;
    }
    next();
  }

  const webIndexPath = path.resolve(__dirname, "public", "index.html");

  app.get("/", (_req: Request, res: Response) => {
    if (!fs.existsSync(webIndexPath)) {
      res.type("html").send("<h1>AI Archive Suite Daemon Running</h1>");
      return;
    }
    // Inject same-origin API token + per-request CSP nonce into Dashboard HTML
    const rawHtml = fs.readFileSync(webIndexPath, "utf8");
    const safeToken = config.api_token.replace(/[^a-zA-Z0-9_-]/g, "");
    const cspNonce = crypto.randomBytes(16).toString("base64");
    const injected = rawHtml
      .replace(
        "</head>",
        `  <meta name="ai-archive-token" content="${safeToken}" />\n</head>`
      )
      .replace("<script>", `<script nonce="${cspNonce}">`);

    const cspDirectives = [
      "default-src 'self'",
      `script-src 'nonce-${cspNonce}'`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
    ];
    if (!isCloudPreview) {
      cspDirectives.push("frame-ancestors 'self'");
    }
    res.setHeader("Content-Security-Policy", cspDirectives.join("; "));
    res.setHeader("Cache-Control", "no-store");
    res.type("html").send(injected);
  });

  // Minimal health check (never leaks local filesystem paths without auth)
  app.get("/api/health", (_req: Request, res: Response) => {
    res.json({
      status: "ok",
      version: APP_VERSION,
      host,
      port,
      webp_enabled: storage.convert_images_to_webp,
      auth_required: config.require_api_token,
      db_integrity_ok: storage.lastIntegrityCheck.ok,
    });
  });

  // On-demand SQLite PRAGMA integrity_check
  app.get("/api/integrity", requireApiToken, (_req: Request, res: Response) => {
    const result = storage.checkIntegrity();
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  });

  // One-click WAL-safe online backup ZIP (VACUUM INTO archive.db + _assets + config.json + manifest)
  app.get("/api/backup", requireApiToken, (_req: Request, res: Response) => {
    try {
      const backup = storage.createBackupZip(configPath);
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", `attachment; filename="${backup.filename}"`);
      res.setHeader("X-Backup-Files", String(backup.files_count));
      res.setHeader("X-Integrity-Ok", backup.integrity.ok ? "true" : "false");
      res.setHeader("Cache-Control", "no-store");
      res.send(backup.buffer);
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  // Extension-only bootstrap endpoint with allowlist + TOFU first-extension pinning
  app.get("/api/auth/token", (req: Request, res: Response) => {
    const origin = (req.header("origin") || "").trim();
    const ext = parseExtensionOrigin(origin);
    if (!ext) {
      res.status(403).json({
        detail:
          "Token bootstrap is restricted to browser extension origins. Copy token from Dashboard Settings or config.json.",
      });
      return;
    }

    const allowlist = Array.isArray(config.allowed_extension_ids)
      ? config.allowed_extension_ids
      : [];

    if (allowlist.length > 0 && !allowlist.includes(ext.id)) {
      res.status(403).json({
        detail: `Extension ID '${ext.id}' is not authorized. Add it to allowed_extension_ids in Dashboard Settings or config.json.`,
      });
      return;
    }

    // Trust-On-First-Use: automatically pin the first connecting extension so other installed extensions are blocked
    if (allowlist.length === 0 && config.auto_pin_first_extension !== false) {
      config.allowed_extension_ids = [ext.id];
      try {
        saveConfig(config, configPath);
      } catch {
        // Non-fatal if running in read-only test dir
      }
    }

    res.setHeader("Cache-Control", "no-store");
    res.json({
      api_token: config.api_token,
      auth_required: config.require_api_token,
      pinned_extension_id: ext.id,
    });
  });

  app.post("/api/ingest", requireApiToken, async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const platform = typeof body.platform === "string" ? body.platform : "";
      if (!platform) {
        res.status(422).json({ detail: "Field 'platform' is required." });
        return;
      }

      const rawMessages = Array.isArray(body.messages) ? body.messages : [];
      const msgs: MessageInput[] = rawMessages
        .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"))
        .map((m) => ({
          role: typeof m.role === "string" ? m.role : "assistant",
          speaker: typeof m.speaker === "string" ? m.speaker : "",
          content: typeof m.content === "string" ? m.content : "",
          created_at: typeof m.created_at === "string" ? m.created_at : "",
          timestamp_source:
            m.timestamp_source === "source" || m.timestamp_source === "captured"
              ? m.timestamp_source
              : undefined,
          platform_msg_id: typeof m.platform_msg_id === "string" ? m.platform_msg_id : undefined,
          model_name: typeof m.model_name === "string" ? m.model_name : undefined,
          citations: Array.isArray(m.citations) ? sanitizeCitations(m.citations) : undefined,
          attachments: sanitizeHttpAttachments(m.attachments),
        }));

      const result = await storage.upsertConversation({
        platform,
        account_id: typeof body.account_id === "string" ? body.account_id : "default",
        external_id: typeof body.external_id === "string" ? body.external_id : "",
        title: typeof body.title === "string" ? body.title : "Untitled Conversation",
        messages: msgs,
        url: typeof body.url === "string" ? body.url : "",
        source_type: typeof body.source_type === "string" ? body.source_type : "web",
        model_name: typeof body.model_name === "string" ? body.model_name : "",
        system_prompt: typeof body.system_prompt === "string" ? body.system_prompt : "",
        custom_instructions:
          typeof body.custom_instructions === "string" ? body.custom_instructions : "",
        project_name: typeof body.project_name === "string" ? body.project_name : "",
        model_params:
          body.model_params && typeof body.model_params === "object" && !Array.isArray(body.model_params)
            ? (body.model_params as Record<string, unknown>)
            : undefined,
        branches: Array.isArray(body.branches) ? (body.branches as ConversationBranch[]) : undefined,
        created_at: typeof body.created_at === "string" ? body.created_at : "",
        updated_at: typeof body.updated_at === "string" ? body.updated_at : "",
        is_partial_snapshot: body.is_partial_snapshot === true,
        is_streaming: body.is_streaming === true,
        deletion_cooldown_strikes:
          typeof body.deletion_cooldown_strikes === "number" &&
          Number.isFinite(body.deletion_cooldown_strikes)
            ? Math.max(1, Math.round(body.deletion_cooldown_strikes))
            : undefined,
      });

      res.json(result);
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/reconcile/sidebar", requireApiToken, (req: Request, res: Response) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const platform = typeof body.platform === "string" ? body.platform : "";
    if (!platform) {
      res.status(422).json({ detail: "Field 'platform' is required." });
      return;
    }
    const visibleIds = Array.isArray(body.visible_external_ids)
      ? body.visible_external_ids.map((x) => String(x || "")).filter(Boolean)
      : [];
    const threshold =
      typeof body.threshold === "number" && Number.isFinite(body.threshold)
        ? Math.max(1, Math.min(10, Math.round(body.threshold)))
        : 2;

    const result = storage.reconcilePlatformConversations({
      platform,
      account_id: typeof body.account_id === "string" ? body.account_id : "default",
      visible_external_ids: visibleIds,
      threshold,
      sidebar_complete: body.sidebar_complete === true,
      is_filtered: body.is_filtered === true,
      is_collapsed: body.is_collapsed === true,
    });
    res.json(result);
  });

  app.get("/api/conversations", requireApiToken, (req: Request, res: Response) => {
    const platform = typeof req.query.platform === "string" ? req.query.platform : "";
    const accountId = typeof req.query.account_id === "string" ? req.query.account_id : "";
    const q = typeof req.query.q === "string" ? req.query.q : "";
    const includeDeleted =
      req.query.include_deleted === "true" || req.query.include_deleted === "1";
    const sensitiveOnly =
      req.query.sensitive_only === "true" || req.query.sensitive_only === "1";
    const rawLimit = Number.parseInt(String(req.query.limit ?? "50"), 10);
    const rawOffset = Number.parseInt(String(req.query.offset ?? "0"), 10);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, rawLimit)) : 50;
    const offset = Number.isFinite(rawOffset) ? Math.max(0, rawOffset) : 0;

    const { items, total } = storage.listConversations({
      platform,
      query: q,
      account_id: accountId,
      include_deleted: includeDeleted,
      sensitive_only: sensitiveOnly,
      limit,
      offset,
    });

    res.json({ items, total, limit, offset });
  });

  app.get("/api/conversations/:conv_id", requireApiToken, (req: Request, res: Response) => {
    const convId = Number.parseInt(String(req.params.conv_id), 10);
    if (!Number.isFinite(convId)) {
      res.status(422).json({ detail: "Invalid conversation ID" });
      return;
    }
    const rawEventsLimit = Number.parseInt(String(req.query.events_limit ?? "200"), 10);
    const rawEventsOffset = Number.parseInt(String(req.query.events_offset ?? "0"), 10);
    const conv = storage.getConversation(convId, {
      eventsLimit: Number.isFinite(rawEventsLimit) ? rawEventsLimit : 200,
      eventsOffset: Number.isFinite(rawEventsOffset) ? rawEventsOffset : 0,
    });
    if (!conv) {
      res.status(404).json({ detail: "Conversation not found" });
      return;
    }
    res.json(conv);
  });

  app.delete("/api/conversations/:conv_id", requireApiToken, (req: Request, res: Response) => {
    const convId = Number.parseInt(String(req.params.conv_id), 10);
    if (!Number.isFinite(convId)) {
      res.status(422).json({ detail: "Invalid conversation ID" });
      return;
    }
    const conv = storage.softDeleteConversation(convId);
    if (!conv) {
      res.status(404).json({ detail: "Conversation not found" });
      return;
    }
    res.json({ status: "deleted", conversation: conv });
  });

  app.post("/api/conversations/:conv_id/restore", requireApiToken, (req: Request, res: Response) => {
    const convId = Number.parseInt(String(req.params.conv_id), 10);
    if (!Number.isFinite(convId)) {
      res.status(422).json({ detail: "Invalid conversation ID" });
      return;
    }
    const conv = storage.restoreConversation(convId);
    if (!conv) {
      res.status(404).json({ detail: "Conversation not found" });
      return;
    }
    res.json({ status: "restored", conversation: conv });
  });

  app.get(/^\/api\/assets\/(.+)$/, requireApiToken, (req: Request, res: Response) => {
    let assetPath = "";
    try {
      assetPath = decodeURIComponent(req.params[0] || "");
    } catch {
      res.status(400).json({ detail: "Malformed asset path" });
      return;
    }
    const resolved = storage.resolveAssetFile(assetPath);
    if (!resolved) {
      res.status(404).json({ detail: "Asset not found" });
      return;
    }
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.setHeader("Content-Type", resolved.mime);
    res.sendFile(resolved.filePath);
  });

  app.get("/api/stats", requireApiToken, (_req: Request, res: Response) => {
    const stats = storage.getStats();
    res.json({
      ...stats,
      host,
      port,
      desktop_last_scan: watcherMgr.lastScanSummary,
      settings: {
        convert_images_to_webp: storage.convert_images_to_webp,
        webp_quality: storage.webp_quality,
        save_raw_json: storage.save_raw_json,
        desktop_watch_enabled: config.desktop_watch_enabled,
        desktop_poll_interval_sec: config.desktop_poll_interval_sec,
        require_api_token: config.require_api_token,
        allowed_extension_ids: config.allowed_extension_ids || [],
        auto_pin_first_extension: config.auto_pin_first_extension !== false,
        desktop_paths: config.desktop_paths,
      },
    });
  });

  app.post("/api/settings", requireApiToken, (req: Request, res: Response) => {
    const body = (req.body || {}) as Record<string, unknown>;
    let watcherChanged = false;

    if (typeof body.convert_images_to_webp === "boolean") {
      config.convert_images_to_webp = body.convert_images_to_webp;
      storage.convert_images_to_webp = body.convert_images_to_webp;
    }
    if (typeof body.webp_quality === "number" && Number.isFinite(body.webp_quality)) {
      const q = Math.max(50, Math.min(100, Math.round(body.webp_quality)));
      config.webp_quality = q;
      storage.webp_quality = q;
    }
    if (typeof body.save_raw_json === "boolean") {
      config.save_raw_json = body.save_raw_json;
      storage.save_raw_json = body.save_raw_json;
    }
    if (typeof body.desktop_watch_enabled === "boolean") {
      if (config.desktop_watch_enabled !== body.desktop_watch_enabled) {
        watcherChanged = true;
      }
      config.desktop_watch_enabled = body.desktop_watch_enabled;
    }
    if (
      typeof body.desktop_poll_interval_sec === "number" &&
      Number.isFinite(body.desktop_poll_interval_sec)
    ) {
      const sec = Math.max(10, Math.round(body.desktop_poll_interval_sec));
      if (config.desktop_poll_interval_sec !== sec) {
        watcherChanged = true;
      }
      config.desktop_poll_interval_sec = sec;
    }
    if (Array.isArray(body.allowed_extension_ids)) {
      config.allowed_extension_ids = Array.from(
        new Set(
          body.allowed_extension_ids
            .map((id) => String(id || "").trim().toLowerCase())
            .filter((id) => /^[a-z0-9_-]{8,64}$/.test(id))
        )
      );
    }
    if (typeof body.auto_pin_first_extension === "boolean") {
      config.auto_pin_first_extension = body.auto_pin_first_extension;
    }
    if (body.desktop_paths && typeof body.desktop_paths === "object") {
      const dp = body.desktop_paths as Record<string, unknown>;
      if (typeof dp.cursor === "string") config.desktop_paths.cursor = dp.cursor;
      if (typeof dp.antigravity === "string") config.desktop_paths.antigravity = dp.antigravity;
      if (typeof dp.codex === "string") config.desktop_paths.codex = dp.codex;
      if (typeof dp.vscode_copilot === "string") {
        config.desktop_paths.vscode_copilot = dp.vscode_copilot;
      }
      watcherChanged = true;
    }

    saveConfig(config, configPath);
    if (watcherChanged) {
      watcherMgr.startBackground();
    }

    res.json({
      status: "saved",
      settings: {
        convert_images_to_webp: config.convert_images_to_webp,
        webp_quality: config.webp_quality,
        save_raw_json: config.save_raw_json,
        desktop_watch_enabled: config.desktop_watch_enabled,
        desktop_poll_interval_sec: config.desktop_poll_interval_sec,
        require_api_token: config.require_api_token,
        allowed_extension_ids: config.allowed_extension_ids || [],
        auto_pin_first_extension: config.auto_pin_first_extension !== false,
        desktop_paths: config.desktop_paths,
      },
    });
  });

  app.post("/api/desktop/scan", requireApiToken, async (_req: Request, res: Response) => {
    try {
      const summary = await watcherMgr.scanAll();
      res.json({ status: "ok", summary });
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/import", requireApiToken, upload.single("file"), async (req: Request, res: Response) => {
    const file = req.file;
    if (!file || !file.buffer || file.buffer.length === 0) {
      res.status(400).json({ detail: "上傳的檔案為空。" });
      return;
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const platform = typeof body.platform === "string" && body.platform ? body.platform : "auto";
    const accountId =
      typeof body.account_id === "string" && body.account_id ? body.account_id : "default";
    const selfNames = typeof body.self_names === "string" ? body.self_names : "";

    try {
      const summary = await importArchiveBytes(
        storage,
        file.originalname || "export.json",
        file.buffer,
        platform,
        accountId,
        selfNames
      );
      res.json({ status: "ok", summary });
    } catch (err) {
      res.status(400).json({ detail: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get("/api/export/corpus", requireApiToken, (req: Request, res: Response) => {
    const mode = req.query.mode === "self_only" ? "self_only" : "all";
    const platform = typeof req.query.platform === "string" ? req.query.platform : "";
    const accountId = typeof req.query.account_id === "string" ? req.query.account_id : "";
    const excludeSensitive =
      req.query.exclude_sensitive === "true" || req.query.exclude_sensitive === "1";

    const exported = storage.exportCorpusJsonl({
      mode,
      platform,
      account_id: accountId,
      exclude_sensitive: excludeSensitive,
    });

    res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${exported.filename}"`);
    res.setHeader("X-Corpus-Records", String(exported.recordCount));
    res.setHeader("X-Excluded-Sensitive", String(exported.excludedSensitiveCount));
    res.send(exported.content);
  });

  app.get("/api/events", requireApiToken, (req: Request, res: Response) => {
    const rawConvId = req.query.conversation_id
      ? Number.parseInt(String(req.query.conversation_id), 10)
      : NaN;
    const eventType = typeof req.query.event_type === "string" ? req.query.event_type : "";
    const platform = typeof req.query.platform === "string" ? req.query.platform : "";
    const accountId = typeof req.query.account_id === "string" ? req.query.account_id : "";
    const rawLimit = Number.parseInt(String(req.query.limit ?? "100"), 10);
    const rawOffset = Number.parseInt(String(req.query.offset ?? "0"), 10);

    const result = storage.listEvents({
      conversation_id: Number.isFinite(rawConvId) ? rawConvId : undefined,
      event_type: eventType,
      platform,
      account_id: accountId,
      limit: Number.isFinite(rawLimit) ? rawLimit : 100,
      offset: Number.isFinite(rawOffset) ? rawOffset : 0,
    });
    res.json(result);
  });

  app.get("/api/export/events", requireApiToken, (req: Request, res: Response) => {
    const rawConvId = req.query.conversation_id
      ? Number.parseInt(String(req.query.conversation_id), 10)
      : NaN;
    const eventType = typeof req.query.event_type === "string" ? req.query.event_type : "";
    const platform = typeof req.query.platform === "string" ? req.query.platform : "";
    const accountId = typeof req.query.account_id === "string" ? req.query.account_id : "";

    const exported = storage.exportEventsJsonl({
      conversation_id: Number.isFinite(rawConvId) ? rawConvId : undefined,
      event_type: eventType,
      platform,
      account_id: accountId,
    });

    res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${exported.filename}"`);
    res.setHeader("X-Event-Records", String(exported.recordCount));
    res.send(exported.content);
  });

  return app;
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectEntry) {
  const nodeCheck = checkMinimumNodeVersion();
  if (!nodeCheck.ok) {
    console.error(
      `[ERROR] AI Archive Suite requires Node.js >= ${nodeCheck.required} (unflagged node:sqlite). Current version: v${nodeCheck.current}.`
    );
    process.exit(1);
  }

  const config = loadConfig(DEFAULT_CONFIG_PATH);
  const HOST = process.env.HOST || config.host || "127.0.0.1";
  const PORT = Number(process.env.PORT || config.port || 18765);

  if (HOST === "0.0.0.0") {
    console.warn(
      "[WARN] Running in 0.0.0.0 preview/dev mode. Do NOT use `npm run dev` with real private archive data on untrusted networks; use `npm start` (127.0.0.1:18765) for local archiving."
    );
  }

  const storage = new ArchiveStorage({
    archive_dir: config.archive_dir,
    convert_images_to_webp: config.convert_images_to_webp,
    webp_quality: config.webp_quality,
    save_raw_json: config.save_raw_json,
  });

  const watcherMgr = new DesktopWatcherManager(config, storage);
  watcherMgr.startBackground();

  const app = createArchiveApp({
    config,
    storage,
    watcherMgr,
    host: HOST,
    port: PORT,
    configPath: DEFAULT_CONFIG_PATH,
  });

  const server = app.listen(PORT, HOST, () => {
    console.log(`AI Archive Suite v${APP_VERSION} running at http://${HOST}:${PORT}`);
    console.log(`Archive directory: ${storage.archive_dir}`);
    if (storage.lastIntegrityCheck.ok) {
      console.log(`SQLite integrity_check: OK (${storage.lastIntegrityCheck.db_size_bytes} bytes)`);
    } else {
      console.error(
        `[WARN] SQLite integrity_check FAILED: ${storage.lastIntegrityCheck.messages.join("; ")}`
      );
    }
  });

  const shutdown = () => {
    watcherMgr.stop();
    server.close(() => {
      storage.close();
      process.exit(0);
    });
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
