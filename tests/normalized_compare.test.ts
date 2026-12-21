import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { ArchiveStorage } from "../src/storage.ts";
import {
  firstPromptSimilarity,
  messageKeysMatch,
  messageMatchKeys,
  normalizeMessageForCompare,
} from "../src/storage/utils.ts";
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
    platform: "google_ai",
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

const FULL_WIDTH = [
  {
    role: "user",
    content:
      "## 以下是你所說的內容：你這個 Cinderella，買什麼新褲子，有褲子穿就好了，去森林劈材，河邊打水回來用⋯⋯\n快去，她在說什麼？\n\n2026年12月8日",
  },
  {
    role: "assistant",
    content:
      "### 回覆\n\n這句話是在**開玩笑地比喻**，意思是：「別再買新衣服了，快點去做家事！」\n\n管理收藏",
  },
];
const HALF_WIDTH = [
  {
    role: "user",
    content:
      "以下是你所說的內容:你這個 Cinderella,買什麼新褲子,有褲子穿就好了,去森林劈材,河邊打水回來用...\n快去,她在說什麼?\n\n上午7:34",
  },
  {
    role: "assistant",
    content:
      "回覆\n\n這句話是在開玩笑地比喻,意思是:「別再買新衣服了,快點去做家事!」",
  },
];

describe("normalized message comparison", () => {
  it("normalizes full/half-width punctuation and packaging, keeps digits distinct", () => {
    assert.equal(
      normalizeMessageForCompare(FULL_WIDTH[0].content),
      normalizeMessageForCompare(HALF_WIDTH[0].content)
    );
    assert.equal(
      normalizeMessageForCompare(FULL_WIDTH[1].content),
      normalizeMessageForCompare(HALF_WIDTH[1].content)
    );
    // Full-width digits/decimal point normalize, different numbers do not.
    const price = (n: string) =>
      messageMatchKeys({ role: "assistant", content_md: `這件褲子的價格是 ${n} 元整，謝謝惠顧` });
    assert.ok(messageKeysMatch(price("３．５"), price("3.5")));
    assert.ok(!messageKeysMatch(price("3.5"), price("3.6")));
    assert.ok(!messageKeysMatch(price("3.5"), price("35")));
    // Short greetings: punctuation-variant must NOT match on
    // normalization alone; exact text still matches.
    const greet = (t: string) => messageMatchKeys({ role: "user", content_md: t });
    assert.equal(greet("你好！").normalized, null);
    assert.ok(!messageKeysMatch(greet("你好！"), greet("你好!")));
    assert.ok(messageKeysMatch(greet("你好！"), greet("你好！")));
  });

  it("compare/subset/merge treat punctuation variants as the same messages", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "norm-cmp-"));
    const storage = new ArchiveStorage({ archive_dir: dir });
    try {
      const ext = "gai_t_aUIXa-ujKNnP2roP_pGp8Ag";
      const aId = await seed(storage, "wumingxiugod@gmail.com", ext, "灰姑娘買新褲子", FULL_WIDTH);
      // Legacy drifted copy: seed under a placeholder external_id, then
      // rewrite it (identity fallback now prevents creating this pair).
      const bId = await seed(storage, "wumingxiu", "placeholder-ext", "灰姑娘買新褲子", [
        { role: "user", content: "你這個 Cinderella 買什麼新褲子，快去，她在說什麼" },
        ...HALF_WIDTH,
      ]);
      const db = new DatabaseSync(path.join(dir, "archive.db"));
      db.prepare("UPDATE conversations SET external_id = ? WHERE id = ?").run(ext, bId);
      db.close();

      const cmp = storage.compareConversations(aId, bId);
      assert.equal(cmp.stats.same_count, 2);
      assert.equal(cmp.stats.only_a_count, 0);
      assert.equal(cmp.stats.only_b_count, 1);
      assert.equal(cmp.merge_preview.added_count, 1);

      const dups = storage.findDuplicateOrSimilarConversations(10);
      const pair = dups.find(
        (p) =>
          p.conversations.some((c) => c.id === aId) &&
          p.conversations.some((c) => c.id === bId)
      );
      assert.ok(pair, "expected duplicate pair");
      assert.ok(pair!.subset, "full-width copy is a normalized subset");
      assert.equal(pair!.subset!.subset_id, aId);
      assert.equal(pair!.subset!.superset_id, bId);

      // Merging the punctuation-variant copy adds nothing.
      const merged = storage.mergeConversations(aId, bId);
      assert.equal(merged.added_messages, 0);
    } finally {
      storage.close();
      removeTempDir(dir);
    }
  });

  it("account-identity fallback accepts normalized content evidence", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "norm-ident-"));
    const storage = new ArchiveStorage({ archive_dir: dir });
    try {
      const ext = "gai_t_aUIXa-ujKNnP2roP_pGp8Ag";
      const firstId = await seed(storage, "default", ext, "灰姑娘買新褲子", FULL_WIDTH);
      const again = await storage.upsertConversation({
        platform: "google_ai",
        account_id: "wumingxiu",
        external_id: ext,
        title: "灰姑娘買新褲子",
        url: "",
        source_type: "web",
        messages: HALF_WIDTH,
      } as UpsertParams);
      assert.equal(again.conversation_id, firstId);
    } finally {
      storage.close();
      removeTempDir(dir);
    }
  });
});

describe("first-prompt similarity normalization", () => {
  const base =
    "你傳送了「memory.bf」並說：「到底在寫什麼」\nmemory.bf\nFile\n到底在寫什麼，這份檔案到底在寫什麼東西啊";
  it("date-vs-time trailing line does not drag identical prompt below 100%", () => {
    assert.equal(
      firstPromptSimilarity(base + "\n\n2026年12月8日", base + "\n\n下午4:54"),
      1
    );
  });
  it("genuinely different prompts stay low", () => {
    const sim = firstPromptSimilarity(
      base + "\n\n2026年12月8日",
      "請幫我把這份飼料配方換算成每公斤的代謝能與粗蛋白含量謝謝\n\n下午4:54"
    );
    assert.ok(sim !== null && sim < 0.5, `sim=${sim}`);
  });
  it("empty/short prompts return null, never a fake 100%", () => {
    assert.equal(firstPromptSimilarity("", ""), null);
    assert.equal(firstPromptSimilarity("你好\n\n下午4:54", "你好\n\n2026年12月8日"), null);
    assert.equal(firstPromptSimilarity(base, ""), null);
  });
});
