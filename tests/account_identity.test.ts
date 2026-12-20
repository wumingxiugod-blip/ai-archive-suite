import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { verifyArchiveRebuild } from "../src/rebuild.ts";
import { ArchiveStorage } from "../src/storage.ts";
import { removeTempDir } from "./helpers/test_utils.ts";

type UpsertParams = Parameters<ArchiveStorage["upsertConversation"]>[0];

const EXT = "1a0b987b-fe22-8712-8000-09df9921e641";
const MSGS = [
  { role: "user", content: "4N35 C1 接线怎么接" },
  { role: "assistant", content: "C1 接在基极和发射极之间" },
  { role: "user", content: "需要多大的电容" },
  { role: "assistant", content: "104 瓷片电容即可" },
];

function upsert(
  storage: ArchiveStorage,
  accountId: string,
  messages: Array<{ role: string; content: string }>,
  externalId = EXT,
  title = "4N35 C1 接线"
) {
  return storage.upsertConversation({
    platform: "kimi",
    account_id: accountId,
    external_id: externalId,
    title,
    url: "",
    source_type: "web",
    messages,
  } as UpsertParams);
}

function convCount(storage: ArchiveStorage): number {
  return storage.listConversations({ platform: "kimi", limit: 50, offset: 0 }).items.length;
}

describe("account identity fallback", () => {
  it("default -> real account recognizes same conversation, upgrades account, rebuild consistent", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acct-id-"));
    const storage = new ArchiveStorage({ archive_dir: dir });
    try {
      const first = await upsert(storage, "default", MSGS);
      assert.equal(first.status, "created");
      const second = await upsert(storage, "d9sqtvmd44j0gl15m2jg", MSGS);
      assert.notEqual(second.status, "created");
      assert.equal(second.conversation_id, first.conversation_id);
      assert.equal(second.account_id, "d9sqtvmd44j0gl15m2jg");
      assert.equal(convCount(storage), 1);
      const row = storage.getConversation(first.conversation_id!)!;
      assert.equal(row.account_id, "d9sqtvmd44j0gl15m2jg");
      // Folder is not moved; raw.json inside it carries the upgraded account.
      const raw = JSON.parse(
        fs.readFileSync(path.join(dir, row.folder_relpath, "raw.json"), "utf8")
      ) as { account_id: string };
      assert.equal(raw.account_id, "d9sqtvmd44j0gl15m2jg");
      const verify = verifyArchiveRebuild(storage);
      assert.equal(verify.ok, true, verify.mismatches.join("; "));
    } finally {
      storage.close();
      removeTempDir(dir);
    }
  });

  it("real account -> default does not downgrade or duplicate", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acct-id-"));
    const storage = new ArchiveStorage({ archive_dir: dir });
    try {
      const first = await upsert(storage, "d9sqtvmd44j0gl15m2jg", MSGS);
      const second = await upsert(storage, "default", MSGS);
      assert.notEqual(second.status, "created");
      assert.equal(second.conversation_id, first.conversation_id);
      assert.equal(second.account_id, "d9sqtvmd44j0gl15m2jg");
      assert.equal(convCount(storage), 1);
    } finally {
      storage.close();
      removeTempDir(dir);
    }
  });

  it("same external_id but completely different content is not merged", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acct-id-"));
    const storage = new ArchiveStorage({ archive_dir: dir });
    try {
      const first = await upsert(storage, "default", MSGS);
      const other = [
        { role: "user", content: "今天天氣如何" },
        { role: "assistant", content: "晴天，適合出門" },
        { role: "user", content: "謝謝" },
        { role: "assistant", content: "不客氣" },
      ];
      const second = await upsert(storage, "someoneelse", other);
      assert.equal(second.status, "created");
      assert.notEqual(second.conversation_id, first.conversation_id);
      assert.equal(convCount(storage), 2);
    } finally {
      storage.close();
      removeTempDir(dir);
    }
  });

  it("two existing candidates: updates best match, never creates a third", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acct-id-"));
    const storage = new ArchiveStorage({ archive_dir: dir });
    try {
      // Seed two rows with same platform+external_id under different
      // accounts by using disjoint content first (evidence gate keeps
      // them separate), then capture the full conversation as default.
      const a = await upsert(storage, "acct_a", MSGS.slice(0, 2));
      const b = await upsert(
        storage,
        "acct_b",
        [
          { role: "user", content: "完全不同的問題一" },
          { role: "assistant", content: "完全不同的回答一" },
          { role: "user", content: "完全不同的問題二" },
          { role: "assistant", content: "完全不同的回答二" },
        ]
      );
      assert.equal(b.status, "created");
      const third = await upsert(storage, "default", MSGS);
      assert.notEqual(third.status, "created");
      assert.equal(third.conversation_id, a.conversation_id);
      assert.equal(convCount(storage), 2);
    } finally {
      storage.close();
      removeTempDir(dir);
    }
  });

  it("soft-deleted candidate is not resurrected by fallback", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acct-id-"));
    const storage = new ArchiveStorage({ archive_dir: dir });
    try {
      const first = await upsert(storage, "default", MSGS);
      storage.softDeleteConversation(first.conversation_id!);
      const second = await upsert(storage, "d9sqtvmd44j0gl15m2jg", MSGS);
      assert.equal(second.status, "created");
      assert.notEqual(second.conversation_id, first.conversation_id);
      const row = storage.getConversation(first.conversation_id!)!;
      assert.equal(row.is_deleted, true);
    } finally {
      storage.close();
      removeTempDir(dir);
    }
  });
});
