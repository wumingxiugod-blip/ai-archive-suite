import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ArchiveStorage } from "../src/storage.ts";
import { removeTempDir } from "./helpers/test_utils.ts";

type UpsertParams = Parameters<ArchiveStorage["upsertConversation"]>[0];

async function seed(
  storage: ArchiveStorage,
  externalId: string,
  title: string,
  messages: Array<{ role: string; content: string }>
): Promise<number> {
  const res = await storage.upsertConversation({
    platform: "codex",
    account_id: "default",
    external_id: externalId,
    title,
    url: "",
    source_type: "import",
    messages,
  } as UpsertParams);
  assert.ok(res.conversation_id);
  return res.conversation_id!;
}

describe("dashboard load ticker + read cache", () => {
  it("frontend: single-flight loaders, per-box ticker guard, badge no reload", () => {
    const html = fs.readFileSync(
      path.resolve(process.cwd(), "public/index.html"),
      "utf8"
    );
    assert.match(html, /elapsedTickersByBox = new WeakMap\(\)/);
    assert.match(html, /if \(stopped\) return;/);
    assert.match(html, /function singleFlightLoad\(key, fn\)/);
    assert.match(html, /existing\.dirty = true/);
    for (const [name, key] of [
      ["loadAnalytics", "analytics"],
      ["loadDuplicates", "duplicates"],
      ["loadRebuildReview", "rebuild-review"],
      ["loadMaintenanceCenter", "maintenance-center"],
      ["loadStats", "stats"],
    ] as const) {
      assert.match(
        html,
        new RegExp(`function ${name}\\(\\) \\{ return singleFlightLoad\\("${key}", ${name}Inner\\); \\}`)
      );
    }
    // Ticker call sites pass their box so a new ticker stops the old one.
    assert.equal((html.match(/startElapsedTicker\(\(t\) => \{ box\.textContent = t; \}, "[^"]+", box\)/g) || []).length, 3);
    // Clicking the badge while already on maintenance view must not reload.
    assert.match(html, /if \(current && current\.id === `view-\$\{viewName\}`\) return;/);
  });

  it("read cache: repeat reads cached, DB writes invalidate", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dash-cache-"));
    const storage = new ArchiveStorage({ archive_dir: dir });
    try {
      const a = await seed(storage, "ext-a", "快取失效測試標題", [
        { role: "user", content: "第一個問題的內容在這裡" },
        { role: "assistant", content: "第一個回答的內容在這裡" },
      ]);
      const b = await seed(storage, "ext-b", "快取失效測試標題", [
        { role: "user", content: "第二個問題的內容在這裡" },
        { role: "assistant", content: "第二個回答的內容在這裡" },
      ]);

      const first = storage.findDuplicateOrSimilarConversations(10);
      assert.ok(
        first.some(
          (p) =>
            p.conversations.some((c) => c.id === a) &&
            p.conversations.some((c) => c.id === b)
        ),
        "pair present before ignore"
      );
      // Mutating the returned value must not poison the cache.
      first.length = 0;
      const second = storage.findDuplicateOrSimilarConversations(10);
      assert.ok(second.length > 0, "cached copy unaffected by caller mutation");

      // Ignore writes to the DB (total_changes bumps) -> cache invalidates.
      storage.ignoreDuplicatePair(a, b);
      const third = storage.findDuplicateOrSimilarConversations(10);
      assert.ok(
        !third.some(
          (p) =>
            p.conversations.some((c) => c.id === a) &&
            p.conversations.some((c) => c.id === b)
        ),
        "ignored pair gone after write invalidation"
      );

      // Analytics cache also invalidates on new conversation writes.
      const before = storage.getAnalytics();
      const totalBefore = (before as { total_messages?: number }).total_messages;
      await seed(storage, "ext-c", "另一篇", [
        { role: "user", content: "新增訊息讓統計改變" },
      ]);
      const after = storage.getAnalytics();
      const totalAfter = (after as { total_messages?: number }).total_messages;
      if (typeof totalBefore === "number" && typeof totalAfter === "number") {
        assert.equal(totalAfter, totalBefore + 1);
      }
    } finally {
      storage.close();
      removeTempDir(dir);
    }
  });
});
