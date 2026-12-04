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
import type { AttachmentInput, MessageInput } from "./src/storage.ts";
import { importArchiveBytes } from "./src/importers.ts";
import { DesktopWatcherManager } from "./src/watchers.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const APP_VERSION = "2.2.0";

function safeTokenEquals(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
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
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 100 * 1024 * 1024 },
  });

  function isAllowedOrigin(origin: string | undefined): boolean {
    if (!origin) return true;
    if (
      /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin) ||
      origin.startsWith("chrome-extension://") ||
      origin.startsWith("moz-extension://")
    ) {
      return true;
    }
    if (isCloudPreview) {
      return true;
    }
    return false;
  }

  app.use(
    cors({
      origin: (origin, callback) => {
        if (isAllowedOrigin(origin)) {
          callback(null, true);
        } else {
          callback(new Error(`CORS blocked for origin: ${origin}`));
        }
      },
      allowedHeaders: ["Content-Type", "X-Archive-Token", "Authorization"],
    })
  );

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
    // Inject same-origin API token into Dashboard HTML (unreadable by cross-origin sites)
    const rawHtml = fs.readFileSync(webIndexPath, "utf8");
    const safeToken = config.api_token.replace(/"/g, "");
    const injected = rawHtml.replace(
      "</head>",
      `  <meta name="ai-archive-token" content="${safeToken}" />\n</head>`
    );
    res.setHeader("Cache-Control", "no-store");
    res.type("html").send(injected);
  });

  app.get("/api/health", (_req: Request, res: Response) => {
    res.json({
      status: "ok",
      version: APP_VERSION,
      host,
      port,
      archive_dir: storage.archive_dir,
      db_path: storage.db_path,
      webp_enabled: storage.convert_images_to_webp,
      auth_required: config.require_api_token,
    });
  });

  // Extension-only bootstrap endpoint: browsers guarantee arbitrary websites cannot spoof chrome-extension:// Origin
  app.get("/api/auth/token", (req: Request, res: Response) => {
    const origin = (req.header("origin") || "").trim();
    const isExtOrigin =
      origin.startsWith("chrome-extension://") || origin.startsWith("moz-extension://");
    if (!isExtOrigin) {
      res.status(403).json({
        detail: "Token bootstrap is restricted to browser extension origins. Copy token from Dashboard Settings or config.json.",
      });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({
      api_token: config.api_token,
      auth_required: config.require_api_token,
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
          attachments: Array.isArray(m.attachments) ? (m.attachments as AttachmentInput[]) : [],
        }));

      const result = await storage.upsertConversation({
        platform,
        account_id: typeof body.account_id === "string" ? body.account_id : "default",
        external_id: typeof body.external_id === "string" ? body.external_id : "",
        title: typeof body.title === "string" ? body.title : "Untitled Conversation",
        messages: msgs,
        url: typeof body.url === "string" ? body.url : "",
        source_type: typeof body.source_type === "string" ? body.source_type : "web",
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

  app.get("/api/conversations", (req: Request, res: Response) => {
    const platform = typeof req.query.platform === "string" ? req.query.platform : "";
    const accountId = typeof req.query.account_id === "string" ? req.query.account_id : "";
    const q = typeof req.query.q === "string" ? req.query.q : "";
    const includeDeleted =
      req.query.include_deleted === "true" || req.query.include_deleted === "1";
    const rawLimit = Number.parseInt(String(req.query.limit ?? "50"), 10);
    const rawOffset = Number.parseInt(String(req.query.offset ?? "0"), 10);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, rawLimit)) : 50;
    const offset = Number.isFinite(rawOffset) ? Math.max(0, rawOffset) : 0;

    const { items, total } = storage.listConversations({
      platform,
      query: q,
      account_id: accountId,
      include_deleted: includeDeleted,
      limit,
      offset,
    });

    res.json({ items, total, limit, offset });
  });

  app.get("/api/conversations/:conv_id", (req: Request, res: Response) => {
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

  app.get(/^\/api\/assets\/(.+)$/, (req: Request, res: Response) => {
    const assetPath = decodeURIComponent(req.params[0] || "");
    const resolved = storage.resolveAssetFile(assetPath);
    if (!resolved) {
      res.status(404).json({ detail: "Asset not found" });
      return;
    }
    res.setHeader("Content-Type", resolved.mime);
    res.sendFile(resolved.filePath);
  });

  app.get("/api/stats", (_req: Request, res: Response) => {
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

  app.get("/api/export/corpus", (req: Request, res: Response) => {
    const mode = req.query.mode === "self_only" ? "self_only" : "all";
    const platform = typeof req.query.platform === "string" ? req.query.platform : "";
    const accountId = typeof req.query.account_id === "string" ? req.query.account_id : "";

    const exported = storage.exportCorpusJsonl({
      mode,
      platform,
      account_id: accountId,
    });

    res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${exported.filename}"`);
    res.setHeader("X-Corpus-Records", String(exported.recordCount));
    res.send(exported.content);
  });

  app.get("/api/events", (req: Request, res: Response) => {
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

  app.get("/api/export/events", (req: Request, res: Response) => {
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
  const config = loadConfig(DEFAULT_CONFIG_PATH);
  const HOST = process.env.HOST || config.host || "127.0.0.1";
  const PORT = Number(process.env.PORT || config.port || 18765);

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
