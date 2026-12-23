import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createApp } from "../server.ts";
import { DEFAULT_CONFIG, saveConfig } from "../src/config.ts";
import type { AppConfig } from "../src/config.ts";
import { ArchiveStorage } from "../src/storage.ts";
import {
  firstPromptSimilarity,
  messageKeysMatch,
  messageMatchKeys,
  normalizeMessageForCompare,
  splitTrailingPackaging,
  unionTrailingPackaging,
} from "../src/storage/utils.ts";
import { removeTempDir } from "./helpers/test_utils.ts";

// Regression tests for the 2026-12-23 handoff fixes:
// 1. Trailing date/time/button lines are capture packaging ONLY for
//    Google AI Mode (platform code "google_ai"). Every other platform,
//    and unknown platform, treats them as real content.
// 2. /api/auth/token bootstrap is loopback-only: on a non-loopback
//    binding GET and POST both return 403 and write no pairing ID.

const HEAD =
  "請幫我確認下週專題會議的最後時間，地點在圖書館三樓討論室，大家都要到。";

describe("trailing packaging is google_ai-only", () => {
  it("non-google and unknown platforms keep trailing time/date as content", () => {
    for (const platform of ["chatgpt", "claude", "gemini", undefined, ""]) {
      assert.notEqual(
        normalizeMessageForCompare(`${HEAD}\n15:00`, platform),
        normalizeMessageForCompare(`${HEAD}\n16:00`, platform),
        `platform=${platform} must not equate 15:00 with 16:00`
      );
      assert.notEqual(
        normalizeMessageForCompare(`${HEAD}\n2026年12月8日`, platform),
        normalizeMessageForCompare(`${HEAD}\n2026年12月9日`, platform)
      );
      assert.notEqual(
        normalizeMessageForCompare(`${HEAD}\n上午9:00`, platform),
        normalizeMessageForCompare(`${HEAD}\n下午9:00`, platform)
      );
      assert.notEqual(
        normalizeMessageForCompare(`${HEAD}\n管理收藏`, platform),
        normalizeMessageForCompare(HEAD, platform)
      );
      assert.deepEqual(splitTrailingPackaging(`${HEAD}\n15:00`, platform), {
        core: `${HEAD}\n15:00`,
        tails: [],
      });
      // No tail union outside Google AI Mode: target untouched.
      assert.equal(
        unionTrailingPackaging(`${HEAD}\n15:00`, `${HEAD}\n16:00`, platform),
        `${HEAD}\n15:00`
      );
    }
  });

  it("google_ai still strips and unions trailing packaging, idempotently", () => {
    assert.equal(
      normalizeMessageForCompare(`${HEAD}\n15:00`, "google_ai"),
      normalizeMessageForCompare(`${HEAD}\n16:00`, "google_ai")
    );
    assert.equal(
      normalizeMessageForCompare(`${HEAD}\n2026年12月8日`, "google_ai"),
      normalizeMessageForCompare(`${HEAD}\n下午4:54`, "google_ai")
    );
    assert.equal(
      normalizeMessageForCompare(`${HEAD}\n管理收藏`, "google_ai"),
      normalizeMessageForCompare(HEAD, "google_ai")
    );
    const merged = unionTrailingPackaging(
      `${HEAD}\n2026年12月8日`,
      `${HEAD}\n下午4:54`,
      "google_ai"
    );
    assert.equal(merged, `${HEAD}\n\n2026年12月8日\n下午4:54`);
    assert.equal(
      unionTrailingPackaging(merged, `${HEAD}\n下午4:54`, "google_ai"),
      merged
    );
    assert.equal(
      unionTrailingPackaging(merged, `${HEAD}\n2026年12月8日`, "google_ai"),
      merged
    );
  });

  it("messageMatchKeys / firstPromptSimilarity honour the platform", () => {
    const keys = (platform: string | undefined, tail: string) =>
      messageMatchKeys({
        role: "user",
        content_md: `${HEAD}\n${tail}`,
        platform,
      });
    assert.ok(!messageKeysMatch(keys("chatgpt", "15:00"), keys("chatgpt", "16:00")));
    assert.ok(!messageKeysMatch(keys(undefined, "15:00"), keys(undefined, "16:00")));
    assert.ok(messageKeysMatch(keys("google_ai", "15:00"), keys("google_ai", "16:00")));
    assert.ok(messageKeysMatch(keys("chatgpt", "15:00"), keys("chatgpt", "15:00")));

    const simNonGoogle = firstPromptSimilarity(
      `${HEAD}\n15:00`,
      `${HEAD}\n16:00`,
      "chatgpt",
      "chatgpt"
    );
    assert.ok(simNonGoogle !== null && simNonGoogle < 1, `sim=${simNonGoogle}`);
    assert.equal(
      firstPromptSimilarity(`${HEAD}\n15:00`, `${HEAD}\n16:00`, "google_ai", "google_ai"),
      1
    );
  });

  it("merge keeps both non-google messages differing only by trailing time", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pkg-platform-"));
    const storage = new ArchiveStorage({ archive_dir: dir });
    try {
      const seed = async (externalId: string, tail: string) => {
        const res = await storage.upsertConversation({
          platform: "chatgpt",
          account_id: "default",
          external_id: externalId,
          title: "專題會議時間",
          url: "",
          source_type: "web",
          messages: [{ role: "user", content: `${HEAD}\n${tail}` }],
        } as Parameters<ArchiveStorage["upsertConversation"]>[0]);
        assert.ok(res.conversation_id);
        return res.conversation_id!;
      };
      const targetId = await seed("ext-1500", "15:00");
      const sourceId = await seed("ext-1600", "16:00");

      const cmp = storage.compareConversations(targetId, sourceId);
      assert.equal(cmp.stats.same_count, 0);
      assert.equal(cmp.merge_preview.added_count, 1);

      const merged = storage.mergeConversations(sourceId, targetId);
      assert.equal(merged.added_messages, 1);
      assert.equal(merged.tail_union_count, 0);
      const after = storage.getConversation(targetId)!;
      assert.deepEqual(
        after.messages.map((m) => m.content_md).sort(),
        [`${HEAD}\n15:00`, `${HEAD}\n16:00`].sort()
      );

      // Re-merge is idempotent: the 16:00 copy now exact-matches.
      const again = storage.mergeConversations(sourceId, targetId);
      assert.equal(again.added_messages, 0);
      assert.equal(storage.getConversation(targetId)!.messages.length, 2);
    } finally {
      storage.close();
      removeTempDir(dir);
    }
  });
});

