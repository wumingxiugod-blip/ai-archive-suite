import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface DesktopPathsConfig {
  cursor: string;
  antigravity: string;
  codex: string;
  vscode_copilot: string;
}

export interface AppConfig {
  host: string;
  port: number;
  archive_dir: string;
  convert_images_to_webp: boolean;
  webp_quality: number;
  save_raw_json: boolean;
  desktop_watch_enabled: boolean;
  desktop_poll_interval_sec: number;
  api_token: string;
  require_api_token: boolean;
  allowed_extension_ids: string[];
  auto_pin_first_extension: boolean;
  desktop_paths: DesktopPathsConfig;
}

// Always resolve relative to the repository root (not process.cwd()) so launching from any folder works reliably.
export const PROJECT_ROOT = path.resolve(__dirname, "..");
export const DEFAULT_CONFIG_PATH = path.resolve(PROJECT_ROOT, "config.json");

export function generateApiToken(): string {
  return crypto.randomBytes(24).toString("hex");
}

export function getDefaultDesktopPaths(): DesktopPathsConfig {
  const appdata = process.env.APPDATA || "";
  const home = process.env.USERPROFILE || os.homedir();

  const cursor = appdata
    ? path.join(appdata, "Cursor", "User")
    : process.platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Cursor", "User")
      : path.join(home, ".config", "Cursor", "User");

  const vscodeCopilot = appdata
    ? path.join(appdata, "Code", "User")
    : process.platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Code", "User")
      : path.join(home, ".config", "Code", "User");

  return {
    cursor,
    antigravity: path.join(home, ".gemini", "antigravity"),
    codex: path.join(home, ".codex"),
    vscode_copilot: vscodeCopilot,
  };
}

export function createDefaultConfig(): AppConfig {
  return {
    host: "127.0.0.1",
    port: 18765,
    archive_dir: path.resolve(PROJECT_ROOT, "AI_Archive"),
    convert_images_to_webp: true,
    webp_quality: 88,
    save_raw_json: true,
    desktop_watch_enabled: true,
    desktop_poll_interval_sec: 30,
    api_token: generateApiToken(),
    require_api_token: true,
    allowed_extension_ids: [],
    auto_pin_first_extension: true,
    desktop_paths: getDefaultDesktopPaths(),
  };
}

export function loadConfig(configPath: string = DEFAULT_CONFIG_PATH): AppConfig {
  const cfg = createDefaultConfig();
  let needsSave = false;

  if (fs.existsSync(configPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Partial<AppConfig>;
      if (typeof raw.host === "string" && raw.host.trim()) cfg.host = raw.host.trim();
      if (typeof raw.port === "number" && Number.isFinite(raw.port)) cfg.port = raw.port;
      if (typeof raw.archive_dir === "string" && raw.archive_dir.trim()) {
        cfg.archive_dir = raw.archive_dir.trim();
      }
      if (typeof raw.convert_images_to_webp === "boolean") {
        cfg.convert_images_to_webp = raw.convert_images_to_webp;
      }
      if (typeof raw.webp_quality === "number" && Number.isFinite(raw.webp_quality)) {
        cfg.webp_quality = Math.max(50, Math.min(100, Math.round(raw.webp_quality)));
      }
      if (typeof raw.save_raw_json === "boolean") cfg.save_raw_json = raw.save_raw_json;
      if (typeof raw.desktop_watch_enabled === "boolean") {
        cfg.desktop_watch_enabled = raw.desktop_watch_enabled;
      }
      if (
        typeof raw.desktop_poll_interval_sec === "number" &&
        Number.isFinite(raw.desktop_poll_interval_sec)
      ) {
        cfg.desktop_poll_interval_sec = Math.max(10, Math.round(raw.desktop_poll_interval_sec));
      }
      if (typeof raw.api_token === "string" && raw.api_token.trim().length >= 16) {
        cfg.api_token = raw.api_token.trim();
      } else {
        needsSave = true;
      }
      if (typeof raw.require_api_token === "boolean") {
        cfg.require_api_token = raw.require_api_token;
      } else {
        needsSave = true;
      }
      if (Array.isArray(raw.allowed_extension_ids)) {
        cfg.allowed_extension_ids = Array.from(
          new Set(
            raw.allowed_extension_ids
              .map((id) => String(id || "").trim().toLowerCase())
              .filter((id) => /^[a-z0-9_-]{8,64}$/.test(id))
          )
        );
      } else {
        needsSave = true;
      }
      if (typeof raw.auto_pin_first_extension === "boolean") {
        cfg.auto_pin_first_extension = raw.auto_pin_first_extension;
      } else {
        needsSave = true;
      }
      if (raw.desktop_paths && typeof raw.desktop_paths === "object") {
        cfg.desktop_paths = { ...cfg.desktop_paths, ...raw.desktop_paths };
      }
    } catch {
      needsSave = true;
    }
  } else {
    needsSave = true;
  }

  if (needsSave) {
    saveConfig(cfg, configPath);
  }
  return cfg;
}

export function saveConfig(cfg: AppConfig, configPath: string = DEFAULT_CONFIG_PATH): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
}
