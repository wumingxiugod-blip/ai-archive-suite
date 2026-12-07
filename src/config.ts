import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { todayTaipei } from "./time.ts";

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CONFIG_PATH = path.join(PROJECT_ROOT, "config.json");

export interface DesktopPathsConfig {
  cursor: string;
  antigravity: string;
  codex: string;
  vscode_copilot: string;
}

export type MirrorDbPolicy = "always" | "weekly" | "skip";

export interface AppConfig {
  host: string;
  port: number;
  archive_dir: string;
  convert_images_to_webp: boolean;
  keep_original_images: boolean;
  webp_quality: number;
  save_raw_json: boolean;
  watch_desktop_apps: boolean;
  desktop_watch_enabled: boolean;
  desktop_scan_interval_sec: number;
  desktop_paths: DesktopPathsConfig;
  notes_watch_dirs: string[];
  backup_destinations: string[];
  backup_interval_hours: number;
  verify_interval_days: number;
  backup_encrypt_sensitive: boolean;
  mirror_db_policy: MirrorDbPolicy;
  mirror_prune_orphans: boolean;
  enable_asset_ocr: boolean;
  semantic_search_enabled: boolean;
  embedding_endpoint: string;
  embedding_model: string;
  archive_created_at: string;
  last_media_migration_at: string;
  media_migration_reminder_years: number;
  platform_stale_days: number;
  export_reminder_days: number;
  require_api_token: boolean;
  api_token: string;
  allowed_extension_id: string;
  allowed_extension_ids: string[];
  auto_pin_first_extension: boolean;
}

export function generateApiToken(): string {
  return crypto.randomBytes(24).toString("hex");
}

export function isLoopbackHttpUrl(rawUrl: string): boolean {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export const DEFAULT_CONFIG: AppConfig = {
  host: "127.0.0.1",
  port: 18765,
  archive_dir: path.join(PROJECT_ROOT, "AI_Archive"),
  convert_images_to_webp: true,
  keep_original_images: true,
  webp_quality: 88,
  save_raw_json: true,
  watch_desktop_apps: true,
  desktop_watch_enabled: true,
  desktop_scan_interval_sec: 120,
  desktop_paths: {
    cursor: "",
    antigravity: "",
    codex: "",
    vscode_copilot: "",
  },
  notes_watch_dirs: [],
  backup_destinations: [],
  backup_interval_hours: 24,
  verify_interval_days: 90,
  backup_encrypt_sensitive: false,
  mirror_db_policy: "weekly",
  mirror_prune_orphans: false,
  enable_asset_ocr: false,
  semantic_search_enabled: false,
  embedding_endpoint: "http://127.0.0.1:11434/api/embeddings",
  embedding_model: "",
  archive_created_at: "",
  last_media_migration_at: "",
  media_migration_reminder_years: 5,
  platform_stale_days: 14,
  export_reminder_days: 120,
  require_api_token: true,
  api_token: "",
  allowed_extension_id: "",
  allowed_extension_ids: [],
  auto_pin_first_extension: true,
};

export function createDefaultConfig(): AppConfig {
  return {
    ...DEFAULT_CONFIG,
    desktop_paths: { ...DEFAULT_CONFIG.desktop_paths },
    notes_watch_dirs: [],
    backup_destinations: [],
    allowed_extension_ids: [],
    archive_created_at: todayTaipei(),
    api_token: generateApiToken(),
  };
}

function sanitizeStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of val) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.includes("\0") || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function parseExtensionIdList(rawIds: unknown, rawCsv: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const pushId = (s: unknown) => {
    const cleaned = String(s || "").trim().toLowerCase();
    if (!cleaned || !/^[a-z0-9_-]{8,64}$/i.test(cleaned) || seen.has(cleaned)) return;
    seen.add(cleaned);
    out.push(cleaned);
  };
  if (Array.isArray(rawIds)) {
    for (const id of rawIds) pushId(id);
  }
  if (typeof rawCsv === "string") {
    for (const part of rawCsv.split(",")) pushId(part);
  }
  return out;
}

function normalizeMirrorDbPolicy(val: unknown): MirrorDbPolicy {
  if (val === "always" || val === "weekly" || val === "skip") return val;
  return "weekly";
}