function makeTestApp(tmp: string, strictLoopback: boolean) {
  const cfgPath = path.join(tmp, "config.json");
  const cfg: AppConfig = {
    ...DEFAULT_CONFIG,
    api_token: "test-token-platform-auth",
    archive_dir: path.join(tmp, "AI_Archive"),
    alert_file_path: path.join(tmp, "!AI_Archive需要處理.txt"),
    allowed_extension_id: "",
    allowed_extension_ids: [],
    auto_pin_first_extension: true,
  };
  saveConfig(cfg, cfgPath);
  return { cfg, cfgPath, ...createApp({ config: cfg, configPath: cfgPath, strictLoopback }) };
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

describe("auth token bootstrap is loopback-only", () => {
  it("non-loopback: forged extension Origin gets 403 on GET and POST, nothing pinned", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "auth-nonloop-"));
    const { cfg, cfgPath, app, storage } = makeTestApp(tmp, false);
    const srv = await startTestServer(app);
    try {
      const before = fs.readFileSync(cfgPath, "utf8");
      for (const method of ["GET", "POST"]) {
        const res = await fetch(`${srv.base}/api/auth/token`, {
          method,
          headers: {
            Origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          },
        });
        assert.equal(res.status, 403, `${method} must be 403`);
        const body = await res.text();
        assert.ok(!body.includes(cfg.api_token), "403 body must not carry the token");
      }
      // No pairing ID written, in memory or on disk.
      assert.deepEqual(cfg.allowed_extension_ids, []);
      assert.equal(cfg.allowed_extension_id, "");
      assert.equal(fs.readFileSync(cfgPath, "utf8"), before);
    } finally {
      await srv.close();
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("loopback: extension pairing still works on POST and GET", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "auth-loop-"));
    const { cfg, app, storage } = makeTestApp(tmp, true);
    const srv = await startTestServer(app);
    try {
      const origin = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const post = await fetch(`${srv.base}/api/auth/token`, {
        method: "POST",
        headers: { Origin: origin },
      });
      assert.equal(post.status, 200);
      const postJson = (await post.json()) as {
        api_token: string;
        pinned_extension_id: string;
      };
      assert.equal(postJson.api_token, cfg.api_token);
      assert.equal(
        postJson.pinned_extension_id,
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      );
      const get = await fetch(`${srv.base}/api/auth/token`, {
        headers: { Origin: origin },
      });
      assert.equal(get.status, 200);
    } finally {
      await srv.close();
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("npm run dev binds loopback; 0.0.0.0 preview is a separate script", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8")
    ) as { scripts: Record<string, string> };
    assert.ok(pkg.scripts.dev.includes("HOST=127.0.0.1"), pkg.scripts.dev);
    assert.ok(!pkg.scripts.dev.includes("0.0.0.0"), pkg.scripts.dev);
    assert.ok(
      pkg.scripts["dev:preview"]?.includes("HOST=0.0.0.0"),
      pkg.scripts["dev:preview"]
    );
  });
});
