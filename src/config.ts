import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { todayTaipei } from "./time.ts";

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CONFIG_PATH = path.join(PROJECT_ROOT, "config.json");

export function getDefaultArchiveDir(
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
  userProfile?: string
): string {
  if (platform === "win32") {
    const base = (userProfile ?? process.env.USERPROFILE ?? homeDir).trim() || homeDir;
    return path.join(base, "Documents", "AI_Archive");
  }
  return path.join(homeDir, "AI_Archive");
}

export function findEnclosingGitRepo(targetPath: string): string | null {
  const trimmed = String(targetPath || "").trim();
  if (!trimmed) return null;
  let cur = path.resolve(trimmed);
  for (;;) {
    try {
      if (fs.existsSync(path.join(cur, ".git"))) {
        return cur;
      }
    } catch {
      return null;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function isPathInsideDir(candidate: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function isPathInsideGitRepo(targetPath: string): boolean {
  return findEnclosingGitRepo(targetPath) !== null;
}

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
  backup_version_daily_days: number;
  backup_version_quarterly_keep: boolean;
  backup_version_db_max_keep: number;
  heartbeat_url: string;
  alert_file_path: string;
  alert_renotify_hours: number;
  inbox_dir: string;
  inbox_settle_seconds: number;
  line_backup_enabled: boolean;
  line_backup_dest: string;
  line_backup_interval_hours: number;
  line_backup_include_encrypted: boolean;
  line_backup_db_snapshot: boolean;
  line_backup_min_kb: number;
  line_backup_dir: string;
  line_backup_txt_dir: string;
  on_this_day_tray_notify: boolean;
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
  archive_dir: getDefaultArchiveDir(),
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
  backup_version_daily_days: 30,
  backup_version_quarterly_keep: true,
  backup_version_db_max_keep: 3,
  heartbeat_url: "",
  alert_file_path: "",
  alert_renotify_hours: 24,
  inbox_dir: "",
  inbox_settle_seconds: 30,
  line_backup_enabled: false,
  line_backup_dest: "",
  line_backup_interval_hours: 24,
  line_backup_include_encrypted: true,
  line_backup_db_snapshot: true,
  line_backup_min_kb: 10,
  line_backup_dir: "",
  line_backup_txt_dir: "",
  on_this_day_tray_notify: false,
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
    archive_dir: getDefaultArchiveDir(),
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

export type ArchiveDirSource = "config_file" | "existing_project_dir" | "fresh_install";

export function archiveDirSourceLabel(source: ArchiveDirSource): string {
  if (source === "existing_project_dir") return "沿用既有資料夾";
  if (source === "config_file") return "來自 config.json";
  return "全新安裝";
}

function countConversationFoldersQuick(rootDir: string, maxDepth = 4): number {
  if (!fs.existsSync(rootDir)) return 0;
  let count = 0;
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    let hasMarker = false;
    for (const e of entries) {
      if (e.isFile() && (e.name === "raw.json" || e.name === "conversation.md")) {
        hasMarker = true;
        break;
      }
    }
    if (hasMarker) {
      count += 1;
      return;
    }
    if (depth >= maxDepth) return;
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (depth === 0 && e.name.startsWith("_")) continue;
      walk(path.join(dir, e.name), depth + 1);
    }
  };
  walk(rootDir, 0);
  return count;
}

/**
 * R7: Returns true if `dirPath` exists and contains either `archive.db`
 * or at least one conversation folder (`raw.json` or `conversation.md`).
 */
export function hasExistingArchiveData(dirPath: string): boolean {
  try {
    if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
      return false;
    }
    if (fs.existsSync(path.join(dirPath, "archive.db"))) {
      return true;
    }
    return countConversationFoldersQuick(dirPath) > 0;
  } catch {
    return false;
  }
}

export interface ArchiveDirMismatchInfo {
  active_dir: string;
  project_archive_dir: string;
  active_conversations: number;
  project_conversations: number;
}

/**
 * R7: Detects when `projectRoot/AI_Archive` contains existing archive data
 * while the active configured `archive_dir` points to a different directory.
 */
export function detectArchiveDirMismatch(
  activeArchiveDir: string,
  projectRoot: string = PROJECT_ROOT
): ArchiveDirMismatchInfo | null {
  const resolvedActive = path.resolve(activeArchiveDir);
  const projectArchiveDir = path.resolve(path.join(projectRoot, "AI_Archive"));
  const samePath =
    process.platform === "win32"
      ? resolvedActive.toLowerCase() === projectArchiveDir.toLowerCase()
      : resolvedActive === projectArchiveDir;
  if (samePath) return null;
  if (!hasExistingArchiveData(projectArchiveDir)) return null;
  return {
    active_dir: resolvedActive,
    project_archive_dir: projectArchiveDir,
    active_conversations: countConversationFoldersQuick(resolvedActive),
    project_conversations: countConversationFoldersQuick(projectArchiveDir),
  };
}

export function loadConfigWithMeta(
  configPath: string = CONFIG_PATH,
  options?: { projectRoot?: string }
): { config: AppConfig; archive_dir_source: ArchiveDirSource } {
  const projectRoot = path.resolve(options?.projectRoot || PROJECT_ROOT);
  const projectArchiveDir = path.join(projectRoot, "AI_Archive");
  let archiveDirSource: ArchiveDirSource = "fresh_install";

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
        backup_version_daily_days: Math.max(
          1,
          Math.min(3650, Math.floor(Number(raw.backup_version_daily_days) || 30))
        ),
        backup_version_quarterly_keep:
          typeof raw.backup_version_quarterly_keep === "boolean"
            ? raw.backup_version_quarterly_keep
            : true,
        backup_version_db_max_keep: Math.max(
          1,
          Math.min(100, Math.floor(Number(raw.backup_version_db_max_keep) || 3))
        ),
        heartbeat_url: typeof raw.heartbeat_url === "string" ? raw.heartbeat_url.trim() : "",
        alert_file_path: typeof raw.alert_file_path === "string" ? raw.alert_file_path.trim() : "",
        alert_renotify_hours: Math.max(
          1,
          Math.min(720, Math.floor(Number(raw.alert_renotify_hours) || 24))
        ),
        inbox_dir: typeof raw.inbox_dir === "string" ? raw.inbox_dir.trim() : "",
        inbox_settle_seconds: Math.max(
          1,
          Math.min(3600, Math.floor(Number(raw.inbox_settle_seconds) || 30))
        ),
        line_backup_enabled: Boolean(raw.line_backup_enabled),
        line_backup_dest: typeof raw.line_backup_dest === "string" ? raw.line_backup_dest.trim() : "",
        line_backup_interval_hours: Math.max(
          1,
          Math.min(720, Math.floor(Number(raw.line_backup_interval_hours) || 24))
        ),
        line_backup_include_encrypted: raw.line_backup_include_encrypted !== false,
        line_backup_db_snapshot: raw.line_backup_db_snapshot !== false,
        line_backup_min_kb: Math.max(0, Math.min(102400, Math.floor(Number(raw.line_backup_min_kb ?? 10)))),
        line_backup_dir: typeof raw.line_backup_dir === "string" ? raw.line_backup_dir.trim() : "",
        line_backup_txt_dir: typeof raw.line_backup_txt_dir === "string" ? raw.line_backup_txt_dir.trim() : "",
        on_this_day_tray_notify: Boolean(raw.on_this_day_tray_notify),
        enable_asset_ocr: Boolean(raw.enable_asset_ocr),
        semantic_search_enabled: Boolean(raw.semantic_search_enabled),
        embedding_endpoint: validEndpoint,
        embedding_model: typeof raw.embedding_model === "string" ? raw.embedding_model.trim() : "",
        allowed_extension_ids: extIds,
        allowed_extension_id: extIds.join(","),
      };
      // Preserve legacy in-repo archive_dir if an older config.json existed without archive_dir
      if (typeof raw.archive_dir === "string" && raw.archive_dir.trim()) {
        archiveDirSource = "config_file";
      } else if (fs.existsSync(projectArchiveDir)) {
        merged.archive_dir = projectArchiveDir;
        archiveDirSource = "existing_project_dir";
      } else {
        archiveDirSource = "fresh_install";
      }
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
    // R7: If config.json does not exist yet (e.g. re-cloned repo with restored AI_Archive/),
    // reuse projectRoot/AI_Archive when it already contains archive.db or conversation folders.
    if (hasExistingArchiveData(projectArchiveDir)) {
      merged.archive_dir = projectArchiveDir;
      archiveDirSource = "existing_project_dir";
    } else {
      archiveDirSource = "fresh_install";
    }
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

  return { config: merged, archive_dir_source: archiveDirSource };
}

