import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createApp } from "../server.ts";
import { DEFAULT_CONFIG, saveConfig } from "../src/config.ts";
import type { AppConfig } from "../src/config.ts";
import { collectArchiveFilesAsync } from "../src/backup.ts";
import { resolveRealPathInside } from "../src/storage/utils.ts";
import { removeTempDir } from "./helpers/test_utils.ts";

// Regression tests for the 2026-12-23 security round:
// A. Symlink/junction escape: a link inside _assets (or _reviews) must
//    not serve files outside the archive, even with a valid token.
// B. Unauthenticated extension-version writes: /api/health probes must
//    not record version events unless the caller has a valid token or
//    is the already-pinned extension origin.

const TOKEN = "test-token-security-hardening";
const PINNED_EXT_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function makeTestApp(tmp: string) {
  const cfgPath = path.join(tmp, "config.json");
  const cfg: AppConfig = {
    ...DEFAULT_CONFIG,
    api_token: TOKEN,
    archive_dir: path.join(tmp, "AI_Archive"),
    alert_file_path: path.join(tmp, "!AI_Archive需要處理.txt"),
    allowed_extension_id: PINNED_EXT_ID,
    allowed_extension_ids: [PINNED_EXT_ID],
    auto_pin_first_extension: false,
  };
  saveConfig(cfg, cfgPath);
  return { cfg, cfgPath, ...createApp({ config: cfg, configPath: cfgPath, strictLoopback: true }) };
}

async function startTestServer(app: ReturnType<typeof createApp>["app"]) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function trySymlink(target: string, linkPath: string, type?: "dir" | "junction"): boolean {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch {
    // Windows without Developer Mode/admin cannot create symlinks;
    // the realpath guard is still covered by the unit test below.
    return false;
  }
}

describe("resolveRealPathInside", () => {
  it("accepts real files inside root, rejects symlink escapes", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "realpath-inside-"));
    try {
      const root = path.join(tmp, "root");
      const outside = path.join(tmp, "outside.txt");
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(path.join(root, "ok.txt"), "ok");
      fs.writeFileSync(outside, "canary");
      assert.ok(resolveRealPathInside(root, path.join(root, "ok.txt")));
      assert.equal(resolveRealPathInside(root, outside), null);
      assert.equal(resolveRealPathInside(root, path.join(root, "missing.txt")), null);
      if (trySymlink(outside, path.join(root, "link.txt"))) {
        assert.equal(resolveRealPathInside(root, path.join(root, "link.txt")), null);
      }
      const outsideDir = path.join(tmp, "outside-dir");
      fs.mkdirSync(outsideDir);
      fs.writeFileSync(path.join(outsideDir, "canary.txt"), "canary");
      if (trySymlink(outsideDir, path.join(root, "linkdir"), "junction")) {
        assert.equal(
          resolveRealPathInside(root, path.join(root, "linkdir", "canary.txt")),
          null
        );
      }
    } finally {
      removeTempDir(tmp);
    }
  });
});

