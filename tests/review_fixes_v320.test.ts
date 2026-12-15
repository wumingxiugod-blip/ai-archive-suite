import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { createApp, APP_VERSION } from "../server.ts";
import { DEFAULT_CONFIG, saveConfig } from "../src/config.ts";
import type { AppConfig } from "../src/config.ts";
import { ArchiveStorage, writeFileAtomic } from "../src/storage.ts";
import { removeTempDir } from "./helpers/test_utils.ts";

const require = createRequire(import.meta.url);
const contentCore = require("../chrome_extension/shared/content_core.js");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startTestServer(app: ReturnType<typeof createApp>["app"]): Promise<{
  base: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeTestApp(tmp: string, extra?: Parameters<typeof createApp>[0]) {
  const archiveDir = path.join(tmp, "AI_Archive");
  const cfgPath = path.join(tmp, "config.json");
  const cfg: AppConfig = {
    ...DEFAULT_CONFIG,
    api_token: "test-token-0123456789abcdef",
    archive_dir: archiveDir,
    alert_file_path: path.join(tmp, "!AI_Archive需要處理.txt"),
  };
  saveConfig(cfg, cfgPath);
  return { cfg, ...createApp({ config: cfg, configPath: cfgPath, ...extra }) };
}

describe("v3.2.0 review fixes", () => {
  it("writeFileAtomic writes, overwrites, and leaves no temp files", () => {
    const tmp = makeTempDir("ai-archive-atomic-");
    try {
      const target = path.join(tmp, "sub", "raw.json");
      writeFileAtomic(target, "{\"a\":1}\n");
      assert.equal(fs.readFileSync(target, "utf8"), "{\"a\":1}\n");

      writeFileAtomic(target, "{\"a\":2,\"b\":\"中文\"}\n");
      assert.equal(fs.readFileSync(target, "utf8"), "{\"a\":2,\"b\":\"中文\"}\n");

      const binTarget = path.join(tmp, "sub", "img.bin");
      writeFileAtomic(binTarget, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      assert.deepEqual([...fs.readFileSync(binTarget)], [0x89, 0x50, 0x4e, 0x47]);

      const leftovers = fs
        .readdirSync(path.join(tmp, "sub"))
        .filter((name) => name.startsWith(".tmp_"));
      assert.deepEqual(leftovers, []);
    } finally {
      removeTempDir(tmp);
    }
  });

  it("listExternalConversationMeta returns id, message_count, updated_at", async () => {
    const tmp = makeTempDir("ai-archive-meta-");
    const storage = new ArchiveStorage({ archive_dir: path.join(tmp, "AI_Archive") });
    try {
      await storage.upsertConversation({
        platform: "claude",
        account_id: "default",
        external_id: "conv-meta-1",
        title: "Meta test",
        url: "https://claude.ai/chat/conv-meta-1",
        source_type: "web",
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "hello" },
        ],
      } as Parameters<ArchiveStorage["upsertConversation"]>[0]);
      const meta = storage.listExternalConversationMeta("claude", "default");
      assert.equal(meta.length, 1);
      assert.equal(meta[0].external_id, "conv-meta-1");
      assert.equal(meta[0].message_count, 2);
      assert.ok(meta[0].updated_at.length > 0);
      assert.deepEqual(storage.listExternalIds("claude", "default"), ["conv-meta-1"]);
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("decideBatchSkip rechecks recent items and respects count/time growth", () => {
    const archived = { message_count: 4, updated_at: "2026-12-10T00:00:00Z" };
    // Not archived -> capture.
    assert.equal(
      contentCore.decideBatchSkip({ index: 50, item: {}, archivedMeta: undefined }).skip,
      false
    );
    // Recent archived item -> re-capture (may have continued elsewhere).
    assert.equal(
      contentCore.decideBatchSkip({ index: 0, item: {}, archivedMeta: archived }).skip,
      false
    );
    assert.equal(
      contentCore.decideBatchSkip({ index: 9, item: {}, archivedMeta: archived }).skip,
      false
    );
    // Older archived item without metadata -> skip.
    assert.equal(
      contentCore.decideBatchSkip({ index: 10, item: {}, archivedMeta: archived }).skip,
      true
    );
    // Message count grew -> capture even when old.
    assert.equal(
      contentCore.decideBatchSkip({
        index: 50,
        item: { messageCount: 6 },
        archivedMeta: archived,
      }).skip,
      false
    );
    // Message count unchanged -> skip even when recent.
    assert.equal(
      contentCore.decideBatchSkip({
        index: 0,
        item: { messageCount: 4 },
        archivedMeta: archived,
      }).skip,
      true
    );
    // Updated elsewhere after archive -> capture; not updated -> skip.
    assert.equal(
      contentCore.decideBatchSkip({
        index: 50,
        item: { updatedAt: "2026-12-12T00:00:00Z" },
        archivedMeta: archived,
      }).skip,
      false
    );
    assert.equal(
      contentCore.decideBatchSkip({
        index: 0,
        item: { updatedAt: "2026-12-09T00:00:00Z" },
        archivedMeta: archived,
      }).skip,
      true
    );
  });

  it("scrollSidebarToLoadMore unions items across scroll steps", async () => {
    const all = Array.from({ length: 30 }, (_, i) => ({
      key: `k${i}`,
      label: `chat ${i}`,
      externalId: `id${i}`,
      el: null,
    }));
    let scrollTopValue = 0;
    const scrollBox: Record<string, unknown> = {
      clientHeight: 100,
      scrollHeight: 300,
      parentElement: null,
    };
    Object.defineProperty(scrollBox, "scrollTop", {
      get: () => scrollTopValue,
      // Browsers clamp scrollTop to scrollHeight - clientHeight.
      set: (v: number) => {
        scrollTopValue = Math.max(0, Math.min(v, 200));
      },
    });
    const firstEl = { parentElement: scrollBox };
    const collect = () => {
      const top = Number(scrollBox.scrollTop || 0);
      const start = Math.floor(top / 10);
      return all.slice(start, start + 10).map((item, i) =>
        i === 0 && start === 0 ? { ...item, el: firstEl } : item
      );
    };
    const fakeDoc = {
      body: {},
      querySelectorAll: () => [],
    };
    const items = await contentCore.scrollSidebarToLoadMore("claude", fakeDoc, collect, {
      maxSteps: 20,
      maxMs: 5000,
    });
    assert.equal(items.length, 30);
    assert.equal(scrollBox.scrollTop, 0, "scroll box returned to top");
  });

  it("POST /api/shutdown requires token and invokes the shutdown hook", async () => {
    const tmp = makeTempDir("ai-archive-shutdown-");
    let shutdownCalls = 0;
    const { cfg, app, storage } = makeTestApp(tmp, {
      strictLoopback: true,
      onShutdownRequest: () => {
        shutdownCalls++;
      },
    });
    const srv = await startTestServer(app);
    try {
      const noToken = await fetch(`${srv.base}/api/shutdown`, { method: "POST" });
      assert.equal(noToken.status, 401);
      assert.equal(shutdownCalls, 0);

      const withToken = await fetch(`${srv.base}/api/shutdown`, {
        method: "POST",
        headers: { "X-Archive-Token": cfg.api_token },
      });
      assert.equal(withToken.status, 200);
      const body = (await withToken.json()) as { ok: boolean; shutting_down: boolean };
      assert.equal(body.ok, true);
      assert.equal(body.shutting_down, true);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(shutdownCalls, 1);
    } finally {
      await srv.close();
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("dashboard HTML embeds the API token only on loopback binding", async () => {
    const tmpLoop = makeTempDir("ai-archive-token-loop-");
    const loop = makeTestApp(tmpLoop, { strictLoopback: true });
    const srvLoop = await startTestServer(loop.app);
    try {
      const html = await (await fetch(`${srvLoop.base}/`)).text();
      assert.ok(html.includes(loop.cfg.api_token), "loopback dashboard carries token meta");
    } finally {
      await srvLoop.close();
      loop.storage.close();
      removeTempDir(tmpLoop);
    }

    const tmpPreview = makeTempDir("ai-archive-token-preview-");
    const preview = makeTestApp(tmpPreview, { strictLoopback: false });
    const srvPreview = await startTestServer(preview.app);
    try {
      const html = await (await fetch(`${srvPreview.base}/`)).text();
      assert.ok(
        !html.includes(preview.cfg.api_token),
        "non-loopback preview must not embed the API token"
      );
      assert.ok(!html.includes('<meta name="ai-archive-token" content='));
    } finally {
      await srvPreview.close();
      preview.storage.close();
      removeTempDir(tmpPreview);
    }
  });

  it("version is single-sourced from package.json and extension matches", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8")
    ) as { version: string };
    const manifest = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), "chrome_extension/manifest.json"), "utf8")
    ) as { version: string };
    assert.equal(pkg.version, "3.2.0");
    assert.equal(APP_VERSION, pkg.version);
    assert.equal(manifest.version, pkg.version);
  });
});
