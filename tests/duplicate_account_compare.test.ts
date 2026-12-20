import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { ArchiveStorage } from "../src/storage.ts";
import { removeTempDir } from "./helpers/test_utils.ts";

type UpsertParams = Parameters<ArchiveStorage["upsertConversation"]>[0];

async function seed(
  storage: ArchiveStorage,
  accountId: string,
  externalId: string,
  title: string,
  messages: Array<{ role: string; content: string }>
): Promise<number> {
  const res = await storage.upsertConversation({
    platform: "kimi",
    account_id: accountId,
    external_id: externalId,
    title,
    url: "",
    source_type: "web",
    messages,
  } as UpsertParams);
  assert.ok(res.conversation_id);
  return res.conversation_id!;
}

describe("duplicate review account comparison", () => {
  it("flags same external_id with different accounts as account drift, sorted first", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dup-acct-"));
    const storage = new ArchiveStorage({ archive_dir: dir });
    try {
      const shared = [
        { role: "user", content: "4N35 C1 接线怎么接才对" },
        { role: "assistant", content: "C1 接在基极和发射极之间" },
      ];
      const ext = "1a0b987b-fe22-8712-8000-09df9921e641";
      const shortId = await seed(storage, "default", ext, "4N35 C1 接线", shared);
      // Seed the longer copy under a placeholder external_id, then
      // rewrite it to the same external_id directly in the DB: the
      // identity fallback (correctly) refuses to create this drifted
      // pair through upsert anymore, but legacy rows like it exist.
      const longId = await seed(storage, "d9sqtvmd44j0gl15m2jg", "placeholder-ext", "4N35 C1 接线", [
        ...shared,
        { role: "user", content: "需要多大的电容" },
        { role: "assistant", content: "104 瓷片电容即可" },
      ]);
      const db = new DatabaseSync(path.join(dir, "archive.db"));
      db.prepare("UPDATE conversations SET external_id = ? WHERE id = ?").run(ext, longId);
      db.close();

      // Same-account title collision pair for contrast.
      const sameA = await seed(storage, "wumingxiu", "ext-same-a", "同帳號標題碰撞測試", [
        { role: "user", content: "第一個完全不同的問題內容" },
        { role: "assistant", content: "第一個回答" },
      ]);
      const sameB = await seed(storage, "wumingxiu", "ext-same-b", "同帳號標題碰撞測試", [
        { role: "user", content: "第二個完全不同的問題內容" },
        { role: "assistant", content: "第二個回答" },
      ]);

      const dups = storage.findDuplicateOrSimilarConversations(10);
      const drift = dups.find(
        (p) =>
          p.conversations.some((c) => c.id === shortId) &&
          p.conversations.some((c) => c.id === longId)
      );
      assert.ok(drift, "expected account-drift pair");
      assert.equal(drift!.same_external_id, true);
      assert.equal(drift!.account_same, false);
      assert.match(drift!.reason, /帳號飄移/);
      assert.ok(drift!.subset, "short copy is a subset of the long copy");
      assert.deepEqual(
        drift!.conversations.map((c) => c.account_id).sort(),
        ["d9sqtvmd44j0gl15m2jg", "default"]
      );
      assert.ok(drift!.conversations.every((c) => c.external_id === ext));
      // Drift + subset sorts ahead of plain title collisions.
      assert.equal(dups[0], drift);

      const samePair = dups.find(
        (p) =>
          p.conversations.some((c) => c.id === sameA) &&
          p.conversations.some((c) => c.id === sameB)
      );
      assert.ok(samePair, "expected same-account pair");
      assert.equal(samePair!.same_external_id, false);
      assert.equal(samePair!.account_same, true);
      assert.doesNotMatch(samePair!.reason, /帳號飄移/);

      // Compare API carries the same verdict fields.
      const cmp = storage.compareConversations(longId, shortId);
      assert.equal(cmp.same_external_id, true);
      assert.equal(cmp.account_same, false);
      assert.equal(cmp.a.account_id, "d9sqtvmd44j0gl15m2jg");
      assert.equal(cmp.b.account_id, "default");
      assert.equal(cmp.a.external_id, ext);
      assert.equal(cmp.b.external_id, ext);
    } finally {
      storage.close();
      removeTempDir(dir);
    }
  });

  it("dashboard duplicate list and compare panel render account comparison", () => {
    const html = fs.readFileSync(
      path.join(process.cwd(), "public", "index.html"),
      "utf8"
    );
    assert.match(html, /accountCompareText/);
    assert.match(html, /同一編號、帳號不同/);
    assert.match(html, /疑似帳號飄移重複/);
    assert.match(html, /帳號相同/);
    assert.match(html, /同一編號、帳號相同/);
    assert.match(html, /帳號比對：/);
    assert.match(html, /左邊帳號/);
    assert.match(html, /右邊帳號/);
    assert.match(html, /shortExternalId/);
    // List rows show each conversation's account_id.
    assert.match(html, /· 帳號 \$\{escapeHtml\(a\.account_id/);
    assert.match(html, /· 帳號 \$\{escapeHtml\(b\.account_id/);
  });
});
