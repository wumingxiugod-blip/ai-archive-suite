import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import AdmZip from "adm-zip";
import sharp from "sharp";
import crypto from "node:crypto";
import { checkMinimumNodeVersion, createArchiveApp, isAllowedHostHeader } from "../server.ts";
import {
  decryptSensitiveBundle,
  encryptSensitiveSubset,
  hashFileStream,
  runDirectoryMirrorBackup,
  verifyBackupReplica,
} from "../src/backup.ts";
import { createDefaultConfig, loadConfig, PROJECT_ROOT, saveConfig } from "../src/config.ts";
import {
  detectSensitivePatterns,
  redactPrivacyText,
  sanitizeCitations,
  sanitizeModelParams,
} from "../src/detectors.ts";
import { importArchiveBytes, importArchiveFile } from "../src/importers.ts";
import { rebuildDatabaseFromArchiveDir, verifyArchiveRebuild } from "../src/rebuild.ts";
import { MaintenanceScheduler } from "../src/scheduler.ts";
import { ARCHIVE_SCHEMA_VERSION, ensureFutureMeReadme } from "../src/schema_doc.ts";
import { ArchiveStorage, inferChannelType, sanitizeExternalUrl } from "../src/storage.ts";
import { toTaipeiDate } from "../src/time.ts";
import { DesktopWatcherManager, extractDocxText, scanNotesDirectories } from "../src/watchers.ts";
import { sanitizeZipEntryName } from "../src/zip_stream.ts";

const require = createRequire(import.meta.url);
const registry = require("../chrome_extension/adapters/registry.js");
const netParser = require("../chrome_extension/shared/network_interceptor.js");
const bgQueue = require("../chrome_extension/background.js");
const contentCore = require("../chrome_extension/shared/content_core.js");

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

