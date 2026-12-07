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
  streamArchiveBackupZip,
  verifyBackupReplica,
  verifyEncryptedBackupDecrypt,
} from "../src/backup.ts";
import {
  createDefaultConfig,
  isLoopbackHttpUrl,
  loadConfig,
  PROJECT_ROOT,
  saveConfig,
} from "../src/config.ts";
import {
  detectSensitivePatterns,
  redactPrivacyText,
  sanitizeCitations,
  sanitizeModelParams,
} from "../src/detectors.ts";
import {
  cosineSimilarity,
  hybridSearch,
  reciprocalRankFusion,
  reindexConversationEmbeddings,
} from "../src/embeddings.ts";
import {
  decodeYouTubeCommentText,
  htmlFragmentToMarkdown,
  importArchiveBytes,
  importArchiveFile,
  parseTakeoutTs,
} from "../src/importers.ts";
import { extractAssetText, scanPendingAssetsForOcr } from "../src/ocr.ts";
import {
  rebuildDatabaseFromArchiveDir,
  verifyArchiveRebuild,
  verifyArchiveRebuildAsync,
} from "../src/rebuild.ts";
import { MaintenanceScheduler } from "../src/scheduler.ts";
import { ARCHIVE_SCHEMA_VERSION, ensureFutureMeReadme } from "../src/schema_doc.ts";
import { generateOfflineViewerHtml, writeOfflineViewer } from "../src/static_viewer.ts";
import {
  ArchiveStorage,
  inferChannelType,
  sanitizeAccountId,
  sanitizeExternalUrl,
  sanitizeFilename,
} from "../src/storage.ts";
import { toTaipeiDate } from "../src/time.ts";
import {
  DesktopWatcherManager,
  extractDocxText,
  scanAntigravity,
  scanCursor,
  scanNotesDirectories,
  scanNotesDirectoriesDetailed,
} from "../src/watchers.ts";
import { checkIntegrityAsync } from "../src/workers/task_worker.ts";
import { sanitizeZipEntryName } from "../src/zip_stream.ts";
import { handleMcpRequest } from "../scripts/mcp_server.ts";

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

    // B1: README_FOR_FUTURE_ME.md exists & schema_version matches ARCHIVE_SCHEMA_VERSION in SQLite, Markdown, raw.json
    const readmePath = ensureFutureMeReadme(archiveDir);
    assert.equal(fs.existsSync(readmePath), true);
    const readmeText = fs.readFileSync(readmePath, "utf8");
    assert.ok(readmeText.includes("schema_version") && readmeText.includes(`\`${ARCHIVE_SCHEMA_VERSION}\``));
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

    const rb = await rebuildDatabaseFromArchiveDir(dir, { targetDbPath: dbPath });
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
    const rawDb = new DatabaseSync(storage.db_path);
    rawDb.prepare("UPDATE conversations SET last_seen_at = ? WHERE external_id = ?").run(oldIso, "stale-claude-1");
    rawDb.close();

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
    assert.equal(verify.ok, true, `Mirror replica verify failed: ${JSON.stringify(verify.corrupted_files)}`);

    storage.close();
  });

  // =========================================================================
  // Google Takeout Complete Patch Specification Regression Suite (7 items)
  // =========================================================================

  it("Takeout Spec #1: Windows filename & account_id safety (control chars, reserved device names, trailing dots/spaces after truncation)", () => {
    // Strip ASCII control characters (0x00-0x1F, 0x7F)
    const cleanCtrl = sanitizeFilename("Bad\x00\x10Ctrl\x11\x1f\x7fChars");
    assert.ok(!/[\x00-\x1f\x7f]/.test(cleanCtrl), `Control chars remained: ${JSON.stringify(cleanCtrl)}`);
    assert.equal(cleanCtrl, "Bad_Ctrl_Chars");

    // Reserved Windows device names get leading underscore
    for (const reserved of ["CON", "con", "PRN", "AUX", "NUL", "COM1", "COM9", "LPT1", "LPT9", "CON.txt", "nul.md"]) {
      const safe = sanitizeFilename(reserved);
      assert.ok(safe.startsWith("_"), `Expected leading underscore for reserved name ${reserved}, got ${safe}`);
    }

    // Trailing dots/spaces stripped AFTER slice(0, maxLen)
    const dotBoundary = sanitizeFilename("a".repeat(47) + ".hidden", 48);
    assert.ok(!/[._ ]$/.test(dotBoundary), `Trailing dot/space/underscore remained: ${JSON.stringify(dotBoundary)}`);
    assert.equal(dotBoundary, "a".repeat(47));

    const onlyDots = sanitizeFilename("...   ...", 20);
    assert.equal(onlyDots, "untitled");

    // sanitizeAccountId also enforces control-char removal & Windows device name protection
    assert.equal(sanitizeAccountId("CON"), "_CON");
    assert.ok(!/[\x00-\x1f\x7f]/.test(sanitizeAccountId("acct\x10name\x11")));
    assert.ok(!/[._ ]$/.test(sanitizeAccountId("a".repeat(47) + ".x")));
  });

  it("Takeout Spec #2: parseTakeoutTs handles zh-TW (晚上20:xx, 中午12:xx, 凌晨12:xx, 下午5:xx) & English formats", () => {
    assert.equal(parseTakeoutTs("2026年12月3日 晚上20:10:00 CST"), "2026-12-03T20:10:00+08:00");
    assert.equal(parseTakeoutTs("2026年12月3日 中午12:51:36 CST"), "2026-12-03T12:51:36+08:00");
    assert.equal(parseTakeoutTs("2026年12月3日 凌晨12:05:00 CST"), "2026-12-03T00:05:00+08:00");
    assert.equal(parseTakeoutTs("2026年12月3日 下午5:11:42 CST"), "2026-12-03T17:11:42+08:00");
    assert.equal(parseTakeoutTs("2026年12月3日 晚上8:15:00 CST"), "2026-12-03T20:15:00+08:00");
    assert.equal(parseTakeoutTs("2026年12月3日 上午9:05:01 UTC"), "2026-12-03T17:05:01+08:00");
    assert.equal(parseTakeoutTs("Dec 3, 2026, 5:11:42 PM CST"), "2026-12-03T17:11:42+08:00");
    assert.equal(parseTakeoutTs("3 Dec 2026, 17:11:42 UTC"), "2026-12-04T01:11:42+08:00");
    assert.equal(parseTakeoutTs("not a timestamp"), "");
  });

  it("Takeout Spec #3: Gemini Apps HTML multi-turn grouping, chronological restore, noise filtering, attachment dedup & HTML->Markdown", async () => {
    // Also verify htmlFragmentToMarkdown directly
    const md = htmlFragmentToMarkdown(
      `<style>.x { color: red; }</style><h2>Title</h2><p>Hello <strong>world</strong> and <code>x=1</code></p><pre><code class="language-ts">const a = 1 &lt; 2;</code></pre><ul><li>Item 1</li><li>Item 2</li></ul>`
    );
    assert.ok(!md.includes("color: red"), "Must strip <style> blocks");
    assert.ok(md.includes("## Title"));
    assert.ok(md.includes("**world**"));
    assert.ok(md.includes("`x=1`"));
    assert.ok(md.includes("```ts\nconst a = 1 < 2;\n```"));
    assert.ok(md.includes("- Item 1"));

    const rootDir = makeTempDir("ai-archive-takeout-gemini-");
    const archiveDir = path.join(rootDir, "AI_Archive");
    const storage = new ArchiveStorage({ archive_dir: archiveDir, skip_readme_write: true });

    const pngBytes = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 40, g: 120, b: 220 } },
    })
      .png()
      .toBuffer();

    const geminiHtml = `<!doctype html><html><head><style>body{font-family:sans-serif;}</style></head><body>
      <div class="outer-cell mdl-cell mdl-cell--12-col">
        <div class="content-cell mdl-cell--6-col">
          已輸入提示詞 你好世界<br>2026年12月3日 晚上20:12:00 CST
          <p>你好！這是繁中回覆</p>
        </div>
        <div class="content-cell mdl-cell--6-col mdl-typography--text-right"></div>
        <div class="content-cell mdl-cell--12-col mdl-typography--caption">
          <b>Details:</b><br><a href="https://gemini.google.com/app/conv_alpha_1">Open</a>
        </div>
      </div>
      <div class="outer-cell mdl-cell mdl-cell--12-col">
        <div class="content-cell mdl-cell mdl-cell--6-col">
          Cleared previous feedback<br>2026年12月3日 晚上20:15:00 CST
        </div>
        <div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--text-right"></div>
      </div>
      <div class="outer-cell mdl-cell mdl-cell--12-col">
        <div class="content-cell mdl-cell mdl-cell--6-col">
          Prompted Follow-up question about code<br>2026年12月3日 晚上20:10:00 CST
          <p>Attached 2 files.</p>
          <a href="diagram.png">diagram.png</a>
          <a href="bundle.zip">bundle.zip</a>
          <p><div>Second reply with <pre><code class="language-js">console.log("ok")</code></pre></div></p>
        </div>
        <div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--text-right">
          <img src="diagram.png" alt="dup image" />
        </div>
        <div class="content-cell mdl-cell mdl-cell--12-col mdl-typography--caption">
          <b>Details:</b><br>Conversation: <a href="https://gemini.google.com/app/conv_alpha_1">https://gemini.google.com/app/conv_alpha_1</a>
        </div>
      </div>
      <div class="outer-cell mdl-cell mdl-cell--12-col">
        <div class="content-cell mdl-cell mdl-cell--6-col">
          Prompted First question<br>2026年12月3日 晚上20:05:00 CST
          <p>First reply text</p>
        </div>
        <div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--text-right"></div>
        <div class="content-cell mdl-cell mdl-cell--12-col mdl-typography--caption">
          <b>Details:</b><br><a href="https://gemini.google.com/app/conv_alpha_1">Open</a>
        </div>
      </div>
    </body></html>`;

    const zip = new AdmZip();
    zip.addFile("Takeout/我的活動/Gemini Apps/我的活動.html", Buffer.from(geminiHtml, "utf8"));
    zip.addFile("Takeout/我的活動/Gemini Apps/diagram.png", pngBytes);
    zip.addFile("Takeout/我的活動/Gemini Apps/bundle.zip", Buffer.from("PK\x03\x04fakezipdata", "utf8"));

    const zipPath = path.join(rootDir, "takeout-gemini.zip");
    zip.writeZip(zipPath);

    const report = await importArchiveFile(storage, zipPath, "takeout-gemini.zip", "auto", "default", "", { vaultRaw: false });
    assert.equal(report.created, 1, "Should group both turns into 1 conversation and skip noise");

    const convs = storage.listConversations({ platform: "gemini", limit: 10 }).items;
    assert.equal(convs.length, 1);
    assert.equal(convs[0].external_id, "gemini_app_conv_alpha_1");

    const detail = storage.getConversation(convs[0].id)!;
    assert.equal(detail.messages.length, 6, "3 turns (2 EN + 1 zh-TW 已輸入提示詞) => 6 chronological messages");
    assert.equal(detail.messages[0].role, "user");
    assert.ok(detail.messages[0].content_md.includes("First question"));
    assert.equal(detail.messages[0].created_at, "2026-12-03T20:05:00+08:00");
    assert.equal(detail.messages[1].role, "assistant");
    assert.ok(detail.messages[1].content_md.includes("First reply text"));

    assert.equal(detail.messages[2].role, "user");
    assert.ok(detail.messages[2].content_md.includes("Follow-up question about code"));
    assert.ok(detail.messages[2].content_md.includes("[附件: bundle.zip]"), "Non-media .zip should be noted as text");
    assert.equal(detail.messages[2].attachments.length, 1, "diagram.png referenced in left+right columns must be deduplicated to 1 attachment");
    assert.equal(detail.messages[2].attachments[0].mime, "image/png");

    // Verify bundle.zip was NOT saved into _assets/ (only the 1 unique PNG across _assets/<xx>/, ignoring _thumbs)
    const assetsDir = path.join(archiveDir, "_assets");
    const walkFiles = (dir: string): string[] => {
      if (!fs.existsSync(dir)) return [];
      const out: string[] = [];
      for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
        if (d.name === "_thumbs") continue;
        const full = path.join(dir, d.name);
        if (d.isDirectory()) out.push(...walkFiles(full));
        else if (d.isFile()) out.push(d.name);
      }
      return out;
    };
    const assetFiles = walkFiles(assetsDir);
    const uniqueAssetHashes = new Set(assetFiles.map((f) => path.parse(f).name));
    assert.equal(uniqueAssetHashes.size, 1, `Only 1 unique media asset hash should exist in _assets/, found: ${JSON.stringify(assetFiles)}`);
    assert.ok(assetFiles.some((f) => f.endsWith(".png")));
    assert.ok(assetFiles.every((f) => !f.endsWith(".zip")));

    assert.equal(detail.messages[3].role, "assistant");
    assert.ok(detail.messages[3].content_md.includes('```js\nconsole.log("ok")\n```'));

    assert.equal(detail.messages[4].role, "user");
    assert.equal(detail.messages[4].content_md.trim(), "你好世界", "zh-TW 已輸入提示詞 must match without JS \\b failure and strip prefix");
    assert.equal(detail.messages[5].role, "assistant");
    assert.ok(detail.messages[5].content_md.includes("這是繁中回覆"));

    storage.close();
  });

  it("Takeout Spec #4: AI Mode HTML (both response templates, Used AI Mode skip, Lens extensionless JPEG pairing within 300s)", async () => {
    const rootDir = makeTempDir("ai-archive-takeout-aimode-");
    const archiveDir = path.join(rootDir, "AI_Archive");
    const storage = new ArchiveStorage({ archive_dir: archiveDir, skip_readme_write: true });

    const jpgBytes = await sharp({
      create: { width: 10, height: 10, channels: 3, background: { r: 220, g: 80, b: 40 } },
    })
      .jpeg()
      .toBuffer();

    // Reverse chronological order as Takeout exports (newest first)
    const aiModeHtml = `<!doctype html><html><body>
      <div class="outer-cell">
        <div class="content-cell mdl-cell--6-col">
          Used\u00a0AI Mode<br>2026年12月3日 下午5:20:00 CST
        </div>
        <div class="content-cell mdl-cell--6-col mdl-typography--text-right"></div>
      </div>
      <div class="outer-cell">
        <div class="content-cell mdl-cell--6-col">
          Searched for Second query using br template<br>2026年12月3日 下午5:15:00 CST
          <p><strong>Search's response:</strong><br>Response via BR template</p>
        </div>
        <div class="content-cell mdl-cell--6-col mdl-typography--text-right"></div>
      </div>
      <div class="outer-cell">
        <div class="content-cell mdl-cell--6-col">
          Searched for What plant is this?<br>2026年12月3日 下午5:11:42 CST
          <p><strong>Search's response:</strong></p>
          <p>This is a Monstera deliciosa.</p>
        </div>
        <div class="content-cell mdl-cell--6-col mdl-typography--text-right"></div>
      </div>
      <div class="outer-cell">
        <div class="content-cell mdl-cell--6-col">
          Searched with Google Lens<br>2026年12月3日 下午5:11:30 CST
        </div>
        <div class="content-cell mdl-cell--6-col mdl-typography--text-right">
          <img src="Unknown name.jpg" />
        </div>
      </div>
    </body></html>`;

    const zip = new AdmZip();
    zip.addFile("Takeout/我的活動/AI Mode/我的活動.html", Buffer.from(aiModeHtml, "utf8"));
    // Extensionless JPEG in ZIP (stem matches "Unknown name.jpg")
    zip.addFile("Takeout/我的活動/AI Mode/Unknown name", jpgBytes);

    const zipPath = path.join(rootDir, "takeout-aimode.zip");
    zip.writeZip(zipPath);

    const report = await importArchiveFile(storage, zipPath, "takeout-aimode.zip", "auto", "default", "", { vaultRaw: false });
    assert.equal(report.created, 1);

    const convs = storage.listConversations({ platform: "google_ai", limit: 10 }).items;
    assert.equal(convs.length, 1);
    assert.equal(convs[0].external_id, "google_ai_takeout_2026-12-03");

    const detail = storage.getConversation(convs[0].id)!;
    assert.equal(detail.messages.length, 4, "2 queries => 4 messages; Lens paired onto first query; Used AI Mode skipped");
    assert.equal(detail.messages[0].role, "user");
    assert.ok(detail.messages[0].content_md.includes("What plant is this?"));
    assert.equal(detail.messages[0].attachments.length, 1, "Extensionless JPEG from 12s earlier Lens event must pair onto user prompt");
    assert.equal(detail.messages[0].attachments[0].mime, "image/jpeg");

    assert.equal(detail.messages[1].role, "assistant");
    assert.ok(detail.messages[1].content_md.includes("Monstera deliciosa"));

    assert.equal(detail.messages[2].role, "user");
    assert.ok(detail.messages[2].content_md.includes("Second query using br template"));
    assert.equal(detail.messages[3].role, "assistant");
    assert.ok(detail.messages[3].content_md.includes("Response via BR template"));

    storage.close();
  });

  it("Takeout Spec #5: NotebookLM (leading-space metadata.json, reversed Chat History, Artifacts .md, skip <app-root>, Sources role=other excluded from self_only corpus)", async () => {
    const rootDir = makeTempDir("ai-archive-takeout-nlm-");
    const archiveDir = path.join(rootDir, "AI_Archive");
    const storage = new ArchiveStorage({ archive_dir: archiveDir, skip_readme_write: true });

    const chatHtml = `<!doctype html><html><body>
      <p><strong>MODEL:</strong> Second model answer on quantum states.</p>
      <p><strong>USER:</strong> Second user question on superposition.</p>
      <p><strong>MODEL:</strong> First model answer on waves.</p>
      <p><strong>USER:</strong> First user question on wave-particle duality.</p>
    </body></html>`;

    const zip = new AdmZip();
    zip.addFile(
      "Takeout/NotebookLM/Physics Notes/ metadata.json",
      Buffer.from(
        JSON.stringify({
          title: "Physics Study Notebook",
          emoji: "⚛️",
          metadata: {
            createTime: "2025-12-21T12:17:48.933014Z",
            lastViewed: "2025-12-22T11:57:52.141525Z",
          },
        }),
        "utf8"
      )
    );
    zip.addFile("Takeout/NotebookLM/Physics Notes/Chat History/Chat Session - s1.html", Buffer.from(chatHtml, "utf8"));
    zip.addFile(
      "Takeout/NotebookLM/Chat History/Chat Session - root1.html",
      Buffer.from(`<p><strong>MODEL:</strong> Root answer.</p><p><strong>USER:</strong> Root question.</p>`, "utf8")
    );
    zip.addFile(
      "Takeout/NotebookLM/Physics Notes/Artifacts/Summary.md",
      Buffer.from("# Study Guide\nKey points about quantum mechanics.", "utf8")
    );
    zip.addFile(
      "Takeout/NotebookLM/Physics Notes/Artifacts/天然災害 測驗",
      Buffer.from(`<!doctype html><html><body><app-root ng-version="18.0"></app-root></body></html>`, "utf8")
    );
    zip.addFile(
      "Takeout/NotebookLM/Physics Notes/Sources/Chapter1.html",
      Buffer.from(`<html><body><h1>Textbook Chapter 1</h1><p>EXTERNAL_SOURCE_SECRET_SENTINEL_TEXT</p></body></html>`, "utf8")
    );
    zip.addFile(
      "Takeout/NotebookLM/Physics Notes/Sources/Chapter1 metadata.json",
      Buffer.from(
        JSON.stringify({
          title: "Chapter 1 Reference",
          url: "https://example.edu/ch1",
          metadata: {
            sourceAddedTimestamp: "2026-03-19T09:04:37.373821Z",
          },
        }),
        "utf8"
      )
    );

    const zipPath = path.join(rootDir, "takeout-nlm.zip");
    zip.writeZip(zipPath);

    const report = await importArchiveFile(storage, zipPath, "takeout-nlm.zip", "auto", "default", "", { vaultRaw: false });
    assert.equal(report.created, 4);

    const convs = storage.listConversations({ platform: "notebooklm", limit: 10 }).items;
    assert.equal(convs.length, 4, "Should import 1 notebook chat + 1 root chat + 1 markdown artifact + 1 source (skipping Angular app-root quiz)");

    const chatConv = convs.find((c) => c.external_id === "notebooklm_chat_s1")!;
    assert.ok(chatConv, "Chat session conversation must exist");
    assert.ok(chatConv.created_at.includes("2025-12-21"), `Expected nested metadata.createTime on chatConv, got ${chatConv.created_at}`);
    const chatDetail = storage.getConversation(chatConv.id)!;
    assert.equal(chatDetail.messages.length, 4);
    assert.ok(chatDetail.messages[0].created_at.includes("2025-12-22"), `Expected nested metadata.lastViewed on chat message, got ${chatDetail.messages[0].created_at}`);
    assert.equal(chatDetail.messages[0].role, "user");
    assert.ok(chatDetail.messages[0].content_md.includes("First user question"));
    assert.equal(chatDetail.messages[1].role, "assistant");
    assert.ok(chatDetail.messages[1].content_md.includes("First model answer"));
    assert.equal(chatDetail.messages[2].role, "user");
    assert.ok(chatDetail.messages[2].content_md.includes("Second user question"));
    assert.equal(chatDetail.messages[3].role, "assistant");

    // Root-level NotebookLM/Chat History/Chat Session - root1.html must NOT be skipped
    const rootChatConv = convs.find((c) => c.external_id === "notebooklm_chat_root1")!;
    assert.ok(rootChatConv, "Root-level NotebookLM Chat History without notebook subfolder must be imported");
    const rootChatDetail = storage.getConversation(rootChatConv.id)!;
    assert.equal(rootChatDetail.messages.length, 2);
    assert.equal(rootChatDetail.messages[0].role, "user");
    assert.ok(rootChatDetail.messages[0].content_md.includes("Root question."));

    const artifactConv = convs.find((c) => c.external_id.includes("artifact"))!;
    assert.ok(artifactConv, "Markdown artifact must be imported");
    const artifactDetail = storage.getConversation(artifactConv.id)!;
    assert.equal(artifactDetail.messages[0].role, "assistant");
    assert.ok(artifactDetail.messages[0].content_md.includes("Key points about quantum mechanics."));

    const sourceConv = convs.find((c) => c.external_id.includes("source"))!;
    assert.ok(sourceConv, "Source HTML must be imported");
    assert.ok(sourceConv.created_at.includes("2026-03-19"), `Expected nested metadata.sourceAddedTimestamp on sourceConv, got ${sourceConv.created_at}`);
    const sourceDetail = storage.getConversation(sourceConv.id)!;
    assert.equal(sourceDetail.messages[0].role, "other", "NotebookLM Sources MUST have role='other'");
    assert.ok(sourceDetail.messages[0].created_at.includes("2026-03-19"));

    // Critical corpus isolation check: self_only contains USER turns, NEVER Sources!
    const selfCorpus = storage.exportCorpusJsonl({ mode: "self_only" });
    assert.ok(selfCorpus.content.includes("First user question on wave-particle duality."));
    assert.ok(selfCorpus.content.includes("Second user question on superposition."));
    assert.ok(
      !selfCorpus.content.includes("EXTERNAL_SOURCE_SECRET_SENTINEL_TEXT"),
      "NotebookLM Sources MUST NEVER leak into corpus_self_only.jsonl"
    );

    // And in mode=all, Source has speaker_role="other" (never "ai" or "self")
    const allCorpus = storage.exportCorpusJsonl({ mode: "all" });
    const allRecords = allCorpus.content
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const srcRec = allRecords.find((r) => String(r.text).includes("EXTERNAL_SOURCE_SECRET_SENTINEL_TEXT"));
    assert.ok(srcRec, "Source should still appear in full corpus export");
    assert.equal(srcRec.speaker_role, "other");

    storage.close();
  });

  it("Takeout Spec #6: YouTube CSV/HTML dedup, Chrome history dedup & My Activity skip, Assistant Said vs activity, and corpus self_only rules", async () => {
    // Unit-check YouTube multi-object comment JSON decoder
    assert.equal(decodeYouTubeCommentText('{"text":"@u"},{"text":" ok"}'), "@u ok");
    assert.equal(decodeYouTubeCommentText('{"text":"Hello\\nworld"}'), "Hello\nworld");

    const rootDir = makeTempDir("ai-archive-takeout-yt-chrome-");
    const archiveDir = path.join(rootDir, "AI_Archive");
    const storage = new ArchiveStorage({ archive_dir: archiveDir, skip_readme_write: true });

    const watchHtml = `<!doctype html><html><body>
      <div class="outer-cell">
        <div class="content-cell mdl-cell--6-col">
          Watched <a href="https://www.youtube.com/watch?v=abc12345">Great Tech Video</a><br>
          <a href="https://www.youtube.com/channel/UC1">Tech Channel</a><br>
          2026年12月3日 晚上20:10:00 CST
        </div>
      </div>
    </body></html>`;

    const myActivityYtHtml = `<!doctype html><html><body>
      <div class="outer-cell">
        <div class="content-cell mdl-cell--6-col">
          Watched <a href="https://www.youtube.com/watch?v=abc12345">Great Tech Video</a><br>
          2026年12月3日 晚上20:10:00 CST
        </div>
      </div>
    </body></html>`;

    const ytSearchHistoryHtml = `<!doctype html><html><body>
      <div class="outer-cell">
        <div class="content-cell mdl-cell--6-col">
          Watched <a href="https://www.youtube.com/watch?v=ads99999">Sponsored Ad Video</a> (From Google Ads)<br>
          2026年12月3日 晚上20:12:00 CST
        </div>
      </div>
      <div class="outer-cell">
        <div class="content-cell mdl-cell--6-col">
          Searched for <a href="https://www.youtube.com/results?search_query=rust">rust tutorial</a><br>
          2026年12月3日 晚上20:13:00 CST
        </div>
      </div>
    </body></html>`;

    const chromeJson = {
      "Browser History": [
        {
          title: "Example Docs",
          url: "https://example.com/docs",
          time_usec: Date.UTC(2026, 11, 3, 12, 0, 0) * 1000,
          page_transition_qualifier: "LINK",
        },
        {
          title: "Example Docs Redirect Hop",
          url: "https://redirect.example.com/hop",
          time_usec: Date.UTC(2026, 11, 3, 12, 0, 0) * 1000,
          page_transition_qualifier: "CLIENT_REDIRECT",
        },
      ],
    };

    const chromeBookmarksHtml = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
      <DL><p>
        <DT><H3>Dev Links</H3>
        <DL><p>
          <DT><A HREF="https://nodejs.org" ADD_DATE="1764763200">Node.js Official</A>
        </DL><p>
      </DL><p>`;

    const myActivityChromeDupHtml = `<!doctype html><html><body>
      <div class="outer-cell">
        <div class="content-cell mdl-cell--6-col">
          Visited <a href="https://should-be-skipped.example">SKIP_CHROME_MY_ACTIVITY_SENTINEL</a><br>
          2026年12月3日 晚上20:00:00 CST
        </div>
      </div>
    </body></html>`;

    const assistantHtml = `<!doctype html><html><body>
      <div class="outer-cell">
        <div class="content-cell mdl-cell--6-col">
          Said set timer for 10 minutes<br>2026年12月3日 下午5:00:00 CST
        </div>
      </div>
      <div class="outer-cell">
        <div class="content-cell mdl-cell--6-col">
          說了 設定10分鐘鬧鐘<br>2026年12月3日 下午5:00:30 CST
        </div>
      </div>
      <div class="outer-cell">
        <div class="content-cell mdl-cell--6-col">
          Used Google Assistant<br>2026年12月3日 下午5:01:00 CST
        </div>
      </div>
    </body></html>`;

    const searchHtml = `<!doctype html><html><body>
      <div class="outer-cell">
        <div class="content-cell mdl-cell--6-col">
          Searched for <a href="https://www.google.com/search?q=sqlite+fts5">sqlite fts5</a><br>
          2026年12月3日 下午4:00:00 CST
        </div>
      </div>
    </body></html>`;

    const zip = new AdmZip();
    zip.addFile(
      "Takeout/YouTube 和 YouTube Music/頻道/頻道.csv",
      Buffer.from("頻道 ID,頻道名稱 (原始),頻道瀏覽權限\nUC_ME,MyOriginalChannel,Public\n", "utf8")
    );
    zip.addFile(
      "Takeout/YouTube 和 YouTube Music/影片中繼資料/影片.csv",
      Buffer.from(
        "影片 ID,影片說明 (原文),影片標題 (原版),影片建立時間戳記\nupl1,我的實測影片說明原文,我的原版上傳標題,2026-12-03T11:00:00Z\n",
        "utf8"
      )
    );
    zip.addFile(
      "Takeout/YouTube 和 YouTube Music/comments/comments.csv",
      Buffer.from(
        '留言 ID,頻道 ID,建立時間戳記,影片 ID,留言文字\ncmt1,UC_ME,2026-12-03T12:15:00Z,vid1,"{""text"":""@u""},{""text"":"" ok""}"\n',
        "utf8"
      )
    );
    zip.addFile("Takeout/YouTube 和 YouTube Music/觀看記錄/watch-history.html", Buffer.from(watchHtml, "utf8"));
    zip.addFile("Takeout/YouTube 和 YouTube Music/觀看記錄/search-history.html", Buffer.from(ytSearchHistoryHtml, "utf8"));
    zip.addFile("Takeout/我的活動/YouTube/我的活動.html", Buffer.from(myActivityYtHtml, "utf8"));
    zip.addFile("Takeout/Chrome/歷史記錄.json", Buffer.from(JSON.stringify(chromeJson), "utf8"));
    zip.addFile("Takeout/Chrome/書籤.html", Buffer.from(chromeBookmarksHtml, "utf8"));
    zip.addFile("Takeout/我的活動/Chrome/我的活動.html", Buffer.from(myActivityChromeDupHtml, "utf8"));
    zip.addFile("Takeout/我的活動/Assistant/我的活動.html", Buffer.from(assistantHtml, "utf8"));
    zip.addFile("Takeout/我的活動/Search/我的活動.html", Buffer.from(searchHtml, "utf8"));

    const zipPath = path.join(rootDir, "takeout-full.zip");
    zip.writeZip(zipPath);

    const report = await importArchiveFile(storage, zipPath, "takeout-full.zip", "auto", "default", "", { vaultRaw: false });
    assert.ok(report.created >= 6, `Expected at least 6 created conversations, got ${report.created}`);

    // 1) YouTube watch-history deduplicated between watch-history.html & 我的活動/YouTube,
    // AND Google Ads "Watched ..." inside search-history.html routed into yt_watch_*, NOT yt_search_*!
    const ytConvs = storage.listConversations({ platform: "youtube", limit: 20 }).items;
    const watchConv = ytConvs.find((c) => c.external_id === "yt_watch_2026-12-03")!;
    assert.ok(watchConv, "YouTube daily watch conversation must exist");
    const watchDetail = storage.getConversation(watchConv.id)!;
    assert.equal(watchDetail.messages.length, 2, "1 deduped watch + 1 Google Ads Watched routed from search-history.html");
    assert.ok(watchDetail.messages.some((m) => m.content_md.includes("Great Tech Video")));
    assert.ok(watchDetail.messages.some((m) => m.content_md.includes("Sponsored Ad Video")));
    assert.equal(watchDetail.messages[0].role, "activity");

    const ytSearchConv = ytConvs.find((c) => c.external_id === "yt_search_2026-12-03")!;
    assert.ok(ytSearchConv, "YouTube daily search conversation must exist");
    const ytSearchDetail = storage.getConversation(ytSearchConv.id)!;
    assert.equal(ytSearchDetail.messages.length, 1, "Only actual Searched for belongs in yt_search_*");
    assert.ok(ytSearchDetail.messages[0].content_md.includes("rust tutorial"));

    // 2) YouTube own comments & uploads decoded & stored as role="user" with real zh-TW channel speaker name
    const commentConv = ytConvs.find((c) => c.external_id.startsWith("yt_comments"))!;
    assert.ok(commentConv, "YouTube comments conversation must exist");
    const commentDetail = storage.getConversation(commentConv.id)!;
    assert.equal(commentDetail.messages.length, 1);
    assert.equal(commentDetail.messages[0].role, "user");
    assert.equal(commentDetail.messages[0].speaker, "MyOriginalChannel");
    assert.ok(commentDetail.messages[0].content_md.includes("@u ok"));

    const uploadsConv = ytConvs.find((c) => c.external_id === "yt_uploads")!;
    assert.ok(uploadsConv, "YouTube uploads from 影片.csv with real zh-TW headers must exist");
    const uploadsDetail = storage.getConversation(uploadsConv.id)!;
    assert.equal(uploadsDetail.messages.length, 1);
    assert.equal(uploadsDetail.messages[0].speaker, "MyOriginalChannel");
    assert.ok(uploadsDetail.messages[0].content_md.includes("我的原版上傳標題"));
    assert.ok(uploadsDetail.messages[0].content_md.includes("我的實測影片說明原文"));

    // 3) Chrome history collapses same-second CLIENT_REDIRECT to DIFFERENT URL via page_transition_qualifier
    const chromeConvs = storage.listConversations({ platform: "chrome", limit: 20 }).items;
    const chromeDay = chromeConvs.find((c) => c.external_id === "chrome_history_2026-12-03")!;
    assert.ok(chromeDay, "Chrome daily history must exist");
    const chromeDayDetail = storage.getConversation(chromeDay.id)!;
    assert.equal(chromeDayDetail.messages.length, 1, "Same-second CLIENT_REDIRECT to different URL must be collapsed via page_transition_qualifier");
    assert.ok(chromeDayDetail.messages[0].content_md.includes("https://example.com/docs"));
    assert.equal(chromeDayDetail.messages[0].role, "activity");

    const bookmarksConv = chromeConvs.find((c) => c.external_id === "chrome_bookmarks")!;
    assert.ok(bookmarksConv, "Chrome bookmarks must be imported");
    const allChromeText = chromeConvs
      .map((c) => storage.getConversation(c.id)!.messages.map((m) => m.content_md).join("\n"))
      .join("\n");
    assert.ok(!allChromeText.includes("SKIP_CHROME_MY_ACTIVITY_SENTINEL"), "我的活動/Chrome must be skipped when 歷史記錄.json is present");

    // 4) Google Search imported under google_search platform
    const searchConvs = storage.listConversations({ platform: "google_search", limit: 10 }).items;
    assert.equal(searchConvs.length, 1);
    assert.ok(storage.getConversation(searchConvs[0].id)!.messages[0].content_md.includes("sqlite fts5"));

    // 5) Corpus self_only check: YT comment + YT upload + Assistant Said (EN & zh-TW 說了) INCLUDED; activity EXCLUDED
    const selfCorpus = storage.exportCorpusJsonl({ mode: "self_only" });
    const selfRecords = selfCorpus.content
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { self_text: string; platform: string });
    assert.equal(
      selfRecords.length,
      4,
      `Expected 4 self_only records (YT comment + YT upload + EN Said + zh-TW 說了), got ${selfRecords.length}`
    );
    const selfTexts = selfRecords.map((r) => r.self_text).join("\n");
    assert.ok(selfTexts.includes("@u ok"), "YouTube own comments must appear in corpus_self_only.jsonl");
    assert.ok(selfTexts.includes("我的實測影片說明原文"), "YouTube upload description must appear in corpus_self_only.jsonl");
    assert.ok(
      selfTexts.includes("set timer for 10 minutes"),
      "Google Assistant EN Said command must appear in corpus_self_only.jsonl"
    );
    assert.ok(
      selfTexts.includes("設定10分鐘鬧鐘"),
      "Google Assistant zh-TW 說了 command must appear in corpus_self_only.jsonl"
    );
    assert.ok(!selfTexts.includes("Great Tech Video"), "YouTube watch history must NOT appear in self_only");
    assert.ok(!selfTexts.includes("Sponsored Ad Video"), "YouTube ad watch must NOT appear in self_only");
    assert.ok(!selfTexts.includes("Example Docs"), "Chrome history must NOT appear in self_only");
    assert.ok(!selfTexts.includes("Node.js Official"), "Chrome bookmarks must NOT appear in self_only");
    assert.ok(!selfTexts.includes("sqlite fts5"), "Google Search activity must NOT appear in self_only");
    assert.ok(!selfTexts.includes("Used Google Assistant"), "Non-Said Assistant activity must NOT appear in self_only");

    // Verify speaker_name in full corpus for YouTube uploads matches real 頻道名稱 (原始)
    const allCorpus = storage.exportCorpusJsonl({ mode: "all" });
    const allRecords = allCorpus.content
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { text: string; speaker_name: string });
    const uploadRec = allRecords.find((r) => r.text.includes("我的實測影片說明原文"));
    assert.ok(uploadRec, "YouTube upload should appear in full corpus");
    assert.equal(uploadRec.speaker_name, "MyOriginalChannel");

    storage.close();
  });

  it("Takeout Spec #7: Gemini in Workspace .txt (both single-file upload and inside Takeout ZIP with sibling image)", async () => {
    const rootDir = makeTempDir("ai-archive-takeout-workspace-");
    const archiveDir = path.join(rootDir, "AI_Archive");
    const storage = new ArchiveStorage({ archive_dir: archiveDir, skip_readme_write: true });

    const workspaceJson = {
      conversation_id: "ws_conv_99",
      title: "Docs Quarterly Draft",
      conversation_turns: [
        {
          timestamp: "2026-12-03T12:05:00Z",
          user_prompt: "Draft Q4 executive summary",
          model_response: "Here is your Q4 executive summary.",
          attachments: [{ filename: "chart.png" }],
          citations: [{ title: "Q4 Metrics", url: "https://docs.google.com/document/d/abc" }],
        },
        {
          timestamp: "2026-12-03T12:00:00Z",
          user_prompt: "Analyze revenue trends",
          model_response: "Revenue grew 18% YoY.",
        },
      ],
    };

    // 1) Single-file .txt upload (prioritized over LINE .txt)
    const singleReport = await importArchiveBytes(
      storage,
      "workspace_chat.txt",
      Buffer.from(JSON.stringify(workspaceJson), "utf8"),
      "auto",
      "default",
      "",
      { vaultRaw: false }
    );
    assert.equal(singleReport.created, 1);

    let convs = storage.listConversations({ platform: "gemini", limit: 10 }).items;
    assert.equal(convs.length, 1);
    let detail = storage.getConversation(convs[0].id)!;
    assert.equal(detail.messages.length, 4, "2 turns sorted chronologically => 4 messages");
    assert.ok(detail.messages[0].content_md.includes("Analyze revenue trends"), "Earlier turn must come first");
    assert.ok(detail.messages[2].content_md.includes("Draft Q4 executive summary"));
    assert.ok(detail.messages[3].citations?.some((c) => c.url === "https://docs.google.com/document/d/abc"));

    // 2) Inside a Takeout ZIP with sibling image attachment
    const pngBytes = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 20, g: 180, b: 90 } },
    })
      .png()
      .toBuffer();

    const wsZipJson = { ...workspaceJson, conversation_id: "ws_conv_zip_100" };
    const zip = new AdmZip();
    zip.addFile(
      "Takeout/Gemini in Workspace/Conversation History/chat1.txt",
      Buffer.from(JSON.stringify(wsZipJson), "utf8")
    );
    zip.addFile("Takeout/Gemini in Workspace/Conversation History/chart.png", pngBytes);

    const zipPath = path.join(rootDir, "takeout-workspace.zip");
    zip.writeZip(zipPath);

    const zipReport = await importArchiveFile(storage, zipPath, "takeout-workspace.zip", "auto", "default", "", { vaultRaw: false });
    assert.equal(zipReport.created, 1);

    convs = storage.listConversations({ platform: "gemini", limit: 10 }).items;
    const zipConv = convs.find((c) => c.external_id === "gemini_ws_ws_conv_zip_100")!;
    assert.ok(zipConv, "ZIP Gemini in Workspace conversation must exist");
    detail = storage.getConversation(zipConv.id)!;
    assert.equal(detail.messages.length, 4);
    assert.equal(detail.messages[2].attachments.length, 1, "Sibling chart.png should attach to turn 2 user message");
    assert.equal(detail.messages[2].attachments[0].mime, "image/png");

    // 3) Real Google Takeout single-sided schema: inner turn_index, turn_last_modified, display_text citations, sibling image ID
    const realWorkspaceJson = {
      creation_time: "2026-06-15T08:24:46.231599+00:00",
      title: "這兩段再說什麼",
      conversation_turns: [
        {
          system_turn: {
            citations: [
              {
                display_text: "Why I Love Genshin Impact",
                url: "https://docs.google.com/presentation/d/genshin123/edit",
              },
            ],
            images: ["conversation_1781511886_turn_1_images_0"],
            text: [{ data: "這兩段主要在介紹提瓦特的音樂主題。" }],
            turn_index: 1,
            turn_last_modified: "2026-06-15T08:24:48.000000+00:00",
          },
        },
        {
          user_turn: {
            prompt: "這兩段再說什麼",
            turn_index: 0,
            turn_last_modified: "2026-06-15T08:24:46.231599+00:00",
          },
        },
      ],
    };

    const realZip = new AdmZip();
    realZip.addFile(
      "Takeout/Gemini in Workspace/Conversation History/real_chat.txt",
      Buffer.from(JSON.stringify(realWorkspaceJson), "utf8")
    );
    realZip.addFile(
      "Takeout/Gemini in Workspace/Conversation History/conversation_1781511886_turn_1_images_0.png",
      pngBytes
    );
    const realZipPath = path.join(rootDir, "takeout-workspace-real.zip");
    realZip.writeZip(realZipPath);

    const realReport = await importArchiveFile(storage, realZipPath, "takeout-workspace-real.zip", "auto", "default", "", {
      vaultRaw: false,
    });
    assert.equal(realReport.created, 1);

    convs = storage.listConversations({ platform: "gemini", limit: 10 }).items;
    const realConv = convs.find((c) => c.title === "這兩段再說什麼")!;
    assert.ok(realConv, "Real single-sided Workspace conversation must exist");
    const realDetail = storage.getConversation(realConv.id)!;
    assert.equal(realDetail.messages.length, 2, "Single-sided user_turn + system_turn sorted by inner turn_index");
    assert.equal(realDetail.messages[0].role, "user");
    assert.equal(realDetail.messages[0].content_md, "這兩段再說什麼");
    assert.ok(
      realDetail.messages[0].created_at.includes("2026-06-15T16:24:46") ||
        realDetail.messages[0].created_at.includes("2026-06-15T08:24:46"),
      `Expected user turn_last_modified timestamp, got ${realDetail.messages[0].created_at}`
    );
    assert.equal(realDetail.messages[1].role, "assistant");
    assert.ok(realDetail.messages[1].content_md.includes("提瓦特的音樂主題"));
    assert.ok(
      realDetail.messages[1].created_at.includes("2026-06-15T16:24:48") ||
        realDetail.messages[1].created_at.includes("2026-06-15T08:24:48"),
      `Expected system turn_last_modified timestamp, got ${realDetail.messages[1].created_at}`
    );
    assert.ok(
      realDetail.messages[1].citations?.some(
        (c) => c.title === "Why I Love Genshin Impact" && c.url === "https://docs.google.com/presentation/d/genshin123/edit"
      ),
      `Expected citation display_text title, got ${JSON.stringify(realDetail.messages[1].citations)}`
    );
    assert.equal(realDetail.messages[1].attachments.length, 1, "Sibling image by ID without extension must attach");
    assert.equal(realDetail.messages[1].attachments[0].mime, "image/png");

    storage.close();
  });

  it("Google AI Mode Regression: collectGoogleAiSidebarThreads ignores top nav /webhp/source=lnms tabs, inert & notebook buttons; adapter handles mtid & data-scope-id='turn'", () => {
    // 1) Simulate Google AI Mode DOM where top [role="navigation"] has "全部" (/search?...source=lnms... -> /webhp)
    //    and sidebar has inert/empty/notebook buttons plus 1 real visible thread button
    const makeMockEl = (opts: {
      tagName?: string;
      href?: string;
      textContent?: string;
      ariaLabel?: string;
      threadId?: string;
      journeyId?: string;
      rect?: { left: number; top?: number; width: number; height: number };
      inertAncestor?: boolean;
      ariaHidden?: string;
    }) => ({
      tagName: opts.tagName || "BUTTON",
      nodeType: 1,
      textContent: opts.textContent ?? "",
      getAttribute: (name: string) => {
        if (name === "href") return opts.href ?? "";
        if (name === "aria-label") return opts.ariaLabel ?? "";
        if (name === "data-thread-id") return opts.threadId ?? "";
        if (name === "data-journey-id") return opts.journeyId ?? "";
        if (name === "aria-hidden") return opts.ariaHidden ?? "";
        return "";
      },
      hasAttribute: (name: string) => {
        if (name === "data-journey-id") return Boolean(opts.journeyId);
        if (name === "data-thread-id") return opts.threadId !== undefined;
        return false;
      },
      closest: (sel: string) => {
        if (sel.includes("[inert]") && opts.inertAncestor) return {};
        if (sel.includes("a[href]") && (opts.tagName === "A" || opts.href)) {
          return { getAttribute: (n: string) => (n === "href" ? opts.href || "" : "") };
        }
        return null;
      },
      querySelector: () => null,
      getBoundingClientRect: () => opts.rect || { left: 9, top: 472, width: 237, height: 40 },
    });

    const topAllTabVisible = makeMockEl({
      tagName: "A",
      href: "/search?sca_esv=fa2e&aep=11&prmd=ivns&sxsrf=abc:123&source=lnms&sa=X&ved=2ahUKEw0pQJegQIChAF",
      textContent: "全部",
      rect: { left: 133, top: 26, width: 52, height: 48 },
    });
    const topAllTabCollapsed = makeMockEl({
      tagName: "A",
      href: "https://www.google.com/webhp?sca_esv=fa2e&aep=11&source=lnms&sa=X&ved=2ahUKEw0pQJegQIChAF",
      textContent: "全部",
      rect: { left: 0, top: 0, width: 0, height: 0 },
    });
    const bareAiModeTab = makeMockEl({
      tagName: "A",
      href: "/search?udm=50&aep=11",
      textContent: "AI 模式",
      rect: { left: 64, top: 26, width: 69, height: 48 },
    });
    const emptyThreadHidden = makeMockEl({
      tagName: "BUTTON",
      threadId: "",
      textContent: "",
      rect: { left: 0, top: 0, width: 0, height: 0 },
    });
    const inertThread = makeMockEl({
      tagName: "BUTTON",
      threadId: "inert-thread-999",
      textContent: "Collapsed Inert Thread",
      rect: { left: 0, top: 0, width: 0, height: 0 },
      inertAncestor: true,
    });
    const notebookBtn = makeMockEl({
      tagName: "BUTTON",
      journeyId: "nb-123",
      textContent: "Untitled notebook",
      rect: { left: 9, top: 340, width: 242, height: 40 },
    });
    const closeSidebarBtn = makeMockEl({
      tagName: "BUTTON",
      ariaLabel: "關閉側欄",
      textContent: "",
      rect: { left: 209, top: 26, width: 40, height: 48 },
    });
    const realThreadBtn = makeMockEl({
      tagName: "BUTTON",
      threadId: "2LsUa7jUC924vr0P5tSx0QM",
      ariaLabel: "細胞發炎實驗判斷標準，第 1 項 (共 290 項)",
      textContent: "細胞發炎實驗判斷標準",
      rect: { left: 9, top: 472, width: 237, height: 40 },
    });
    const legacyThreadLink = makeMockEl({
      tagName: "A",
      href: "/search?udm=50&q=Quantum+Computing&mtid=legacy-thread-1",
      textContent: "Quantum Computing",
      rect: { left: 12, top: 520, width: 210, height: 36 },
    });

    // Case A: Closed sidebar with only top nav tabs -> MUST return [] (never click "全部" / webhp!)
    const closedDoc = {
      querySelectorAll: () => [
        topAllTabVisible,
        topAllTabCollapsed,
        bareAiModeTab,
        emptyThreadHidden,
        inertThread,
        notebookBtn,
        closeSidebarBtn,
      ],
    };
    assert.deepEqual(contentCore.collectGoogleAiSidebarThreads(closedDoc), []);

    // Case B: Open sidebar -> returns ONLY real threads, ignoring top nav, hidden 0x0, inert, notebooks, and UI controls
    const openDoc = {
      querySelectorAll: () => [
        topAllTabVisible,
        topAllTabCollapsed,
        bareAiModeTab,
        emptyThreadHidden,
        inertThread,
        notebookBtn,
        closeSidebarBtn,
        realThreadBtn,
        legacyThreadLink,
      ],
    };
    const collected = contentCore.collectGoogleAiSidebarThreads(openDoc);
    assert.equal(collected.length, 2);
    assert.equal(collected[0].threadId, "2LsUa7jUC924vr0P5tSx0QM");
    assert.equal(collected[0].label, "細胞發炎實驗判斷標準");
    assert.equal(collected[1].label, "Quantum Computing");

    // 2) resolveStableGoogleAiId: supports mtid=, aria-current="true", and does NOT steal sidebar thread #1 on landing page
    assert.equal(
      registry.resolveStableGoogleAiId(
        "https://www.google.com/search?udm=50&atvm=2&mtid=2LsUa7jUC924vr0P5tSx0QM&q=ignored",
        [],
        null
      ),
      "gai_t_2LsUa7jUC924vr0P5tSx0QM"
    );

    const landingDocWithHiddenSidebar = {
      querySelector: () => null,
      querySelectorAll: () => [
        {
          getAttribute: (a: string) => (a === "data-thread-id" ? "2LsUa7jUC924vr0P5tSx0QM" : ""),
          closest: (sel: string) => (sel.includes("threads-list-root") ? {} : null),
        },
      ],
    };
    const landingId = registry.resolveStableGoogleAiId(
      "https://www.google.com/search?udm=50&aep=11",
      [],
      landingDocWithHiddenSidebar
    );
    assert.notEqual(landingId, "gai_t_2LsUa7jUC924vr0P5tSx0QM", "Landing page must NOT steal sidebar thread #1 ID");

    // 3) inspectSidebarState skips [inert] drawers
    const gaiAdapter = registry.getAdapterForUrl("https://www.google.com/search?udm=50&aep=11");
    assert.ok(gaiAdapter);
    const inertSidebarDoc = {
      querySelectorAll: (sel: string) =>
        sel.includes("threads-list-root")
          ? [
              {
                getAttribute: () => "",
                hasAttribute: (a: string) => a === "inert",
                closest: () => ({}),
                getBoundingClientRect: () => ({ width: 260, height: 500 }),
              },
            ]
          : [],
    };
    const snap = registry.extractSidebarSnapshot(gaiAdapter, inertSidebarDoc);
    assert.equal(snap.is_collapsed, true);
    assert.equal(snap.sidebar_complete, false);

    // 4) google_ai.extractMessages splits [data-scope-id='turn'] into user + assistant and skips blank udm=50&aep=11 home
    const prevDocument = (globalThis as Record<string, unknown>).document;
    const prevLocation = (globalThis as Record<string, unknown>).location;
    try {
      (globalThis as Record<string, unknown>).location = { href: "https://www.google.com/search?udm=50&aep=11" };
      (globalThis as Record<string, unknown>).document = {
        title: "Google 搜尋",
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      const blankMsgs = gaiAdapter.extractMessages((el: { textContent?: string }) => ({
        markdown: el?.textContent || "明修，你好！想討論什麼？",
        images: [],
        files: [],
      }));
      assert.deepEqual(blankMsgs, [], "Blank Google AI Mode landing page must not be archived as a chat");

      const userChild = { textContent: "Explain LPS baseline", getAttribute: () => "", querySelector: () => null, closest: () => null };
      const aimcChild = { textContent: "LPS induces inflammatory cytokines.", getAttribute: () => "", querySelector: () => null, closest: () => null };
      const turnContainer = {
        getAttribute: () => "",
        hasAttribute: () => false,
        children: [userChild, aimcChild],
        querySelector: () => null,
        querySelectorAll: (sel: string) => {
          if (sel === "[data-subtree='aimc']") return [aimcChild];
          if (sel.includes("[data-rfsp]")) return [userChild];
          return [];
        },
      };

      (globalThis as Record<string, unknown>).location = {
        href: "https://www.google.com/search?udm=50&mtid=2LsUa7jUC924vr0P5tSx0QM&q=Explain+LPS+baseline",
      };
      (globalThis as Record<string, unknown>).document = {
        title: "細胞發炎實驗判斷標準 - Google Search",
        querySelector: () => null,
        querySelectorAll: (sel: string) => (sel.includes("data-scope-id='turn'") ? [turnContainer] : []),
      };
      const splitMsgs = gaiAdapter.extractMessages((el: { textContent?: string }) => ({
        markdown: el?.textContent || "",
        images: [],
        files: [],
      }));
      assert.equal(splitMsgs.length, 2);
      assert.equal(splitMsgs[0].role, "user");
      assert.equal(splitMsgs[0].content, "Explain LPS baseline");
      assert.equal(splitMsgs[1].role, "assistant");
      assert.equal(splitMsgs[1].content, "LPS induces inflammatory cytokines.");
    } finally {
      if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDocument;
      if (prevLocation === undefined) delete (globalThis as Record<string, unknown>).location;
      else (globalThis as Record<string, unknown>).location = prevLocation;
    }
  });
});

describe("ChatGPT Official Export ZIP (.dat assets, sharded JSONs, thoughts, metadata.attachments, library_files)", () => {
  it("resolves .dat attachments via conversation_asset_file_names + magic bytes, merges thoughts, recovers library_files, and survives DB rebuild", async () => {
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64"
    );
    const jpgBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("FAKEJPGDATA")]);
    const pdfBytes = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "latin1");
    const wavBytes = Buffer.concat([
      Buffer.from("RIFF"),
      Buffer.from([0x24, 0x00, 0x00, 0x00]),
      Buffer.from("WAVEfmt "),
      Buffer.from([0x10, 0x00, 0x00, 0x00]),
    ]);
    const docxZip = new AdmZip();
    docxZip.addFile("[Content_Types].xml", Buffer.from("<Types></Types>", "utf8"));
    docxZip.addFile("word/document.xml", Buffer.from("<w:document></w:document>", "utf8"));
    const docxBytes = docxZip.toBuffer();

    const convShard0 = [
      {
        id: "cgpt-shard-conv-1",
        conversation_id: "cgpt-shard-conv-1",
        title: "ChatGPT Multimodal + Thoughts + Docs",
        create_time: 1794725000,
        update_time: 1794726400,
        default_model_slug: "gpt-6",
        current_node: "a_img_empty",
        mapping: {
          root: { id: "root", parent: null, children: ["u1"], message: null },
          u1: {
            id: "u1",
            parent: "root",
            children: ["t1"],
            message: {
              id: "u1",
              author: { role: "user" },
              create_time: 1794725100,
              metadata: {
                attachments: [
                  {
                    id: "file-img-1",
                    name: "photo.png",
                    mime_type: "image/png",
                  },
                  {
                    id: "file_doc_docx",
                    name: "會議紀錄.docx",
                    mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                  },
                  {
                    id: "file_doc_pdf",
                    name: "論文草稿.pdf",
                    mime_type: "application/pdf",
                  },
                ],
              },
              content: {
                content_type: "multimodal_text",
                parts: [
                  { content_type: "image_asset_pointer", asset_pointer: "file-service://file-img-1" },
                  { content_type: "image_asset_pointer", asset_pointer: "file-service://file-noext-jpg" },
                  {
                    content_type: "real_time_user_audio_video_asset_pointer",
                    audio_asset_pointer: {
                      content_type: "audio_asset_pointer",
                      asset_pointer: "sediment://file_voice_wav",
                      format: "wav",
                    },
                  },
                  { content_type: "audio_transcription", direction: "in", text: "請幫我分析這幾份檔案" },
                ],
              },
            },
          },
          t1: {
            id: "t1",
            parent: "u1",
            children: ["r1"],
            message: {
              id: "t1",
              author: { role: "assistant" },
              create_time: 1794725110,
              metadata: { model_slug: "gpt-6" },
              content: {
                content_type: "thoughts",
                thoughts: [{ summary: "檢查圖片與附件", content: "先檢視圖片與文件結構。", finished: true }],
              },
            },
          },
          r1: {
            id: "r1",
            parent: "t1",
            children: ["a1"],
            message: {
              id: "r1",
              author: { role: "assistant" },
              create_time: 1794725120,
              metadata: { model_slug: "gpt-6" },
              content: { content_type: "reasoning_recap", content: "已思考 10 秒鐘" },
            },
          },
          a1: {
            id: "a1",
            parent: "r1",
            children: ["u2"],
            message: {
              id: "a1",
              author: { role: "assistant" },
              create_time: 1794725121,
              metadata: { model_slug: "gpt-6" },
              content: { content_type: "text", parts: ["已完成分析並產生說明。"] },
            },
          },
          u2: {
            id: "u2",
            parent: "a1",
            children: ["a_img_empty"],
            message: {
              id: "u2",
              author: { role: "user" },
              create_time: 1794726350,
              content: { content_type: "text", parts: ["請生成一張示意圖"] },
            },
          },
          a_img_empty: {
            id: "a_img_empty",
            parent: "u2",
            children: [],
            message: {
              id: "a_img_empty",
              author: { role: "assistant" },
              create_time: 1794726387,
              metadata: { model_slug: "gpt-6" },
              content: { content_type: "text", parts: [""] },
            },
          },
        },
      },
    ];

    const convShard1 = [
      {
        id: "cgpt-shard-conv-2",
        conversation_id: "cgpt-shard-conv-2",
        title: "Second Shard Conversation",
        create_time: 1794727000,
        update_time: 1794727050,
        current_node: "s2_u1",
        mapping: {
          s2_u1: {
            id: "s2_u1",
            parent: null,
            children: [],
            message: {
              id: "s2_u1",
              author: { role: "user" },
              create_time: 1794727001,
              content: { content_type: "text", parts: ["Second shard hello"] },
            },
          },
        },
      },
    ];

    const assetFileNames = {
      "file-img-1.dat": "f8b07f65-photo.png",
      "file-noext-jpg.dat": "6ec7c94a-extensionless-id",
      "file_doc_docx.dat": "會議紀錄.docx",
      "file_doc_pdf.dat": "論文草稿.pdf",
      "file_voice_wav.dat": "cgpt-shard-conv-1/audio/voice_note.wav",
    };

    const libraryFiles = [
      {
        file_id: "file_gen_orphan_png",
        file_name: "生成示意圖.png",
        mime_type: "image/png",
        origination_thread_id: "cgpt-shard-conv-1",
        origination_message_id: null,
        created_at: new Date(1794726390 * 1000).toISOString(),
      },
      {
        file_id: "file_deleted_thread",
        file_name: "deleted_chat_asset.png",
        mime_type: "image/png",
        origination_thread_id: null,
        origination_message_id: null,
        created_at: new Date(1794720000 * 1000).toISOString(),
      },
    ];

    const exportZip = new AdmZip();
    exportZip.addFile("conversations-000.json", Buffer.from(JSON.stringify(convShard0), "utf8"));
    exportZip.addFile("conversations-001.json", Buffer.from(JSON.stringify(convShard1), "utf8"));
    exportZip.addFile("conversation_asset_file_names.json", Buffer.from(JSON.stringify(assetFileNames), "utf8"));
    exportZip.addFile("library_files.json", Buffer.from(JSON.stringify(libraryFiles), "utf8"));
    exportZip.addFile("message_feedback.json", Buffer.from(JSON.stringify([{ id: "fb1" }]), "utf8"));
    exportZip.addFile("file-img-1.dat", pngBytes);
    exportZip.addFile("file-noext-jpg.dat", jpgBytes);
    exportZip.addFile("file_doc_docx.dat", docxBytes);
    exportZip.addFile("file_doc_pdf.dat", pdfBytes);
    exportZip.addFile("file_voice_wav.dat", wavBytes);
    exportZip.addFile("file_gen_orphan_png.dat", pngBytes);
    exportZip.addFile("file_deleted_thread.dat", jpgBytes);

    const dir = makeTempDir("ai-archive-cgpt-dat-");
    const storage = new ArchiveStorage({ archive_dir: dir, keep_original_images: true, convert_images_to_webp: true });

    // Test explicit platformHint="chatgpt" too: metadata arrays must NOT inflate skipped count
    const imp = await importArchiveBytes(storage, "chatgpt_export.zip", exportZip.toBuffer(), "chatgpt", "wumingxiu");
    assert.equal(imp.created, 2);
    assert.equal(imp.skipped, 0);
    assert.deepEqual(imp.platforms_detected, ["chatgpt"]);

    const listed = storage.listConversations({ platform: "chatgpt", account_id: "wumingxiu" });
    assert.equal(listed.total, 2);
    const c1Meta = listed.items.find((it) => it.external_id === "cgpt-shard-conv-1")!;
    const c1 = storage.getConversation(c1Meta.id)!;

    // 4 logical messages: u1 (with 5 unique attachments), a1 (with merged Thinking), u2, a_img_empty (with recovered generated image!)
    assert.equal(c1.messages.length, 4);

    // u1 attachments: deduplicated file-img-1 + noext jpg + wav + docx + pdf
    const u1Atts = c1.messages[0].attachments;
    assert.equal(u1Atts.length, 5, `Expected 5 attachments on u1, got ${JSON.stringify(u1Atts)}`);
    assert.ok(u1Atts.every((a) => !a.relpath.endsWith(".dat")), "No stored asset may retain .dat extension");
    const mimes = u1Atts.map((a) => a.mime).sort();
    assert.deepEqual(mimes, [
      "application/pdf",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "audio/wav",
      "image/jpeg",
      "image/png",
    ]);
    assert.ok(u1Atts.some((a) => a.relpath.endsWith(".png") && a.alt === "f8b07f65-photo.png"));
    assert.ok(u1Atts.some((a) => a.relpath.endsWith(".jpg")));
    assert.ok(u1Atts.some((a) => a.relpath.endsWith(".docx") && a.alt === "會議紀錄.docx"));
    assert.ok(u1Atts.some((a) => a.relpath.endsWith(".pdf") && a.alt === "論文草稿.pdf"));
    assert.ok(u1Atts.some((a) => a.relpath.endsWith(".wav") && a.alt === "voice_note.wav"));
    assert.ok(c1.messages[0].content_md.includes("請幫我分析這幾份檔案"));

    // a1 contains merged thoughts + reasoning_recap
    assert.ok(c1.messages[1].content_md.includes("<details><summary>Thinking (已思考 10 秒鐘)</summary>"));
    assert.ok(c1.messages[1].content_md.includes("先檢視圖片與文件結構。"));
    assert.ok(c1.messages[1].content_md.includes("已完成分析並產生說明。"));

    // a_img_empty recovered generated PNG from library_files.json!
    assert.equal(c1.messages[3].role, "assistant");
    assert.equal(c1.messages[3].attachments.length, 1);
    assert.equal(c1.messages[3].attachments[0].alt, "生成示意圖.png");
    assert.ok(c1.messages[3].attachments[0].relpath.endsWith(".png"));

    // Rebuild verification succeeds cleanly
    const verifyRes = await verifyArchiveRebuild(storage);
    assert.equal(verifyRes.ok, true, `Rebuild verification failed: ${verifyRes.mismatches.join("; ")}`);

    storage.close();
  });
});

describe("Windows Autostart Scripts & Extension POST Auth Bootstrap", () => {
  it("supports POST /api/auth/token for Chrome MV3 extension origin pinning and preserves auth failures in background.js", async () => {
    const rootDir = makeTempDir("ai-archive-post-auth-");
    const cfg = createDefaultConfig();
    cfg.archive_dir = path.join(rootDir, "archive");
    cfg.require_api_token = true;
    cfg.desktop_watch_enabled = false;
    cfg.allowed_extension_ids = [];
    cfg.auto_pin_first_extension = true;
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
      // 1) POST /api/auth/token without Origin -> 403
      const noOrigin = await fetch(`${base}/api/auth/token`, { method: "POST" });
      assert.equal(noOrigin.status, 403);

      // 2) POST /api/auth/token from extension origin -> 200 & pins extension ID
      const extPost = await fetch(`${base}/api/auth/token`, {
        method: "POST",
        headers: { Origin: "chrome-extension://jipigemooapbapmlenmmcnagodhfjpog" },
      });
      assert.equal(extPost.status, 200);
      const extPostJson = (await extPost.json()) as { api_token: string; pinned_extension_id: string };
      assert.equal(extPostJson.api_token, cfg.api_token);
      assert.equal(extPostJson.pinned_extension_id, "jipigemooapbapmlenmmcnagodhfjpog");

      // 3) Second extension ID blocked on POST /api/auth/token
      const otherExt = await fetch(`${base}/api/auth/token`, {
        method: "POST",
        headers: { Origin: "chrome-extension://otherext22222222" },
      });
      assert.equal(otherExt.status, 403);

      // 4) background.js uses POST /api/auth/token, preserves 403 over unreachable fallback, and flushes queue
      const memStorage: Record<string, unknown> = {
        apiBase: base,
        apiToken: "",
        cachedTokens: {},
        offlineQueue: [
          {
            platform: "google_ai",
            external_id: "queued-1",
            title: "Queued Recovery Test",
            messages: [{ role: "user", content: "Recovered offline message" }],
          },
        ],
      };

      const prevChrome = (globalThis as Record<string, unknown>).chrome;
      const prevFetch = globalThis.fetch;
      const seenAuthMethods: string[] = [];
      try {
        (globalThis as Record<string, unknown>).chrome = {
          storage: {
            local: {
              get: async (defaults: Record<string, unknown>) => {
                const out: Record<string, unknown> = {};
                for (const [k, v] of Object.entries(defaults || {})) {
                  out[k] = k in memStorage ? memStorage[k] : v;
                }
                return out;
              },
              set: async (patch: Record<string, unknown>) => {
                Object.assign(memStorage, patch);
              },
            },
          },
          action: { setBadgeText: () => {}, setBadgeBackgroundColor: () => {} },
        };

        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const urlStr = String(input);
          if (urlStr.endsWith("/api/auth/token")) {
            seenAuthMethods.push((init?.method || "GET").toUpperCase());
            return prevFetch(urlStr, {
              ...init,
              headers: {
                ...(init?.headers as Record<string, string> | undefined),
                Origin: "chrome-extension://jipigemooapbapmlenmmcnagodhfjpog",
              },
            });
          }
          return prevFetch(input, init);
        }) as typeof fetch;

        const flushRes = await bgQueue.flushOfflineQueue();
        assert.deepEqual(seenAuthMethods, ["POST"]);
        assert.equal(flushRes.flushed, 1);
        assert.equal(flushRes.remaining, 0);
        assert.equal(storage.listConversations({ platform: "google_ai" }).total, 1);

        // Unauthorized extension error (403 on primary base) must NOT be overwritten by unreachable fallback (3000)
        memStorage.apiBase = "";
        memStorage.cachedTokens = {};
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const urlStr = String(input);
          if (urlStr.startsWith("http://127.0.0.1:18765/api/auth/token")) {
            return new Response(JSON.stringify({ detail: "Blocked extension" }), {
              status: 403,
              headers: { "Content-Type": "application/json" },
            });
          }
          throw new Error("ECONNREFUSED");
        }) as typeof fetch;

        await assert.rejects(
          () => bgQueue.postJsonToDaemon("/api/ingest", { platform: "google_ai", messages: [] }),
          (err: Error & { httpStatus?: number; authFailed?: boolean }) =>
            err.httpStatus === 403 && err.authFailed === true
        );
      } finally {
        globalThis.fetch = prevFetch;
        if (prevChrome === undefined) delete (globalThis as Record<string, unknown>).chrome;
        else (globalThis as Record<string, unknown>).chrome = prevChrome;
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      storage.close();
    }

    // 5) Autostart batch & tray script safety checks
    const bat = fs.readFileSync(path.join(PROJECT_ROOT, "install_autostart.bat"), "utf8");
    assert.equal(bat.includes("schtasks /Create"), false, "Must not use schtasks /Create (Access is denied without admin)");
    assert.equal(bat.includes("Register-ScheduledTask"), true);
    assert.equal(bat.includes("HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run"), true);
    assert.equal(bat.includes("ExecutionTimeLimit ([TimeSpan]::Zero)"), true);

    const trayPs1 = fs.readFileSync(path.join(PROJECT_ROOT, "tray_daemon.ps1"), "utf8");
    assert.equal(trayPs1.includes("Test-ArchiveHealth"), true);
    assert.equal(trayPs1.includes("param([string]$ProjectDir"), true);
  });
});

describe("Desktop Watchers (Antigravity transcript.jsonl & Cursor cursorDiskKV)", () => {
  it("scans Antigravity brain transcripts + summaries (skipping subagents) and Cursor composerData/bubbleId", async () => {
    const archiveDir = makeTempDir("ai-archive-desktop-scan-");
    const agDir = makeTempDir("ai-archive-ag-src-");
    const cursorDir = makeTempDir("ai-archive-cursor-src-");

    // 1) Antigravity conversation_summaries.db + main conv + subagent conv
    const sdb = new DatabaseSync(path.join(agDir, "conversation_summaries.db"));
    sdb.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, parent_conversation_id TEXT);");
    sdb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?)").run("ag-main-1", "Antigravity Real Title", "");
    sdb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?)").run("ag-sub-1", "Subagent Task", "ag-main-1");
    sdb.close();

    const mainLogDir = path.join(agDir, "brain", "ag-main-1", ".system_generated", "logs");
    fs.mkdirSync(mainLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(mainLogDir, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", step_index: 0, created_at: "2026-12-06T01:00:00Z", content: "請檢查設定" }),
        JSON.stringify({ type: "USER_INPUT", source: "SYSTEM_TRIGGER", step_index: 1, created_at: "2026-12-06T01:00:01Z", content: "ignored internal trigger" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 2, created_at: "2026-12-06T01:00:05Z", truncated_fields: ["content"], content: "truncated..." }),
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      path.join(mainLogDir, "transcript_full.jsonl"),
      JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 2, created_at: "2026-12-06T01:00:05Z", content: "完整規劃回覆內容" }) + "\n",
      "utf8"
    );
    fs.writeFileSync(path.join(agDir, "brain", "ag-main-1", "notes.md"), "Artifact summary", "utf8");

    const subLogDir = path.join(agDir, "brain", "ag-sub-1", ".system_generated", "logs");
    fs.mkdirSync(subLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(subLogDir, "transcript.jsonl"),
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", step_index: 0, content: "Subagent brief must be skipped" }) + "\n",
      "utf8"
    );

    // 2) Cursor state.vscdb with cursorDiskKV composerData:* + bubbleId:*
    const cGlobal = path.join(cursorDir, "globalStorage");
    fs.mkdirSync(cGlobal, { recursive: true });
    const cdb = new DatabaseSync(path.join(cGlobal, "state.vscdb"));
    cdb.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB); CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value BLOB);");
    cdb.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
      "composerData:comp-1",
      JSON.stringify({
        name: "Cursor Composer Test",
        createdAt: 1765000000000,
        fullConversationHeadersOnly: [{ bubbleId: "b1" }, { bubbleId: "b2" }],
      })
    );
    cdb.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
      "bubbleId:comp-1:b1",
      JSON.stringify({ type: 1, text: "Refactor helper", timestamp: 1765000001000 })
    );
    cdb.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
      "bubbleId:comp-1:b2",
      JSON.stringify({ type: 2, text: "Done:", codeBlocks: [{ languageId: "ts", content: "export const ok = true;" }] })
    );
    cdb.close();

    const storage = new ArchiveStorage({ archive_dir: archiveDir });
    const agRes = await scanAntigravity(storage, agDir);
    assert.equal(agRes.status, "ok");
    assert.equal(agRes.created, 1);

    const curRes = await scanCursor(storage, cursorDir);
    assert.equal(curRes.status, "ok");
    assert.equal(curRes.created, 1);

    const agConvs = storage.listConversations({ platform: "antigravity" });
    assert.equal(agConvs.total, 1);
    const agDetail = storage.getConversation(agConvs.items[0].id)!;
    assert.equal(agDetail.title, "Antigravity Real Title");
    assert.equal(agDetail.messages.length, 3);
    assert.equal(agDetail.messages[1].content_md, "完整規劃回覆內容");
    assert.ok(agDetail.messages[2].content_md.includes("Artifact summary"));

    const curConvs = storage.listConversations({ platform: "cursor" });
    assert.equal(curConvs.total, 1);
    const curDetail = storage.getConversation(curConvs.items[0].id)!;
    assert.equal(curDetail.title, "Cursor Composer Test");
    assert.equal(curDetail.messages.length, 2);
    assert.ok(curDetail.messages[1].content_md.includes("export const ok = true;"));

    storage.close();
  });

  it("caches unchanged desktop sources in DesktopWatcherManager and skips Antigravity internal dirs", async () => {
    const archiveDir = makeTempDir("ai-archive-desktop-cache-");
    const agDir = makeTempDir("ai-archive-ag-cache-src-");
    const cursorDir = makeTempDir("ai-archive-cursor-cache-src-");
    const emptyCodexDir = makeTempDir("ai-archive-codex-empty-");
    const emptyCopilotDir = makeTempDir("ai-archive-copilot-empty-");

    // Put noisy JSON files inside internal Antigravity dirs that must be ignored
    for (const internalDir of ["cache", "builtin", "mcp"]) {
      const p = path.join(agDir, internalDir);
      fs.mkdirSync(p, { recursive: true });
      fs.writeFileSync(path.join(p, "ignored.json"), JSON.stringify({ messages: [{ role: "user", content: "noise" }] }), "utf8");
    }

    const logDir = path.join(agDir, "brain", "ag-cache-1", ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const transcriptFile = path.join(logDir, "transcript.jsonl");
    fs.writeFileSync(
      transcriptFile,
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", step_index: 0, created_at: "2026-12-06T02:00:00Z", content: "First question" }) + "\n",
      "utf8"
    );

    const cGlobal = path.join(cursorDir, "globalStorage");
    fs.mkdirSync(cGlobal, { recursive: true });
    const cdb = new DatabaseSync(path.join(cGlobal, "state.vscdb"));
    cdb.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB); CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value BLOB);");
    cdb.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
      "composerData:c-cache",
      JSON.stringify({ name: "Cache Composer", fullConversationHeadersOnly: [{ bubbleId: "b1" }] })
    );
    cdb.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
      "bubbleId:c-cache:b1",
      JSON.stringify({ type: 1, text: "Hello Cursor" })
    );
    cdb.close();

    const storage = new ArchiveStorage({ archive_dir: archiveDir });
    const cfg = createDefaultConfig();
    cfg.archive_dir = archiveDir;
    cfg.desktop_paths = {
      antigravity: agDir,
      cursor: cursorDir,
      codex: emptyCodexDir,
      vscode_copilot: emptyCopilotDir,
    };
    cfg.notes_watch_dirs = [];
    const mgr = new DesktopWatcherManager(cfg, storage);

    const first = await mgr.scanAll();
    assert.equal(first.antigravity.created, 1);
    assert.equal(first.cursor.created, 1);
    assert.equal(first.antigravity.scanned_files, 1); // ignored.json under cache/builtin/mcp skipped

    // Second pass with unchanged files should use cache cleanly
    const second = await mgr.scanAll();
    assert.equal(second.antigravity.created, 0);
    assert.equal(second.antigravity.updated, 0);
    assert.equal(second.antigravity.unchanged, 1);
    assert.equal(second.cursor.created, 0);
    assert.equal(second.cursor.updated, 0);
    assert.equal(second.cursor.unchanged, 1);

    // Modifying transcript.jsonl invalidates only that Antigravity conversation
    const bumpedTime = new Date(Date.now() + 5000);
    fs.writeFileSync(
      transcriptFile,
      [
        JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", step_index: 0, created_at: "2026-12-06T02:00:00Z", content: "First question" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, created_at: "2026-12-06T02:00:02Z", content: "Updated answer" }),
      ].join("\n") + "\n",
      "utf8"
    );
    fs.utimesSync(transcriptFile, bumpedTime, bumpedTime);

    const third = await mgr.scanAll();
    assert.equal(third.antigravity.updated, 1);
    assert.equal(third.cursor.unchanged, 1);
    assert.equal(third.cursor.updated, 0);

    mgr.stop();
    storage.close();
  });

  it("tracks FTS5 rowids in fts_row_map and cleanly updates drifted unmapped legacy FTS rows", async () => {
    const dir = makeTempDir("ai-archive-fts-rowmap-");
    const storage = new ArchiveStorage({ archive_dir: dir });

    const r1 = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "fts-conv-1",
      title: "AlphaBetaGamma Debug Session",
      messages: [
        { role: "user", content: "OldAlphaToken question 繁體中文測試一" },
        { role: "assistant", content: "Initial reply" },
      ],
    });
    assert.equal(r1.status, "created");

    const r2 = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "fts-conv-2",
      title: "Second Conversation",
      messages: [{ role: "user", content: "Second message content" }],
    });
    assert.equal(r2.status, "created");

    // Update r1 repeatedly; FTS tables must retain exactly 1 row per conversation without stale entries
    await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "fts-conv-1",
      title: "AlphaBetaGamma Debug Session",
      messages: [
        { role: "user", content: "NewOmegaToken question 繁體中文測試二" },
        { role: "assistant", content: "Updated reply" },
      ],
    });

    assert.equal(storage.listConversations({ query: "OldAlphaToken" }).total, 0);
    assert.equal(storage.listConversations({ query: "NewOmegaToken" }).total, 1);
    assert.equal(storage.listConversations({ query: "繁體中文測試一" }).total, 0);
    assert.equal(storage.listConversations({ query: "繁體中文測試二" }).total, 1);

    storage.close();

    // Simulate a legacy unmapped DB where fts_row_map is empty and rowid != conversation_id
    const dbFile = path.join(dir, "archive.db");
    const rawDb = new DatabaseSync(dbFile);
    rawDb.exec("DELETE FROM fts_row_map;");
    rawDb.close();

    const s2 = new ArchiveStorage({ archive_dir: dir });
    await s2.upsertConversation({
      platform: "chatgpt",
      external_id: "fts-conv-1",
      title: "AlphaBetaGamma Renamed Title",
      messages: [
        { role: "user", content: "FinalZetaToken question 繁體中文測試三" },
        { role: "assistant", content: "Final reply" },
      ],
    });

    assert.equal(s2.listConversations({ query: "NewOmegaToken" }).total, 0);
    assert.equal(s2.listConversations({ query: "FinalZetaToken" }).total, 1);
    assert.equal(s2.listConversations({ query: "繁體中文測試二" }).total, 0);
    assert.equal(s2.listConversations({ query: "繁體中文測試三" }).total, 1);

    const rawCheck = new DatabaseSync(dbFile, { readOnly: true });
    const ftsCnt = rawCheck
      .prepare("SELECT COUNT(*) AS cnt FROM conversations_fts WHERE conversation_id = ?")
      .get(r1.conversation_id!) as { cnt: number };
    const triCnt = rawCheck
      .prepare("SELECT COUNT(*) AS cnt FROM conversations_fts_trigram WHERE conversation_id = ?")
      .get(r1.conversation_id!) as { cnt: number };
    const mapRow = rawCheck
      .prepare("SELECT fts_rowid, trigram_rowid FROM fts_row_map WHERE conversation_id = ?")
      .get(r1.conversation_id!) as { fts_rowid: number; trigram_rowid: number } | undefined;
    rawCheck.close();

    assert.equal(ftsCnt.cnt, 1);
    assert.equal(triCnt.cnt, 1);
    assert.ok(mapRow && mapRow.fts_rowid > 0 && mapRow.trigram_rowid > 0);
    s2.close();
  });
});

describe("AI Archive Suite v3.1 — P0/P1/P2/P3 Scale, Importers, Workers, Offline Viewer, OCR, MCP & Embeddings", () => {
  it("P0-1 & P0-2: migrates legacy desktop_poll_interval_sec, enforces loopback embedding URLs, and keeps start_background.vbs logging to logs/daemon.log", () => {
    const tmp = makeTempDir("ai-archive-v31-cfg-");
    const cfgPath = path.join(tmp, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        desktop_poll_interval_sec: 300,
        desktop_scan_interval_sec: 120,
        embedding_endpoint: "https://evil.example.com/v1/embeddings",
      }),
      "utf8"
    );

    const cfg = loadConfig(cfgPath);
    assert.equal(cfg.desktop_scan_interval_sec, 120);
    assert.equal(cfg.mirror_db_policy, "weekly");
    assert.equal(cfg.mirror_prune_orphans, false);
    assert.equal(isLoopbackHttpUrl(cfg.embedding_endpoint), true);
    assert.equal(isLoopbackHttpUrl("http://127.0.0.1:11434/api/embeddings"), true);
    assert.equal(isLoopbackHttpUrl("http://localhost:8080/v1/embeddings"), true);
    assert.equal(isLoopbackHttpUrl("http://[::1]:11434/api/embeddings"), true);
    assert.equal(isLoopbackHttpUrl("http://169.254.169.254/latest/meta-data"), false);
    assert.equal(isLoopbackHttpUrl("https://api.openai.com/v1/embeddings"), false);

    saveConfig(cfg, cfgPath);
    const savedRaw = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    assert.equal("desktop_poll_interval_sec" in savedRaw, false);

    const vbs = fs.readFileSync(path.join(PROJECT_ROOT, "start_background.vbs"), "utf8");
    assert.ok(vbs.includes('"logs"') && vbs.includes('"daemon.log"'));
  });

  it("P0-3: imports Kimi JSON and exposes external IDs for incremental sidebar batch backup", async () => {
    const dir = makeTempDir("ai-archive-v31-kimi-");
    const storage = new ArchiveStorage({ archive_dir: dir, save_raw_json: true });

    const kimiPayload = {
      items: [
        {
          id: "kimi-conv-101",
          name: "Kimi 長文本測試",
          created_at: "2026-06-01T08:00:00Z",
          messages: [
            { id: "km1", role: "user", content: "幫我整理這份研究筆記", created_at: "2026-06-01T08:00:00Z" },
            { id: "km2", role: "assistant", content: "以下是重點整理與摘要。", created_at: "2026-06-01T08:00:05Z" },
          ],
        },
      ],
    };

    const res = await importArchiveBytes(
      storage,
      "kimi_export.json",
      Buffer.from(JSON.stringify(kimiPayload), "utf8"),
      "kimi",
      "work"
    );
    assert.equal(res.created, 1);
    const ids = storage.listExternalIds("kimi", "work");
    assert.deepEqual(ids, ["kimi-conv-101"]);

    const list = storage.listConversations({ platform: "kimi" });
    assert.equal(list.total, 1);
    const detail = storage.getConversation(list.items[0].id)!;
    assert.equal(detail.messages.length, 2);
    assert.equal(detail.messages[1].content_md, "以下是重點整理與摘要。");
    storage.close();
  });

  it("P0-4: splits Meta IG/FB/Messenger cleanly, preserves files/reactions/calls with merge_preserve, and parses non-DM Meta activity", async () => {
    const dir = makeTempDir("ai-archive-v31-meta-");
    const storage = new ArchiveStorage({ archive_dir: dir, save_raw_json: true });

    const zip = new AdmZip();
    const igMsgJson = {
      participants: [{ name: "Alice" }, { name: "Bob" }],
      title: "Bob",
      thread_path: "inbox/bob_12345",
      messages: [
        {
          sender_name: "Alice",
          timestamp_ms: 1740000000000,
          content: "Hey Bob!",
          reactions: [{ reaction: "❤", actor: "Bob" }],
          files: [{ uri: "your_instagram_activity/messages/inbox/bob_12345/files/spec.pdf" }],
        },
        {
          sender_name: "Bob",
          timestamp_ms: 1740000060000,
          call_duration: 185,
          content: "Bob started a video chat",
        },
      ],
    };
    const msgDmJson = {
      participants: [{ name: "Alice" }, { name: "Charlie" }],
      title: "Charlie",
      thread_path: "inbox/charlie_999",
      messages: [
        {
          sender_name: "Charlie",
          timestamp_ms: 1740000100000,
          content: "Messenger message here",
        },
      ],
    };
    const fbCommentsJson = {
      comments_v2: [
        {
          timestamp: 1740000200,
          title: "Alice commented on a post",
          data: [{ comment: { comment: "Great photo!", author: "Alice" } }],
        },
      ],
    };

    zip.addFile(
      "your_instagram_activity/messages/inbox/bob_12345/message_1.json",
      Buffer.from(JSON.stringify(igMsgJson), "utf8")
    );
    zip.addFile(
      "your_instagram_activity/messages/inbox/bob_12345/files/spec.pdf",
      Buffer.from("%PDF-1.4 fake pdf", "utf8")
    );
    zip.addFile(
      "your_facebook_activity/messages/inbox/charlie_999/message_1.json",
      Buffer.from(JSON.stringify(msgDmJson), "utf8")
    );
    zip.addFile(
      "your_facebook_activity/comments_and_reactions/comments.json",
      Buffer.from(JSON.stringify(fbCommentsJson), "utf8")
    );

    const imp = await importArchiveBytes(storage, "meta_export.zip", zip.toBuffer(), "auto", "default", "Alice");
    assert.ok(imp.created >= 3);

    const igList = storage.listConversations({ platform: "instagram" });
    const msgList = storage.listConversations({ platform: "messenger" });
    const fbList = storage.listConversations({ platform: "facebook" });
    assert.equal(igList.total, 1);
    assert.equal(msgList.total, 1);
    assert.equal(fbList.total, 1);

    const igDetail = storage.getConversation(igList.items[0].id)!;
    assert.equal(igDetail.messages.length, 2);
    assert.equal(igDetail.messages[0].role, "user");
    assert.ok(igDetail.messages[0].content_md.includes("❤"));
    assert.ok((igDetail.messages[0].attachments || []).length >= 1);
    assert.ok(igDetail.messages[1].content_md.includes("通話") || igDetail.messages[1].content_md.includes("185") || igDetail.messages[1].content_md.includes("3"));

    // Second partial import with a newer message must preserve earlier messages (merge_preserve)
    const igPart2 = {
      participants: [{ name: "Alice" }, { name: "Bob" }],
      title: "Bob",
      thread_path: "inbox/bob_12345",
      messages: [
        { sender_name: "Bob", timestamp_ms: 1740000300000, content: "Follow-up message!" },
      ],
    };
    const zip2 = new AdmZip();
    zip2.addFile(
      "your_instagram_activity/messages/inbox/bob_12345/message_2.json",
      Buffer.from(JSON.stringify(igPart2), "utf8")
    );
    await importArchiveBytes(storage, "meta_part2.zip", zip2.toBuffer(), "auto", "default", "Alice");
    const igMerged = storage.getConversation(igList.items[0].id)!;
    assert.equal(igMerged.messages.length, 3);
    assert.equal(igMerged.deleted_messages.length, 0);
    storage.close();
  });

  it("P0-5: merges Discord official package with DiscordChatExporter cleanly without deleting other participants", async () => {
    const dir = makeTempDir("ai-archive-v31-discord-");
    const storage = new ArchiveStorage({ archive_dir: dir, save_raw_json: true });

    // 1) Import full DiscordChatExporter JSON first (both Alice & Bob)
    const exporterJson = {
      channel: { id: "987654321", name: "general", category: "DevServer" },
      guild: { id: "111", name: "DevServer" },
      messages: [
        {
          id: "dmsg-2",
          timestamp: "2026-04-01T10:05:00Z",
          author: { name: "Bob", nickname: "Bob" },
          content: "Bob's reply in general",
        },
        {
          id: "dmsg-1",
          timestamp: "2026-04-01T10:00:00Z",
          author: { name: "Alice", nickname: "Alice" },
          content: "Alice's opening question",
        },
      ],
    };
    const r1 = await importArchiveBytes(
      storage,
      "discord_exporter.json",
      Buffer.from(JSON.stringify(exporterJson), "utf8"),
      "discord",
      "default",
      "Alice"
    );
    assert.equal(r1.created, 1);

    // Verify ascending sort order
    const dList = storage.listConversations({ platform: "discord" });
    const d1 = storage.getConversation(dList.items[0].id)!;
    assert.equal(d1.messages[0].content_md, "Alice's opening question");
    assert.equal(d1.messages[1].content_md, "Bob's reply in general");

    // 2) Import Official Discord Package (contains ONLY Alice's own messages + a new Alice msg)
    const offZip = new AdmZip();
    offZip.addFile(
      "messages/c987654321/channel.json",
      Buffer.from(JSON.stringify({ id: "987654321", name: "general", type: 0 }), "utf8")
    );
    offZip.addFile(
      "messages/c987654321/messages.json",
      Buffer.from(
        JSON.stringify([
          { ID: "dmsg-1", Timestamp: "2026-04-01 10:00:00", Contents: "Alice's opening question", Attachments: "" },
          { ID: "dmsg-3", Timestamp: "2026-04-01 10:10:00", Contents: "Alice's later follow-up", Attachments: "" },
        ]),
        "utf8"
      )
    );
    await importArchiveBytes(storage, "discord_official.zip", offZip.toBuffer(), "discord", "default", "Alice");

    const dMerged = storage.getConversation(dList.items[0].id)!;
    assert.equal(dMerged.messages.length, 3, "Bob's message from Exporter MUST be preserved when Official package imports");
    assert.equal(dMerged.deleted_messages.length, 0);
    assert.ok(dMerged.messages.some((m) => m.content_md.includes("Bob's reply")));
    assert.ok(dMerged.messages.some((m) => m.content_md.includes("Alice's later follow-up")));
    storage.close();
  });

  it("P0-6: LINE append_window merges rolling exports, supports manual merge, and protects people.is_self from redaction & reclassifies self", async () => {
    const dir = makeTempDir("ai-archive-v31-line-");
    const storage = new ArchiveStorage({ archive_dir: dir, save_raw_json: true });

    const lineTxt1 = [
      "[LINE] 與王小明的聊天記錄",
      "2026/05/01(五)",
      "09:00\t我的名字\t早安！",
      "09:05\t王小明\t早安，今天開會嗎？",
      "09:10\t王小明\t☎ 通話時間 05:23",
    ].join("\n");
    const imp1 = await importArchiveBytes(
      storage,
      "[LINE] 與王小明的聊天記錄.txt",
      Buffer.from(lineTxt1, "utf8"),
      "line",
      "default"
    );
    assert.equal(imp1.created, 1);

    // Second rolling export only contains newer date window -> MUST append without deleting May 1
    const lineTxt2 = [
      "[LINE] 與王小明的聊天記錄",
      "2026/05/03(日)",
      "14:00\t王小明\t明天見！",
    ].join("\n");
    await importArchiveBytes(
      storage,
      "[LINE] 與王小明的聊天記錄.txt",
      Buffer.from(lineTxt2, "utf8"),
      "line",
      "default"
    );
    const lineList = storage.listConversations({ platform: "line" });
    assert.equal(lineList.total, 1);
    const convA = storage.getConversation(lineList.items[0].id)!;
    assert.equal(convA.messages.length, 4);
    assert.equal(convA.deleted_messages.length, 0);

    // Mark "我的名字" as is_self = true in people directory, and "王小明" as third-party
    const selfPerson = storage.createPerson({
      display_name: "我的名字",
      note: "本人",
      aliases: [{ platform: "line", speaker_name: "我的名字" }],
      is_self: true,
    });
    assert.equal(selfPerson.is_self, true);
    assert.equal(selfPerson.aliases.length, 1);
    assert.equal(selfPerson.aliases[0].speaker_name, "我的名字");
    const otherPerson = storage.createPerson({
      display_name: "王小明",
      note: "同事",
      aliases: [{ platform: "line", speaker_name: "王小明" }, { platform: "discord", speaker_name: "xiaoming_tw" }],
      is_self: false,
    });
    assert.equal(otherPerson.aliases.length, 2);

    // Reclassify self messages across archive
    const reclass = storage.reclassifySelfSpeaker({
      platform: "line",
      speaker_names: ["我的名字"],
      is_self: true,
    });
    assert.ok(reclass.updated_messages >= 1);
    const afterReclass = storage.getConversation(convA.id)!;
    assert.equal(afterReclass.messages[0].role, "user");

    // Privacy redaction MUST NOT redact is_self person's name, while redacting third-party 王小明 & aliases
    const thirdPartyNames = storage.getThirdPartyPrivacyNames();
    assert.ok(thirdPartyNames.includes("王小明"), "Third-party display name must be included");
    assert.ok(thirdPartyNames.includes("xiaoming_tw"), "Third-party alias speaker_name must be included");
    assert.ok(!thirdPartyNames.includes("我的名字"), "is_self person must be excluded from getThirdPartyPrivacyNames()");
    const redacted = redactPrivacyText("我的名字跟王小明 (xiaoming_tw) 說 hello@example.com @alice_dev", {
      thirdPartyNames,
    });
    assert.ok(redacted.includes("我的名字"), "Self name must not be redacted");
    assert.ok(!redacted.includes("王小明"), "Third-party name must be redacted");
    assert.ok(!redacted.includes("xiaoming_tw"), "Third-party alias must be redacted");
    assert.ok(redacted.includes("[PERSON_1]"));
    assert.ok(redacted.includes("[EMAIL]"));
    assert.ok(redacted.includes("[ACCOUNT]"));

    // Manual conversation merge (e.g. friend changed display name -> second LINE file)
    const convBRes = await storage.upsertConversation({
      platform: "line",
      external_id: "line_renamed_friend",
      title: "[LINE] 與小明(新名稱)的聊天記錄",
      source_type: "import",
      messages: [
        { role: "other", speaker: "小明(新名稱)", content: "我換暱稱了", created_at: "2026-05-04T02:00:00Z" },
      ],
    });
    const mergeRes = storage.mergeConversations(convBRes.conversation_id!, convA.id);
    assert.equal(mergeRes.target_id, convA.id);
    assert.equal(mergeRes.source_id, convBRes.conversation_id!);
    assert.equal(storage.getConversation(convA.id)!.messages.length, 5);
    assert.equal(storage.getConversation(convBRes.conversation_id!)!.is_deleted, true);

    storage.close();
  });

  it("P1-1..P1-4: Schema v4 indexed timeline, worker rebuild/integrity, notes stampCache, and mirror DB policy + orphan archive", async () => {
    const rootDir = makeTempDir("ai-archive-v31-p1-");
    const archiveDir = path.join(rootDir, "archive");
    const notesDir = path.join(rootDir, "notes");
    const mirrorDir = path.join(rootDir, "mirror");
    fs.mkdirSync(notesDir, { recursive: true });
    fs.mkdirSync(mirrorDir, { recursive: true });

    const storage = new ArchiveStorage({ archive_dir: archiveDir, save_raw_json: true });
    assert.equal(storage.getStats().schema_version, 4);

    // Seed conversations across channels & dates
    await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "p1-ai-1",
      title: "AI Chat",
      source_type: "web",
      messages: [
        { role: "user", content: "Taipei May 10 question", created_at: "2026-05-10T01:00:00Z" },
      ],
    });
    await storage.upsertConversation({
      platform: "line",
      external_id: "p1-chat-1",
      title: "LINE Chat",
      source_type: "import",
      messages: [
        { role: "other", content: "Taipei May 11 chat", created_at: "2026-05-11T02:00:00Z" },
      ],
    });

    // Channel filter & indexed timeline pagination
    assert.equal(storage.listConversations({ channel_type: "ai" }).total, 1);
    assert.equal(storage.listConversations({ channel_type: "social" }).total, 1);
    const daysPage1 = storage.listTimelineDays({ limit: 1, offset: 0 });
    assert.equal(daysPage1.length, 1);
    assert.equal(storage.countTimelineDays(), 2);

    // P1-3: Notes stampCache skips unchanged files
    const noteFile = path.join(notesDir, "journal.md");
    fs.writeFileSync(noteFile, "# Day 1\nHello personal notes.", "utf8");
    const cache = new Map<string, string>();
    const scan1 = await scanNotesDirectoriesDetailed(storage, [notesDir], cache);
    assert.equal(scan1.created, 1);
    const scan2 = await scanNotesDirectoriesDetailed(storage, [notesDir], cache);
    assert.equal(scan2.created, 0);
    assert.equal(scan2.updated, 0);
    assert.equal(scan2.unchanged, 1);

    // P1-2: Worker-thread integrity check & rebuild verification
    const intRes = await checkIntegrityAsync(storage);
    assert.equal(intRes.ok, true);
    const rebRes = await verifyArchiveRebuildAsync(storage);
    assert.equal(rebRes.ok, true);
    assert.equal(rebRes.live.active_conversations, rebRes.rebuilt.active_conversations);
    assert.ok(rebRes.live.active_conversations >= 2);
    assert.equal(rebRes.live.active_messages, rebRes.rebuilt.active_messages);
    assert.ok(rebRes.live.active_messages >= 2);

    // P1-4: Mirror backup DB policy ("skip" vs "always") + orphan archive (never hard-delete)
    const orphanRel = "stale_orphan_file.txt";
    fs.writeFileSync(path.join(mirrorDir, orphanRel), "old orphan content", "utf8");

    const mSkip = await runDirectoryMirrorBackup(storage, mirrorDir, {
      mirrorDbPolicy: "skip",
      mirrorPruneOrphans: true,
    });
    assert.equal(mSkip.ok, true);
    assert.equal(mSkip.db_snapshot_skipped, true);
    assert.equal(mSkip.archived_orphans, 1);
    assert.equal(fs.existsSync(path.join(mirrorDir, orphanRel)), false);
    const archivedRoot = path.join(mirrorDir, "_archived_removed");
    assert.equal(fs.existsSync(archivedRoot), true);
    const dateSubdirs = fs.readdirSync(archivedRoot);
    assert.ok(dateSubdirs.length >= 1);
    assert.equal(
      fs.readFileSync(path.join(archivedRoot, dateSubdirs[0], orphanRel), "utf8"),
      "old orphan content"
    );

    const mAlways = await runDirectoryMirrorBackup(storage, mirrorDir, {
      mirrorDbPolicy: "always",
      mirrorPruneOrphans: false,
    });
    assert.equal(mAlways.ok, true);
    assert.equal(mAlways.db_snapshot_skipped, false);
    assert.equal(fs.existsSync(path.join(mirrorDir, "archive.db")), true);
    assert.equal(fs.existsSync(path.join(mirrorDir, "offline_viewer.html")), true, "Mirror backup must automatically refresh and copy offline_viewer.html");

    storage.close();
  });

  it("P3-1..P3-6: Offline Viewer, OCR extraction, MCP server, Local Embeddings/Hybrid Search, Calendar .ics, Decrypt Drill & Analytics APIs", async () => {
    const rootDir = makeTempDir("ai-archive-v31-p3-");
    const archiveDir = path.join(rootDir, "archive");
    const mirrorDir = path.join(rootDir, "mirror");
    fs.mkdirSync(mirrorDir, { recursive: true });

    const cfg = createDefaultConfig();
    cfg.archive_dir = archiveDir;
    cfg.desktop_watch_enabled = false;
    cfg.backup_destinations = [mirrorDir];
    const cfgPath = path.join(rootDir, "config.json");
    saveConfig(cfg, cfgPath);

    const storage = new ArchiveStorage({ archive_dir: archiveDir, save_raw_json: true });

    // Seed normal + sensitive + similar conversations + text attachment for OCR
    const txtAsset = await storage.storeAssetBytes(
      Buffer.from("Quarterly architecture memo: QuantumBananaIndex42", "utf8"),
      "text/plain",
      "memo.txt",
      "memo"
    );
    assert.ok(txtAsset);

    const cNormal = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "p3-normal-1",
      title: "Architecture Design Review",
      source_type: "web",
      messages: [
        {
          role: "user",
          content: "Please review our SQLite archival architecture.",
          created_at: "2026-07-01T02:00:00Z",
          attachments: [
            {
              sha256: txtAsset!.sha256,
              relpath: txtAsset!.relpath,
              mime: "text/plain",
              filename: "memo.txt",
            },
          ],
        },
        {
          role: "assistant",
          content: "SQLite WAL + FTS5 + raw.json dual-track is rock solid.",
          created_at: "2026-07-01T02:01:00Z",
        },
      ],
    });
    const cSimilar = await storage.upsertConversation({
      platform: "claude",
      external_id: "p3-similar-1",
      title: "Architecture Design Review",
      source_type: "web",
      messages: [
        {
          role: "user",
          content: "Please review our SQLite archival architecture.",
          created_at: "2026-07-01T02:05:00Z",
        },
      ],
    });
    const cSecret = await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "p3-secret-1",
      title: "Production Key Incident",
      source_type: "web",
      messages: [
        {
          role: "user",
          content: "Leaked token sk-proj-9999999999abcdefghijklmnopQRSTUV in logs",
          created_at: "2026-07-02T03:00:00Z",
        },
      ],
    });

    // P3-2: Local OCR / document text extraction indexes attachment into FTS5
    const directExtract = await extractAssetText(
      path.join(archiveDir, txtAsset!.relpath),
      "text/plain",
      { enableImageOcr: false }
    );
    assert.equal(directExtract.status, "done");
    assert.ok(directExtract.text.includes("QuantumBananaIndex42"));

    const ocrScan = await scanPendingAssetsForOcr(storage, { enableImageOcr: false, limit: 20 });
    assert.equal(ocrScan.extracted, 1);
    const ocrSearch = storage.listConversations({ query: "QuantumBananaIndex42" });
    assert.equal(ocrSearch.total, 1);
    assert.equal(ocrSearch.items[0].id, cNormal.conversation_id!);

    // P3-1: Offline Viewer HTML (zero external http(s) script/link CDN tags, safe script-close escaping)
    const viewerRes = writeOfflineViewer(storage);
    assert.equal(fs.existsSync(viewerRes.path), true);
    const viewerHtml = fs.readFileSync(viewerRes.path, "utf8");
    assert.equal(/<(?:script|link)\b[^>]+https?:\/\//i.test(viewerHtml), false, "offline_viewer.html must have zero external CDN scripts/links");
    assert.ok(viewerHtml.includes("Architecture Design Review"));
    assert.ok(viewerRes.entries_count >= 3);

    // P3-3: Read-only MCP Server JSON-RPC handler (default exclude_sensitive: true)
    const initResp = handleMcpRequest(storage, { jsonrpc: "2.0", id: 1, method: "initialize" })!;
    assert.ok((initResp.result as { protocolVersion: string }).protocolVersion);
    const toolsResp = handleMcpRequest(storage, { jsonrpc: "2.0", id: 2, method: "tools/list" })!;
    assert.equal((toolsResp.result as { tools: unknown[] }).tools.length, 4);

    // Search for secret token with default exclude_sensitive -> MUST NOT return cSecret!
    const secretMcp = handleMcpRequest(storage, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "archive_search", arguments: { query: "Leaked" } },
    })!;
    const secretMcpData = JSON.parse(
      (secretMcp.result as { content: Array<{ text: string }> }).content[0].text
    ) as { hits: Array<{ conversation_id: number }> };
    assert.equal(secretMcpData.hits.some((x) => x.conversation_id === cSecret.conversation_id!), false);

    // Direct get_conversation on sensitive chat with default exclude_sensitive -> blocked
    const secretGet = handleMcpRequest(storage, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "archive_get_conversation", arguments: { id: cSecret.conversation_id! } },
    })!;
    assert.equal((secretGet.result as { isError?: boolean }).isError, true);

    // Normal search & timeline via MCP -> succeeds
    const okMcp = handleMcpRequest(storage, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "archive_search", arguments: { query: "SQLite" } },
    })!;
    const okMcpData = JSON.parse(
      (okMcp.result as { content: Array<{ text: string }> }).content[0].text
    ) as { hits: Array<{ conversation_id: number }> };
    assert.ok(okMcpData.hits.some((x) => x.conversation_id === cNormal.conversation_id!));

    // P3-4: Embeddings math + RRF + loopback guard + FTS5 fallback
    assert.ok(Math.abs(cosineSimilarity([1, 0], [1, 0]) - 1) < 1e-6);
    assert.ok(Math.abs(cosineSimilarity([1, 0], [0, 1])) < 1e-6);
    const rrf = reciprocalRankFusion([10, 20], [20, 30]);
    assert.equal(rrf[0].id, 20);
    const fallback = await hybridSearch(storage, "SQLite", {
      enabled: false,
      endpoint: "http://127.0.0.1:11434/api/embeddings",
      model: "",
    });
    assert.equal(fallback.mode, "fts_only");
    assert.ok(fallback.hits.length >= 1);

    // Reject non-loopback endpoint during reindex
    const badReindex = await reindexConversationEmbeddings(storage, {
      enabled: true,
      endpoint: "https://remote.example.com/embeddings",
      model: "nomic-embed-text",
    });
    assert.equal(badReindex.ok, false);
    assert.ok(badReindex.error && badReindex.error.includes("127.0.0.1"));

    // P3-5: Google Calendar .ics import
    const icsSample = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "X-WR-CALNAME:個人行程",
      "BEGIN:VEVENT",
      "UID:evt-001@example.com",
      "DTSTART:20260715T020000Z",
      "DTEND:20260715T030000Z",
      "SUMMARY:專案里程碑檢討",
      "LOCATION:台北辦公室",
      "DESCRIPTION:確認終身封存系統 v3.1 釋出清單",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const icsImp = await importArchiveBytes(
      storage,
      "personal.ics",
      Buffer.from(icsSample, "utf8"),
      "auto",
      "default"
    );
    assert.equal(icsImp.created, 1);
    const calList = storage.listConversations({ platform: "calendar" });
    assert.equal(calList.total, 1);
    assert.ok(storage.getConversation(calList.items[0].id)!.messages[0].content_md.includes("專案里程碑檢討"));

    // P3-6: Encrypted sensitive backup + Decrypt Drill (valid & wrong passphrase)
    const pass = "SuperSecretDrillPass-2026!";
    const encMirror = await runDirectoryMirrorBackup(storage, mirrorDir, {
      encryptSensitive: true,
      passphrase: pass,
      mirrorDbPolicy: "skip",
    });
    assert.equal(encMirror.ok, true);
    assert.equal(encMirror.encrypted_sensitive_count, 1);

    const drillOk = await verifyEncryptedBackupDecrypt(mirrorDir, pass);
    assert.equal(drillOk.ok, true);
    assert.equal(drillOk.conversation_count, 1);
    assert.ok(!JSON.stringify(drillOk).includes(pass), "Passphrase must never be echoed");

    const drillBad = await verifyEncryptedBackupDecrypt(mirrorDir, "wrong-passphrase");
    assert.equal(drillBad.ok, false);

    // HTTP Server Integration Check for new v3.1 APIs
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
    const authHeaders = {
      "Content-Type": "application/json",
      "X-Archive-Token": cfg.api_token,
    };

    try {
      // 1) Duplicate detection + relate (including 404 for nonexistent ID)
      const dupResp = await fetch(`${base}/api/maintenance/duplicates`, { headers: authHeaders });
      assert.equal(dupResp.status, 200);
      const dupJson = (await dupResp.json()) as {
        items: Array<{
          reason: string;
          similarity: number;
          conversations: Array<{ id: number; platform: string; title: string; message_count: number }>;
        }>;
      };
      assert.ok(dupJson.items.length >= 1);
      const matchingPair = dupJson.items.find(
        (pair) =>
          Array.isArray(pair.conversations) &&
          pair.conversations.length === 2 &&
          pair.conversations.some((c) => c.id === cNormal.conversation_id!) &&
          pair.conversations.some((c) => c.id === cSimilar.conversation_id!)
      );
      assert.ok(matchingPair, `Expected duplicate pair containing #${cNormal.conversation_id} and #${cSimilar.conversation_id}`);

      const relResp = await fetch(`${base}/api/conversations/${cNormal.conversation_id!}/relate`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ related_id: cSimilar.conversation_id! }),
      });
      assert.equal(relResp.status, 200);
      assert.ok(
        storage.getConversation(cNormal.conversation_id!)!.related_conversation_ids?.includes(
          cSimilar.conversation_id!
        )
      );

      const relMissing = await fetch(`${base}/api/conversations/999999/relate`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ related_id: cNormal.conversation_id! }),
      });
      assert.equal(relMissing.status, 404);

      // 2) Analytics endpoint (top-level totals + daily_heatmap.messages)
      const anaResp = await fetch(`${base}/api/stats/analytics`, { headers: authHeaders });
      assert.equal(anaResp.status, 200);
      const anaJson = (await anaResp.json()) as {
        total_messages: number;
        total_self_messages: number;
        total_chars: number;
        total_self_chars: number;
        daily_heatmap: Array<{ date: string; messages: number; self_messages: number; self_chars: number }>;
        by_platform: Array<{ conversations: number }>;
        total_days_active: number;
      };
      const totalConvs = anaJson.by_platform.reduce((acc, p) => acc + p.conversations, 0);
      assert.ok(totalConvs >= 4);
      assert.ok(anaJson.total_messages > 0);
      assert.ok(anaJson.total_self_messages > 0);
      assert.ok(anaJson.total_chars > 0);
      assert.ok(anaJson.total_self_chars > 0);
      assert.ok(anaJson.daily_heatmap.length >= 1);
      assert.ok(anaJson.daily_heatmap[0].messages > 0);
      assert.ok(anaJson.total_days_active >= 1);

      // 3) Settings rejects non-loopback embedding_endpoint with 400
      const badEmbed = await fetch(`${base}/api/settings`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ embedding_endpoint: "https://external.example.org/embed" }),
      });
      assert.equal(badEmbed.status, 400);

      // 4) Decrypt drill endpoint
      const drillApi = await fetch(`${base}/api/backup/verify-decrypt`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ destination: mirrorDir, passphrase: pass }),
      });
      assert.equal(drillApi.status, 200);
      const drillApiJson = (await drillApi.json()) as { ok: boolean; conversation_count: number };
      assert.equal(drillApiJson.ok, true);
      assert.equal(drillApiJson.conversation_count, 1);

      // 5) Raw import reparse API (reparse the saved personal.ics from _imports_raw)
      const rawImports = storage.listRawImports(20);
      assert.ok(rawImports.length >= 1);
      const reparseApi = await fetch(`${base}/api/imports/raw/${rawImports[0].id}/reparse`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(reparseApi.status, 200);
      const reparseJson = (await reparseApi.json()) as { ok: boolean; raw_import_id: number };
      assert.equal(reparseJson.ok, true);
      assert.equal(reparseJson.raw_import_id, rawImports[0].id);

      // 6) Offline viewer generation endpoint
      const ovApi = await fetch(`${base}/api/backup/offline-viewer`, {
        method: "POST",
        headers: authHeaders,
      });
      assert.equal(ovApi.status, 200);
      const ovJson = (await ovApi.json()) as { ok: boolean; entries_count: number };
      assert.equal(ovJson.ok, true);
      assert.ok(ovJson.entries_count >= 4);

      // 7) Hybrid search API endpoint (falls back to FTS5 gracefully)
      const searchApi = await fetch(`${base}/api/search?q=SQLite&semantic=1`, { headers: authHeaders });
      assert.equal(searchApi.status, 200);
      const searchJson = (await searchApi.json()) as { mode: string; hits: unknown[] };
      assert.equal(searchJson.mode, "fts_only");
      assert.ok(searchJson.hits.length >= 1);

      // 8) HTTP Merge API in BOTH directions ({ source_id } and { target_id }) + 404 on missing ID
      const mTargetA = await storage.upsertConversation({
        platform: "chatgpt",
        external_id: "http-merge-target-a",
        title: "Merge Target A",
        source_type: "web",
        messages: [{ role: "user", content: "Target A message", created_at: "2026-07-05T01:00:00Z" }],
      });
      const mSourceA = await storage.upsertConversation({
        platform: "chatgpt",
        external_id: "http-merge-source-a",
        title: "Merge Source A",
        source_type: "web",
        messages: [{ role: "user", content: "Source A message", created_at: "2026-07-05T01:05:00Z" }],
      });
      const mergeDir1 = await fetch(`${base}/api/conversations/${mTargetA.conversation_id!}/merge`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ source_id: mSourceA.conversation_id! }),
      });
      assert.equal(mergeDir1.status, 200);
      const mergeDir1Json = (await mergeDir1.json()) as { target_id: number; source_id: number; added_messages: number };
      assert.equal(mergeDir1Json.target_id, mTargetA.conversation_id!);
      assert.equal(mergeDir1Json.source_id, mSourceA.conversation_id!);
      assert.equal(mergeDir1Json.added_messages, 1);
      assert.equal(storage.getConversation(mTargetA.conversation_id!)!.is_deleted, false);
      assert.equal(storage.getConversation(mTargetA.conversation_id!)!.messages.length, 2);
      assert.equal(storage.getConversation(mSourceA.conversation_id!)!.is_deleted, true);

      const mTargetB = await storage.upsertConversation({
        platform: "chatgpt",
        external_id: "http-merge-target-b",
        title: "Merge Target B",
        source_type: "web",
        messages: [{ role: "user", content: "Target B message", created_at: "2026-07-06T01:00:00Z" }],
      });
      const mSourceB = await storage.upsertConversation({
        platform: "chatgpt",
        external_id: "http-merge-source-b",
        title: "Merge Source B",
        source_type: "web",
        messages: [{ role: "user", content: "Source B message", created_at: "2026-07-06T01:05:00Z" }],
      });
      const mergeDir2 = await fetch(`${base}/api/conversations/${mSourceB.conversation_id!}/merge`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ target_id: mTargetB.conversation_id! }),
      });
      assert.equal(mergeDir2.status, 200);
      const mergeDir2Json = (await mergeDir2.json()) as { target_id: number; source_id: number; added_messages: number };
      assert.equal(mergeDir2Json.target_id, mTargetB.conversation_id!);
      assert.equal(mergeDir2Json.source_id, mSourceB.conversation_id!);
      assert.equal(storage.getConversation(mTargetB.conversation_id!)!.is_deleted, false);
      assert.equal(storage.getConversation(mTargetB.conversation_id!)!.messages.length, 2);
      assert.equal(storage.getConversation(mSourceB.conversation_id!)!.is_deleted, true);

      const mergeMissing = await fetch(`${base}/api/conversations/999999/merge`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ source_id: mTargetB.conversation_id! }),
      });
      assert.equal(mergeMissing.status, 404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      storage.close();
    }
  });

  it("Round 2: true read-only ArchiveStorage & MCP, same-day cross-timezone timeline pagination, ZIP backup offline viewer sync, and no stale public/assets/aistudio/*.md", async () => {
    // 1) Ensure public/assets/aistudio contains zero .md files
    const aistudioAssetsDir = path.join(PROJECT_ROOT, "public", "assets", "aistudio");
    if (fs.existsSync(aistudioAssetsDir)) {
      const mdFiles = fs.readdirSync(aistudioAssetsDir).filter((f) => f.toLowerCase().endsWith(".md"));
      assert.deepEqual(mdFiles, [], `Stale markdown files found in public/assets/aistudio: ${mdFiles.join(", ")}`);
    }

    const rootDir = makeTempDir("ai-archive-v31-r2-");
    const archiveDir = path.join(rootDir, "archive");
    const missingDir = path.join(rootDir, "does-not-exist");

    // 2) read_only on missing DB must throw and NOT create directory
    assert.throws(
      () => new ArchiveStorage({ archive_dir: missingDir, read_only: true }),
      /找不到封存資料庫/
    );
    assert.equal(fs.existsSync(missingDir), false);

    // 3) Seed same-day mixed timezone timestamps (Z vs +08:00) for cross-page timeline ordering
    const rw = new ArchiveStorage({
      archive_dir: archiveDir,
      save_raw_json: true,
      skip_startup_integrity_check: true,
    });
    assert.deepEqual(rw.lastIntegrityCheck.messages, ["skipped"]);

    // Chronological order on 2026-08-10 (Taipei):
    //   m1: 2026-08-10T09:00:00+08:00 == 2026-08-10T01:00:00Z (EARLIEST)
    //   m2: 2026-08-10T02:00:00Z      == 2026-08-10T10:00:00+08:00 (LATER, though lexicographically '02' < '09')
    const cTz1 = await rw.upsertConversation({
      platform: "line",
      external_id: "tz-order-1",
      title: "Taipei Offset Chat",
      source_type: "import",
      messages: [{ role: "user", content: "Morning 09:00 Taipei", created_at: "2026-08-10T09:00:00+08:00" }],
    });
    const cTz2 = await rw.upsertConversation({
      platform: "chatgpt",
      external_id: "tz-order-2",
      title: "UTC Z Chat",
      source_type: "web",
      messages: [{ role: "user", content: "Morning 10:00 Taipei (02:00Z)", created_at: "2026-08-10T02:00:00Z" }],
    });

    const page1 = rw.getTimelineMessages({ start_date: "2026-08-10", end_date: "2026-08-10", limit: 1, offset: 0 });
    const page2 = rw.getTimelineMessages({ start_date: "2026-08-10", end_date: "2026-08-10", limit: 1, offset: 1 });
    assert.equal(page1.items.length, 1);
    assert.equal(page2.items.length, 1);
    assert.equal(page1.items[0].content_md, "Morning 09:00 Taipei");
    assert.equal(page2.items[0].content_md, "Morning 10:00 Taipei (02:00Z)");

    // 4) ZIP backup automatically refreshes offline_viewer.html even if not previously created
    const viewerPath = path.join(archiveDir, "offline_viewer.html");
    if (fs.existsSync(viewerPath)) fs.unlinkSync(viewerPath);
    const zipPath = path.join(rootDir, "backup.zip");
    const ws = fs.createWriteStream(zipPath);
    const zipRes = await streamArchiveBackupZip(rw, ws);
    await new Promise<void>((resolve, reject) => {
      ws.on("finish", () => resolve());
      ws.on("error", reject);
      ws.end();
    });
    assert.equal(fs.existsSync(viewerPath), true, "streamArchiveBackupZip must regenerate offline_viewer.html");
    assert.ok(
      zipRes.manifest.files.some((f) => f.path === "offline_viewer.html"),
      "ZIP backup manifest must include offline_viewer.html"
    );

    // 5) Test linear cursor backfill of blank taipei_date rows on re-open
    const dbPath = rw.db_path;
    rw.close();
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec("UPDATE messages SET taipei_date = ''");
    rawDb.close();
    const rwBackfill = new ArchiveStorage({ archive_dir: archiveDir, skip_startup_integrity_check: true });
    const afterBackfill = rwBackfill.getTimelineMessages({ start_date: "2026-08-10", end_date: "2026-08-10" });
    assert.equal(afterBackfill.total, 2, "Cursor backfill must restore all blank taipei_date rows");
    rwBackfill.close();

    // 6) Open true read-only storage & verify MCP queries work while writes throw
    const ro = new ArchiveStorage({
      archive_dir: archiveDir,
      read_only: true,
      skip_readme_write: true,
      skip_audit_log_write: true,
    });
    assert.equal(ro.is_read_only, true);
    assert.equal(ro.listConversations({}).total, 2);
    assert.equal(ro.getAnalytics().total_messages, 2);

    const mcpResp = handleMcpRequest(ro, {
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: { name: "archive_search", arguments: { query: "Taipei" } },
    })!;
    const mcpData = JSON.parse(
      (mcpResp.result as { content: Array<{ text: string }> }).content[0].text
    ) as { hits: Array<{ conversation_id: number }> };
    assert.ok(mcpData.hits.length >= 1);

    await assert.rejects(
      () =>
        ro.upsertConversation({
          platform: "chatgpt",
          external_id: "ro-fail",
          title: "Should Fail",
          source_type: "web",
          messages: [{ role: "user", content: "nope" }],
        }),
      /read-only/i
    );
    assert.throws(() => ro.softDeleteConversation(cTz1.conversation_id!), /read-only/i);
    assert.throws(() => ro.restoreConversation(cTz1.conversation_id!), /read-only/i);
    assert.throws(() => ro.mergeConversations(cTz1.conversation_id!, cTz2.conversation_id!), /read-only/i);
    assert.throws(() => ro.linkRelatedConversations(cTz1.conversation_id!, cTz2.conversation_id!), /read-only/i);
    assert.throws(
      () => ro.reclassifySelfSpeaker({ platform: "line", speaker_names: ["Me"], is_self: true }),
      /read-only/i
    );
    ro.close();
  });
});





