import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Single source of truth for the app version: package.json.
 * The Chrome extension cannot read package.json at runtime, so
 * chrome_extension/manifest.json (and the background.js fallback)
 * must be kept in sync manually; a test asserts they match.
 */
function readAppVersion(): string {
  try {
    const pkgPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "package.json"
    );
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    if (pkg.version && /^\d+\.\d+\.\d+/.test(pkg.version)) return pkg.version;
  } catch {
    // Fall through to the baked-in fallback below.
  }
  return "3.2.0";
}

export const APP_VERSION = readAppVersion();