export function loadConfig(
  configPath: string = CONFIG_PATH,
  options?: { projectRoot?: string }
): AppConfig {
  return loadConfigWithMeta(configPath, options).config;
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
    backup_version_daily_days: Math.max(
      1,
      Math.min(3650, Math.floor(Number(cfg.backup_version_daily_days) || 30))
    ),
    backup_version_quarterly_keep:
      typeof cfg.backup_version_quarterly_keep === "boolean"
        ? cfg.backup_version_quarterly_keep
        : true,
    backup_version_db_max_keep: Math.max(
      1,
      Math.min(100, Math.floor(Number(cfg.backup_version_db_max_keep) || 3))
    ),
    heartbeat_url: typeof cfg.heartbeat_url === "string" ? cfg.heartbeat_url.trim() : "",
    alert_file_path: typeof cfg.alert_file_path === "string" ? cfg.alert_file_path.trim() : "",
    alert_renotify_hours: Math.max(
      1,
      Math.min(720, Math.floor(Number(cfg.alert_renotify_hours) || 24))
    ),
    inbox_dir: typeof cfg.inbox_dir === "string" ? cfg.inbox_dir.trim() : "",
    inbox_settle_seconds: Math.max(
      1,
      Math.min(3600, Math.floor(Number(cfg.inbox_settle_seconds) || 30))
    ),
    line_backup_enabled: Boolean(cfg.line_backup_enabled),
    line_backup_dest: typeof cfg.line_backup_dest === "string" ? cfg.line_backup_dest.trim() : "",
    line_backup_interval_hours: Math.max(
      1,
      Math.min(720, Math.floor(Number(cfg.line_backup_interval_hours) || 24))
    ),
    line_backup_include_encrypted: cfg.line_backup_include_encrypted !== false,
    line_backup_db_snapshot: cfg.line_backup_db_snapshot !== false,
    line_backup_min_kb: Math.max(0, Math.min(102400, Math.floor(Number(cfg.line_backup_min_kb ?? 10)))),
    line_backup_dir: typeof cfg.line_backup_dir === "string" ? cfg.line_backup_dir.trim() : "",
    line_backup_txt_dir: typeof cfg.line_backup_txt_dir === "string" ? cfg.line_backup_txt_dir.trim() : "",
    on_this_day_tray_notify: Boolean(cfg.on_this_day_tray_notify),
    enable_asset_ocr: Boolean(cfg.enable_asset_ocr),
    semantic_search_enabled: Boolean(cfg.semantic_search_enabled),
    embedding_endpoint: endpoint,
    embedding_model: typeof cfg.embedding_model === "string" ? cfg.embedding_model.trim() : "",
  };
  fs.writeFileSync(configPath, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
}

/**
 * Strips sensitive secrets (api_token, heartbeat_url) before writing config.json into any backup
 * archive or replica (A4 + M3 security rule).
 * On restore, loadConfig() automatically regenerates a fresh random api_token.
 */
export function sanitizeConfigForBackup(cfg: Partial<AppConfig>): Record<string, unknown> {
  const clone: Record<string, unknown> = { ...cfg };
  delete clone.api_token;
  delete clone.heartbeat_url;
  delete clone.desktop_poll_interval_sec;
  return clone;
}
