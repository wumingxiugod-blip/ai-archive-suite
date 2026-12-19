import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createApp } from "../server.ts";
import { DEFAULT_CONFIG, saveConfig } from "../src/config.ts";
import type { AppConfig } from "../src/config.ts";
import { auditEventKey, verifyArchiveRebuild } from "../src/rebuild.ts";
import {
  ArchiveStorage,
  hasLoneSurrogate,
  normalizeLoneSurrogates,
  safePreview,
} from "../src/storage.ts";
import type { PersistedAuditEvent } from "../src/storage.ts";
import { removeTempDir } from "./helpers/test_utils.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

type UpsertParams = Parameters<ArchiveStorage["upsertConversation"]>[0];

async function seedConv(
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

describe("manual review features", () => {
  it("safePreview never splits a surrogate pair; normalizeLoneSurrogates fixes lone halves", () => {
    const emoji = "😀"; // U+1F600, surrogate pair
    const text = `${"a".repeat(139)}${emoji}tail`;
    const preview = safePreview(text, 140);
    assert.equal(preview.length, 139);
    assert.equal(hasLoneSurrogate(preview), false);

    const exact = safePreview(`${"a".repeat(138)}${emoji}`, 140);
    assert.equal(exact.length, 140);
    assert.ok(exact.endsWith(emoji));

    assert.equal(normalizeLoneSurrogates("x\uD83Dy"), "x\uFFFDy");
    assert.equal(normalizeLoneSurrogates("x\uDE00y"), "x\uFFFDy");
    assert.equal(normalizeLoneSurrogates(`x${emoji}y`), `x${emoji}y`);
    assert.equal(hasLoneSurrogate("\uD83D"), true);
    assert.equal(hasLoneSurrogate(emoji), false);
  });

  it("auditEventKey treats lone-surrogate jsonl event and U+FFFD DB event as same", () => {
    const base: PersistedAuditEvent = {
      event_type: "message_added",
      occurred_at: "2026-01-01T00:00:00Z",
      recorded_at: "2026-01-01T00:00:01Z",
      last_seen_at: "",
      platform: "qwen",
      account_id: "default",
      external_id: "ext-1",
      conversation_title: "標題",
      role: "assistant",
      speaker: "",
      seq: 3,
      content_preview: "hello \uD83D",
      previous_content: "",
      new_content: "hello \uD83D world",
    };
    const dbVersion: PersistedAuditEvent = {
      ...base,
      content_preview: "hello \uFFFD",
      new_content: "hello \uFFFD world",
    };
    assert.equal(auditEventKey(base), auditEventKey(dbVersion));
  });

  it("compareConversations aligns messages as multiset and reports honest stats", async () => {
    const tmp = makeTempDir("ai-archive-compare-");
    const storage = new ArchiveStorage({ archive_dir: path.join(tmp, "AI_Archive") });
    try {
      const aId = await seedConv(storage, "cmp-a", "<environment_context>", [
        { role: "user", content: "same question here with enough length" },
        { role: "assistant", content: "same answer" },
        { role: "user", content: "repeat" },
        { role: "user", content: "repeat" },
        { role: "assistant", content: "only in A" },
      ]);
      const bId = await seedConv(storage, "cmp-b", "<environment_context>", [
        { role: "user", content: "same question here with enough length" },
        { role: "assistant", content: "same answer" },
        { role: "user", content: "repeat" },
        { role: "assistant", content: "only in B" },
      ]);
      const cmp = storage.compareConversations(aId, bId);
      assert.equal(cmp.title_same, true);
      assert.equal(cmp.stats.a_count, 5);
      assert.equal(cmp.stats.b_count, 4);
      // multiset: second "repeat" in A has no counterpart in B
      assert.equal(cmp.stats.same_count, 3);
      assert.equal(cmp.stats.only_a_count, 2);
      assert.equal(cmp.stats.only_b_count, 1);
      assert.equal(cmp.stats.content_same_rate, 0.5);
      assert.deepEqual(cmp.stats.first_diff, { a_seq: 3, b_seq: 3 });
      assert.equal(cmp.merge_preview.added_count, 1);
      assert.equal(cmp.merge_preview.added_messages[0].content_preview, "only in B");
      assert.equal(cmp.messages_a.filter((m) => m.status === "same").length, 3);
      assert.equal(cmp.messages_b.filter((m) => m.status === "only_b").length, 1);

      // Duplicate list: title_same flagged, similarity is NOT 1.0 content claim
      const dups = storage.findDuplicateOrSimilarConversations(10);
      const pair = dups.find(
        (p) =>
          p.conversations.some((c) => c.id === aId) &&
          p.conversations.some((c) => c.id === bId)
      );
      assert.ok(pair, "expected duplicate candidate pair");
      assert.equal(pair!.title_same, true);
      assert.ok(pair!.similarity <= 1);
      assert.equal(typeof pair!.first_prompt_similarity, "number");

      // Ignore pair -> filtered out afterwards
      storage.ignoreDuplicatePair(aId, bId);
      const after = storage.findDuplicateOrSimilarConversations(10);
      assert.equal(
        after.some(
          (p) =>
            p.conversations.some((c) => c.id === aId) &&
            p.conversations.some((c) => c.id === bId)
        ),
        false
      );
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("rebuild review: missing folder repair + surrogate jsonl repair, then verify passes", async () => {
    const tmp = makeTempDir("ai-archive-review-");
    const archiveDir = path.join(tmp, "AI_Archive");
    const storage = new ArchiveStorage({ archive_dir: archiveDir });
    try {
      const keepId = await seedConv(storage, "keep-1", "Keep me", [
        { role: "user", content: "hello keep" },
        { role: "assistant", content: "hi keep" },
      ]);
      const lostId = await seedConv(storage, "lost-1", "Lost folder", [
        { role: "user", content: "question in db only" },
        { role: "assistant", content: "answer in db only" },
      ]);
      void keepId;
      const lostConv = storage.getConversation(lostId)!;
      const lostDir = path.join(archiveDir, ...lostConv.folder_relpath.split("/"));
      fs.rmSync(lostDir, { recursive: true, force: true });

      // Inject a lone-surrogate audit line into the jsonl (as old slice bug did).
      // Its DB counterpart holds U+FFFD, so rebuild dedup must not duplicate it.
      const auditPath = path.join(archiveDir, "_audit_events.jsonl");
      const existingLines = fs.readFileSync(auditPath, "utf8").trim().split("\n");
      const firstEvent = JSON.parse(existingLines[0]) as Record<string, unknown>;
      const surrogateEvent = {
        ...firstEvent,
        event_type: "message_added",
        occurred_at: "2026-01-02T00:00:00Z",
        recorded_at: "2026-01-02T00:00:01Z",
        external_id: "keep-1",
        conversation_title: "Keep me",
        role: "assistant",
        seq: 99,
        content_preview: `${"x".repeat(139)}\uD83D`,
        previous_content: "",
        new_content: `${"x".repeat(139)}\uD83D tail \uDE00`,
      };
      fs.appendFileSync(auditPath, `${JSON.stringify(surrogateEvent)}\n`, "utf8");

      const details = storage.getRebuildReviewDetails();
      assert.equal(details.ok, false);
      assert.equal(details.missing_folder_count, 1);
      assert.equal(details.surrogate_event_count, 1);
      const missingItem = details.items.find(
        (i) => i.type === "missing_conversation_folders"
      ) as { conversations: Array<{ conversation_id: number; preview_messages: unknown[] }> };
      assert.equal(missingItem.conversations[0].conversation_id, lostId);
      assert.equal(missingItem.conversations[0].preview_messages.length, 2);
      const surItem = details.items.find((i) => i.type === "audit_surrogate_events") as {
        events: Array<{ line_number: number; jsonl_code_point: string; db_code_point: string; affected_fields: string[] }>;
      };
      assert.equal(surItem.events[0].jsonl_code_point, "U+D83D");
      assert.equal(surItem.events[0].db_code_point, "U+FFFD");
      assert.deepEqual(surItem.events[0].affected_fields, ["content_preview", "new_content"]);

      // Repair missing folder (only listed items; unknown id skipped)
      const repair = storage.repairMissingConversationFolders([lostId, 999999]);
      assert.deepEqual(repair.repaired, [lostId]);
      assert.equal(repair.skipped.length, 1);
      assert.ok(fs.existsSync(path.join(lostDir, "raw.json")));
      assert.ok(fs.existsSync(path.join(lostDir, "conversation.md")));
      // Second repair is a no-op (does not overwrite)
      const again = storage.repairMissingConversationFolders([lostId]);
      assert.deepEqual(again.repaired, []);

      // Repair surrogates with backup
      const surRepair = storage.repairAuditSurrogates();
      assert.equal(surRepair.repaired_lines.length, 1);
      assert.ok(surRepair.backup_relpath.startsWith("_audit_events.jsonl.bak-"));
      assert.ok(fs.existsSync(path.join(archiveDir, surRepair.backup_relpath)));
      const repairedRaw = fs.readFileSync(auditPath, "utf8");
      // No lone-surrogate \uXXXX escapes remain (valid pairs \uD8xx\uDCxx excluded).
      const withoutValidPairs = repairedRaw.replace(
        /\\u[dD][89aAbB][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2}/g,
        ""
      );
      assert.equal(/\\u[dD][89a-fA-F][0-9a-fA-F]{2}/.test(withoutValidPairs), false);
      for (const line of repairedRaw.trim().split("\n")) {
        const obj = JSON.parse(line) as Record<string, unknown>;
        for (const f of ["content_preview", "new_content", "previous_content", "conversation_title"]) {
          assert.equal(hasLoneSurrogate(String(obj[f] || "")), false, f);
        }
      }

      const after = storage.getRebuildReviewDetails();
      assert.equal(after.ok, true);

      // Full rebuild verify: the injected event exists only in jsonl, so live
      // DB has one fewer event than rebuilt; that is expected here. The key
      // assertions are conversations/messages match after folder repair.
      const verify = verifyArchiveRebuild(storage);
      assert.equal(verify.live.active_conversations, verify.rebuilt.active_conversations);
      assert.equal(verify.live.active_messages, verify.rebuilt.active_messages);
      assert.equal(
        verify.mismatches.some((m) => m.includes("缺少對話")),
        false
      );
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("fast-path upsert rewrites missing disk folder when content unchanged", async () => {
    const tmp = makeTempDir("ai-archive-fastpath-");
    const archiveDir = path.join(tmp, "AI_Archive");
    const storage = new ArchiveStorage({ archive_dir: archiveDir });
    try {
      const msgs = [
        { role: "user", content: "fast path question" },
        { role: "assistant", content: "fast path answer" },
      ];
      const id = await seedConv(storage, "fast-1", "Fast path", msgs);
      const conv = storage.getConversation(id)!;
      const dir = path.join(archiveDir, ...conv.folder_relpath.split("/"));
      fs.rmSync(dir, { recursive: true, force: true });
      assert.equal(fs.existsSync(path.join(dir, "raw.json")), false);

      const res = await storage.upsertConversation({
        platform: "codex",
        account_id: "default",
        external_id: "fast-1",
        title: "Fast path",
        url: "",
        source_type: "import",
        messages: msgs,
      } as UpsertParams);
      assert.equal(res.status, "unchanged");
      assert.ok(fs.existsSync(path.join(dir, "raw.json")), "folder should be rewritten");
      assert.ok(fs.existsSync(path.join(dir, "conversation.md")));
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("HTTP APIs: compare, ignore, rebuild-review + repairs require token and work", async () => {
    const tmp = makeTempDir("ai-archive-review-http-");
    const archiveDir = path.join(tmp, "AI_Archive");
    const cfgPath = path.join(tmp, "config.json");
    const cfg: AppConfig = {
      ...DEFAULT_CONFIG,
      api_token: "test-token-review-123456",
      archive_dir: archiveDir,
      alert_file_path: path.join(tmp, "!AI_Archive需要處理.txt"),
    };
    saveConfig(cfg, cfgPath);
    const { app, storage } = createApp({ config: cfg, configPath: cfgPath });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;
    const auth = { "Content-Type": "application/json", "X-Archive-Token": cfg.api_token };
    try {
      const aId = await seedConv(storage, "http-a", "Same Title Here", [
        { role: "user", content: "shared prompt text for similarity" },
        { role: "assistant", content: "answer A" },
      ]);
      const bId = await seedConv(storage, "http-b", "Same Title Here", [
        { role: "user", content: "shared prompt text for similarity" },
        { role: "assistant", content: "answer B" },
      ]);

      const noAuth = await fetch(`${base}/api/maintenance/duplicates/compare?a=${aId}&b=${bId}`);
      assert.equal(noAuth.status, 401);

      const cmpRes = await fetch(`${base}/api/maintenance/duplicates/compare?a=${aId}&b=${bId}`, {
        headers: auth,
      });
      assert.equal(cmpRes.status, 200);
      const cmp = (await cmpRes.json()) as {
        title_same: boolean;
        stats: { same_count: number; content_same_rate: number };
      };
      assert.equal(cmp.title_same, true);
      assert.equal(cmp.stats.same_count, 1);
      assert.ok(cmp.stats.content_same_rate < 1);

      const badCmp = await fetch(`${base}/api/maintenance/duplicates/compare?a=${aId}&b=${aId}`, {
        headers: auth,
      });
      assert.equal(badCmp.status, 400);
      const missingCmp = await fetch(`${base}/api/maintenance/duplicates/compare?a=${aId}&b=999999`, {
        headers: auth,
      });
      assert.equal(missingCmp.status, 404);

      const ignRes = await fetch(`${base}/api/maintenance/duplicates/ignore`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ a: aId, b: bId }),
      });
      assert.equal(ignRes.status, 200);
      const dupRes = await fetch(`${base}/api/maintenance/duplicates`, { headers: auth });
      const dupJson = (await dupRes.json()) as {
        items: Array<{ conversations: Array<{ id: number }> }>;
      };
      assert.equal(
        dupJson.items.some(
          (p) =>
            p.conversations.some((c) => c.id === aId) &&
            p.conversations.some((c) => c.id === bId)
        ),
        false
      );

      // Rebuild review over HTTP: delete B folder, review, repair, review ok
      const bConv = storage.getConversation(bId)!;
      fs.rmSync(path.join(archiveDir, ...bConv.folder_relpath.split("/")), {
        recursive: true,
        force: true,
      });
      const revRes = await fetch(`${base}/api/maintenance/rebuild-review`, { headers: auth });
      assert.equal(revRes.status, 200);
      const rev = (await revRes.json()) as { ok: boolean; missing_folder_count: number };
      assert.equal(rev.ok, false);
      assert.equal(rev.missing_folder_count, 1);

      const repRes = await fetch(
        `${base}/api/maintenance/rebuild-review/repair-missing-folders`,
        {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ conversation_ids: [bId] }),
        }
      );
      assert.equal(repRes.status, 200);
      const rep = (await repRes.json()) as { repaired: number[] };
      assert.deepEqual(rep.repaired, [bId]);

      const surRes = await fetch(
        `${base}/api/maintenance/rebuild-review/repair-audit-surrogates`,
        { method: "POST", headers: auth, body: "{}" }
      );
      assert.equal(surRes.status, 200);

      const rev2Res = await fetch(`${base}/api/maintenance/rebuild-review`, { headers: auth });
      const rev2 = (await rev2Res.json()) as { ok: boolean };
      assert.equal(rev2.ok, true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      storage.close();
      removeTempDir(tmp);
    }
  });
});
