import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import sharp from "sharp";
import { createArchiveApp } from "../server.ts";
import { createDefaultConfig, loadConfig, PROJECT_ROOT, saveConfig } from "../src/config.ts";
import { importArchiveBytes } from "../src/importers.ts";
import { ArchiveStorage } from "../src/storage.ts";
import { DesktopWatcherManager } from "../src/watchers.ts";

const require = createRequire(import.meta.url);
const registry = require("../chrome_extension/adapters/registry.js");

const tmpRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

after(() => {
  for (const dir of tmpRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

describe("AI Archive Suite v2.1 — Full Verification (Persistence + A–I)", () => {
  it("persists conversations to SQLite, conversation.md, and raw.json across restarts", async () => {
    const dir = makeTempDir("ai-archive-persist-");
    const s1 = new ArchiveStorage({ archive_dir: dir, save_raw_json: true });

    const res = await s1.upsertConversation({
      platform: "chatgpt",
      account_id: "main",
      external_id: "conv-persist-1",
      title: "SQLite 持久化測試",
      url: "https://chatgpt.com/c/conv-persist-1",
      source_type: "web",
      messages: [
        { role: "user", content: "請問 SQLite WAL 模式安全嗎？" },
        { role: "assistant", content: "非常安全，支援併發讀取與崩潰恢復。" },
      ],
    });

    assert.equal(res.status, "created");
    assert.ok(res.conversation_id);
    assert.ok(res.folder_relpath);

    const dbFile = path.join(dir, "archive.db");
    const mdFile = path.join(dir, res.folder_relpath!, "conversation.md");
    const rawFile = path.join(dir, res.folder_relpath!, "raw.json");
    assert.equal(fs.existsSync(dbFile), true);
    assert.equal(fs.existsSync(mdFile), true);
    assert.equal(fs.existsSync(rawFile), true);

    s1.close();

    const s2 = new ArchiveStorage({ archive_dir: dir });
    const reloaded = s2.getConversation(res.conversation_id!);
    assert.ok(reloaded);
    assert.equal(reloaded!.title, "SQLite 持久化測試");
    assert.equal(reloaded!.messages.length, 2);
    assert.equal(reloaded!.messages[0].timestamp_source, "captured");
    assert.ok(reloaded!.messages[0].first_seen_at.endsWith("Z"));
    assert.ok(reloaded!.messages[0].last_seen_at.endsWith("Z"));

    const search = s2.listConversations({ query: "崩潰恢復" });
    assert.equal(search.total, 1);
    assert.equal(search.items[0].id, res.conversation_id);
    s2.close();
  });

  it("converts raster PNG images to WebP with real width/height and deduplicates by SHA-256", async () => {
    const dir = makeTempDir("ai-archive-webp-");
    const storage = new ArchiveStorage({
      archive_dir: dir,
      convert_images_to_webp: true,
      webp_quality: 82,
    });

    const width = 128;
    const height = 96;
    const rawPixels = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 3;
        rawPixels[idx] = (x * 2) % 256;
        rawPixels[idx + 1] = (y * 3) % 256;
        rawPixels[idx + 2] = ((x + y) * 2) % 256;
      }
    }
    const pngBuf = await sharp(rawPixels, { raw: { width, height, channels: 3 } })
      .png({ compressionLevel: 0 })
      .toBuffer();

    const meta1 = await storage.storeAssetBytes(pngBuf, "image/png", "sample.png", "sample");
    assert.ok(meta1);
    assert.equal(meta1!.width, 128);
    assert.equal(meta1!.height, 96);
    assert.equal(meta1!.mime, "image/webp");
    assert.ok(meta1!.relpath.endsWith(".webp"));
    assert.equal(meta1!.deduplicated, false);

    const meta2 = await storage.storeAssetBytes(pngBuf, "image/png", "sample.png", "sample");
    assert.ok(meta2);
    assert.equal(meta2!.deduplicated, true);
    assert.equal(meta2!.sha256, meta1!.sha256);

    storage.close();
  });

  it("Item A: prevents false deletes during AI streaming and requires 2 consecutive full snapshots before confirming deletion (with last_seen_at)", async () => {
    const dir = makeTempDir("ai-archive-item-a-");
    const storage = new ArchiveStorage({ archive_dir: dir });

    // Streaming snapshot 1: partial assistant answer
    const s1 = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "conv-stream-1",
      title: "Streaming Guard",
      source_type: "web",
      is_streaming: true,
      messages: [
        { role: "user", content: "寫一段長回答", platform_msg_id: "u1" },
        { role: "assistant", content: "第一段正在串流中...", platform_msg_id: "a1" },
      ],
    });
    const convId = s1.conversation_id!;

    // Streaming snapshot 2: assistant answer grows (pure prefix continuation) -> NO false delete, NO fake edit spam!
    const s2 = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "conv-stream-1",
      title: "Streaming Guard",
      source_type: "web",
      is_streaming: false,
      messages: [
        { role: "user", content: "寫一段長回答", platform_msg_id: "u1" },
        {
          role: "assistant",
          content: "第一段正在串流中... 第二段已完整生成，包含所有結論。",
          platform_msg_id: "a1",
        },
        { role: "user", content: "這則稍後會被刪掉", platform_msg_id: "u2" },
      ],
    });
    assert.equal(s2.deleted_detected, 0);
    assert.equal(s2.edited_detected, 0);
    const convAfterStream = storage.getConversation(convId)!;
    assert.equal(convAfterStream.deleted_messages.length, 0);
    assert.equal(convAfterStream.messages[1].previous_versions, undefined);

    // Transient glitch: u2 disappears for 1 snapshot -> strike 1 ONLY, must NOT mark deleted yet!
    const strike1 = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "conv-stream-1",
      title: "Streaming Guard",
      source_type: "web",
      messages: [
        { role: "user", content: "寫一段長回答", platform_msg_id: "u1" },
        {
          role: "assistant",
          content: "第一段正在串流中... 第二段已完整生成，包含所有結論。",
          platform_msg_id: "a1",
        },
      ],
    });
    assert.equal(strike1.deleted_detected, 0);
    assert.equal(strike1.pending_deletion_strikes, 1);
    assert.equal(storage.getConversation(convId)!.deleted_messages.length, 0);
    assert.equal(storage.getConversation(convId)!.messages.length, 3);

    // If u2 reappears next snapshot, pending strike resets cleanly!
    await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "conv-stream-1",
      title: "Streaming Guard",
      source_type: "web",
      messages: [
        { role: "user", content: "寫一段長回答", platform_msg_id: "u1" },
        {
          role: "assistant",
          content: "第一段正在串流中... 第二段已完整生成，包含所有結論。",
          platform_msg_id: "a1",
        },
        { role: "user", content: "這則稍後會被刪掉", platform_msg_id: "u2" },
      ],
    });
    assert.equal(storage.getConversation(convId)!.messages[2].missing_strikes, undefined);

    // Now real deletion: u2 absent on 2 consecutive full snapshots
    const realMiss1 = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "conv-stream-1",
      title: "Streaming Guard",
      source_type: "web",
      messages: [
        { role: "user", content: "寫一段長回答", platform_msg_id: "u1" },
        {
          role: "assistant",
          content: "第一段正在串流中... 第二段已完整生成，包含所有結論。",
          platform_msg_id: "a1",
        },
      ],
    });
    assert.equal(realMiss1.deleted_detected, 0);
    assert.equal(realMiss1.pending_deletion_strikes, 1);

    const realMiss2 = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "conv-stream-1",
      title: "Streaming Guard",
      source_type: "web",
      messages: [
        { role: "user", content: "寫一段長回答", platform_msg_id: "u1" },
        {
          role: "assistant",
          content: "第一段正在串流中... 第二段已完整生成，包含所有結論。",
          platform_msg_id: "a1",
        },
      ],
    });
    assert.equal(realMiss2.deleted_detected, 1);

    const finalConv = storage.getConversation(convId)!;
    assert.equal(finalConv.messages.length, 2);
    assert.equal(finalConv.deleted_messages.length, 1);
    assert.equal(finalConv.deleted_messages[0].content_md, "這則稍後會被刪掉");
    assert.ok(finalConv.deleted_messages[0].last_seen_at.endsWith("Z"));

    const delEvents = storage.listEvents({ conversation_id: convId, event_type: "message_deleted" }).items;
    assert.equal(delEvents.length, 1);
    assert.ok(delEvents[0].last_seen_at && delEvents[0].last_seen_at.endsWith("Z"));

    storage.close();
  });

  it("Item B: detects virtualized/partial scroll snapshots and preserves unloaded earlier messages without false deletion", async () => {
    const dir = makeTempDir("ai-archive-item-b-");
    const storage = new ArchiveStorage({ archive_dir: dir });

    const fullMsgs = [
      { role: "user", content: "Turn 1 user question", platform_msg_id: "m0" },
      { role: "assistant", content: "Turn 1 assistant answer", platform_msg_id: "m1" },
      { role: "user", content: "Turn 2 user question", platform_msg_id: "m2" },
      { role: "assistant", content: "Turn 2 assistant answer", platform_msg_id: "m3" },
      { role: "user", content: "Turn 3 user question", platform_msg_id: "m4" },
      { role: "assistant", content: "Turn 3 assistant answer", platform_msg_id: "m5" },
    ];
    const created = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "conv-vscroll-1",
      title: "Long Virtualized Chat",
      source_type: "web",
      messages: fullMsgs,
    });
    const convId = created.conversation_id!;

    // Virtual scroll unloads m0, m1, m2 and adds m6 (even without explicit flag!)
    for (let i = 0; i < 3; i++) {
      const partialRes = await storage.upsertConversation({
        platform: "chatgpt",
        external_id: "conv-vscroll-1",
        title: "Long Virtualized Chat",
        source_type: "web",
        messages: [
          fullMsgs[3],
          fullMsgs[4],
          fullMsgs[5],
          { role: "user", content: "Turn 4 new question at bottom", platform_msg_id: "m6" },
        ],
      });
      assert.equal(partialRes.partial_snapshot_detected, true);
      assert.equal(partialRes.deleted_detected, 0);
      assert.equal(partialRes.pending_deletion_strikes, 0);
    }

    const conv = storage.getConversation(convId)!;
    assert.equal(conv.messages.length, 7, "All 6 original messages + 1 new message must be preserved");
    assert.equal(conv.deleted_messages.length, 0);
    assert.equal(conv.messages[0].content_md, "Turn 1 user question");
    assert.equal(conv.messages[6].content_md, "Turn 4 new question at bottom");

    storage.close();
  });

  it("Item C: auto-detects platform-deleted conversations via sidebar reconciliation after threshold misses (restorable)", async () => {
    const dir = makeTempDir("ai-archive-item-c-");
    const storage = new ArchiveStorage({ archive_dir: dir });

    const c1 = await storage.upsertConversation({
      platform: "chatgpt",
      account_id: "default",
      external_id: "chat-keep",
      title: "Kept Chat",
      source_type: "web",
      messages: [{ role: "user", content: "Still in sidebar" }],
    });
    const c2 = await storage.upsertConversation({
      platform: "chatgpt",
      account_id: "default",
      external_id: "chat-removed",
      title: "Deleted On Platform",
      source_type: "web",
      messages: [{ role: "user", content: "Deleted from ChatGPT sidebar" }],
    });

    // Empty visible list must be ignored safely
    const emptyRes = storage.reconcilePlatformConversations({
      platform: "chatgpt",
      visible_external_ids: [],
    });
    assert.equal(emptyRes.skipped, true);

    // Strike 1: chat-removed missing once -> pending, NOT deleted yet
    const r1 = storage.reconcilePlatformConversations({
      platform: "chatgpt",
      visible_external_ids: ["chat-keep"],
      threshold: 2,
    });
    assert.equal(r1.present, 1);
    assert.equal(r1.pending_missing, 1);
    assert.equal(r1.auto_deleted, 0);
    assert.equal(storage.getConversation(c2.conversation_id!)!.is_deleted, false);

    // Strike 2: chat-removed missing twice -> auto soft-deleted with conversation_deleted event + last_seen_at
    const r2 = storage.reconcilePlatformConversations({
      platform: "chatgpt",
      visible_external_ids: ["chat-keep"],
      threshold: 2,
    });
    assert.equal(r2.auto_deleted, 1);
    assert.deepEqual(r2.deleted_ids, [c2.conversation_id!]);

    const delConv = storage.getConversation(c2.conversation_id!)!;
    assert.equal(delConv.is_deleted, true);
    assert.ok(delConv.deleted_at.endsWith("Z"));
    assert.equal(storage.getConversation(c1.conversation_id!)!.is_deleted, false);

    const delEvent = storage.listEvents({
      conversation_id: c2.conversation_id!,
      event_type: "conversation_deleted",
    }).items[0];
    assert.ok(delEvent);
    assert.ok(delEvent.last_seen_at && delEvent.last_seen_at.endsWith("Z"));

    // Must still be restorable
    const restored = storage.restoreConversation(c2.conversation_id!)!;
    assert.equal(restored.is_deleted, false);

    storage.close();
  });

  it("Items D & G: matches by platform_msg_id, detects attachment swaps, caps previous_versions at 20, and enriches captured timestamps via official import", async () => {
    const dir = makeTempDir("ai-archive-item-dg-");
    const storage = new ArchiveStorage({ archive_dir: dir });

    // Create initial conversation with image attachment A
    const imgA = Buffer.from("image-bytes-alpha-111111");
    const imgB = Buffer.from("image-bytes-beta-222222");

    const r1 = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "conv-merge-42",
      title: "Live + Import Merge",
      source_type: "web",
      messages: [
        {
          role: "user",
          content: "看看這張圖",
          platform_msg_id: "msg-u1",
          attachments: [{ raw_bytes: imgA, mime: "application/octet-stream", filename: "a.bin" }],
        },
        { role: "assistant", content: "第一句回答", platform_msg_id: "msg-a1" },
      ],
    });
    const convId = r1.conversation_id!;
    const originalFirstSeen = storage.getConversation(convId)!.messages[0].first_seen_at;

    // Swap attachment on msg-u1 (same text, different attachment) -> MUST detect edit (not ignored by loose match!)
    const rSwap = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "conv-merge-42",
      title: "Live + Import Merge",
      source_type: "web",
      messages: [
        {
          role: "user",
          content: "看看這張圖",
          platform_msg_id: "msg-u1",
          attachments: [{ raw_bytes: imgB, mime: "application/octet-stream", filename: "b.bin" }],
        },
        { role: "assistant", content: "第一句回答", platform_msg_id: "msg-a1" },
      ],
    });
    assert.equal(rSwap.edited_detected, 1);

    // Edit msg-u1 25 times -> previous_versions MUST be capped at 20
    for (let i = 1; i <= 25; i++) {
      await storage.upsertConversation({
        platform: "chatgpt",
        external_id: "conv-merge-42",
        title: "Live + Import Merge",
        source_type: "web",
        messages: [
          { role: "user", content: `修改第 ${i} 版問題`, platform_msg_id: "msg-u1" },
          { role: "assistant", content: "第一句回答", platform_msg_id: "msg-a1" },
        ],
      });
    }
    const afterManyEdits = storage.getConversation(convId)!;
    assert.equal(afterManyEdits.messages[0].first_seen_at, originalFirstSeen);
    assert.equal(afterManyEdits.messages[0].previous_versions?.length, 20);

    // Official ChatGPT export enriches captured timestamps -> source (never downgraded afterwards)
    const officialJson = [
      {
        id: "conv-merge-42",
        title: "Live + Import Merge",
        create_time: 1735689600,
        update_time: 1735689660,
        current_node: "n2",
        mapping: {
          n1: {
            id: "n1",
            parent: null,
            message: {
              author: { role: "user" },
              create_time: 1735689600,
              content: { parts: ["修改第 25 版問題"] },
            },
          },
          n2: {
            id: "n2",
            parent: "n1",
            message: {
              author: { role: "assistant" },
              create_time: 1735689660,
              content: { parts: ["第一句回答"] },
            },
          },
        },
      },
    ];
    const imp = await importArchiveBytes(
      storage,
      "conversations.json",
      Buffer.from(JSON.stringify(officialJson), "utf8"),
      "chatgpt",
      "default"
    );
    assert.equal(imp.updated, 1);

    const afterImport = storage.getConversation(convId)!;
    assert.equal(afterImport.messages[0].created_at, "2025-01-01T00:00:00Z");
    assert.equal(afterImport.messages[0].timestamp_source, "source");
    assert.equal(afterImport.messages[1].created_at, "2025-01-01T00:01:00Z");
    assert.equal(afterImport.messages[1].timestamp_source, "source");

    storage.close();
  });

  it("Item F: exportEventsJsonl paginates and exports > 500 events without truncation", async () => {
    const dir = makeTempDir("ai-archive-item-f-");
    const storage = new ArchiveStorage({ archive_dir: dir, save_raw_json: false });

    // Generate 620 messages in one conversation -> 621 events (1 created + 620 message_added)
    const msgs = Array.from({ length: 620 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `Event batch message #${i + 1}`,
      created_at: `2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
    }));
    await storage.upsertConversation({
      platform: "claude",
      external_id: "conv-many-events",
      title: "620 Messages",
      source_type: "import",
      messages: msgs,
    });

    const exported = storage.exportEventsJsonl();
    assert.equal(exported.recordCount, 621);
    const lines = exported.content.trim().split("\n");
    assert.equal(lines.length, 621);
    const firstEv = JSON.parse(lines[0]);
    const lastEv = JSON.parse(lines[lines.length - 1]);
    assert.equal(firstEv.event_type, "conversation_created");
    assert.equal(lastEv.event_type, "message_added");
    assert.equal(lastEv.seq, 619);

    storage.close();
  });

  it("Items E & H (Extension Adapters): stable Google AI Mode ID, Google AI Studio adapter, and streaming detection", () => {
    // Item E: volatile ved/mstk/gs_lcrp params MUST produce the exact same ID
    const urlA = "https://www.google.com/search?udm=50&q=TypeScript+SQLite&ved=11111&mstk=aaa";
    const urlB = "https://www.google.com/search?udm=50&q=TypeScript+SQLite&ved=99999&gs_lcrp=zzz";
    const idA = registry.resolveStableGoogleAiId(urlA, [{ role: "user", content: "TypeScript SQLite" }], null);
    const idB = registry.resolveStableGoogleAiId(urlB, [{ role: "user", content: "TypeScript SQLite" }], null);
    assert.equal(idA, idB);

    // Prefer DOM data-thread-id when present
    const fakeDocWithThread = {
      querySelector: () => ({
        getAttribute: (name: string) => (name === "data-thread-id" ? "thread-xyz-789" : ""),
      }),
    };
    const domThreadId = registry.resolveStableGoogleAiId(urlA, [], fakeDocWithThread);
    assert.equal(domThreadId, "gai_t_thread-xyz-789");

    // Item H: Google AI Studio adapter matching & conversation ID extraction
    const aiStudioAdapter = registry.getAdapterForUrl("https://aistudio.google.com/prompts/1AbCdEfGh");
    assert.ok(aiStudioAdapter);
    assert.equal(aiStudioAdapter.platform, "aistudio");
    assert.equal(aiStudioAdapter.getConversationId("https://aistudio.google.com/prompts/1AbCdEfGh"), "1AbCdEfGh");

    // Item A: streaming detection
    const streamingDoc = {
      querySelector: (sel: string) =>
        sel.includes("stop-button") ? { getBoundingClientRect: () => ({ width: 32, height: 32 }) } : null,
    };
    const idleDoc = { querySelector: () => null };
    assert.equal(registry.isPageStreaming(streamingDoc), true);
    assert.equal(registry.isPageStreaming(idleDoc), false);
  });

  it("Items G & H (Config Path & API Token Auth): enforces X-Archive-Token on mutating endpoints and restricts token bootstrap to extension origins", async () => {
    assert.equal(fs.existsSync(path.join(PROJECT_ROOT, "package.json")), true);

    const rootDir = makeTempDir("ai-archive-auth-");
    const cfg = createDefaultConfig();
    cfg.archive_dir = path.join(rootDir, "archive");
    cfg.require_api_token = true;
    cfg.desktop_watch_enabled = false;
    const cfgPath = path.join(rootDir, "config.json");
    saveConfig(cfg, cfgPath);

    const storage = new ArchiveStorage({ archive_dir: cfg.archive_dir });
    const watcherMgr = new DesktopWatcherManager(cfg, storage);
    const app = createArchiveApp({
      config: cfg,
      storage,
      watcherMgr,
      host: "127.0.0.1",
      port: 0,
      configPath: cfgPath,
    });

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    try {
      // 1) Mutating request WITHOUT token -> 401
      const unauth = await fetch(`${base}/api/ingest`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          platform: "chatgpt",
          external_id: "unauth-test",
          messages: [{ role: "user", content: "forged" }],
        }),
      });
      assert.equal(unauth.status, 401);

      // 2) Token bootstrap from non-extension origin -> 403
      const badOrigin = await fetch(`${base}/api/auth/token`, {
        headers: { Origin: "http://127.0.0.1:9999" },
      });
      assert.equal(badOrigin.status, 403);

      // 3) Token bootstrap from chrome-extension:// origin -> 200 with token
      const extOrigin = await fetch(`${base}/api/auth/token`, {
        headers: { Origin: "chrome-extension://abcdefghijklmnop" },
      });
      assert.equal(extOrigin.status, 200);
      const tokenPayload = (await extOrigin.json()) as { api_token: string };
      assert.equal(tokenPayload.api_token, cfg.api_token);

      // 4) Mutating request WITH valid X-Archive-Token -> 200
      const authed = await fetch(`${base}/api/ingest`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Archive-Token": tokenPayload.api_token,
        },
        body: JSON.stringify({
          platform: "aistudio",
          external_id: "aistudio-auth-1",
          title: "AI Studio Authed",
          messages: [{ role: "user", content: "Authenticated prompt" }],
        }),
      });
      assert.equal(authed.status, 200);
      const ingestResult = (await authed.json()) as { status: string; conversation_id: number };
      assert.equal(ingestResult.status, "created");

      // 5) Reconcile sidebar endpoint WITH token works end-to-end
      const rec = await fetch(`${base}/api/reconcile/sidebar`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Archive-Token": tokenPayload.api_token,
        },
        body: JSON.stringify({
          platform: "aistudio",
          visible_external_ids: ["other-chat-id"],
          threshold: 1,
        }),
      });
      assert.equal(rec.status, 200);
      const recJson = (await rec.json()) as { auto_deleted: number };
      assert.equal(recJson.auto_deleted, 1);

      // 6) Dashboard HTML injects meta token for same-origin use
      const htmlRes = await fetch(`${base}/`);
      const html = await htmlRes.text();
      assert.ok(html.includes(`name="ai-archive-token" content="${cfg.api_token}"`));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      storage.close();
    }
  });

  it("persists config.json and runs real desktop watchers for Codex & VS Code Copilot", async () => {
    const rootDir = makeTempDir("ai-archive-watchers-");
    const cfgPath = path.join(rootDir, "config.json");
    const archiveDir = path.join(rootDir, "archive");
    const codexDir = path.join(rootDir, "codex", "sessions");
    const copilotDir = path.join(rootDir, "vscode", "workspaceStorage", "ws1", "chatSessions");

    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(copilotDir, { recursive: true });

    fs.writeFileSync(
      path.join(codexDir, "session-001.jsonl"),
      [
        JSON.stringify({
          timestamp: "2026-01-02T10:00:00Z",
          payload: { role: "user", content: "Refactor storage.ts to SQLite" },
        }),
        JSON.stringify({
          timestamp: "2026-01-02T10:00:12Z",
          payload: { role: "assistant", content: "Done! Migrated to node:sqlite with FTS5." },
        }),
      ].join("\n"),
      "utf8"
    );

    fs.writeFileSync(
      path.join(copilotDir, "chat-001.json"),
      JSON.stringify({
        sessionId: "copilot-sess-1",
        customTitle: "Copilot Debug",
        creationDate: 1735812000000,
        requests: [
          {
            timestamp: 1735812000000,
            message: { text: "Why is CORS blocked?" },
            response: [{ value: "Because the origin is not loopback." }],
          },
        ],
      }),
      "utf8"
    );

    const cfg = loadConfig(cfgPath);
    assert.equal(cfg.host, "127.0.0.1");
    assert.equal(cfg.port, 18765);
    assert.ok(cfg.api_token.length >= 32);
    cfg.archive_dir = archiveDir;
    cfg.desktop_paths.codex = path.join(rootDir, "codex");
    cfg.desktop_paths.vscode_copilot = path.join(rootDir, "vscode");
    cfg.desktop_paths.cursor = path.join(rootDir, "missing-cursor");
    cfg.desktop_paths.antigravity = path.join(rootDir, "missing-antigravity");
    saveConfig(cfg, cfgPath);

    const reloadedCfg = loadConfig(cfgPath);
    assert.equal(reloadedCfg.desktop_paths.codex, cfg.desktop_paths.codex);
    assert.equal(reloadedCfg.api_token, cfg.api_token);

    const storage = new ArchiveStorage({ archive_dir: archiveDir });
    const mgr = new DesktopWatcherManager(reloadedCfg, storage);
    const summary = await mgr.scanAll();

    assert.equal(summary.codex.status, "ok");
    assert.equal(summary.codex.created, 1);
    assert.equal(summary.copilot.status, "ok");
    assert.equal(summary.copilot.created, 1);
    assert.equal(summary.cursor.status, "path_not_found");

    const stats = storage.getStats();
    assert.equal(stats.total_conversations, 2);
    storage.close();
  });
});