describe("symlink escape via file-serving routes", () => {
  it("assets: symlink file and symlink dir to outside are 404, normal asset serves", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sec-assets-"));
    const { cfg, app, storage } = makeTestApp(tmp);
    const srv = await startTestServer(app);
    try {
      const assetsDir = path.join(cfg.archive_dir, "_assets");
      fs.mkdirSync(assetsDir, { recursive: true });
      fs.writeFileSync(path.join(assetsDir, "normal.txt"), "normal-asset");
      const canary = path.join(tmp, "canary-outside.txt");
      fs.writeFileSync(canary, "CANARY-OUTSIDE-ASSETS");
      const outsideDir = path.join(tmp, "outside-dir");
      fs.mkdirSync(outsideDir);
      fs.writeFileSync(path.join(outsideDir, "canary.txt"), "CANARY-OUTSIDE-DIR");
      const linkedFile = trySymlink(canary, path.join(assetsDir, "link.txt"));
      const linkedDir = trySymlink(outsideDir, path.join(assetsDir, "linkdir"), "junction");

      const headers = { "X-Archive-Token": TOKEN };
      const ok = await fetch(`${srv.base}/api/assets/normal.txt`, { headers });
      assert.equal(ok.status, 200);
      assert.equal(await ok.text(), "normal-asset");

      if (linkedFile) {
        const res = await fetch(`${srv.base}/api/assets/link.txt`, { headers });
        assert.equal(res.status, 404, "symlink file escaping _assets must be 404");
        assert.ok(!(await res.text()).includes("CANARY-OUTSIDE-ASSETS"));
      }
      if (linkedDir) {
        const res = await fetch(`${srv.base}/api/assets/linkdir/canary.txt`, { headers });
        assert.equal(res.status, 404, "symlink dir escaping _assets must be 404");
        assert.ok(!(await res.text()).includes("CANARY-OUTSIDE-DIR"));
      }
    } finally {
      await srv.close();
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("yearly review: symlinked review html outside _reviews is 404", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sec-review-"));
    const { cfg, app, storage } = makeTestApp(tmp);
    const srv = await startTestServer(app);
    try {
      const reviewsDir = path.join(cfg.archive_dir, "_reviews");
      fs.mkdirSync(reviewsDir, { recursive: true });
      fs.writeFileSync(path.join(reviewsDir, "2024.html"), "<html>real review</html>");
      const canary = path.join(tmp, "canary-review.html");
      fs.writeFileSync(canary, "<html>CANARY-OUTSIDE-REVIEWS</html>");
      const linked = trySymlink(canary, path.join(reviewsDir, "2025.html"));

      const headers = { "X-Archive-Token": TOKEN };
      const ok = await fetch(`${srv.base}/api/reviews/2024`, { headers });
      assert.equal(ok.status, 200);
      assert.ok((await ok.text()).includes("real review"));

      if (linked) {
        const res = await fetch(`${srv.base}/api/reviews/2025`, { headers });
        assert.equal(res.status, 404, "symlinked review escaping _reviews must be 404");
        assert.ok(!(await res.text()).includes("CANARY-OUTSIDE-REVIEWS"));
      }
    } finally {
      await srv.close();
      storage.close();
      removeTempDir(tmp);
    }
  });
});

describe("backup collection excludes raw secrets at archive root", () => {
  it("top-level config.json/.env are not collected; sanitized config is injected separately", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sec-backup-collect-"));
    try {
      fs.writeFileSync(path.join(tmp, "config.json"), '{"api_token":"FAKE-CANARY"}');
      fs.writeFileSync(path.join(tmp, ".env"), "SECRET=FAKE-CANARY");
      fs.writeFileSync(path.join(tmp, "README_FOR_FUTURE_ME.md"), "hello");
      fs.mkdirSync(path.join(tmp, "chatgpt", "conv1"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "chatgpt", "conv1", "conversation.md"), "hi");
      const files = await collectArchiveFilesAsync(tmp);
      const relPaths = files.map((f) => f.relPath);
      assert.ok(!relPaths.includes("config.json"), relPaths.join(","));
      assert.ok(!relPaths.includes(".env"), relPaths.join(","));
      assert.ok(relPaths.includes("README_FOR_FUTURE_ME.md"));
      assert.ok(relPaths.includes("chatgpt/conv1/conversation.md"));
    } finally {
      removeTempDir(tmp);
    }
  });
});

describe("extension version recording requires authentication", () => {
  it("unauthenticated health probes cannot forge version history; pinned origin and token can", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sec-health-"));
    const { app, storage } = makeTestApp(tmp);
    const srv = await startTestServer(app);
    try {
      const healthVersion = async (
        url: string,
        headers: Record<string, string> = {}
      ): Promise<string | null> => {
        const res = await fetch(url, { headers });
        assert.equal(res.status, 200, "health probe itself stays reachable");
        const body = (await res.json()) as { extension_version: string | null };
        return body.extension_version;
      };

      // Forged version via header and via query, no credentials.
      assert.equal(
        await healthVersion(`${srv.base}/api/health`, {
          "X-Extension-Version": "9.9.9-probe",
        }),
        null
      );
      assert.equal(
        await healthVersion(`${srv.base}/api/health?extension_version=9.9.9-probe`),
        null
      );
      // Wrong token does not count.
      assert.equal(
        await healthVersion(`${srv.base}/api/health`, {
          "X-Extension-Version": "9.9.9-probe",
          "X-Archive-Token": "wrong-token",
        }),
        null
      );
      // Unpinned extension origin does not count.
      assert.equal(
        await healthVersion(`${srv.base}/api/health`, {
          "X-Extension-Version": "9.9.9-probe",
          Origin: "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        }),
        null
      );
      assert.equal(storage.getLatestExtensionVersion(), null);

      // Pinned extension probing health (its real flow) records.
      assert.equal(
        await healthVersion(`${srv.base}/api/health?extension_version=3.0.0-pinned`, {
          "X-Extension-Version": "3.0.0-pinned",
          Origin: `chrome-extension://${PINNED_EXT_ID}`,
        }),
        "3.0.0-pinned"
      );

      // Token-bearing API caller (extension's postJson/getJson) records.
      assert.equal(
        await healthVersion(`${srv.base}/api/health`, {
          "X-Extension-Version": "3.2.0-token",
          "X-Archive-Token": TOKEN,
        }),
        "3.2.0-token"
      );
    } finally {
      await srv.close();
      storage.close();
      removeTempDir(tmp);
    }
  });
});