export function loadConfig(configPath: string = CONFIG_PATH): AppConfig {
  let merged: AppConfig = {
    ...DEFAULT_CONFIG,
    desktop_paths: { ...DEFAULT_CONFIG.desktop_paths },
    notes_watch_dirs: [],
    backup_destinations: [],
    allowed_extension_ids: [],
  };
  let needsSave = false;

  if (fs.existsSync(configPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Partial<AppConfig> & {
        desktop_poll_interval_sec?: unknown;
      };
      const hasLegacyPollKey = Object.prototype.hasOwnProperty.call(raw, "desktop_poll_interval_sec");
      const legacyPollSec =
        typeof raw.desktop_poll_interval_sec === "number" && Number.isFinite(raw.desktop_poll_interval_sec)
          ? raw.desktop_poll_interval_sec
          : undefined;
      const scanIntervalSec =
        typeof raw.desktop_scan_interval_sec === "number" && Number.isFinite(raw.desktop_scan_interval_sec)
          ? raw.desktop_scan_interval_sec
          : legacyPollSec ?? DEFAULT_CONFIG.desktop_scan_interval_sec;
      if (hasLegacyPollKey) {
        needsSave = true;
      }

      const desktopWatch =
        typeof raw.desktop_watch_enabled === "boolean"
          ? raw.desktop_watch_enabled
          : typeof raw.watch_desktop_apps === "boolean"
            ? raw.watch_desktop_apps
            : DEFAULT_CONFIG.watch_desktop_apps;
      const extIds = parseExtensionIdList(raw.allowed_extension_ids, raw.allowed_extension_id);
      const rawEndpoint = typeof raw.embedding_endpoint === "string" ? raw.embedding_endpoint.trim() : "";
      const validEndpoint = isLoopbackHttpUrl(rawEndpoint) ? rawEndpoint : DEFAULT_CONFIG.embedding_endpoint;

      const cleanedRaw: Record<string, unknown> = { ...raw };
      delete cleanedRaw.desktop_poll_interval_sec;

      merged = {
        ...DEFAULT_CONFIG,
        ...(cleanedRaw as Partial<AppConfig>),
        watch_desktop_apps: desktopWatch,
        desktop_watch_enabled: desktopWatch,
        desktop_scan_interval_sec: Math.max(15, Math.min(86400, Math.floor(scanIntervalSec))),
        desktop_paths: {
          ...DEFAULT_CONFIG.desktop_paths,
          ...(raw.desktop_paths && typeof raw.desktop_paths === "object" ? raw.desktop_paths : {}),
        },
        notes_watch_dirs: sanitizeStringArray(raw.notes_watch_dirs),
        backup_destinations: sanitizeStringArray(raw.backup_destinations),
        mirror_db_policy: normalizeMirrorDbPolicy(raw.mirror_db_policy),
        mirror_prune_orphans: Boolean(raw.mirror_prune_orphans),
        enable_asset_ocr: Boolean(raw.enable_asset_ocr),
        semantic_search_enabled: Boolean(raw.semantic_search_enabled),
        embedding_endpoint: validEndpoint,
        embedding_model: typeof raw.embedding_model === "string" ? raw.embedding_model.trim() : "",
        allowed_extension_ids: extIds,
        allowed_extension_id: extIds.join(","),
      };
      // Ensure new v3.x defaults are applied cleanly when upgrading from older config.json
      if (typeof raw.keep_original_images !== "boolean") {
        merged.keep_original_images = true;
        needsSave = true;
      }
      if (!merged.archive_created_at) {
        merged.archive_created_at = todayTaipei();
        needsSave = true;
      }
    } catch {
      needsSave = true;
    }
  } else {
    needsSave = true;
  }

  if (!merged.archive_created_at) {
    merged.archive_created_at = todayTaipei();
    needsSave = true;
  }

  if (!merged.api_token || typeof merged.api_token !== "string" || merged.api_token.trim().length < 16) {
    merged.api_token = generateApiToken();
    needsSave = true;
  }

  if (typeof merged.require_api_token !== "boolean") {
    merged.require_api_token = true;
    needsSave = true;
  }

  if (typeof merged.auto_pin_first_extension !== "boolean") {
    merged.auto_pin_first_extension = true;
    needsSave = true;
  }

  if (needsSave) {
    saveConfig(merged, configPath);
  }

  return merged;
}

export function saveConfig(cfg: AppConfig, configPath: string = CONFIG_PATH): void {
  const extIds = parseExtensionIdList(cfg.allowed_extension_ids, cfg.allowed_extension_id);
  const rawObj: Record<string, unknown> = { ...cfg };
  delete rawObj.desktop_poll_interval_sec;
  const endpoint = isLoopbackHttpUrl(String(cfg.embedding_endpoint || ""))
    ? String(cfg.embedding_endpoint).trim()
    : DEFAULT_CONFIG.embedding_endpoint;
  const normalized: AppConfig = {
    ...(rawObj as unknown as AppConfig),
    allowed_extension_ids: extIds,
    allowed_extension_id: extIds.join(","),
    watch_desktop_apps: cfg.desktop_watch_enabled ?? cfg.watch_desktop_apps ?? true,
    desktop_watch_enabled: cfg.desktop_watch_enabled ?? cfg.watch_desktop_apps ?? true,
    desktop_scan_interval_sec: Math.max(15, Math.min(86400, Math.floor(Number(cfg.desktop_scan_interval_sec) || 120))),
    mirror_db_policy: normalizeMirrorDbPolicy(cfg.mirror_db_policy),
    mirror_prune_orphans: Boolean(cfg.mirror_prune_orphans),
    enable_asset_ocr: Boolean(cfg.enable_asset_ocr),
    semantic_search_enabled: Boolean(cfg.semantic_search_enabled),
    embedding_endpoint: endpoint,
    embedding_model: typeof cfg.embedding_model === "string" ? cfg.embedding_model.trim() : "",
  };
  fs.writeFileSync(configPath, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
}

/**
 * Strips api_token before writing config.json into any backup archive or replica (A4 security rule).
 * On restore, loadConfig() automatically regenerates a fresh random api_token.
 */
export function sanitizeConfigForBackup(cfg: Partial<AppConfig>): Record<string, unknown> {
  const clone: Record<string, unknown> = { ...cfg };
  delete clone.api_token;
  delete clone.desktop_poll_interval_sec;
  return clone;
}
