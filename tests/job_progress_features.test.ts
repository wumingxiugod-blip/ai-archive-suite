import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { JobProgressRegistry } from "../src/job_progress.ts";
import { scanPendingAssetsForOcr } from "../src/ocr.ts";
import { rebuildDatabaseFromArchiveDir, type RebuildProgress } from "../src/rebuild.ts";
import { writeOfflineViewerAsync } from "../src/static_viewer.ts";
import { ArchiveStorage } from "../src/storage.ts";
import { scanCodex, stripCodexInjectedContext } from "../src/watchers.ts";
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

describe("codex title extraction", () => {
  it("stripCodexInjectedContext removes injected blocks, keeps real prompt", () => {
    assert.equal(
      stripCodexInjectedContext(
        "<environment_context>\n<cwd>D:\\Tools</cwd>\n</environment_context>"
      ),
      ""
    );
    assert.equal(
      stripCodexInjectedContext(
        "<environment_context><cwd>x</cwd></environment_context>\n幫我修這個 bug"
      ),
      "幫我修這個 bug"
    );
    assert.equal(
      stripCodexInjectedContext(
        "# AGENTS.md instructions for D:\\Tools\n\n<INSTRUCTIONS>\n規則一\n</INSTRUCTIONS>"
      ),
      ""
    );
    assert.equal(
      stripCodexInjectedContext("<user_instructions>做事方式</user_instructions>\n真正的問題"),
      "真正的問題"
    );
    assert.equal(stripCodexInjectedContext("一般提問"), "一般提問");
    // A user's own sentence mentioning AGENTS.md is not injected context.
    assert.equal(
      stripCodexInjectedContext("AGENTS.md instructions should be updated for v2"),
      "AGENTS.md instructions should be updated for v2"
    );
    // Nested/literal closing tags must not end the injected block early.
    assert.equal(
      stripCodexInjectedContext(
        "<environment_context>outer<environment_context>inner</environment_context> tail</environment_context>\n真問題"
      ),
      "真問題"
    );
    assert.equal(stripCodexInjectedContext("<environment_context>未閉合"), "");
  });

  it("scanCodex titles conversations by first real prompt, not environment_context", async () => {
    const tmp = makeTempDir("ai-archive-codex-title-");
    const sessionsDir = path.join(tmp, "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const line = (role: string, text: string) =>
      JSON.stringify({
        timestamp: "2026-12-20T00:00:00Z",
        payload: { role, content: [{ type: "input_text", text }] },
      });
    fs.writeFileSync(
      path.join(sessionsDir, "rollout-2026-12-20T10-00-00-aaa.jsonl"),
      [
        line("user", "<environment_context>\n<cwd>D:\\Tools</cwd>\n</environment_context>"),
        line("user", "為什麼確認框不跳出來？"),
        line("assistant", "因為 Chrome 擋下了。"),
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      path.join(sessionsDir, "rollout-2026-12-20T11-00-00-bbb.jsonl"),
      [line("user", "<environment_context><cwd>x</cwd></environment_context>")].join("\n"),
      "utf8"
    );
    const storage = new ArchiveStorage({ archive_dir: path.join(tmp, "AI_Archive") });
    try {
      const res = await scanCodex(storage, sessionsDir);
      assert.equal(res.created, 2);
      const titles = storage
        .listConversations({ platform: "codex", limit: 10, offset: 0 })
        .items.map((c) => c.title)
        .sort();
      assert.ok(
        titles.some((t) => t.startsWith("為什麼確認框不跳出來")),
        `expected real-prompt title, got ${JSON.stringify(titles)}`
      );
      assert.ok(
        titles.some((t) => t.startsWith("Codex rollout-")),
        `expected fallback title, got ${JSON.stringify(titles)}`
      );
      assert.ok(!titles.some((t) => t.includes("environment_context")));
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });
});

describe("duplicate subset detection", () => {
  it("flags subset pairs first with superset ordered first; non-subsets stay null", async () => {
    const tmp = makeTempDir("ai-archive-subset-");
    const storage = new ArchiveStorage({ archive_dir: path.join(tmp, "AI_Archive") });
    try {
      const shared = [
        { role: "user", content: "<environment_context>same</environment_context>" },
        { role: "user", content: "first real question with enough length" },
        { role: "assistant", content: "first answer" },
      ];
      const subsetId = await seedConv(storage, "rollout-short", "<environment_context>", shared);
      const supersetId = await seedConv(storage, "rollout-long", "<environment_context>", [
        ...shared,
        { role: "user", content: "follow-up question" },
        { role: "assistant", content: "follow-up answer" },
      ]);
      const otherId = await seedConv(storage, "rollout-other", "<environment_context>", [
        { role: "user", content: "completely different question here" },
        { role: "assistant", content: "unrelated answer" },
      ]);

      const dups = storage.findDuplicateOrSimilarConversations(10);
      const subsetPair = dups.find(
        (p) =>
          p.conversations.some((c) => c.id === subsetId) &&
          p.conversations.some((c) => c.id === supersetId)
      );
      assert.ok(subsetPair, "expected subset candidate pair");
      assert.ok(subsetPair!.subset, "expected subset info");
      assert.equal(subsetPair!.subset!.subset_id, subsetId);
      assert.equal(subsetPair!.subset!.superset_id, supersetId);
      assert.equal(subsetPair!.subset!.subset_message_count, 3);
      assert.equal(subsetPair!.subset!.superset_message_count, 5);
      assert.match(subsetPair!.reason, /子集重複/);
      // Superset first so compare-view merge (right into left) adds 0.
      assert.equal(subsetPair!.conversations[0].id, supersetId);
      assert.equal(subsetPair!.conversations[1].id, subsetId);
      // Subset pairs sort before plain title collisions.
      assert.equal(dups[0], subsetPair);

      const otherPair = dups.find(
        (p) =>
          p.conversations.some((c) => c.id === otherId) &&
          p.conversations.some((c) => c.id === supersetId)
      );
      if (otherPair) assert.equal(otherPair.subset, null);
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });
});

describe("shared job progress", () => {
  it("registry reports progress, dedupes re-entry, and records errors", async () => {
    const jobs = new JobProgressRegistry();
    let runs = 0;
    const job = () =>
      jobs.run("demo", "開始", async (report) => {
        runs += 1;
        report({ phase: "處理中", done: 3, total: 10 });
        await new Promise((r) => setTimeout(r, 20));
        report({ done: 10 });
        return "ok";
      });
    const [a, b] = await Promise.all([job(), job()]);
    assert.equal(a, "ok");
    assert.equal(b, "ok");
    assert.equal(runs, 1, "same key must not run twice in parallel");
    const done = jobs.get("demo");
    assert.equal(done.running, false);
    assert.equal(done.phase, "done");
    assert.equal(done.done, 10);
    assert.equal(done.total, 10);
    assert.ok(done.started_at && done.finished_at);

    await assert.rejects(
      jobs.run("boom", "開始", async () => {
        throw new Error("nope");
      }),
      /nope/
    );
    assert.equal(jobs.get("boom").phase, "error");
    assert.equal(jobs.get("never-ran").phase, "idle");

    // Phase change resets done/total so counts never leak across phases.
    await jobs.run("phases", "a", async (report) => {
      report({ phase: "a", done: 1200, total: 1200 });
      report({ phase: "b" });
      const mid = jobs.get("phases");
      assert.equal(mid.done, 0);
      assert.equal(mid.total, 0);
    });
  });

  it("rebuild reports conversation progress with done reaching total", async () => {
    const tmp = makeTempDir("ai-archive-rebuild-progress-");
    const archiveDir = path.join(tmp, "AI_Archive");
    const storage = new ArchiveStorage({ archive_dir: archiveDir });
    try {
      for (let i = 0; i < 3; i += 1) {
        await seedConv(storage, `prog-${i}`, `Progress ${i}`, [
          { role: "user", content: `question ${i}` },
          { role: "assistant", content: `answer ${i}` },
        ]);
      }
      const events: RebuildProgress[] = [];
      const summary = rebuildDatabaseFromArchiveDir(archiveDir, {
        targetDbPath: path.join(tmp, "rebuilt.db"),
        replaceExisting: true,
        onProgress: (p) => events.push({ ...p }),
      });
      assert.equal(summary.conversations_rebuilt, 3);
      const convEvents = events.filter((e) => e.phase === "conversations");
      assert.ok(convEvents.length >= 2);
      assert.equal(convEvents[0].done, 0);
      assert.equal(convEvents[0].total, 3);
      assert.equal(convEvents[convEvents.length - 1].done, 3);
      assert.ok(events.some((e) => e.phase === "events"));
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("offline viewer and OCR scan report per-item progress", async () => {
    const tmp = makeTempDir("ai-archive-viewer-progress-");
    const storage = new ArchiveStorage({ archive_dir: path.join(tmp, "AI_Archive") });
    try {
      await seedConv(storage, "viewer-1", "Viewer one", [
        { role: "user", content: "hello viewer" },
        { role: "assistant", content: "hi" },
      ]);
      const viewerEvents: Array<{ phase?: string; done?: number; total?: number }> = [];
      const viewer = await writeOfflineViewerAsync(storage, {
        onProgress: (u) => viewerEvents.push({ ...u }),
      });
      assert.equal(viewer.ok, true);
      assert.ok(viewerEvents.some((e) => e.phase === "建立搜尋索引" && e.total === 1));

      const ocrEvents: Array<{ phase?: string; done?: number; total?: number }> = [];
      const ocr = await scanPendingAssetsForOcr(storage, {
        limit: 10,
        onProgress: (u) => ocrEvents.push({ ...u }),
      });
      assert.equal(ocr.scanned, 0);
      assert.ok(ocrEvents.some((e) => e.phase === "擷取附件文字" && e.total === 0));
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("dashboard has no native confirm() and uses shared progress polling", () => {
    const html = fs.readFileSync(
      path.join(process.cwd(), "public", "index.html"),
      "utf8"
    );
    const nativeConfirm = /(?<![\w.])confirm\s*\(/g;
    const matches = html.match(nativeConfirm) || [];
    // Only mentions inside explanatory comments are allowed.
    const codeLines = html
      .split("\n")
      .filter((line) => /(?<![\w.])confirm\s*\(/.test(line))
      .filter((line) => !line.trim().startsWith("//") && !line.includes("<!--"));
    assert.deepEqual(codeLines, [], `native confirm() left in code: ${codeLines.join(" | ")}`);
    assert.ok(matches.length >= 0);
    assert.match(html, /function confirmDialog\(/);
    assert.match(html, /await confirmDialog\(/);
    assert.match(html, /function pollJobProgress\(/);
    assert.match(html, /\/api\/jobs\/progress\?key=/);
    assert.match(html, /id="jobProgressWrap"/);

    // Rebuild-verify button must go through withJobProgress (regression:
    // it used to fetch directly, so no progress bar ever appeared).
    const verifyHandler = html.slice(
      html.indexOf('getElementById("btnVerifyRebuild").addEventListener'),
      html.indexOf('getElementById("btnBuildOfflineViewer").addEventListener')
    );
    assert.match(verifyHandler, /rerunRebuildVerifyAndRefresh\(e\.currentTarget\)/);

    // rerunRebuildVerifyAndRefresh: single withJobProgress layer and no
    // reference to an undefined `btn` variable (regression: it threw).
    const rerun = html.slice(
      html.indexOf("async function rerunRebuildVerifyAndRefresh(sourceBtn)"),
      html.indexOf("async function loadRebuildReviewInner()")
    );
    assert.equal((rerun.match(/withJobProgress\(/g) || []).length, 1);
    assert.doesNotMatch(rerun, /withJobProgress\("rebuild-verify", btn,/);
    assert.match(rerun, /const verifyBtn = document\.getElementById\("btnVerifyRebuild"\)/);
    assert.match(rerun, /withJobProgress\("rebuild-verify", progressBtn, "重建驗證"/);
    assert.match(rerun, /data\.detail/);
    assert.match(rerun, /rebuildVerifyRunInFlight/);

    // Page load / maintenance view re-attaches to a running verification.
    assert.match(html, /async function attachRunningRebuildVerifyProgress\(/);
    assert.match(html, /void attachRunningRebuildVerifyProgress\(\);/);
    assert.match(html, /initialProgress: p/);
    assert.match(html, /onFinish:/);

    // Events JSONL export shows phase + elapsed progress too.
    const eventsHandler = html.slice(
      html.indexOf('getElementById("btnDownloadEvents").addEventListener'),
      html.indexOf('getElementById("btnDeleteConv").addEventListener')
    );
    assert.match(eventsHandler, /withJobProgress\("export-events", btn,/);
  });
});