describe("AI Archive Suite v2.2 — Full Verification (Persistence + A–I + Review Fixes 1–4)", () => {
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
      keep_original_images: false,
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

      // 5a) Partial sidebar reconcile with zero DB anchors MUST safely skip (no false delete!)
      const recSkip = await fetch(`${base}/api/reconcile/sidebar`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Archive-Token": tokenPayload.api_token,
        },
        body: JSON.stringify({
          platform: "aistudio",
          visible_external_ids: ["other-chat-id"],
          sidebar_complete: false,
          threshold: 1,
        }),
      });
      assert.equal(recSkip.status, 200);
      const recSkipJson = (await recSkip.json()) as { skipped: boolean; auto_deleted: number };
      assert.equal(recSkipJson.skipped, true);
      assert.equal(recSkipJson.auto_deleted, 0);

      // 5b) Complete sidebar reconcile with token soft-deletes absent conversation
      const rec = await fetch(`${base}/api/reconcile/sidebar`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Archive-Token": tokenPayload.api_token,
        },
        body: JSON.stringify({
          platform: "aistudio",
          visible_external_ids: ["other-chat-id"],
          sidebar_complete: true,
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

  it("v2.2 Item 1 (High): sidebar reconciliation protects older lazy-loaded chats outside visible window and skips filtered/collapsed sidebars", async () => {
    const dir = makeTempDir("ai-archive-v22-sidebar-");
    const storage = new ArchiveStorage({ archive_dir: dir });

    // Create 4 chats chronologically (chat-1 oldest -> chat-4 newest)
    const c1 = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "chat-1-old",
      title: "Old Chat 1",
      source_type: "web",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      messages: [{ role: "user", content: "Oldest conversation" }],
    });
    const c2 = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "chat-2-mid-old",
      title: "Mid Old Chat 2",
      source_type: "web",
      created_at: "2026-01-02T00:00:00Z",
      updated_at: "2026-01-02T00:00:00Z",
      messages: [{ role: "user", content: "Second oldest" }],
    });
    const c3 = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "chat-3-deleted",
      title: "Actually Deleted Mid Chat 3",
      source_type: "web",
      created_at: "2026-01-03T00:00:00Z",
      updated_at: "2026-01-03T00:00:00Z",
      messages: [{ role: "user", content: "Deleted between c4 and c2" }],
    });
    const c4 = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "chat-4-newest",
      title: "Newest Chat 4",
      source_type: "web",
      created_at: "2026-01-04T00:00:00Z",
      updated_at: "2026-01-04T00:00:00Z",
      messages: [{ role: "user", content: "Newest conversation" }],
    });

    // Filtered or collapsed sidebar MUST skip completely
    const filteredRes = storage.reconcilePlatformConversations({
      platform: "chatgpt",
      visible_external_ids: ["chat-4-newest"],
      is_filtered: true,
      threshold: 1,
    });
    assert.equal(filteredRes.skipped, true);
    assert.equal(filteredRes.reason, "sidebar_filtered");

    const collapsedRes = storage.reconcilePlatformConversations({
      platform: "chatgpt",
      visible_external_ids: ["chat-4-newest"],
      is_collapsed: true,
      threshold: 1,
    });
    assert.equal(collapsedRes.skipped, true);
    assert.equal(collapsedRes.reason, "sidebar_collapsed");

    // Partial sidebar (sidebar_complete: false) shows [chat-4-newest, chat-2-mid-old, another-untracked]:
    // - chat-1-old is OLDER than chat-2-mid-old (below the lazy-load fold) -> MUST BE PROTECTED (never deleted!)
    // - chat-3-deleted is NEWER than chat-2-mid-old (strictly inside visible window!) -> MUST BE DETECTED after 2 misses!
    for (let round = 1; round <= 3; round++) {
      const r = storage.reconcilePlatformConversations({
        platform: "chatgpt",
        visible_external_ids: ["chat-4-newest", "chat-2-mid-old", "chat-untracked"],
        sidebar_complete: false,
        threshold: 2,
      });
      assert.equal(r.window_bounded, true);
      assert.ok((r.protected_older || 0) >= 1, "chat-1-old must be protected as older than visible window");
    }

    assert.equal(storage.getConversation(c1.conversation_id!)!.is_deleted, false, "Older lazy-loaded chat MUST NOT be falsely deleted");
    assert.equal(storage.getConversation(c2.conversation_id!)!.is_deleted, false);
    assert.equal(storage.getConversation(c4.conversation_id!)!.is_deleted, false);
    assert.equal(storage.getConversation(c3.conversation_id!)!.is_deleted, true, "Deleted chat inside visible window MUST be auto soft-deleted");

    // Inspect sidebar state helper detects filtered search box & un-scrolled lazy list
    const fakeFilteredDoc = {
      querySelectorAll: (sel: string) => {
        if (sel === "nav") {
          return [
            {
              getBoundingClientRect: () => ({ width: 260, height: 800 }),
              scrollHeight: 2000,
              clientHeight: 800,
              scrollTop: 0,
              querySelectorAll: (inner: string) =>
                inner.includes("input") ? [{ value: "search term" }] : [],
            },
          ];
        }
        return [];
      },
    };
    const st = registry.inspectSidebarState(["nav"], fakeFilteredDoc);
    assert.equal(st.is_filtered, true);
    assert.equal(st.sidebar_complete, false);

    storage.close();
  });

  it("v2.2 Item 2 (Medium): network_interceptor parses SSE streaming, outgoing POST sends, Gemini/AI Studio batchexecute XHR, Kimi, and Copilot", () => {
    // 1) ChatGPT SSE streaming response
    const ssePayload = [
      'event: delta',
      'data: {"message":{"id":"msg-sse-1","author":{"role":"assistant"},"create_time":1735689700,"content":{"parts":["Hello from SSE stream"]}}}',
      'data: [DONE]',
    ].join("\n");
    const sseEntries = netParser.extractEntriesFromSseText(ssePayload);
    assert.equal(sseEntries.length, 1);
    assert.equal(sseEntries[0].id, "msg-sse-1");
    assert.equal(sseEntries[0].created_at, "2025-01-01T00:01:40Z");

    // 2) Outgoing ChatGPT POST send body -> exact user send timestamp
    const outgoing = netParser.extractEntriesFromOutgoingRequest(
      "https://chatgpt.com/backend-api/conversation",
      JSON.stringify({
        messages: [
          { id: "user-send-99", author: { role: "user" }, content: { parts: ["Fresh user prompt"] } },
        ],
      }),
      "2026-05-01T12:34:56Z"
    );
    assert.equal(outgoing.length, 1);
    assert.equal(outgoing[0].id, "user-send-99");
    assert.equal(outgoing[0].text_hint, "Fresh user prompt");
    assert.equal(outgoing[0].created_at, "2026-05-01T12:34:56Z");

    // 3) Gemini / AI Studio XSSI-prefixed batchexecute frame with [unixSec, nanos] tuple
    const innerFrame = JSON.stringify([
      "c_gem001",
      "r_resp001",
      [1735689800, 500000000],
      "Gemini XHR response text",
    ]);
    const batchPayload = `)]}'\n\n123\n[["wrb.fr","hNvQHb",${JSON.stringify(innerFrame)},null,null,null,"generic"]]`;
    const batchEntries = netParser.extractEntriesFromBatchExecute(batchPayload);
    assert.ok(batchEntries.length >= 1);
    assert.equal(batchEntries[0].id, "c_gem001");
    assert.equal(batchEntries[0].created_at, "2025-01-01T00:03:20Z");
    assert.equal(batchEntries[0].text_hint, "Gemini XHR response text");

    // 4) Kimi & Copilot JSON payloads
    const kimiEntries = netParser.extractEntriesFromJson({
      items: [{ id: "kimi-m1", role: "user", content: "Kimi test", created_at: "2026-02-02T08:00:00Z" }],
    });
    assert.equal(kimiEntries.length, 1);
    assert.equal(kimiEntries[0].id, "kimi-m1");
    assert.equal(kimiEntries[0].created_at, "2026-02-02T08:00:00Z");

    const copilotEntries = netParser.extractEntriesFromJson({
      activities: [{ id: "cop-m1", author: "bot", text: "Copilot answer", createdAt: "2026-02-02T08:01:00Z" }],
    });
    assert.equal(copilotEntries.length, 1);
    assert.equal(copilotEntries[0].id, "cop-m1");
    assert.equal(copilotEntries[0].created_at, "2026-02-02T08:01:00Z");
  });

  it("v2.2 Item 3 (Medium): partial-scroll snapshots accumulate pending deletion strikes only inside visible span and accelerate confirmation on full snapshot", async () => {
    const dir = makeTempDir("ai-archive-v22-partial-strike-");
    const storage = new ArchiveStorage({ archive_dir: dir });

    const msgs = [
      { role: "user", content: "Msg 0 top", platform_msg_id: "p0" },
      { role: "assistant", content: "Msg 1 top", platform_msg_id: "p1" },
      { role: "user", content: "Msg 2 visible start", platform_msg_id: "p2" },
      { role: "assistant", content: "Msg 3 deleted mid-scroll", platform_msg_id: "p3" },
      { role: "user", content: "Msg 4 visible end", platform_msg_id: "p4" },
      { role: "assistant", content: "Msg 5 bottom", platform_msg_id: "p5" },
    ];

    const created = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "conv-partial-strike",
      title: "Mid-Scroll Delete Test",
      source_type: "web",
      messages: msgs,
    });
    const convId = created.conversation_id!;

    // User scrolled to mid-conversation (p2 & p4 visible; p0, p1 above viewport; p5 below viewport; p3 DELETED inside viewport!)
    const partialRes = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "conv-partial-strike",
      title: "Mid-Scroll Delete Test",
      source_type: "web",
      is_partial_snapshot: true,
      messages: [msgs[2], msgs[4]],
    });
    assert.equal(partialRes.partial_snapshot_detected, true);
    assert.equal(partialRes.deleted_detected, 0, "Partial snapshot must NOT confirm deletion yet");
    assert.equal(partialRes.pending_deletion_strikes, 1, "Only p3 inside [p2..p4] should get a pending partial strike");

    const midConv = storage.getConversation(convId)!;
    assert.equal(midConv.messages.length, 6);
    const p0 = midConv.messages.find((m) => m.platform_msg_id === "p0")!;
    const p3 = midConv.messages.find((m) => m.platform_msg_id === "p3")!;
    const p5 = midConv.messages.find((m) => m.platform_msg_id === "p5")!;
    assert.equal(p0.pending_deletion, undefined, "Above-viewport message must NOT be flagged pending");
    assert.equal(p5.pending_deletion, undefined, "Below-viewport message must NOT be flagged pending");
    assert.equal(p3.pending_deletion, true, "In-viewport missing message MUST be flagged pending_deletion");
    assert.equal(p3.partial_missing_strikes, 1);

    // User returns to full top snapshot (p3 still gone) -> accelerated confirmation on 1st full snapshot!
    const fullRes = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "conv-partial-strike",
      title: "Mid-Scroll Delete Test",
      source_type: "web",
      is_partial_snapshot: false,
      messages: [msgs[0], msgs[1], msgs[2], msgs[4], msgs[5]],
    });
    assert.equal(fullRes.deleted_detected, 1, "Prior partial strike should accelerate confirmation on first full snapshot");

    const afterFull = storage.getConversation(convId)!;
    assert.equal(afterFull.deleted_messages.length, 1);
    assert.equal(afterFull.deleted_messages[0].platform_msg_id, "p3");

    storage.close();
  });

  it("v2.2 Item 4 (Low): AI Studio stable draft ID, Google AI sidebar IDs, queue compaction, paginated conversation events, and tray scripts", async () => {
    // 4.1: Conversation detail event pagination (events_total & events_has_more)
    const dir = makeTempDir("ai-archive-v22-item4-");
    const storage = new ArchiveStorage({ archive_dir: dir, save_raw_json: false });
    const manyMsgs = Array.from({ length: 240 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `Long thread msg ${i + 1}`,
      created_at: `2026-03-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
    }));
    const created = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "conv-long-events",
      title: "240 Turn Thread",
      source_type: "import",
      messages: manyMsgs,
    });
    const page1 = storage.getConversation(created.conversation_id!, { eventsLimit: 100, eventsOffset: 0 })!;
    assert.equal(page1.events_total, 241);
    assert.equal(page1.events.length, 100);
    assert.equal(page1.events_has_more, true);

    const page3 = storage.getConversation(created.conversation_id!, { eventsLimit: 100, eventsOffset: 200 })!;
    assert.equal(page3.events.length, 41);
    assert.equal(page3.events_has_more, false);
    storage.close();

    // 4.2: Offline queue smart compaction preserves baseline, shrink/delete snapshot, and recent snapshots
    const queuedSnapshots = [
      { platform: "chatgpt", external_id: "c1", messages: [{ content: "1" }, { content: "2" }] }, // baseline
      { platform: "chatgpt", external_id: "c1", messages: [{ content: "1" }, { content: "2" }, { content: "3" }] },
      { platform: "chatgpt", external_id: "c1", messages: [{ content: "1" }, { content: "2" }, { content: "3" }, { content: "4" }] },
      { platform: "chatgpt", external_id: "c1", messages: [{ content: "1" }, { content: "2" }] }, // shrink (deletion!)
      { platform: "chatgpt", external_id: "c1", messages: [{ content: "1" }, { content: "2" }, { content: "5" }] },
      { platform: "chatgpt", external_id: "c1", messages: [{ content: "1" }, { content: "2" }, { content: "5" }, { content: "6" }] },
      { platform: "chatgpt", external_id: "c1", messages: [{ content: "1" }, { content: "2" }, { content: "5" }, { content: "6" }, { content: "7" }] },
    ];
    const compacted = bgQueue.compactOfflineQueue(queuedSnapshots, 5);
    assert.equal(compacted.queue.length, 5);
    assert.equal(compacted.dropped, 0, "Redundant growth snapshots should compact cleanly without dropping");
    assert.equal(compacted.queue[1].messages.length, 2, "Deletion/shrink snapshot must be preserved");

    // 4.3: Windows tray & autostart scripts exist
    assert.equal(fs.existsSync(path.join(PROJECT_ROOT, "tray_daemon.ps1")), true);
    assert.equal(fs.existsSync(path.join(PROJECT_ROOT, "start_tray.vbs")), true);
    assert.equal(fs.existsSync(path.join(PROJECT_ROOT, "install_autostart.bat")), true);

    // 4.4: AI Studio draft ID before /prompts/<id> MUST NOT change when title changes
    const draft1 = registry.resolveStableAiStudioId(
      "https://aistudio.google.com/prompts/new_chat",
      [{ role: "user", content: "Build a SQLite archiver" }],
      null
    );
    const draft2 = registry.resolveStableAiStudioId(
      "https://aistudio.google.com/prompts/new_chat?usp=sharing",
      [{ role: "user", content: "Build a SQLite archiver" }, { role: "assistant", content: "Sure!" }],
      null
    );
    assert.equal(draft1, draft2);
    assert.ok(draft1.startsWith("aistudio_draft_"));
    const savedId = registry.resolveStableAiStudioId("https://aistudio.google.com/prompts/1RealPromptId99", [], null);
    assert.equal(savedId, "1RealPromptId99");

    // 4.5: Google AI Mode sidebar extractor returns IDs matching resolveStableGoogleAiId
    const fakeGoogleDoc = {
      querySelectorAll: (sel: string) => {
        if (sel === "nav") {
          return [
            {
              querySelectorAll: () => [
                { getAttribute: (a: string) => (a === "data-thread-id" ? "aim-abc-1" : "") },
                {
                  getAttribute: (a: string) =>
                    a === "href" ? "/search?udm=50&q=Quantum+Computing&ved=12345" : "",
                },
              ],
            },
          ];
        }
        return [];
      },
    };
    const gaiIds = registry.extractGoogleAiSidebarIds(fakeGoogleDoc);
    assert.equal(gaiIds.length, 2);
    assert.equal(gaiIds[0], "gai_t_aim-abc-1");
    assert.equal(
      gaiIds[1],
      registry.resolveStableGoogleAiId("https://www.google.com/search?udm=50&q=Quantum+Computing&ved=99999", null, null)
    );
  });

  it("v2.3 Security (Stored XSS + URL sanitization + CJK trigram & escaped LIKE search)", async () => {
    const dir = makeTempDir("ai-archive-v23-xss-cjk-");
    const storage = new ArchiveStorage({ archive_dir: dir, save_raw_json: false });

    // 1) Ingest malicious HTML/XSS payload + javascript: URL + sentinel forgery attempt
    const xssRes = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "conv-xss-1",
      title: "XSS Payload <script>alert(1)</script>",
      url: "javascript:alert(document.cookie)",
      source_type: "web",
      messages: [
        {
          role: "assistant",
          content: 'Dangerous output: <img src=x onerror="fetch(/api/stats)"> and \uE000<svg onload=alert(1)>\uE001 keyword_xss_probe',
        },
      ],
    });
    const xssConv = storage.getConversation(xssRes.conversation_id!)!;
    assert.equal(xssConv.url, "", "javascript: URL must be stripped");
    assert.equal(sanitizeExternalUrl("data:text/html,<script>alert(1)</script>"), "");
    assert.equal(sanitizeExternalUrl("https://chatgpt.com/c/abc"), "https://chatgpt.com/c/abc");

    // Search via FTS5 -> snippet MUST escape <img ...> and <svg ...>, allowing ONLY <mark> tags
    const xssSearch = storage.listConversations({ query: "onerror" });
    assert.equal(xssSearch.total, 1);
    const snippet = xssSearch.items[0].snippet;
    assert.ok(snippet.includes("<mark>onerror</mark>"), "Matched term should be highlighted with <mark>");
    assert.ok(snippet.includes("&lt;img"), "HTML tags in message content MUST be escaped");
    assert.equal(/<(?!\/?mark\b)[^>]+>/i.test(snippet), false, "No HTML tags other than <mark> may appear in snippet");

    // 2) CJK trigram FTS5 (>= 3 chars) returns highlighted snippet; 1-2 char CJK & % / _ LIKE escaping
    await storage.upsertConversation({
      platform: "claude",
      external_id: "conv-cjk-1",
      title: "本機資料庫封存設計",
      url: "https://claude.ai/chat/cjk-1",
      source_type: "web",
      messages: [
        { role: "user", content: "這套系統使用本機資料庫儲存所有備份，折扣 50% 與欄位 user_id 測試。" },
      ],
    });
    await storage.upsertConversation({
      platform: "claude",
      external_id: "conv-cjk-2",
      title: "普通數字對話",
      url: "https://claude.ai/chat/cjk-2",
      source_type: "web",
      messages: [
        { role: "user", content: "這裡只有數字 500 與 userXid，沒有百分號或底線。" },
      ],
    });

    // 3-char CJK hits trigram FTS5 with highlighted snippet
    const cjk3 = storage.listConversations({ query: "資料庫" });
    assert.equal(cjk3.total, 1);
    assert.ok(cjk3.items[0].snippet.includes("<mark>資料庫</mark>"));

    // 2-char CJK hits escaped LIKE fallback and still builds highlighted snippet
    const cjk2 = storage.listConversations({ query: "備份" });
    assert.equal(cjk2.total, 1);
    assert.ok(cjk2.items[0].snippet.includes("<mark>備份</mark>"));

    // Literal '%' and '_' must NOT act as SQL LIKE wildcards
    const pctSearch = storage.listConversations({ query: "50%" });
    assert.equal(pctSearch.total, 1, "50% must match ONLY literal 50%, not 500");
    assert.equal(pctSearch.items[0].external_id, "conv-cjk-1");
    assert.ok(pctSearch.items[0].snippet.includes("<mark>50%</mark>"));

    const underSearch = storage.listConversations({ query: "user_id" });
    assert.equal(underSearch.total, 1, "user_id must match ONLY literal user_id, not userXid");
    assert.equal(underSearch.items[0].external_id, "conv-cjk-1");

    storage.close();
  });

  it("v2.3 Security (Host DNS rebinding + Full Read Auth + CSP Nonce + Extension ID Pinning + Attachment Guard + Packaging)", async () => {
    // 1) Host header validator unit checks
    assert.equal(isAllowedHostHeader("127.0.0.1:18765", 18765), true);
    assert.equal(isAllowedHostHeader("localhost:18765", 18765), true);
    assert.equal(isAllowedHostHeader("[::1]:18765", 18765), true);
    assert.equal(isAllowedHostHeader("127.0.0.1:9999", 18765), false);
    assert.equal(isAllowedHostHeader("evil.attacker.com:18765", 18765), false);
    assert.equal(isAllowedHostHeader("127.0.0.1.evil.com:18765", 18765), false);

    // 2) Node version check (>= 22.13.0)
    assert.equal(checkMinimumNodeVersion("22.12.9").ok, false);
    assert.equal(checkMinimumNodeVersion("22.13.0").ok, true);
    assert.equal(checkMinimumNodeVersion("23.0.0").ok, true);

    // 3) Live server checks
    const rootDir = makeTempDir("ai-archive-v23-sec-");
    const cfg = createDefaultConfig();
    cfg.archive_dir = path.join(rootDir, "archive");
    cfg.require_api_token = true;
    cfg.desktop_watch_enabled = false;
    cfg.allowed_extension_ids = [];
    cfg.auto_pin_first_extension = true;
    const cfgPath = path.join(rootDir, "config.json");
    saveConfig(cfg, cfgPath);

    const storage = new ArchiveStorage({ archive_dir: cfg.archive_dir });
    const assetMeta = await storage.storeAssetBytes(Buffer.from("<svg><script>alert(1)</script></svg>"), "image/svg+xml", "bad.svg", "bad");
    assert.ok(assetMeta);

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
      // A) DNS rebinding Host header rejected with 403
      const rebindStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port,
            path: "/api/health",
            method: "GET",
            headers: { Host: `evil.rebind.test:${port}` },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode || 0);
          }
        );
        req.on("error", reject);
        req.end();
      });
      assert.equal(rebindStatus, 403, "Non-loopback Host header must be rejected with 403");

      // B) /api/health does NOT leak local archive_dir / db_path
      const healthRes = await fetch(`${base}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as Record<string, unknown>;
      assert.equal("archive_dir" in healthJson, false);
      assert.equal("db_path" in healthJson, false);

      // C) ALL read endpoints require X-Archive-Token (401 without token)
      for (const ep of [
        "/api/conversations",
        "/api/stats",
        "/api/events",
        "/api/export/corpus",
        "/api/export/events",
        `/api/assets/${assetMeta!.relpath}`,
      ]) {
        const r = await fetch(`${base}${ep}`);
        assert.equal(r.status, 401, `Unauthenticated GET ${ep} must return 401`);
      }

      // D) Authenticated /api/assets/* returns sandbox CSP + nosniff
      const assetRes = await fetch(`${base}/api/assets/${assetMeta!.relpath}`, {
        headers: { "X-Archive-Token": cfg.api_token },
      });
      assert.equal(assetRes.status, 200);
      assert.ok((assetRes.headers.get("content-security-policy") || "").includes("sandbox"));
      assert.equal(assetRes.headers.get("x-content-type-options"), "nosniff");

      // E) Dashboard HTML emits strict nonce CSP and zero inline onclick handlers
      const htmlRes = await fetch(`${base}/`);
      const csp = htmlRes.headers.get("content-security-policy") || "";
      const nonceMatch = /script-src 'nonce-([^']+)'/.exec(csp);
      assert.ok(nonceMatch, "Dashboard must emit strict script-src nonce CSP");
      assert.equal(csp.includes("unsafe-inline'"), true); // style-src only
      assert.equal(/script-src[^;]*unsafe-inline/.test(csp), false, "script-src must NOT allow unsafe-inline");
      const htmlText = await htmlRes.text();
      assert.ok(htmlText.includes(`<script nonce="${nonceMatch![1]}">`));
      assert.equal(htmlText.includes('onclick="'), false, "No inline onclick attributes allowed under strict CSP");

      // F) Extension ID TOFU auto-pinning: first extension succeeds & gets pinned; second extension blocked with 403
      const ext1 = await fetch(`${base}/api/auth/token`, {
        headers: { Origin: "chrome-extension://firstext11111111" },
      });
      assert.equal(ext1.status, 200);
      const ext1Json = (await ext1.json()) as { api_token: string; pinned_extension_id: string };
      assert.equal(ext1Json.api_token, cfg.api_token);
      assert.equal(ext1Json.pinned_extension_id, "firstext11111111");

      const ext2 = await fetch(`${base}/api/auth/token`, {
        headers: { Origin: "chrome-extension://otherext22222222" },
      });
      assert.equal(ext2.status, 403, "Second unauthorized extension must be blocked after TOFU pinning");

      // G) HTTP /api/ingest MUST strip local_path from attachments (blocks arbitrary local file read)
      const secretFile = path.join(rootDir, "local-secret.txt");
      fs.writeFileSync(secretFile, "TOP_SECRET_LOCAL_CONTENT", "utf8");
      const ingestLocalPath = await fetch(`${base}/api/ingest`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Archive-Token": cfg.api_token,
        },
        body: JSON.stringify({
          platform: "chatgpt",
          external_id: "conv-localpath-attempt",
          title: "Local Path Probe",
          messages: [
            {
              role: "user",
              content: "Attempt local_path read",
              attachments: [{ local_path: secretFile, filename: "stolen.txt" }],
            },
          ],
        }),
      });
      assert.equal(ingestLocalPath.status, 200);
      const ingested = (await ingestLocalPath.json()) as { conversation_id: number };
      const savedConv = storage.getConversation(ingested.conversation_id)!;
      assert.equal(savedConv.messages[0].attachments.length, 0, "local_path attachment must be stripped on HTTP ingest");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      storage.close();
    }

    // 4) Packaging & scripts hygiene checks
    assert.equal(fs.existsSync(path.join(PROJECT_ROOT, "start_background.vbs")), true);
    assert.equal(fs.existsSync(path.join(PROJECT_ROOT, ".env.example")), false);
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
    assert.equal(pkg.engines?.node, ">=22.13.0");
    assert.equal("@types/node" in (pkg.dependencies || {}), false);
    assert.equal("typescript" in (pkg.dependencies || {}), false);
    assert.equal("@types/node" in (pkg.devDependencies || {}), true);
    assert.equal("typescript" in (pkg.devDependencies || {}), true);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(PROJECT_ROOT, "chrome_extension", "manifest.json"), "utf8")
    );
    assert.equal(manifest.host_permissions.includes("https://www.google.com/*"), false);
    assert.equal(manifest.host_permissions.includes("https://x.com/*"), false);
    assert.equal(manifest.host_permissions.includes("https://www.google.com/search*"), true);
    assert.equal(manifest.host_permissions.includes("https://x.com/i/grok*"), true);
  });

  it("v2.4 Feature 1 (Backup & Integrity): runs PRAGMA integrity_check and produces valid WAL-safe VACUUM INTO ZIP backup via storage & authenticated HTTP API", async () => {
    const rootDir = makeTempDir("ai-archive-v24-backup-");
    const cfg = createDefaultConfig();
    cfg.archive_dir = path.join(rootDir, "archive");
    cfg.require_api_token = true;
    cfg.desktop_watch_enabled = false;
    const cfgPath = path.join(rootDir, "config.json");
    saveConfig(cfg, cfgPath);

    const storage = new ArchiveStorage({ archive_dir: cfg.archive_dir });
    const integrity = storage.checkIntegrity();
    assert.equal(integrity.ok, true);
    assert.deepEqual(integrity.messages, ["ok"]);

    await storage.upsertConversation({
      platform: "aistudio",
      external_id: "backup-conv-1",
      title: "Backup Verification Chat",
      source_type: "web",
      messages: [
        {
          role: "user",
          content: "Verify backup zip snapshot",
          attachments: [{ raw_bytes: Buffer.from("hello-asset-bytes"), mime: "text/plain", filename: "note.txt" }],
        },
      ],
    });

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
      // /api/health exposes db_integrity_ok without leaking paths
      const healthRes = await fetch(`${base}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as { db_integrity_ok: boolean };
      assert.equal(health.db_integrity_ok, true);

      // /api/integrity and /api/backup require token
      assert.equal((await fetch(`${base}/api/integrity`)).status, 401);
      assert.equal((await fetch(`${base}/api/backup`)).status, 401);

      const intRes = await fetch(`${base}/api/integrity`, {
        headers: { "X-Archive-Token": cfg.api_token },
      });
      assert.equal(intRes.status, 200);
      const intJson = (await intRes.json()) as { ok: boolean; messages: string[] };
      assert.equal(intJson.ok, true);
      assert.deepEqual(intJson.messages, ["ok"]);

      const backupRes = await fetch(`${base}/api/backup`, {
        headers: { "X-Archive-Token": cfg.api_token },
      });
      assert.equal(backupRes.status, 200);
      assert.equal(backupRes.headers.get("x-integrity-ok"), "true");
      const zipBuf = Buffer.from(await backupRes.arrayBuffer());
      const zip = new AdmZip(zipBuf);
      const entryNames = zip.getEntries().map((e) => e.entryName);
      assert.ok(entryNames.includes("archive.db"), "Backup ZIP must include archive.db");
      assert.ok(entryNames.includes("config.json"), "Backup ZIP must include config.json");
      assert.ok(entryNames.includes("backup_manifest.json"), "Backup ZIP must include backup_manifest.json");
      assert.ok(entryNames.some((n) => n.startsWith("_assets/")), "Backup ZIP must include _assets files");

      // Extract archive.db and verify SQLite snapshot is intact and contains our conversation
      const verifyDir = makeTempDir("ai-archive-v24-verify-db-");
      const snapDbPath = path.join(verifyDir, "archive.db");
      fs.writeFileSync(snapDbPath, zip.readFile("archive.db")!);
      const snapDb = new DatabaseSync(snapDbPath);
      const chk = snapDb.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
      assert.equal(chk.integrity_check, "ok");
      const row = snapDb.prepare("SELECT title FROM conversations WHERE external_id = ?").get("backup-conv-1") as { title: string };
      assert.equal(row.title, "Backup Verification Chat");
      snapDb.close();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      storage.close();
    }
  });

  it("v2.4 Feature 2 (Model & Settings Metadata): persists AI Studio/platform model, system prompt, custom instructions, project, and params across DB, Markdown, raw.json, and extension parsers", async () => {
    const dir = makeTempDir("ai-archive-v24-meta-");
    const storage = new ArchiveStorage({ archive_dir: dir, save_raw_json: true });

    const res = await storage.upsertConversation({
      platform: "aistudio",
      external_id: "prompt-meta-1",
      title: "AI Studio Repro Test",
      source_type: "web",
      model_name: "gemini-2.5-pro",
      system_prompt: "You are a strict SQLite engineer. Always reply in Traditional Chinese.",
      custom_instructions: "Prefer concise bullet points.",
      project_name: "Archive Lab",
      model_params: { temperature: 0.3, top_p: 0.9, max_output_tokens: 4096, thinking_budget: 2048 },
      messages: [
        { role: "user", content: "Explain WAL mode" },
        { role: "assistant", content: "WAL enables concurrent reads.", model_name: "gemini-2.5-pro" },
      ],
    });
    assert.equal(res.status, "created");

    const conv = storage.getConversation(res.conversation_id!)!;
    assert.equal(conv.model_name, "gemini-2.5-pro");
    assert.equal(conv.project_name, "Archive Lab");
    assert.ok(conv.system_prompt.includes("strict SQLite engineer"));
    assert.equal(conv.custom_instructions, "Prefer concise bullet points.");
    assert.deepEqual(conv.model_params, {
      temperature: 0.3,
      top_p: 0.9,
      max_output_tokens: 4096,
      thinking_budget: 2048,
    });
    assert.equal(conv.messages[1].model_name, "gemini-2.5-pro");

    const md = fs.readFileSync(path.join(dir, conv.folder_relpath, "conversation.md"), "utf8");
    assert.ok(md.includes('model_name: "gemini-2.5-pro"'));
    assert.ok(md.includes('project_name: "Archive Lab"'));
    assert.ok(md.includes("<details><summary>System Instructions</summary>"));
    assert.ok(md.includes("strict SQLite engineer"));

    // Extension AI Studio DOM metadata extractor unit test
    const fakeAiStudioDoc = {
      querySelector: (sel: string) => {
        if (sel.includes("ms-model-selector")) return { textContent: "gemini-2.5-pro-preview" };
        if (sel.includes("ms-system-instructions")) return { value: "Act as a compiler expert" };
        if (sel.includes("Temperature")) return { value: "0.7" };
        if (sel.includes("Top P")) return { value: "0.95" };
        if (sel.includes("Output length")) return { value: "8192" };
        if (sel.includes("Thinking budget")) return { value: "1024" };
        return null;
      },
    };
    const domMeta = registry.extractAiStudioMetadata(fakeAiStudioDoc);
    assert.equal(domMeta.model_name, "gemini-2.5-pro-preview");
    assert.equal(domMeta.system_prompt, "Act as a compiler expert");
    assert.equal(domMeta.model_params.temperature, 0.7);
    assert.equal(domMeta.model_params.top_p, 0.95);
    assert.equal(domMeta.model_params.max_output_tokens, 8192);
    assert.equal(domMeta.model_params.thinking_budget, 1024);

    // Extension network_interceptor batchexecute & JSON metadata extraction
    const batchRpc = `)]}'\n100\n[["wrb.fr","RunPrompt",${JSON.stringify(
      JSON.stringify([
        ["models/gemini-2.5-flash", 0.4],
        { generationConfig: { topP: 0.85, maxOutputTokens: 2048 }, systemInstruction: { parts: [{ text: "Be precise." }] } },
        ["https://sqlite.org/wal.html", "SQLite WAL Documentation"],
      ])
    )}]]`;
    const batchMeta = netParser.extractMetadataFromBatchExecute(batchRpc);
    assert.equal(batchMeta.model_name, "gemini-2.5-flash");
    assert.equal(batchMeta.system_prompt, "Be precise.");
    assert.equal(batchMeta.model_params.temperature, 0.4);
    assert.equal(batchMeta.model_params.top_p, 0.85);
    assert.equal(batchMeta.model_params.max_output_tokens, 2048);
    assert.equal(batchMeta.message_citations.__latest_assistant__[0].url, "https://sqlite.org/wal.html");

    storage.close();
  });

  it("v2.4 Feature 3 (Sensitive Detection & Exclusion): detects secrets without redacting archive, filters sensitive_only, excludes from Corpus ETL, and enforces extension exclusions", async () => {
    const fakeOpenAiKey = "sk-proj-1234567890abcdefghijklmnopQRSTUV";
    const fakeGoogleKey = "AIzaSyD1234567890abcdefghijklmnopqrstuv";
    const fakeGithubTok = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
    const fakeAwsKey = "AKIAIOSFODNN7EXAMPLE";

    const tags = detectSensitivePatterns(
      `keys: ${fakeOpenAiKey}, ${fakeGoogleKey}, ${fakeGithubTok}, ${fakeAwsKey}`
    );
    assert.ok(tags.includes("openai_key"));
    assert.ok(tags.includes("google_api_key"));
    assert.ok(tags.includes("github_token"));
    assert.ok(tags.includes("aws_access_key"));
    assert.deepEqual(detectSensitivePatterns("Hello world, this is completely clean text."), []);

    const dir = makeTempDir("ai-archive-v24-sensitive-");
    const storage = new ArchiveStorage({ archive_dir: dir, save_raw_json: true });

    const sensConv = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "conv-with-key",
      title: "API Key Debug",
      source_type: "web",
      messages: [
        { role: "user", content: `My key is ${fakeOpenAiKey} please debug why 401 happens.` },
        { role: "assistant", content: "Never share your key publicly." },
        { role: "user", content: "Thanks, that fixed it!" },
      ],
    });
    await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "conv-clean",
      title: "Clean Conversation",
      source_type: "web",
      messages: [{ role: "user", content: "What is the capital of Japan?" }],
    });

    // Archive fidelity: exact key MUST NOT be redacted in DB or Markdown
    const saved = storage.getConversation(sensConv.conversation_id!)!;
    assert.equal(saved.has_sensitive, true);
    assert.ok(saved.sensitive_types.includes("openai_key"));
    assert.ok(saved.messages[0].content_md.includes(fakeOpenAiKey), "Stored content must remain unredacted for archive fidelity");
    assert.ok(saved.messages[0].sensitive_tags?.includes("openai_key"));
    assert.equal(saved.messages[2].sensitive_tags, undefined);
    const md = fs.readFileSync(path.join(dir, saved.folder_relpath, "conversation.md"), "utf8");
    assert.ok(md.includes(fakeOpenAiKey), "Markdown export must keep original unredacted content");

    // sensitive_only filter returns only sensitive conversations
    const sensOnly = storage.listConversations({ sensitive_only: true });
    assert.equal(sensOnly.total, 1);
    assert.equal(sensOnly.items[0].external_id, "conv-with-key");
    assert.equal(sensOnly.items[0].has_sensitive, true);

    // Corpus ETL: exclude_sensitive=true skips sensitive message while keeping clean ones
    const corpusFiltered = storage.exportCorpusJsonl({ mode: "self_only", exclude_sensitive: true });
    assert.equal(corpusFiltered.excludedSensitiveCount, 1);
    assert.equal(corpusFiltered.content.includes(fakeOpenAiKey), false, "Sensitive key MUST be excluded from corpus when exclude_sensitive=true");
    assert.ok(corpusFiltered.content.includes("Thanks, that fixed it!"));
    assert.ok(corpusFiltered.content.includes("What is the capital of Japan?"));

    const corpusUnfiltered = storage.exportCorpusJsonl({ mode: "self_only", exclude_sensitive: false });
    assert.equal(corpusUnfiltered.excludedSensitiveCount, 0);
    assert.ok(corpusUnfiltered.content.includes(fakeOpenAiKey));

    // Extension per-platform & per-conversation exclusion logic
    assert.deepEqual(
      contentCore.isExcludedTarget("chatgpt", "c-1", ["chatgpt"], {}),
      { excluded: true, reason: "excluded_platform", key: "chatgpt:c-1" }
    );
    assert.deepEqual(
      contentCore.isExcludedTarget("claude", "c-secret", [], { "claude:c-secret": { platform: "claude" } }),
      { excluded: true, reason: "excluded_conversation", key: "claude:c-secret" }
    );
    assert.deepEqual(
      contentCore.isExcludedTarget("claude", "c-normal", ["chatgpt"], { "claude:c-secret": { platform: "claude" } }),
      { excluded: false, reason: "", key: "claude:c-normal" }
    );

    storage.close();
  });

  it("v2.4 Features 4 & 5 (Citations & ChatGPT Multi-Branch Import): preserves citations safely and retains all non-active ChatGPT branches in DB, FTS5, Markdown, and raw.json round-trip", async () => {
    // Citation URL sanitization blocks javascript: and data:
    const safeCits = sanitizeCitations([
      { url: "https://developer.mozilla.org/en-US/", title: "MDN Web Docs" },
      { url: "javascript:alert(1)", title: "Evil XSS" },
      { url: "data:text/html,bad", title: "Evil Data" },
    ]);
    assert.equal(safeCits.length, 1);
    assert.equal(safeCits[0].domain, "developer.mozilla.org");

    // Extension DOM citation extraction ignores internal chat hosts & unsafe schemes
    const fakeNode = {
      querySelectorAll: (sel: string) =>
        sel.includes("citation")
          ? [
              { getAttribute: (a: string) => (a === "href" ? "https://nodejs.org/api/sqlite.html" : ""), textContent: "Node SQLite Docs" },
              { getAttribute: (a: string) => (a === "href" ? "https://chatgpt.com/c/internal" : ""), textContent: "Internal Link" },
              { getAttribute: (a: string) => (a === "href" ? "javascript:void(0)" : ""), textContent: "Unsafe" },
            ]
          : [],
    };
    const domCits = registry.extractCitationsFromNode(fakeNode);
    assert.equal(domCits.length, 1);
    assert.equal(domCits[0].url, "https://nodejs.org/api/sqlite.html");

    // ChatGPT official export with system prompt, custom instructions, gizmo, citations, AND 2 alternate branches (regenerated answer + edited prompt subtree)
    const chatgptExport = [
      {
        id: "chatgpt-branched-1",
        title: "SQLite Branching & Citations",
        create_time: 1735689600,
        update_time: 1735689900,
        default_model_slug: "gpt-4o",
        gizmo_id: "g-sqlite-helper",
        current_node: "a1_v2",
        mapping: {
          root: { id: "root", parent: null, children: ["sys_1"], message: null },
          sys_1: {
            id: "sys_1",
            parent: "root",
            children: ["ctx_1"],
            message: {
              id: "sys_1",
              author: { role: "system" },
              content: { parts: ["You are an expert database architect."] },
            },
          },
          ctx_1: {
            id: "ctx_1",
            parent: "sys_1",
            children: ["u1", "u1_edited"],
            message: {
              id: "ctx_1",
              author: { role: "user" },
              content: {
                content_type: "user_editable_context",
                user_profile: "Backend engineer",
                user_instructions: "Always include benchmarks.",
              },
            },
          },
          u1: {
            id: "u1",
            parent: "ctx_1",
            children: ["a1_v1", "a1_v2"],
            message: {
              id: "u1",
              author: { role: "user" },
              create_time: 1735689600,
              content: { parts: ["Compare WAL vs DELETE journal mode"] },
            },
          },
          a1_v1: {
            id: "a1_v1",
            parent: "u1",
            children: [],
            message: {
              id: "a1_v1",
              author: { role: "assistant" },
              create_time: 1735689630,
              metadata: { model_slug: "gpt-4o-mini" },
              content: { parts: ["First draft answer UNIQUE_BRANCH_TOKEN_ALPHA before regeneration."] },
            },
          },
          a1_v2: {
            id: "a1_v2",
            parent: "u1",
            children: [],
            message: {
              id: "a1_v2",
              author: { role: "assistant" },
              create_time: 1735689660,
              metadata: {
                model_slug: "gpt-4o",
                citations: [
                  { metadata: { url: "https://sqlite.org/wal.html", title: "Write-Ahead Logging", text: "WAL is faster" } },
                ],
              },
              content: { parts: ["Final regenerated answer recommending WAL mode."] },
            },
          },
          u1_edited: {
            id: "u1_edited",
            parent: "ctx_1",
            children: ["a1_edited"],
            message: {
              id: "u1_edited",
              author: { role: "user" },
              create_time: 1735689700,
              content: { parts: ["Edited prompt about FTS5 trigram"] },
            },
          },
          a1_edited: {
            id: "a1_edited",
            parent: "u1_edited",
            children: [],
            message: {
              id: "a1_edited",
              author: { role: "assistant" },
              create_time: 1735689730,
              metadata: { model_slug: "o3-mini" },
              content: { parts: ["FTS5 trigram handles CJK substrings cleanly UNIQUE_BRANCH_TOKEN_BETA."] },
            },
          },
        },
      },
    ];

    const dir = makeTempDir("ai-archive-v24-branches-");
    const storage = new ArchiveStorage({ archive_dir: dir, save_raw_json: true });
    const imp = await importArchiveBytes(
      storage,
      "conversations.json",
      Buffer.from(JSON.stringify(chatgptExport), "utf8"),
      "chatgpt",
      "default"
    );
    assert.equal(imp.created, 1);

    const listed = storage.listConversations({});
    assert.equal(listed.items[0].branch_count, 2);
    assert.equal(listed.items[0].model_name, "gpt-4o");

    const conv = storage.getConversation(listed.items[0].id)!;
    assert.equal(conv.model_name, "gpt-4o");
    assert.equal(conv.project_name, "GPT/Project (g-sqlite-helper)");
    assert.equal(conv.system_prompt, "You are an expert database architect.");
    assert.ok(conv.custom_instructions.includes("Always include benchmarks."));
    assert.equal(conv.messages.length, 2, "Active branch has 2 messages");
    assert.equal(conv.messages[1].model_name, "gpt-4o");
    assert.equal(conv.messages[1].citations?.length, 1);
    assert.equal(conv.messages[1].citations?.[0].url, "https://sqlite.org/wal.html");

    assert.equal(conv.branches.length, 2, "Both non-active branches (regenerated + edited prompt) must be preserved");
    const branchContents = conv.branches.flatMap((b) => b.messages.map((m) => m.content_md)).join("\n");
    assert.ok(branchContents.includes("UNIQUE_BRANCH_TOKEN_ALPHA"));
    assert.ok(branchContents.includes("UNIQUE_BRANCH_TOKEN_BETA"));

    // FTS5 search MUST find text stored inside alternate branches!
    const ftsBranchSearch = storage.listConversations({ query: "UNIQUE_BRANCH_TOKEN_ALPHA" });
    assert.equal(ftsBranchSearch.total, 1);
    assert.equal(ftsBranchSearch.items[0].id, conv.id);

    // Markdown & raw.json include citations & alternate branches
    const md = fs.readFileSync(path.join(dir, conv.folder_relpath, "conversation.md"), "utf8");
    assert.ok(md.includes("Write-Ahead Logging"));
    assert.ok(md.includes("## Alternate Branches"));
    assert.ok(md.includes("UNIQUE_BRANCH_TOKEN_ALPHA"));

    // Round-trip re-import from raw.json preserves branches & citations
    const rawBuf = fs.readFileSync(path.join(dir, conv.folder_relpath, "raw.json"));
    const dir2 = makeTempDir("ai-archive-v24-roundtrip-");
    const storage2 = new ArchiveStorage({ archive_dir: dir2 });
    const imp2 = await importArchiveBytes(storage2, "raw.json", rawBuf, "ai_archive", "default");
    assert.equal(imp2.created, 1);
    const rtConv = storage2.getConversation(storage2.listConversations({}).items[0].id)!;
    assert.equal(rtConv.branches.length, 2);
    assert.equal(rtConv.messages[1].citations?.length, 1);
    assert.equal(rtConv.system_prompt, "You are an expert database architect.");

    storage.close();
    storage2.close();
  });
});

describe("AI Archive Suite v3.0.0 — Lifetime Archival Edition (F1–F4, A1–A4, B1–B4, C1–C5)", () => {
  it("F3 & F4: eliminates generic_secret false positives on code/env/types while catching real secrets, and strictly enforces model_params allowlist", () => {
    // F3: 6 realistic code / config / type-hint snippets MUST NOT trigger false positives
    const safeSamples = [
      'db_pass = os.environ["DB_PASSWORD"]',
      "const key = process.env.OPENAI_API_KEY;",
      "password = getpass.getpass('Enter password:')",
      "pwd = request.form['password']",
      "def connect(password: Optional[str] = None, secret_key: str = ''):",
      "DB_PASSWORD=${DB_PASSWORD}",
    ];
    for (const sample of safeSamples) {
      const hits = detectSensitivePatterns(sample);
      assert.deepEqual(hits, [], `Safe code snippet must NOT be flagged: ${sample}`);
    }

    // F3: 5 real secrets / passwords MUST still be detected
    const realSecrets = [
      'password = "MyS3cr3tP@ss2026"',
      "secret_key = 'tok_99887766aabbcc'",
      "db_password=P@ssw0rd2026!#99",
      "api_key: aB3dE6gH9jK2mN5pQ8rS",
      "sk-proj-1234567890abcdefghijklmnopQRSTUV",
    ];
    for (const secret of realSecrets) {
      const hits = detectSensitivePatterns(secret);
      assert.ok(hits.length > 0, `Real secret MUST be flagged: ${secret}`);
    }

    // F4: sanitizeModelParams strictly keeps ONLY allowlisted parameter keys
    const sanitized = sanitizeModelParams({
      temperature: 0.7,
      top_p: 0.9,
      foo: "bar",
      my_secret_note: "leak",
      nested: { bad: true },
    });
    assert.deepEqual(sanitized, { temperature: 0.7, top_p: 0.9 });
  });

  it("F1, F2, A4 & B1: streams complete backup ZIP + multi-location mirror with SHA-256 manifest, strips api_token from config, detects replica corruption, supports AES-256-GCM sensitive bundle, writes README_FOR_FUTURE_ME.md, and triggers 5-year migration alert", async () => {
    const rootDir = makeTempDir("ai-archive-v3-backup-");
    const archiveDir = path.join(rootDir, "AI_Archive");
    const mirrorDir = path.join(rootDir, "backup_replica_1");
    const cfgPath = path.join(rootDir, "config.json");

    const cfg = createDefaultConfig();
    cfg.archive_dir = archiveDir;
    cfg.backup_destinations = [mirrorDir];
    cfg.desktop_watch_enabled = false;
    cfg.archive_created_at = "2020-01-01"; // > 5 years old -> triggers 5-year media migration reminder
    saveConfig(cfg, cfgPath);

    const storage = new ArchiveStorage({ archive_dir: archiveDir, save_raw_json: true });

    // B1: README_FOR_FUTURE_ME.md exists & schema_version = 3 in SQLite, Markdown, raw.json
    const readmePath = ensureFutureMeReadme(archiveDir);
    assert.equal(fs.existsSync(readmePath), true);
    const readmeText = fs.readFileSync(readmePath, "utf8");
    assert.ok(readmeText.includes("schema_version") && readmeText.includes("`3`"));
    assert.ok(readmeText.includes("SQLite 3"));

    const pngBuf = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 20, g: 120, b: 220 } },
    })
      .png()
      .toBuffer();

    const up = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "v3-backup-conv-1",
      title: "Full Backup Fidelity Test",
      source_type: "web",
      messages: [
        {
          role: "user",
          content: "Here is a key sk-proj-1234567890abcdefghijklmnopQRSTUV and an image",
          attachments: [{ raw_bytes: pngBuf, mime: "image/png", filename: "photo.png" }],
        },
        { role: "assistant", content: "Received and archived cleanly." },
      ],
    });
    const conv = storage.getConversation(up.conversation_id!)!;
    const mdAbs = path.join(archiveDir, conv.folder_relpath, "conversation.md");
    const rawAbs = path.join(archiveDir, conv.folder_relpath, "raw.json");
    assert.ok(fs.readFileSync(mdAbs, "utf8").includes(`schema_version: ${ARCHIVE_SCHEMA_VERSION}`));
    assert.equal(JSON.parse(fs.readFileSync(rawAbs, "utf8")).schema_version, ARCHIVE_SCHEMA_VERSION);
    assert.equal(storage.getStats().schema_version, ARCHIVE_SCHEMA_VERSION);

    // Import one small file so _imports_raw/ is populated for backup coverage check
    await importArchiveBytes(
      storage,
      "line_chat.txt",
      Buffer.from("2025/05/10(六)\n09:00\t小明\t哈囉測試備份\n", "utf8"),
      "line",
      "default"
    );

    const app = createArchiveApp({
      config: cfg,
      storage,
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
      // F1 + F2: Stream ZIP via /api/backup concurrently with /api/health
      const [backupRes, healthRes] = await Promise.all([
        fetch(`${base}/api/backup`, { headers: { "X-Archive-Token": cfg.api_token } }),
        fetch(`${base}/api/health`),
      ]);
      assert.equal(backupRes.status, 200);
      assert.equal(healthRes.status, 200);
      const zipBuf = Buffer.from(await backupRes.arrayBuffer());
      const zip = new AdmZip(zipBuf);
      const names = zip.getEntries().map((e) => e.entryName);
      assert.ok(names.includes("archive.db"));
      assert.ok(names.includes("README_FOR_FUTURE_ME.md"));
      assert.ok(names.includes("backup_manifest.json"));
      assert.ok(names.includes("config.json"));
      assert.ok(names.some((n) => n.endsWith("/conversation.md")), "F1: ZIP must include conversation.md");
      assert.ok(names.some((n) => n.endsWith("/raw.json")), "F1: ZIP must include raw.json");
      assert.ok(names.some((n) => n.startsWith("_assets/")), "F1: ZIP must include _assets/");
      assert.ok(names.some((n) => n.startsWith("_imports_raw/")), "F1: ZIP must include _imports_raw/");

      // A4 Security: config.json inside backup MUST NOT contain api_token, and loadConfig regenerates a fresh token
      const backedUpCfg = JSON.parse(zip.readAsText("config.json")) as Record<string, unknown>;
      assert.equal("api_token" in backedUpCfg, false, "Backup config.json MUST NOT contain api_token");
      const restoredCfgPath = path.join(rootDir, "restored_config.json");
      fs.writeFileSync(restoredCfgPath, JSON.stringify(backedUpCfg, null, 2), "utf8");
      const reloadedCfg = loadConfig(restoredCfgPath);
      assert.ok(reloadedCfg.api_token.length >= 32, "Restored config must regenerate a fresh api_token");
      assert.notEqual(reloadedCfg.api_token, cfg.api_token);

      // Verify manifest SHA-256 matches original conversation.md bit-for-bit
      const manifest = JSON.parse(zip.readAsText("backup_manifest.json")) as {
        schema_version: number;
        files: Array<{ path: string; sha256: string }>;
      };
      assert.equal(manifest.schema_version, ARCHIVE_SCHEMA_VERSION);
      const mdRel = `${conv.folder_relpath}/conversation.md`;
      const mdEntry = manifest.files.find((f) => f.path === mdRel);
      assert.ok(mdEntry, "Manifest must record conversation.md SHA-256");
      assert.equal(mdEntry!.sha256, (await hashFileStream(mdAbs)).sha256);

      // A4: Run multi-location directory mirror backup via API -> verify OK -> corrupt one file -> verify detects corruption -> maintenance status raises critical alert
      const runRes = await fetch(`${base}/api/backup/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Archive-Token": cfg.api_token },
        body: JSON.stringify({}),
      });
      assert.equal(runRes.status, 200);
      const runJson = (await runRes.json()) as { ok: boolean; results: Array<{ files_count: number }> };
      assert.equal(runJson.ok, true);
      assert.ok(runJson.results[0].files_count >= 5);

      const verifyOkRes = await fetch(`${base}/api/backup/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Archive-Token": cfg.api_token },
        body: JSON.stringify({}),
      });
      const verifyOkJson = (await verifyOkRes.json()) as { ok: boolean };
      assert.equal(verifyOkJson.ok, true);

      // Simulate bit-rot on mirrored conversation.md
      const mirroredMd = path.join(mirrorDir, ...mdRel.split("/"));
      fs.appendFileSync(mirroredMd, "\nCORRUPTED_BIT_ROT\n", "utf8");

      const verifyBadRes = await fetch(`${base}/api/backup/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Archive-Token": cfg.api_token },
        body: JSON.stringify({}),
      });
      const verifyBadJson = (await verifyBadRes.json()) as {
        ok: boolean;
        results: Array<{ corrupted_files: Array<{ path: string }> }>;
      };
      assert.equal(verifyBadJson.ok, false);
      assert.equal(verifyBadJson.results[0].corrupted_files[0].path, mdRel);

      // Check maintenance status includes BOTH replica_corrupted (critical) AND media_migration_due (warning)
      const maintRes = await fetch(`${base}/api/maintenance/status`, {
        headers: { "X-Archive-Token": cfg.api_token },
      });
      const maint = (await maintRes.json()) as {
        media_migration: { due: boolean };
        alerts: Array<{ severity: string; code: string }>;
      };
      assert.equal(maint.media_migration.due, true, "5-year media migration reminder must trigger");
      assert.ok(
        maint.alerts.some((a) => a.code === "replica_corrupted" && a.severity === "critical"),
        "Corrupted replica must raise critical alert"
      );
      assert.ok(
        maint.alerts.some((a) => a.code === "media_migration_due"),
        "5-year migration due must raise alert"
      );

      // A4: Optional AES-256-GCM sensitive subset encryption round-trip
      const encBuf = encryptSensitiveSubset({ secret: "sk-proj-test-123" }, "StrongArchivePass2026!", 1);
      assert.equal(encBuf.toString("utf8").includes("sk-proj-test-123"), false, "Ciphertext must not expose plaintext");
      const dec = decryptSensitiveBundle<{ secret: string }>(encBuf, "StrongArchivePass2026!");
      assert.equal(dec.secret, "sk-proj-test-123");
      assert.throws(() => decryptSensitiveBundle(encBuf, "WrongPassphrase999!"));

      // Direct directory backup helper sanity check
      const mirrorDir2 = path.join(rootDir, "backup_replica_2");
      const directRes = await runDirectoryMirrorBackup(storage, mirrorDir2, { configPath: cfgPath });
      assert.equal(directRes.ok, true);
      assert.equal((await verifyBackupReplica(mirrorDir2)).ok, true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      storage.close();
    }
  });

  it("A1: rebuilds archive.db from AI_Archive folders (raw.json + conversation.md fallback + _assets) and passes verifyArchiveRebuild", async () => {
    const dir = makeTempDir("ai-archive-v3-rebuild-");
    const storage = new ArchiveStorage({ archive_dir: dir, save_raw_json: true });

    // Conversation 1: has raw.json + conversation.md + attachment
    const c1 = await storage.upsertConversation({
      platform: "claude",
      external_id: "rebuild-c1",
      title: "Rebuild From Raw JSON",
      model_name: "claude-3-7-sonnet",
      system_prompt: "Be helpful",
      source_type: "web",
      messages: [
        { role: "user", content: "UniqueRebuildTokenAlpha 終身封存測試", created_at: "2025-06-01T08:00:00Z" },
        { role: "assistant", content: "Confirmed rebuild test.", created_at: "2025-06-01T08:01:00Z" },
      ],
    });

    // Conversation 2: delete its raw.json to force conversation.md fallback parsing!
    const c2 = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "rebuild-c2",
      title: "Rebuild From Markdown Only",
      source_type: "web",
      messages: [
        { role: "user", content: "UniqueMarkdownFallbackBeta", created_at: "2025-06-02T09:00:00Z" },
        { role: "assistant", content: "Parsed straight from conversation.md!", created_at: "2025-06-02T09:02:00Z" },
      ],
    });
    const conv2 = storage.getConversation(c2.conversation_id!)!;
    fs.unlinkSync(path.join(dir, conv2.folder_relpath, "raw.json"));

    // First verify live DB against rebuilt temp DB
    const verifyRes = await verifyArchiveRebuild(storage);
    assert.equal(verifyRes.ok, true, `Rebuild verification mismatches: ${verifyRes.mismatches.join("; ")}`);
    assert.equal(verifyRes.rebuilt.from_raw_json, 1);
    assert.equal(verifyRes.rebuilt.from_markdown_fallback, 1);

    // Now delete archive.db completely and rebuild from scratch!
    const dbPath = storage.db_path;
    storage.close();
    for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }

    const rb = await rebuildDatabaseFromArchiveDir(dir, dbPath);
    assert.equal(rb.ok, true);
    assert.equal(rb.conversations_rebuilt, 2);
    assert.equal(rb.messages_rebuilt, 4);
    assert.equal(rb.from_raw_json, 1);
    assert.equal(rb.from_markdown_fallback, 1);

    // Open rebuilt DB and verify FTS5 search & metadata work identically
    const rebuiltStorage = new ArchiveStorage({ archive_dir: dir });
    assert.equal(rebuiltStorage.listConversations({ query: "UniqueRebuildTokenAlpha" }).total, 1);
    assert.equal(rebuiltStorage.listConversations({ query: "UniqueMarkdownFallbackBeta" }).total, 1);
    assert.equal(rebuiltStorage.listConversations({ query: "終身封存測試" }).total, 1);
    const rbConv1 = rebuiltStorage.getConversation(
      rebuiltStorage.listConversations({ query: "UniqueRebuildTokenAlpha" }).items[0].id
    )!;
    assert.equal(rbConv1.model_name, "claude-3-7-sonnet");
    assert.equal(rbConv1.system_prompt, "Be helpful");
    assert.ok(c1.conversation_id);
    rebuiltStorage.close();
  });

  it("A2 & A3: defaults to bit-exact original image preservation with optional WebP thumbnail, and vaults raw official imports read-only in _imports_raw/", async () => {
    const dir = makeTempDir("ai-archive-v3-a2-a3-");
    const storage = new ArchiveStorage({ archive_dir: dir }); // keep_original_images defaults true!

    const pngBuf = await sharp({
      create: { width: 64, height: 48, channels: 3, background: { r: 240, g: 80, b: 40 } },
    })
      .png()
      .toBuffer();
    const expectedSha = crypto.createHash("sha256").update(pngBuf).digest("hex");

    const asset = await storage.storeAssetBytes(pngBuf, "image/png", "orig.png", "orig");
    assert.ok(asset);
    assert.equal(asset!.mime, "image/png", "A2: default must preserve original PNG format");
    assert.ok(asset!.relpath.endsWith(".png"));
    assert.equal(asset!.sha256, expectedSha);

    const storedBytes = fs.readFileSync(path.join(dir, asset!.relpath));
    assert.equal(Buffer.compare(storedBytes, pngBuf), 0, "A2: stored original file must be bit-for-bit identical");
    assert.ok(asset!.thumb_relpath && asset!.thumb_relpath.endsWith(".webp"), "A2: derived WebP thumbnail should be created");
    assert.equal(fs.existsSync(path.join(dir, asset!.thumb_relpath!)), true);

    // A3: Disk-backed importFile vaults original file read-only into _imports_raw/
    const sampleFile = path.join(dir, "..", `raw_export_${Date.now()}.txt`);
    const rawContent = Buffer.from("2025/05/12(一)\n14:20\tAlice\t測試原始保險庫\n", "utf8");
    fs.writeFileSync(sampleFile, rawContent);
    const rawSha = crypto.createHash("sha256").update(rawContent).digest("hex");

    const impSummary = await importArchiveFile(storage, sampleFile, "line_backup.txt", "line", "default");
    assert.equal(impSummary.created, 1);
    assert.ok(impSummary.raw_vault?.relpath.startsWith("_imports_raw/line/"));
    assert.equal(impSummary.raw_vault?.sha256, rawSha);

    const vaultAbs = path.join(dir, impSummary.raw_vault!.relpath);
    assert.equal(fs.existsSync(vaultAbs), true);
    assert.equal(Buffer.compare(fs.readFileSync(vaultAbs), rawContent), 0, "A3: vaulted raw file must be bit-exact");

    const rawList = storage.listRawImports(10);
    assert.equal(rawList.length, 1);
    assert.equal(rawList[0].sha256, rawSha);

    fs.rmSync(sampleFile, { force: true });
    storage.close();
  });

  it("B2 & B3: monitors per-platform staleness, records zero_messages adapter events, and raises official export overdue reminders", async () => {
    const rootDir = makeTempDir("ai-archive-v3-health-");
    const archiveDir = path.join(rootDir, "AI_Archive");
    const cfgPath = path.join(rootDir, "config.json");
    const cfg = createDefaultConfig();
    cfg.archive_dir = archiveDir;
    cfg.platform_stale_days = 14;
    cfg.export_reminder_days = 90;
    saveConfig(cfg, cfgPath);

    const storage = new ArchiveStorage({ archive_dir: archiveDir });
    const oldIso = new Date(Date.now() - 30 * 86400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

    await storage.upsertConversation({
      platform: "claude",
      external_id: "stale-claude-1",
      title: "Old Claude Chat",
      source_type: "web",
      created_at: oldIso,
      updated_at: oldIso,
      messages: [{ role: "user", content: "Old message", created_at: oldIso }],
    });
    // Backdate last_seen_at so staleness check sees 30 days since last collection
    storage.db.prepare("UPDATE conversations SET last_seen_at = ? WHERE external_id = ?").run(oldIso, "stale-claude-1");

    await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "fresh-chatgpt-1",
      title: "Fresh ChatGPT",
      source_type: "web",
      created_at: nowIso,
      updated_at: nowIso,
      messages: [{ role: "user", content: "Fresh message", created_at: nowIso }],
    });

    storage.recordAdapterEvent({ platform: "gemini", event_type: "zero_messages", detail: "DOM selector matched 0 turns #1" });
    storage.recordAdapterEvent({ platform: "gemini", event_type: "zero_messages", detail: "DOM selector matched 0 turns #2" });
    storage.recordAdapterEvent({ platform: "gemini", event_type: "zero_messages", detail: "DOM selector matched 0 turns #3" });

    const scheduler = new MaintenanceScheduler(storage, () => cfg, cfgPath);
    const status = scheduler.getMaintenanceStatus();

    assert.ok(
      status.collection_health.stale_platforms.some((p) => p.platform === "claude"),
      "B2: Claude stale for 30 days must be flagged"
    );
    assert.equal(
      status.collection_health.stale_platforms.some((p) => p.platform === "chatgpt"),
      false,
      "B2: Fresh ChatGPT must not be flagged stale"
    );
    assert.ok(
      status.alerts.some((a) => a.code === "platform_stale_claude"),
      "B2: Stale platform must produce alert"
    );
    assert.ok(
      status.alerts.some((a) => a.code === "adapter_zero_gemini"),
      "B2: >=3 zero_messages adapter events must produce alert"
    );
    assert.ok(
      status.collection_health.overdue_exports.some((e) => e.platform === "chatgpt"),
      "B3: ChatGPT with zero official imports must appear in overdue_exports"
    );
    assert.ok(
      status.alerts.some((a) => a.code === "official_export_due_chatgpt"),
      "B3: Overdue official export must produce reminder alert"
    );

    storage.close();
  });

  it("C1, C2, C3, B4 & C5: browses by Asia/Taipei day boundary, manages Life Stages & People Directory, streams filtered Corpus ETL, and redacts privacy on export without touching stored DB/files", async () => {
    const rootDir = makeTempDir("ai-archive-v3-c-features-");
    const archiveDir = path.join(rootDir, "AI_Archive");
    const cfgPath = path.join(rootDir, "config.json");
    const cfg = createDefaultConfig();
    cfg.archive_dir = archiveDir;
    cfg.desktop_watch_enabled = false;
    saveConfig(cfg, cfgPath);

    const storage = new ArchiveStorage({ archive_dir: archiveDir, save_raw_json: true });

    // C1: UTC 2025-05-10T15:30:00Z = Taipei 2025-05-10 23:30:00+08:00
    //     UTC 2025-05-10T16:30:00Z = Taipei 2025-05-11 00:30:00+08:00
    assert.equal(toTaipeiDate("2025-05-10T15:30:00Z"), "2025-05-10");
    assert.equal(toTaipeiDate("2025-05-10T16:30:00Z"), "2025-05-11");

    await storage.upsertConversation({
      platform: "line",
      external_id: "line-ming-1",
      title: "和小明聊天",
      source_type: "import",
      messages: [
        {
          role: "other",
          speaker: "王小明",
          content: "晚安，明天見！我的手機是 0912-345-678，Email 是 ming@example.com",
          created_at: "2025-05-10T15:30:00Z",
          timestamp_source: "source",
        },
        {
          role: "user",
          speaker: "Me",
          content: "好喔王小明，聯絡 @ming_123 或 0912-345-678 吧！",
          created_at: "2025-05-10T16:30:00Z",
          timestamp_source: "captured",
        },
      ],
    });

    await storage.upsertConversation({
      platform: "instagram",
      external_id: "ig-ming-1",
      title: "IG DM ming_ig",
      source_type: "import",
      messages: [
        {
          role: "other",
          speaker: "ming_ig",
          content: "IG 上也傳一張照片給你",
          created_at: "2025-05-12T04:00:00Z",
          timestamp_source: "source",
        },
        {
          role: "other",
          speaker: "UnmappedFriend",
          content: "嗨我是還沒歸戶的朋友",
          created_at: "2025-05-12T04:05:00Z",
          timestamp_source: "source",
        },
      ],
    });

    // C2: Create Life Stage covering 2025-05-01 ~ 2025-05-11
    const stage = storage.createLifeStage({
      name: "台北專題衝刺期",
      start_date: "2025-05-01",
      end_date: "2025-05-11",
      color: "#16a34a",
      note: "重要里程碑",
    });
    assert.equal(stage.name, "台北專題衝刺期");

    // C3: Create Person merging LINE "王小明" + Instagram "ming_ig"
    const person = storage.createPerson({
      display_name: "王小明",
      note: "國中同學",
      aliases: [
        { platform: "line", speaker_name: "王小明" },
        { platform: "instagram", speaker_name: "ming_ig" },
      ],
    });
    assert.equal(person.message_count, 2, "C3: merged aliases across LINE + IG must sum to 2 messages");
    assert.equal(person.note, "國中同學");

    const suggestions = storage.getPeopleSuggestions(20);
    assert.ok(suggestions.some((s) => s.speaker_name === "UnmappedFriend"));
    assert.equal(
      suggestions.some((s) => s.speaker_name === "王小明"),
      false,
      "Already mapped speaker must not appear in unmapped suggestions"
    );

    // C1: Browse date 2025-05-11 (Taipei) returns ONLY the 00:30+08:00 message, with Life Stage attached
    const day11 = storage.getTimelineMessages({ date: "2025-05-11" });
    assert.equal(day11.total, 1, "C1: Taipei 2025-05-11 must contain ONLY the 00:30+08:00 message");
    assert.equal(day11.items[0].taipei_date, "2025-05-11");
    assert.equal(day11.items[0].timestamp_source, "captured");
    assert.equal(day11.life_stages.length, 1);
    assert.equal(day11.life_stages[0].name, "台北專題衝刺期");

    // C1 + C3: Browse date 2025-05-10 (Taipei) includes person annotation for 王小明
    const day10 = storage.getTimelineMessages({ date: "2025-05-10" });
    assert.equal(day10.total, 1);
    assert.equal(day10.items[0].person_name, "王小明");
    assert.equal(day10.items[0].person_note, "國中同學");

    // C5 pure helper check
    const redactedSample = redactPrivacyText(
      "找王小明 0912-345-678 / ming@example.com / @ming_123",
      { thirdPartyNames: ["王小明"] }
    );
    assert.ok(redactedSample.includes("[PHONE]"));
    assert.ok(redactedSample.includes("[EMAIL]"));
    assert.ok(redactedSample.includes("[ACCOUNT]"));
    assert.ok(redactedSample.includes("[PERSON_1]"));
    assert.equal(redactedSample.includes("0912-345-678"), false);
    assert.equal(redactedSample.includes("ming@example.com"), false);
    assert.equal(redactedSample.includes("王小明"), false);

    // B4 + C2 + C5 via live streaming HTTP endpoint /api/export/corpus
    const app = createArchiveApp({
      config: cfg,
      storage,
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
      const corpusRes = await fetch(
        `${base}/api/export/corpus?mode=all&life_stage_id=${stage.id}&redact_privacy=1`,
        { headers: { "X-Archive-Token": cfg.api_token } }
      );
      assert.equal(corpusRes.status, 200);
      const jsonl = await corpusRes.text();
      const lines = jsonl.trim().split("\n").filter(Boolean);
      assert.equal(lines.length, 2, "Life stage filter (May 1–11) must exclude May 12 IG messages");
      assert.equal(jsonl.includes("0912-345-678"), false, "C5: phone must be redacted in export");
      assert.equal(jsonl.includes("ming@example.com"), false, "C5: email must be redacted in export");
      assert.equal(jsonl.includes("@ming_123"), false, "C5: handle must be redacted in export");
      assert.equal(jsonl.includes("王小明"), false, "C5: third-party person name must be redacted in export");
      assert.ok(jsonl.includes("[PHONE]") && jsonl.includes("[EMAIL]") && jsonl.includes("[ACCOUNT]"));

      // Verify stored DB/file was NEVER mutated by privacy redaction!
      const storedLine = storage.listConversations({ platform: "line" }).items[0];
      const fullLine = storage.getConversation(storedLine.id)!;
      assert.ok(
        fullLine.messages[0].content_md.includes("0912-345-678"),
        "C5: stored DB content must remain completely unredacted"
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      storage.close();
    }
  });

  it("C4: watches personal writing/notes directories (.md, .txt, .docx) into `notes` channel and preserves edit version history", async () => {
    const rootDir = makeTempDir("ai-archive-v3-notes-");
    const archiveDir = path.join(rootDir, "AI_Archive");
    const notesDir = path.join(rootDir, "MyJournal");
    fs.mkdirSync(notesDir, { recursive: true });

    const mdPath = path.join(notesDir, "2026-diary.md");
    const txtPath = path.join(notesDir, "ideas.txt");
    const docxPath = path.join(notesDir, "essay.docx");

    fs.writeFileSync(mdPath, "# 週五日記\n\n第一版草稿內容。", "utf8");
    fs.writeFileSync(txtPath, "靈感清單：做一個可存 30 年的本機資料庫。", "utf8");

    // Build a valid minimal .docx archive containing word/document.xml
    const docxZip = new AdmZip();
    docxZip.addFile(
      "word/document.xml",
      Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?>' +
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
          "<w:body><w:p><w:r><w:t>第一段 Word 文章 &amp; 筆記</w:t></w:r></w:p>" +
          "<w:p><w:r><w:t>第二段測試內容。</w:t></w:r></w:p></w:body></w:document>",
        "utf8"
      )
    );
    docxZip.writeZip(docxPath);

    assert.equal(inferChannelType("notes"), "notes");
    assert.ok(extractDocxText(docxPath).includes("第一段 Word 文章 & 筆記"));

    const storage = new ArchiveStorage({ archive_dir: archiveDir, save_raw_json: true });
    const count1 = await scanNotesDirectories(storage, [notesDir]);
    assert.equal(count1, 3, "C4: must archive .md, .txt, and .docx files");

    const notesList = storage.listConversations({ platform: "notes" });
    assert.equal(notesList.total, 3);
    assert.ok(notesList.items.every((i) => i.platform === "notes" && inferChannelType(i.platform) === "notes"));
    const notesCorpus = storage.exportCorpusJsonl({ mode: "all", platform: "notes" });
    assert.ok(notesCorpus.content.includes('"channel_type":"notes"'));

    // Edit the markdown note and rescan -> must preserve original draft in previous_versions!
    fs.writeFileSync(mdPath, "# 週五日記\n\n第二版修訂後的完整思考。", "utf8");
    const count2 = await scanNotesDirectories(storage, [notesDir]);
    assert.equal(count2, 1);

    const diaryItem = storage.listConversations({ platform: "notes", query: "修訂後的完整思考" }).items[0];
    assert.ok(diaryItem);
    const diaryFull = storage.getConversation(diaryItem.id)!;
    assert.equal(diaryFull.messages.length, 1);
    assert.ok(diaryFull.messages[0].content_md.includes("第二版修訂後的完整思考"));
    assert.ok(
      (diaryFull.messages[0].previous_versions || []).some((v) => v.content_md.includes("第一版草稿內容")),
      "C4: editing a personal note MUST retain the original draft in previous_versions"
    );

    storage.close();
  });

  it("Gap 1 (True Streaming ZIP64 > 2 GiB / > 4 GiB): imports a genuine 4.1 GiB ZIP64 archive via fd-based yauzl without loading archive into RAM and blocks Zip-Slip paths", async () => {
    // 1) Zip-Slip sanitizer rejects traversal, absolute paths, Windows drive letters, and null bytes
    assert.equal(sanitizeZipEntryName("../evil.json"), null);
    assert.equal(sanitizeZipEntryName("foo/../../bar.json"), null);
    assert.equal(sanitizeZipEntryName("/etc/passwd"), null);
    assert.equal(sanitizeZipEntryName("C:\\Windows\\win.ini"), null);
    assert.equal(sanitizeZipEntryName("good\0evil.json"), null);
    assert.equal(sanitizeZipEntryName("./chatgpt/conversations.json"), "chatgpt/conversations.json");

    // 2) Build a genuine >4.1 GiB ZIP64 file on disk using a sparse hole for padding.bin
    //    (takes ~8 KB real disk blocks and <10 ms, yet fs.stat.size > 4.4 GB and entry 2 sits past 4 GiB!)
    const rootDir = makeTempDir("ai-archive-zip64-");
    const archiveDir = path.join(rootDir, "AI_Archive");
    const zip64Path = path.join(rootDir, "huge_takeout_zip64.zip");

    // IEEE CRC-32 helper
    const crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[i] = c >>> 0;
    }
    const crc32 = (buf: Buffer): number => {
      let c = 0xffffffff;
      for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };

    const padName = Buffer.from("media/large_video_padding.bin", "utf8");
    const padSize = 4_400_000_000n; // 4.10 GiB (> 2 GiB Node Buffer limit AND > 4 GiB ZIP32 limit!)

    const chatPayload = Buffer.from(
      JSON.stringify([
        {
          id: "zip64-chatgpt-conv-1",
          title: "ZIP64 Streaming Verification",
          create_time: 1746000000,
          update_time: 1746000100,
          current_node: "n2",
          mapping: {
            n1: {
              id: "n1",
              parent: null,
              children: ["n2"],
              message: {
                id: "m1",
                author: { role: "user" },
                create_time: 1746000000,
                content: { content_type: "text", parts: ["Testing streaming import past 4 GiB offset!"] },
              },
            },
            n2: {
              id: "n2",
              parent: "n1",
              children: [],
              message: {
                id: "m2",
                author: { role: "assistant" },
                create_time: 1746000050,
                content: { content_type: "text", parts: ["Successfully streamed from ZIP64 archive."] },
              },
            },
          },
        },
      ]),
      "utf8"
    );
    const jsonName = Buffer.from("conversations.json", "utf8");
    const jsonCrc = crc32(chatPayload);

    const fd = fs.openSync(zip64Path, "w");
    try {
      // Entry 1: Local File Header (ZIP64 sizes in extra field 0x0001)
      const lf1Extra = Buffer.alloc(20);
      lf1Extra.writeUInt16LE(0x0001, 0);
      lf1Extra.writeUInt16LE(16, 2);
      lf1Extra.writeBigUInt64LE(padSize, 4);
      lf1Extra.writeBigUInt64LE(padSize, 12);

      const lf1 = Buffer.alloc(30 + padName.length + lf1Extra.length);
      lf1.writeUInt32LE(0x04034b50, 0);
      lf1.writeUInt16LE(45, 4); // version needed 4.5 (ZIP64)
      lf1.writeUInt16LE(0, 6);
      lf1.writeUInt16LE(0, 8); // stored
      lf1.writeUInt16LE(0, 10);
      lf1.writeUInt16LE(0, 12);
      lf1.writeUInt32LE(0, 14); // crc32 (unused since entry isn't extracted)
      lf1.writeUInt32LE(0xffffffff, 18); // ZIP64 marker
      lf1.writeUInt32LE(0xffffffff, 22); // ZIP64 marker
      lf1.writeUInt16LE(padName.length, 26);
      lf1.writeUInt16LE(lf1Extra.length, 28);
      padName.copy(lf1, 30);
      lf1Extra.copy(lf1, 30 + padName.length);
      fs.writeSync(fd, lf1, 0, lf1.length, 0);

      // Entry 2 starts past 4.4 GB (leaving a sparse zero-filled hole for Entry 1's data!)
      const lf2Offset = BigInt(lf1.length) + padSize;
      const lf2 = Buffer.alloc(30 + jsonName.length);
      lf2.writeUInt32LE(0x04034b50, 0);
      lf2.writeUInt16LE(20, 4);
      lf2.writeUInt16LE(0, 6);
      lf2.writeUInt16LE(0, 8); // stored
      lf2.writeUInt16LE(0, 10);
      lf2.writeUInt16LE(0, 12);
      lf2.writeUInt32LE(jsonCrc, 14);
      lf2.writeUInt32LE(chatPayload.length, 18);
      lf2.writeUInt32LE(chatPayload.length, 22);
      lf2.writeUInt16LE(jsonName.length, 26);
      lf2.writeUInt16LE(0, 28);
      jsonName.copy(lf2, 30);
      fs.writeSync(fd, lf2, 0, lf2.length, Number(lf2Offset));
      fs.writeSync(fd, chatPayload, 0, chatPayload.length, Number(lf2Offset) + lf2.length);

      // Central Directory starts right after Entry 2
      const cdOffset = lf2Offset + BigInt(lf2.length) + BigInt(chatPayload.length);

      // CD Header 1 (ZIP64 sizes)
      const cd1Extra = Buffer.alloc(20);
      cd1Extra.writeUInt16LE(0x0001, 0);
      cd1Extra.writeUInt16LE(16, 2);
      cd1Extra.writeBigUInt64LE(padSize, 4);
      cd1Extra.writeBigUInt64LE(padSize, 12);

      const cd1 = Buffer.alloc(46 + padName.length + cd1Extra.length);
      cd1.writeUInt32LE(0x02014b50, 0);
      cd1.writeUInt16LE(45, 4);
      cd1.writeUInt16LE(45, 6);
      cd1.writeUInt16LE(0, 8);
      cd1.writeUInt16LE(0, 10);
      cd1.writeUInt16LE(0, 12);
      cd1.writeUInt16LE(0, 14);
      cd1.writeUInt32LE(0, 16);
      cd1.writeUInt32LE(0xffffffff, 20);
      cd1.writeUInt32LE(0xffffffff, 24);
      cd1.writeUInt16LE(padName.length, 28);
      cd1.writeUInt16LE(cd1Extra.length, 30);
      cd1.writeUInt16LE(0, 32);
      cd1.writeUInt16LE(0, 34);
      cd1.writeUInt16LE(0, 36);
      cd1.writeUInt32LE(0, 38);
      cd1.writeUInt32LE(0, 42); // offset1 = 0
      padName.copy(cd1, 46);
      cd1Extra.copy(cd1, 46 + padName.length);

      // CD Header 2 (ZIP64 local header offset > 4 GiB)
      const cd2Extra = Buffer.alloc(12);
      cd2Extra.writeUInt16LE(0x0001, 0);
      cd2Extra.writeUInt16LE(8, 2);
      cd2Extra.writeBigUInt64LE(lf2Offset, 4);

      const cd2 = Buffer.alloc(46 + jsonName.length + cd2Extra.length);
      cd2.writeUInt32LE(0x02014b50, 0);
      cd2.writeUInt16LE(45, 4);
      cd2.writeUInt16LE(45, 6);
      cd2.writeUInt16LE(0, 8);
      cd2.writeUInt16LE(0, 10);
      cd2.writeUInt16LE(0, 12);
      cd2.writeUInt16LE(0, 14);
      cd2.writeUInt32LE(jsonCrc, 16);
      cd2.writeUInt32LE(chatPayload.length, 20);
      cd2.writeUInt32LE(chatPayload.length, 24);
      cd2.writeUInt16LE(jsonName.length, 28);
      cd2.writeUInt16LE(cd2Extra.length, 30);
      cd2.writeUInt16LE(0, 32);
      cd2.writeUInt16LE(0, 34);
      cd2.writeUInt16LE(0, 36);
      cd2.writeUInt32LE(0, 38);
      cd2.writeUInt32LE(0xffffffff, 42); // ZIP64 offset marker
      jsonName.copy(cd2, 46);
      cd2Extra.copy(cd2, 46 + jsonName.length);

      const cdSize = BigInt(cd1.length + cd2.length);
      const zip64EocdOffset = cdOffset + cdSize;

      // ZIP64 End of Central Directory Record (56 bytes)
      const zip64Eocd = Buffer.alloc(56);
      zip64Eocd.writeUInt32LE(0x06064b50, 0);
      zip64Eocd.writeBigUInt64LE(44n, 4);
      zip64Eocd.writeUInt16LE(45, 12);
      zip64Eocd.writeUInt16LE(45, 14);
      zip64Eocd.writeUInt32LE(0, 16);
      zip64Eocd.writeUInt32LE(0, 20);
      zip64Eocd.writeBigUInt64LE(2n, 24);
      zip64Eocd.writeBigUInt64LE(2n, 32);
      zip64Eocd.writeBigUInt64LE(cdSize, 40);
      zip64Eocd.writeBigUInt64LE(cdOffset, 48);

      // ZIP64 EOCD Locator (20 bytes)
      const zip64Loc = Buffer.alloc(20);
      zip64Loc.writeUInt32LE(0x07064b50, 0);
      zip64Loc.writeUInt32LE(0, 4);
      zip64Loc.writeBigUInt64LE(zip64EocdOffset, 8);
      zip64Loc.writeUInt32LE(1, 16);

      // Standard EOCD (22 bytes, pointing to ZIP64)
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(0, 4);
      eocd.writeUInt16LE(0, 6);
      eocd.writeUInt16LE(2, 8);
      eocd.writeUInt16LE(2, 10);
      eocd.writeUInt32LE(Number(cdSize), 12);
      eocd.writeUInt32LE(0xffffffff, 16); // ZIP64 offset marker
      eocd.writeUInt16LE(0, 20);

      const tail = Buffer.concat([cd1, cd2, zip64Eocd, zip64Loc, eocd]);
      fs.writeSync(fd, tail, 0, tail.length, Number(cdOffset));
    } finally {
      fs.closeSync(fd);
    }

    const stat = fs.statSync(zip64Path);
    assert.ok(stat.size > 4_400_000_000, `Test ZIP64 must exceed 4 GiB (got ${stat.size} bytes)`);

    const storage = new ArchiveStorage({ archive_dir: archiveDir, save_raw_json: true });
    try {
      const rssBefore = process.memoryUsage().rss;
      const summary = await importArchiveFile(
        storage,
        zip64Path,
        "huge_takeout_zip64.zip",
        "auto",
        "default",
        "",
        { vaultRaw: false }
      );
      const rssAfter = process.memoryUsage().rss;
      const rssDeltaMb = (rssAfter - rssBefore) / (1024 * 1024);

      assert.equal(summary.created, 1, "Must import conversation from >4 GiB ZIP64 archive");
      assert.ok(summary.platforms_detected.includes("chatgpt"));
      assert.ok(rssDeltaMb < 128, `Streaming ZIP64 import must not spike RSS (delta=${rssDeltaMb.toFixed(1)} MB)`);

      const list = storage.listConversations({ platform: "chatgpt" });
      assert.equal(list.total, 1);
      assert.equal(list.items[0].title, "ZIP64 Streaming Verification");
    } finally {
      storage.close();
      fs.rmSync(zip64Path, { force: true });
    }
  });

  it("Gap 2 (Rebuild Restores audit_events): preserves all audit_events via _audit_events.jsonl and raw.json fallback across full DB deletion and rebuild", async () => {
    const rootDir = makeTempDir("ai-archive-rebuild-events-");
    const archiveDir = path.join(rootDir, "AI_Archive");
    const storage = new ArchiveStorage({ archive_dir: archiveDir, save_raw_json: true });

    // 1) Create conversation, add message, edit message, delete message, soft-delete + restore conversation
    const created = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "evt-rebuild-conv-1",
      title: "Event Audit Continuity",
      source_type: "web",
      messages: [
        { role: "user", content: "Original prompt v1", created_at: "2026-05-01T10:00:00Z" },
        { role: "assistant", content: "Initial reply", created_at: "2026-05-01T10:00:05Z" },
      ],
    });
    const convId = created.conversation_id!;

    // Edit user message + add a 3rd message
    await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "evt-rebuild-conv-1",
      title: "Event Audit Continuity",
      source_type: "web",
      messages: [
        { role: "user", content: "Edited prompt v2", created_at: "2026-05-01T10:00:00Z" },
        { role: "assistant", content: "Initial reply", created_at: "2026-05-01T10:00:05Z" },
        { role: "user", content: "Message soon to be deleted", created_at: "2026-05-01T10:01:00Z" },
      ],
    });

    // Delete 3rd message (2 consecutive misses to confirm deletion)
    for (let i = 0; i < 2; i += 1) {
      await storage.upsertConversation({
        platform: "chatgpt",
        external_id: "evt-rebuild-conv-1",
        title: "Event Audit Continuity",
        source_type: "web",
        messages: [
          { role: "user", content: "Edited prompt v2", created_at: "2026-05-01T10:00:00Z" },
          { role: "assistant", content: "Initial reply", created_at: "2026-05-01T10:00:05Z" },
        ],
      });
    }

    // Soft-delete then restore conversation
    storage.softDeleteConversation(convId);
    storage.restoreConversation(convId);

    const liveEvents = storage.listEvents({ limit: 100 }).items;
    assert.ok(liveEvents.length >= 5, `Expected >= 5 audit events, got ${liveEvents.length}`);
    assert.ok(fs.existsSync(path.join(archiveDir, "_audit_events.jsonl")), "_audit_events.jsonl must be written");

    // Verify raw.json also embeds events
    const convObj = storage.getConversation(convId)!;
    const rawJson = JSON.parse(
      fs.readFileSync(path.join(archiveDir, convObj.folder_relpath, "raw.json"), "utf8")
    ) as { events?: unknown[] };
    assert.ok(Array.isArray(rawJson.events) && rawJson.events.length === liveEvents.length);

    // 2) verifyArchiveRebuild must pass including total_events & events_hash
    const verifyRes = verifyArchiveRebuild(storage);
    assert.equal(verifyRes.ok, true, `Rebuild verify failed: ${verifyRes.mismatches.join("; ")}`);
    assert.equal(verifyRes.rebuilt.total_events, verifyRes.live.total_events);
    assert.equal(verifyRes.rebuilt.total_events, liveEvents.length);

    const expectedTypes = liveEvents.map((e) => e.event_type);
    const expectedRecorded = liveEvents.map((e) => e.recorded_at);
    storage.close();

    // 3) Delete archive.db and rebuild from disk -> audit_events must be 100% restored!
    fs.rmSync(path.join(archiveDir, "archive.db"), { force: true });
    const rebuiltRes = rebuildDatabaseFromArchiveDir(archiveDir);
    assert.equal(rebuiltRes.ok, true);
    assert.equal(rebuiltRes.events_rebuilt, liveEvents.length);

    const reopened = new ArchiveStorage({ archive_dir: archiveDir, skip_readme_write: true });
    const rebuiltEvents = reopened.listEvents({ limit: 100 }).items;
    assert.equal(rebuiltEvents.length, liveEvents.length);
    assert.deepEqual(rebuiltEvents.map((e) => e.event_type), expectedTypes);
    assert.deepEqual(rebuiltEvents.map((e) => e.recorded_at), expectedRecorded);
    const editEvt = rebuiltEvents.find((e) => e.event_type === "message_edited");
    assert.ok(editEvt && editEvt.previous_content?.includes("Original prompt v1") && editEvt.new_content?.includes("Edited prompt v2"));
    reopened.close();

    // 4) Fallback test: even if _audit_events.jsonl is deleted, rebuilding recovers events from raw.json!
    fs.rmSync(path.join(archiveDir, "_audit_events.jsonl"), { force: true });
    fs.rmSync(path.join(archiveDir, "archive.db"), { force: true });
    const fallbackRes = rebuildDatabaseFromArchiveDir(archiveDir);
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.events_rebuilt, liveEvents.length);
  });

  it("Gap 3 & Gap 4 (Incremental Mirror Backup for ALL Files + README_FOR_FUTURE_ME node:sqlite documentation)", async () => {
    const rootDir = makeTempDir("ai-archive-inc-mirror-");
    const archiveDir = path.join(rootDir, "AI_Archive");
    const mirrorDir = path.join(rootDir, "MirrorBackup");
    const cfgPath = path.join(rootDir, "config.json");
    const cfg = createDefaultConfig();
    cfg.archive_dir = archiveDir;
    saveConfig(cfg, cfgPath);

    const storage = new ArchiveStorage({ archive_dir: archiveDir, save_raw_json: true });

    // Gap 4: README_FOR_FUTURE_ME.md explicitly documents node:sqlite and _audit_events.jsonl
    const readmePath = ensureFutureMeReadme(archiveDir);
    const readmeText = fs.readFileSync(readmePath, "utf8");
    assert.ok(readmeText.includes("node:sqlite"), "README_FOR_FUTURE_ME.md must document node:sqlite dependency");
    assert.ok(readmeText.includes("_audit_events.jsonl"), "README_FOR_FUTURE_ME.md must document _audit_events.jsonl");

    // Seed two conversations
    const c1 = await storage.upsertConversation({
      platform: "claude",
      external_id: "inc-c1",
      title: "Mutable Conversation One",
      source_type: "web",
      messages: [{ role: "user", content: "Hello from conv one" }],
    });
    const c2 = await storage.upsertConversation({
      platform: "claude",
      external_id: "inc-c2",
      title: "Stable Conversation Two",
      source_type: "web",
      messages: [{ role: "user", content: "Hello from conv two" }],
    });

    const conv1 = storage.getConversation(c1.conversation_id!)!;
    const conv2 = storage.getConversation(c2.conversation_id!)!;

    // Run 1: full mirror
    const r1 = await runDirectoryMirrorBackup(storage, mirrorDir, { configPath: cfgPath });
    assert.equal(r1.ok, true);
    assert.equal(r1.skipped_unchanged, 0);
    assert.ok(r1.copied_files >= 6);

    const mirrorC1Md = path.join(mirrorDir, ...conv1.folder_relpath.split("/"), "conversation.md");
    const mirrorC2Md = path.join(mirrorDir, ...conv2.folder_relpath.split("/"), "conversation.md");
    const mirrorC2Raw = path.join(mirrorDir, ...conv2.folder_relpath.split("/"), "raw.json");
    const mtimeC1Before = fs.statSync(mirrorC1Md).mtimeMs;
    const mtimeC2MdBefore = fs.statSync(mirrorC2Md).mtimeMs;
    const mtimeC2RawBefore = fs.statSync(mirrorC2Raw).mtimeMs;

    // Small pause so filesystem mtime would visibly change if files were erroneously rewritten
    await new Promise((r) => setTimeout(r, 30));

    // Run 2: NOTHING changed -> must skip ALL unchanged Markdown, raw.json, README, _audit_events.jsonl, config.json!
    const r2 = await runDirectoryMirrorBackup(storage, mirrorDir, { configPath: cfgPath });
    assert.equal(r2.ok, true);
    assert.ok(
      r2.skipped_unchanged >= r2.files_count - 1,
      `Expected nearly all files skipped on unchanged run (skipped=${r2.skipped_unchanged}, total=${r2.files_count}, copied=${r2.copied_files})`
    );
    assert.equal(fs.statSync(mirrorC1Md).mtimeMs, mtimeC1Before, "Unchanged conv1 conversation.md must NOT be rewritten");
    assert.equal(fs.statSync(mirrorC2Md).mtimeMs, mtimeC2MdBefore, "Unchanged conv2 conversation.md must NOT be rewritten");
    assert.equal(fs.statSync(mirrorC2Raw).mtimeMs, mtimeC2RawBefore, "Unchanged conv2 raw.json must NOT be rewritten");

    // Now edit ONLY Conversation 1 -> Run 3 must copy conv1's updated files while STILL skipping conv2's!
    await new Promise((r) => setTimeout(r, 30));
    await storage.upsertConversation({
      platform: "claude",
      external_id: "inc-c1",
      title: "Mutable Conversation One",
      source_type: "web",
      messages: [
        { role: "user", content: "Hello from conv one" },
        { role: "assistant", content: "Added reply in conv one" },
      ],
    });

    const r3 = await runDirectoryMirrorBackup(storage, mirrorDir, { configPath: cfgPath });
    assert.equal(r3.ok, true);
    assert.ok(r3.copied_files >= 3, "Modified conv1 markdown/raw.json + audit log must be copied");
    assert.ok(r3.skipped_unchanged >= 4, "Untouched conv2 files + README + config.json must still be skipped");
    assert.notEqual(fs.statSync(mirrorC1Md).mtimeMs, mtimeC1Before, "Modified conv1 conversation.md MUST be updated");
    assert.equal(fs.statSync(mirrorC2Md).mtimeMs, mtimeC2MdBefore, "Untouched conv2 conversation.md MUST remain untouched");
    assert.equal(fs.statSync(mirrorC2Raw).mtimeMs, mtimeC2RawBefore, "Untouched conv2 raw.json MUST remain untouched");

    // Verify mirrored replica passes full SHA-256 bit-rot verification
    const verify = await verifyBackupReplica(mirrorDir);
    assert.equal(verify.ok, true, `Mirror replica verify failed: ${JSON.stringify(verify.mismatched)}`);

    storage.close();
  });
});
