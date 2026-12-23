import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { verifyArchiveRebuild } from "../src/rebuild.ts";
import { ArchiveStorage } from "../src/storage.ts";
import {
  firstPromptSimilarity,
  messageKeysMatch,
  messageMatchKeys,
  normalizeMessageForCompare,
  unionTrailingPackaging,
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
    // Fixtures are Google AI Mode captures: packaging stripping is
    // google_ai-only, so the platform must be passed explicitly.
    assert.equal(
      normalizeMessageForCompare(FULL_WIDTH[0].content, "google_ai"),
      normalizeMessageForCompare(HALF_WIDTH[0].content, "google_ai")
    );
    assert.equal(
      normalizeMessageForCompare(FULL_WIDTH[1].content, "google_ai"),
      normalizeMessageForCompare(HALF_WIDTH[1].content, "google_ai")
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
      firstPromptSimilarity(
        base + "\n\n2026年12月8日",
        base + "\n\n下午4:54",
        "google_ai",
        "google_ai"
      ),
      1
    );
  });
  it("genuinely different prompts stay low", () => {
    const sim = firstPromptSimilarity(
      base + "\n\n2026年12月8日",
      "請幫我把這份飼料配方換算成每公斤的代謝能與粗蛋白含量謝謝\n\n下午4:54",
      "google_ai",
      "google_ai"
    );
    assert.ok(sim !== null && sim < 0.5, `sim=${sim}`);
  });
  it("empty/short prompts return null, never a fake 100%", () => {
    assert.equal(firstPromptSimilarity("", ""), null);
    assert.equal(firstPromptSimilarity("你好\n\n下午4:54", "你好\n\n2026年12月8日"), null);
    assert.equal(firstPromptSimilarity(base, ""), null);
  });
});

describe("merge trailing packaging union", () => {
  const core = "到底在寫什麼，這份檔案到底在寫什麼東西啊請告訴我";
  it("date + time tails union, date first, idempotent", () => {
    const merged = unionTrailingPackaging(
      core + "\n\n2026年12月8日",
      core + "\n\n下午4:54",
      "google_ai"
    );
    assert.equal(merged, core + "\n\n2026年12月8日\n下午4:54");
    // Reverse direction orders the same way.
    assert.equal(
      unionTrailingPackaging(core + "\n\n下午4:54", core + "\n\n2026年12月8日", "google_ai"),
      merged
    );
    // Idempotent: unioning either original into the merged text is a no-op.
    assert.equal(unionTrailingPackaging(merged, core + "\n\n下午4:54", "google_ai"), merged);
    assert.equal(unionTrailingPackaging(merged, core + "\n\n2026年12月8日", "google_ai"), merged);
    // Normalized form unchanged, so compare/rebuild stay consistent.
    assert.equal(
      normalizeMessageForCompare(merged, "google_ai"),
      normalizeMessageForCompare(core, "google_ai")
    );
  });
  it("identical tails do not duplicate; non-packaging differences never splice", () => {
    const same = core + "\n\n下午4:54";
    assert.equal(unionTrailingPackaging(same, same, "google_ai"), same);
    // Different core content: target returned untouched.
    const other = "完全不同的另一則訊息內容在這裡謝謝\n\n下午4:54";
    assert.equal(unionTrailingPackaging(core + "\n\n2026年12月8日", other, "google_ai"), core + "\n\n2026年12月8日");
    // Punctuation-variant core keeps target core, only tails union.
    const punct = unionTrailingPackaging(
      "她說：「快去做家事！」這是什麼意思呢請解釋\n\n2026年12月8日",
      "她說:「快去做家事!」這是什麼意思呢請解釋\n\n下午4:54",
      "google_ai"
    );
    assert.equal(
      punct,
      "她說：「快去做家事！」這是什麼意思呢請解釋\n\n2026年12月8日\n下午4:54"
    );
  });
  it("merge keeps both tails, updates hash/files, rebuild verify ok", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tail-union-"));
    const storage = new ArchiveStorage({ archive_dir: dir });
    try {
      const ext = "gai_t_3MtailUnionTest000000000000fXA4AE";
      const targetId = await seed(storage, "wumingxiugod@gmail.com", ext, "到底在寫什麼", [
        { role: "user", content: core + "\n\n2026年12月8日" },
        { role: "assistant", content: "這份檔案寫的是 Brainfuck 程式，內容如下說明\n\n管理收藏" },
      ]);
      const sourceId = await seed(storage, "wumingxiu", "placeholder-tail", "到底在寫什麼", [
        { role: "user", content: core + "\n\n下午4:54" },
        { role: "assistant", content: "這份檔案寫的是 Brainfuck 程式，內容如下說明" },
      ]);
      const before = storage.getConversation(targetId)!;
      const merged = storage.mergeConversations(sourceId, targetId);
      assert.equal(merged.added_messages, 0);
      assert.equal(merged.tail_union_count, 1);

      const after = storage.getConversation(targetId)!;
      assert.equal(after.messages.length, 2);
      assert.equal(
        after.messages[0].content_md,
        core + "\n\n2026年12月8日\n下午4:54"
      );
      assert.notEqual(after.messages[0].msg_hash, before.messages[0].msg_hash);
      // Assistant copy had no extra tail: unchanged.
      assert.equal(after.messages[1].content_md, before.messages[1].content_md);
      // Files rewritten with unioned tail.
      const raw = fs.readFileSync(
        path.join(dir, after.folder_relpath, "raw.json"),
        "utf8"
      );
      assert.ok(raw.includes("下午4:54"));
      const md = fs.readFileSync(
        path.join(dir, after.folder_relpath, "conversation.md"),
        "utf8"
      );
      assert.ok(md.includes("2026年12月8日"));
      assert.ok(md.includes("下午4:54"));
      // Event notes the union.
      const events = (after as { events?: Array<{ content_preview?: string }> }).events || [];
      assert.ok(
        events.some((e) => String(e.content_preview || "").includes("時間尾巴聯集 1 則")),
        "merge event should note tail union"
      );
      const verify = verifyArchiveRebuild(storage);
      assert.equal(verify.ok, true, verify.mismatches.join("; "));
    } finally {
      storage.close();
      removeTempDir(dir);
    }
  });
});

describe("merge tail union review fixes", () => {
  const core = "到底在寫什麼，這份檔案到底在寫什麼東西啊請告訴我";
  it("full-width tail recognised and deduped against half-width", () => {
    assert.equal(
      unionTrailingPackaging(core + "\n\n２０２６年１２月８日", core + "\n\n下午４：５４", "google_ai"),
      core + "\n\n2026年12月8日\n下午4:54"
    );
    assert.equal(
      unionTrailingPackaging(core + "\n\n下午4:54", core + "\n\n下午 4:54", "google_ai"),
      core + "\n\n下午4:54"
    );
  });
  it("source-internal repeats survive merge (multiset union, idempotent)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tail-multi-"));
    const storage = new ArchiveStorage({ archive_dir: dir });
    try {
      const msg = { role: "user", content: core + "\n\n下午4:54" };
      const targetId = await seed(storage, "a@example.com", "ext-target-multi", "t", [msg]);
      const sourceId = await seed(storage, "b@example.com", "ext-source-multi", "t", [
        msg, msg, msg, msg,
      ]);
      const merged = storage.mergeConversations(sourceId, targetId);
      // max(1, 4) = 4: one pairs with target, three are added.
      assert.equal(merged.added_messages, 3);
      assert.equal(storage.getConversation(targetId)!.messages.length, 4);
    } finally {
      storage.close();
      removeTempDir(dir);
    }
  });
});
