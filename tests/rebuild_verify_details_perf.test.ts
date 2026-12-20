import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  rebuildDatabaseFromArchiveDir,
  verifyArchiveRebuild,
  verifyArchiveRebuildAsync,
  type RebuildProgress,
} from "../src/rebuild.ts";
import { ArchiveStorage } from "../src/storage.ts";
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

describe("rebuild verify details, freeze, perf", () => {
  it("streaming snapshot hash equals the old JSON.stringify hash", async () => {
    const tmp = makeTempDir("ai-archive-stream-hash-");
    const storage = new ArchiveStorage({ archive_dir: path.join(tmp, "AI_Archive") });
    try {
      const id = await seedConv(storage, "hash-1", "Hash", [
        { role: "user", content: 'quote " and backslash \\ and newline\nsecond line' },
        { role: "assistant", content: "全形標點，。！？與 emoji 😀 尾巴   " },
      ]);
      const conv = storage.getConversation(id)!;
      const active = conv.messages.map(
        (m) => `${m.role}:${m.speaker || ""}:${m.content_md.trim()}`
      );
      const deleted = (conv.deleted_messages || []).map(
        (m) => `${m.role}:${m.speaker || ""}:${m.content_md.trim()}`
      );
      const expected = crypto
        .createHash("sha256")
        .update(JSON.stringify({ is_deleted: false, active, deleted }), "utf8")
        .digest("hex")
        .slice(0, 24);
      const snap = storage.getRebuildComparisonSnapshot();
      assert.equal(snap.conversation_hashes["codex/default/hash-1"], expected);

      // One character changed -> different fingerprint.
      await seedConv(storage, "hash-1", "Hash", [
        { role: "user", content: 'quote " and backslash \\ and newline\nsecond line!' },
        { role: "assistant", content: "全形標點，。！？與 emoji 😀 尾巴   " },
      ]);
      const snap2 = storage.getRebuildComparisonSnapshot();
      assert.notEqual(snap2.conversation_hashes["codex/default/hash-1"], expected);
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("changes during verification are period changes, not mismatches", async () => {
    const tmp = makeTempDir("ai-archive-period-change-");
    const storage = new ArchiveStorage({ archive_dir: path.join(tmp, "AI_Archive") });
    try {
      await seedConv(storage, "base-1", "Base", [
        { role: "user", content: "base question" },
        { role: "assistant", content: "base answer" },
      ]);
      let mutated = false;
      const result = verifyArchiveRebuild(storage, (p) => {
        // Simulate a capture landing right after the frozen baseline:
        // rebuilt (from disk) and current live both include it, the
        // frozen baseline does not.
        if (!mutated && p.phase === "assets" && p.done === 0) {
          mutated = true;
          void seedConv(storage, "during-1", "During", [
            { role: "user", content: "captured during verify" },
            { role: "assistant", content: "yes" },
          ]);
        }
      });
      assert.equal(mutated, true);
      assert.equal(result.ok, true, JSON.stringify(result.mismatches));
      assert.equal(result.mismatches.length, 0);
      assert.ok(
        (result.period_changes || []).some((c) => c.includes("during-1")),
        `expected period change for during-1, got ${JSON.stringify(result.period_changes)}`
      );
      const latest = storage.getLatestMaintenanceRuns().rebuild_verify;
      assert.equal(latest.status, "ok");
      assert.ok(latest.summary.includes("驗證期間變動"));
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });


  it("acceptance: imports + continuation + new events during verify are not mismatches", async () => {
    const tmp = makeTempDir("ai-archive-period-acceptance-");
    const storage = new ArchiveStorage({ archive_dir: path.join(tmp, "AI_Archive") });
    try {
      await seedConv(storage, "codex-live", "Live", [
        { role: "user", content: "start" },
        { role: "assistant", content: "reply" },
      ]);
      let mutated = false;
      const result = verifyArchiveRebuild(storage, (p) => {
        if (mutated || p.phase !== "assets" || p.done !== 0) return;
        mutated = true;
        // 5 conversations imported after verification started.
        for (let i = 0; i < 5; i += 1) {
          void storage.upsertConversation({
            platform: "google_ai",
            account_id: "default",
            external_id: `gai-during-${i}`,
            title: `Imported ${i}`,
            url: "",
            source_type: "import",
            messages: [
              { role: "user", content: `imported q${i}` },
              { role: "assistant", content: `imported a${i}` },
            ],
          } as UpsertParams);
        }
        // Existing conversation keeps being written during verification.
        void seedConv(storage, "codex-live", "Live", [
          { role: "user", content: "start" },
          { role: "assistant", content: "reply" },
          { role: "user", content: "follow-up during verify" },
          { role: "assistant", content: "follow-up answer" },
        ]);
      });
      assert.equal(mutated, true);
      assert.equal(result.ok, true, JSON.stringify(result.mismatches));
      assert.equal(result.mismatches.length, 0);
      const period = (result.period_changes || []).join("\n");
      assert.ok(period.includes("gai-during-0"), period);
      assert.ok(period.includes("codex-live"), period);
      assert.ok(period.includes("事件日誌"), period);
      assert.ok(period.includes("有效對話數"), period);
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("mismatch details are stored and exposed via latest runs", async () => {
    const tmp = makeTempDir("ai-archive-verify-details-");
    const archiveDir = path.join(tmp, "AI_Archive");
    const storage = new ArchiveStorage({ archive_dir: archiveDir });
    try {
      const id = await seedConv(storage, "gone-1", "Gone", [
        { role: "user", content: "will vanish from disk" },
        { role: "assistant", content: "ok" },
      ]);
      const conv = storage.getConversation(id)!;
      const folder = path.join(archiveDir, conv.folder_relpath);
      fs.rmSync(path.join(folder, "raw.json"), { force: true });
      fs.rmSync(path.join(folder, "conversation.md"), { force: true });

      const result = verifyArchiveRebuild(storage);
      assert.equal(result.ok, false);
      assert.ok(result.mismatches.some((m) => m.includes("gone-1")));

      const latest = storage.getLatestMaintenanceRuns().rebuild_verify;
      const details = latest.details as unknown as typeof result;
      assert.deepEqual(details.mismatches, result.mismatches);
      assert.equal(details.live.active_conversations, 1);
      assert.equal(details.rebuilt.active_conversations, 0);
      assert.ok(details.checked_at);
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("temp rebuild skips FTS; normal rebuild keeps it; batch import survives bad folder", async () => {
    const tmp = makeTempDir("ai-archive-skip-fts-");
    const archiveDir = path.join(tmp, "AI_Archive");
    const storage = new ArchiveStorage({ archive_dir: archiveDir });
    try {
      for (let i = 0; i < 120; i += 1) {
        await seedConv(storage, `batch-${i}`, `Batch ${i}`, [
          { role: "user", content: `question ${i}` },
          { role: "assistant", content: `answer ${i}` },
        ]);
      }
      // One corrupt folder among the batch.
      const badDir = path.join(archiveDir, "codex", "2099-01-01_bad_deadbe");
      fs.mkdirSync(badDir, { recursive: true });
      fs.writeFileSync(path.join(badDir, "raw.json"), "{not json", "utf8");

      const tempDb = path.join(tmp, "temp.db");
      const summary = rebuildDatabaseFromArchiveDir(archiveDir, {
        targetDbPath: tempDb,
        replaceExisting: true,
        skipFtsIndex: true,
      });
      assert.equal(summary.conversations_rebuilt, 120);
      assert.equal(summary.errors.length, 1);
      const raw = new DatabaseSync(tempDb, { readOnly: true });
      try {
        const fts = raw
          .prepare(
            "SELECT name FROM sqlite_master WHERE name IN ('conversations_fts','conversations_fts_trigram')"
          )
          .all();
        assert.equal(fts.length, 0, "temp DB must not build FTS tables");
        const convCount = raw.prepare("SELECT COUNT(*) AS c FROM conversations").get() as {
          c: number;
        };
        assert.equal(Number(convCount.c), 120);
      } finally {
        raw.close();
      }

      const normalDb = path.join(tmp, "normal.db");
      rebuildDatabaseFromArchiveDir(archiveDir, {
        targetDbPath: normalDb,
        replaceExisting: true,
      });
      const raw2 = new DatabaseSync(normalDb, { readOnly: true });
      try {
        const fts = raw2
          .prepare(
            "SELECT name FROM sqlite_master WHERE name IN ('conversations_fts','conversations_fts_trigram')"
          )
          .all();
        assert.equal(fts.length, 2, "normal rebuild must keep FTS for search");
      } finally {
        raw2.close();
      }
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("async verify reports real progress for every phase", async () => {
    const tmp = makeTempDir("ai-archive-verify-progress-");
    const storage = new ArchiveStorage({ archive_dir: path.join(tmp, "AI_Archive") });
    try {
      for (let i = 0; i < 3; i += 1) {
        await seedConv(storage, `phase-${i}`, `Phase ${i}`, [
          { role: "user", content: `q${i}` },
          { role: "assistant", content: `a${i}` },
        ]);
      }
      const events: RebuildProgress[] = [];
      const result = await verifyArchiveRebuildAsync(storage, (p) => events.push({ ...p }));
      assert.equal(result.ok, true, JSON.stringify(result.mismatches));
      const phases = new Set(events.map((e) => e.phase));
      for (const phase of [
        "live-snapshot",
        "conversations",
        "events",
        "metadata",
        "snapshot",
        "current-snapshot",
        "compare",
      ] as const) {
        assert.ok(phases.has(phase), `missing phase ${phase}: ${JSON.stringify(events)}`);
      }
      const lastOf = (phase: string) => events.filter((e) => e.phase === phase).at(-1)!;
      assert.equal(lastOf("events").done, lastOf("events").total);
      assert.ok(lastOf("events").total > 0);
      assert.equal(lastOf("metadata").done, 2);
      assert.equal(lastOf("metadata").total, 2);
      assert.equal(lastOf("snapshot").done, lastOf("snapshot").total);
      assert.equal(lastOf("compare").done, lastOf("compare").total);
      assert.ok(lastOf("compare").total > 0);
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("event hash ignores DB-id vs JSONL append ordering noise", async () => {
    const tmp = makeTempDir("ai-archive-event-order-");
    const archiveDir = path.join(tmp, "AI_Archive");
    const storage = new ArchiveStorage({ archive_dir: archiveDir });
    try {
      // Same-second batch: DB id order and JSONL append order can differ
      // in production; reversing the JSONL must not change the verdict.
      for (let i = 0; i < 4; i += 1) {
        await seedConv(storage, `order-${i}`, `Order ${i}`, [
          { role: "user", content: `q${i}` },
          { role: "assistant", content: `a${i}` },
        ]);
      }
      const logPath = path.join(archiveDir, "_audit_events.jsonl");
      const lines = fs.readFileSync(logPath, "utf8").trim().split("\n");
      assert.ok(lines.length >= 8);
      fs.writeFileSync(logPath, `${lines.reverse().join("\n")}\n`, "utf8");
      const result = verifyArchiveRebuild(storage);
      assert.equal(result.ok, true, JSON.stringify(result.mismatches));
      assert.equal(result.live.total_events, result.rebuilt.total_events);
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("event hash mismatch names the first differing field", async () => {
    const tmp = makeTempDir("ai-archive-event-diag-");
    const archiveDir = path.join(tmp, "AI_Archive");
    const storage = new ArchiveStorage({ archive_dir: archiveDir });
    try {
      await seedConv(storage, "diag-1", "Diag", [
        { role: "user", content: "hello diagnostic" },
        { role: "assistant", content: "world" },
      ]);
      // Tamper one event's preview in the JSONL only (and the embedded
      // raw.json copy, so it is a field difference, not an extra event).
      const logPath = path.join(archiveDir, "_audit_events.jsonl");
      const raw = fs.readFileSync(logPath, "utf8");
      assert.ok(raw.includes("hello diagnostic"));
      fs.writeFileSync(logPath, raw.replace("hello diagnostic", "hello tampered!!"), "utf8");
      const walk = (dir: string): string[] =>
        fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
          e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]
        );
      for (const f of walk(archiveDir).filter((f) => f.endsWith("raw.json"))) {
        const text = fs.readFileSync(f, "utf8");
        if (text.includes("hello diagnostic")) {
          fs.writeFileSync(f, text.replaceAll("hello diagnostic", "hello tampered!!"), "utf8");
        }
      }
      const result = verifyArchiveRebuild(storage);
      assert.equal(result.ok, false);
      const eventMismatch = result.mismatches.find((m) => m.includes("事件日誌"));
      assert.ok(eventMismatch, JSON.stringify(result.mismatches));
      assert.ok(eventMismatch!.includes("第一處差異"), eventMismatch);
      assert.ok(eventMismatch!.includes("content_preview"), eventMismatch);
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("dashboard renders verify details and phase labels", () => {
    const html = fs.readFileSync(
      path.resolve(process.cwd(), "public/index.html"),
      "utf8"
    );
    assert.ok(html.includes("rebuildVerifyDetailsBox"));
    assert.ok(html.includes("renderRebuildVerifyDetails"));
    assert.ok(html.includes("不一致明細"));
    assert.ok(html.includes("驗證期間變動"));
    assert.ok(html.includes('"live-snapshot": "凍結當下快照"'));
    assert.ok(html.includes('snapshot: "計算重建指紋"'));
    assert.ok(html.includes('"current-snapshot": "確認期間變動"'));
    // Handling guidance: the alert must say what to do next, not just
    // report a mismatch count.
    assert.ok(html.includes("怎麼處理"));
    assert.ok(html.includes("此紀錄為舊版驗證，驗證期間寫入可能造成假警報，建議先按「重新驗證」"));
    assert.ok(html.includes("先按「重新驗證」，重跑後仍不一致才需要人工處理"));
    assert.ok(html.includes("查看下方缺檔修復"));
    assert.ok(html.includes("不要刪資料；保留這份明細，找 Muse 處理"));
    assert.ok(html.includes('id="btnRerunRebuildVerify"'));
    assert.ok(html.includes("rerunRebuildVerifyAndRefresh(e.currentTarget)"));
    assert.ok(html.includes("查看明細與處理方式"));
    assert.ok(html.includes("data-scroll-rebuild-verify"));
    assert.ok(html.includes('id="rebuildVerifyCard"'));
  });
});
