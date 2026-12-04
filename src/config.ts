import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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
  desktop_paths: DesktopPathsConfig;
}

export const PROJECT_ROOT = process.cwd();
export const DEFAULT_CONFIG_PATH = path.resolve(PROJECT_ROOT, "config.json");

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
    desktop_paths: getDefaultDesktopPaths(),
  };
}

export function loadConfig(configPath: string = DEFAULT_CONFIG_PATH): AppConfig {
  const cfg = createDefaultConfig();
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
      if (raw.desktop_paths && typeof raw.desktop_paths === "object") {
        cfg.desktop_paths = { ...cfg.desktop_paths, ...raw.desktop_paths };
      }
    } catch {
      // Fallback to defaults if config.json is unreadable
    }
  } else {
    saveConfig(cfg, configPath);
  }
  return cfg;
}

export function saveConfig(cfg: AppConfig, configPath: string = DEFAULT_CONFIG_PATH): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
}
