import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { useTempDirHelper } from "./helpers/test_utils.ts";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import AdmZip from "adm-zip";
import sharp from "sharp";
import crypto from "node:crypto";
import { checkMinimumNodeVersion, createArchiveApp, isAllowedHostHeader } from "../server.ts";
import {
  collectArchiveFilesAsync,
  decryptSensitiveBundle,
  encryptSensitiveSubset,
  hashFileStream,
  migrateArchiveDirectory,
  runDirectoryMirrorBackup,
  streamArchiveBackupZip,
  verifyBackupReplica,
  verifyEncryptedBackupDecrypt,
} from "../src/backup.ts";
import {
  createDefaultConfig,
  getDefaultArchiveDir,
  isLoopbackHttpUrl,
  isPathInsideGitRepo,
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
  discoverConversationDirs,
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


const { makeTempDir } = useTempDirHelper();

describe("Life Archive Suite v2.2 — Full Verification (Persistence + A–I + Review Fixes 1–4)", () => {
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

  it("Muse live capture (/thread/<uuid>): [role=log] children with 用戶訊息/助理訊息 prefixes extract turns, skip date dividers, strip widget tokens", () => {
    // Fake Muse thread DOM from the live console probe: turns are direct
    // children of [role="log"], role is a text prefix, date dividers share
    // the container but carry no prefix.
    const fakeEl = (text: string, cls = "flex flex-col gap-2"): any => ({
      nodeType: 1,
      tagName: "DIV",
      childNodes: [],
      shadowRoot: null,
      textContent: text,
      className: cls,
      getAttribute: () => "",
      querySelector: () => null,
      querySelectorAll: () => [],
      closest: () => null,
    });
    const fakeLog: any = {
      nodeType: 1,
      tagName: "DIV",
      className: "mx-auto w-full max-w-3xl min-w-0 @container flex flex-col",
      children: [
        fakeEl("12月10日 下午4:09", "pt-10 pb-4 text-center"),
        fakeEl("用戶訊息：github"),
        fakeEl("助理訊息：GitHub 已經連著了，帳號是 wumingxiugod-blip。想做什麼？ [[hatch_widget:widget-a72a52dc-859c-4ada-9925-964b8dd6a87f]]"),
        fakeEl("用戶訊息：看其他儲存庫"),
      ],
    };
    const fakeDoc: any = {
      title: "聊天室 — Muse",
      body: fakeLog,
      querySelector: (sel: string) => (sel === '[role="log"]' ? fakeLog : null),
      querySelectorAll: (sel: string) => {
        if (sel === "nav") {
          return [
            {
              querySelectorAll: () => [
                { getAttribute: (a: string) => (a === "href" ? "/thread/aaa-111" : "") },
                { getAttribute: (a: string) => (a === "href" ? "/thread/bbb-222" : "") },
              ],
            },
          ];
        }
        return [];
      },
    };
    const g = globalThis as unknown as Record<string, unknown>;
    const prevDoc = g.document;
    const prevLoc = (g as any).location;
    try {
      g.document = fakeDoc;
      (g as any).location = { href: "https://muse.ai/thread/ad44ef30-a468-4499-b140-b14b7b2fcc57" };

      const adapter = registry.getAdapterForUrl("https://muse.ai/thread/ad44ef30-a468-4499-b140-b14b7b2fcc57");
      assert.ok(adapter);
      assert.equal(adapter.platform, "muse");
      assert.equal(
        adapter.getConversationId("https://muse.ai/thread/ad44ef30-a468-4499-b140-b14b7b2fcc57"),
        "ad44ef30-a468-4499-b140-b14b7b2fcc57"
      );
      // Main chat on muse.ai/ keeps a stable id across query variants.
      assert.equal(
        adapter.getConversationId("https://muse.ai/?activation_view=setup"),
        adapter.getConversationId("https://muse.ai/")
      );

      const msgs = adapter.extractMessages((node: any) => ({ markdown: node.textContent, images: [], files: [] }));
      assert.equal(msgs.length, 3);
      assert.equal(msgs[0].role, "user");
      assert.equal(msgs[0].content, "github");
      assert.equal(msgs[1].role, "assistant");
      assert.equal(msgs[1].model_name, "Muse");
      assert.ok(!msgs[1].content.includes("hatch_widget"));
      assert.ok(!msgs[1].content.includes("助理訊息"));
      assert.ok(msgs[1].content.includes("GitHub 已經連著了"));
      assert.equal(msgs[2].role, "user");
      assert.equal(msgs[2].content, "看其他儲存庫");

      // Title comes from the first user turn: document.title is generic.
      assert.equal(adapter.getTitle(msgs), "github");

      // Sidebar thread links resolve to their uuids.
      const ids = adapter.extractSidebarConversationIds(fakeDoc);
      assert.deepEqual(ids, ["aaa-111", "bbb-222"]);

      // No [role=log] means no messages, not a crash.
      const emptyDoc: any = { ...fakeDoc, querySelector: () => null };
      g.document = emptyDoc;
      assert.deepEqual(
        adapter.extractMessages((node: any) => ({ markdown: node.textContent, images: [], files: [] })),
        []
      );
    } finally {
      if (prevDoc === undefined) delete g.document;
      else g.document = prevDoc;
      if (prevLoc === undefined) delete (g as any).location;
      else (g as any).location = prevLoc;
    }
  });

  it("Muse side chat: turn div holds only span.sr-only text, domToMd returns empty, sr-only fallback extracts turns", () => {
    // Fake side-chat DOM from the Dec 15 2026 probe: each log turn is
    // div.flex.flex-col.gap-2 > div.opacity-0 (empty) +
    // span.sr-only.whitespace-pre (full prefixed text). The visible
    // bubble is not inside the log turn, and domToMd skips sr-only
    // subtrees, so it returns "" for every turn.
    const fakeTurn = (text: string): any => ({
      nodeType: 1,
      tagName: "DIV",
      childNodes: [],
      shadowRoot: null,
      textContent: text,
      className: "flex flex-col gap-2",
      getAttribute: () => "",
      querySelector: (sel: string) =>
        sel === ".sr-only" ? { textContent: text } : null,
      querySelectorAll: () => [],
      closest: () => null,
    });
    const fakeLog: any = {
      nodeType: 1,
      tagName: "DIV",
      className: "mx-auto w-full max-w-3xl min-w-0 @container flex flex-col",
      children: [
        fakeTurn("用戶訊息：主聊天室可以擷取內容，但是副聊天室不行 AI ARCHIVE"),
        fakeTurn("助理訊息：我查一下。 [[hatch_widget:widget-0e36f54b]]"),
        fakeTurn("用戶訊息：mUSE"),
      ],
    };
    const fakeDoc: any = {
      title: "聊天室 — Muse",
      body: fakeLog,
      querySelector: (sel: string) => (sel === '[role="log"]' ? fakeLog : null),
      querySelectorAll: () => [],
    };
    const g = globalThis as unknown as Record<string, unknown>;
    const prevDoc = g.document;
    try {
      g.document = fakeDoc;
      const msgs = registry.extractMuseMessages(
        () => ({ markdown: "", images: [], files: [] }),
        fakeDoc
      );
      assert.equal(msgs.length, 3);
      assert.equal(msgs[0].role, "user");
      assert.equal(msgs[0].content, "主聊天室可以擷取內容，但是副聊天室不行 AI ARCHIVE");
      assert.equal(msgs[1].role, "assistant");
      assert.equal(msgs[1].content, "我查一下。");
      assert.equal(msgs[1].model_name, "Muse");
      assert.equal(msgs[2].role, "user");
      assert.equal(msgs[2].content, "mUSE");
    } finally {
      if (prevDoc === undefined) delete g.document;
      else g.document = prevDoc;
    }
  });

  it("Muse mixed forms: visible bubbles (你： user, unlabelled assistant) and sr-only turns extract in order without duplicates", () => {
    // Dec 15 2026 probes (main chat muse.ai/ + side chat /thread/<uuid>):
    // each message is one log child in either visible form
    // (div.opacity-100 bubble; user text starts 你：, assistant unlabelled)
    // or sr-only form (用戶訊息：/助理訊息： prefix, domToMd returns "").
    // Date dividers are text-center; empty placeholders have no text.
    const fakeEl = (text: string, cls = "flex flex-col gap-2"): any => ({
      nodeType: 1,
      tagName: "DIV",
      childNodes: [],
      shadowRoot: null,
      textContent: text,
      className: cls,
      innerHTML: "",
      getAttribute: () => "",
      querySelector: (sel: string) =>
        sel === ".sr-only" && /^(用戶訊息|助理訊息)[:：]/.test(text)
          ? { textContent: text }
          : null,
      querySelectorAll: () => [],
      closest: () => null,
    });
    const fakeLog: any = {
      nodeType: 1,
      tagName: "DIV",
      className: "mx-auto w-full max-w-3xl min-w-0 @container flex flex-col",
      children: [
        fakeEl("12月14日 下午9:35", "pt-10 pb-4 text-center"),
        fakeEl("你：幫我傳信息給鄭承岡"),
        fakeEl("送出了，我確認訊息已經進到對話裡。"),
        fakeEl(""),
        fakeEl("用戶訊息：每10秒檢查，盯15分鐘"),
        fakeEl("助理訊息：好，開始盯了。"),
        // Same message rendered in both forms adjacently: keep one.
        fakeEl("你：他回表情符號也算回"),
        fakeEl("用戶訊息：他回表情符號也算回"),
      ],
    };
    const fakeDoc: any = {
      title: "聊天室 — Muse",
      body: fakeLog,
      querySelector: (sel: string) => (sel === '[role="log"]' ? fakeLog : null),
      querySelectorAll: () => [],
    };
    const msgs = registry.extractMuseMessages(
      (node: any) => ({
        // domToMd skips sr-only subtrees: prefix turns convert to "".
        markdown: /^(用戶訊息|助理訊息)[:：]/.test(node.textContent) ? "" : node.textContent,
        images: [],
        files: [],
      }),
      fakeDoc
    );
    assert.deepEqual(
      msgs.map((m: any) => [m.role, m.content]),
      [
        ["user", "幫我傳信息給鄭承岡"],
        ["assistant", "送出了，我確認訊息已經進到對話裡。"],
        ["user", "每10秒檢查，盯15分鐘"],
        ["assistant", "好，開始盯了。"],
        ["user", "他回表情符號也算回"],
      ]
    );
  });

  it("Muse batch backup: hatch-thread-row items collected by title+occurrence, relative-time suffix stripped", () => {
    // Dec 15 2026 probe: chat-switcher dialog rows are
    // div[data-testid="hatch-thread-row"][role="button"], no href/id,
    // textContent = title + relative time.
    const fakeRow = (text: string): any => ({
      nodeType: 1,
      tagName: "DIV",
      textContent: text,
      getAttribute: () => "",
      closest: () => null,
      getBoundingClientRect: () => ({ width: 200, height: 36 }),
    });
    const rows = [
      fakeRow("主要聊天室2h"),
      fakeRow("主聊天室 與 副聊天室 差異1m"),
      fakeRow("傳訊給鄭承岡並自我介紹12h"),
      fakeRow("查看最新 Gmail週日"),
      fakeRow("查看最新 Gmail週六"),
    ];
    const fakeDoc: any = {
      querySelectorAll: (sel: string) =>
        sel.includes("hatch-thread-row") ? rows : [],
    };
    const items = registry.collectSidebarHistoryItems("muse", fakeDoc);
    assert.deepEqual(
      items.map((i: any) => [i.label, i.key, i.externalId]),
      [
        ["主要聊天室", "muse:主要聊天室#0", ""],
        ["主聊天室 與 副聊天室 差異", "muse:主聊天室 與 副聊天室 差異#0", ""],
        ["傳訊給鄭承岡並自我介紹", "muse:傳訊給鄭承岡並自我介紹#0", ""],
        ["查看最新 Gmail", "muse:查看最新 Gmail#0", ""],
        ["查看最新 Gmail", "muse:查看最新 Gmail#1", ""],
      ]
    );
    const adapter = registry.getAdapterForUrl("https://muse.ai/");
    assert.equal(adapter.supportsBatchSidebarBackup, true);
  });

  it("Claude/Grok batch + account: Claude /chat/ sidebar links, Grok title+actions button pairs, Grok /c/ id and DOM email", () => {
    // Dec 15 2026 probes: Claude sidebar is a[href="/chat/<uuid>"] links;
    // Grok sidebar history is <button>title</button> followed by an
    // actions button aria-label="<title> 的動作", conversation URL is
    // grok.com/c/<uuid>?rid=..., account email sits in a button aria-label.
    const fakeLink = (href: string, text: string): any => ({
      nodeType: 1,
      tagName: "A",
      textContent: text,
      getAttribute: (a: string) => (a === "href" ? href : ""),
      closest: () => null,
    });
    const claudeDoc: any = {
      querySelectorAll: (sel: string) =>
        sel.includes("/chat/")
          ? [
              fakeLink("/chat/812b2abf-9c6a-4365-95b2-93e437a62d8e", "讀書報告論文核對"),
              fakeLink("/chat/f6d72396-38a4-4172-b00d-7ad3d4f168e0", "muse 与 hydrogen 跑分对比"),
              fakeLink("/chats", "全部對話"),
            ]
          : [],
    };
    const claudeItems = registry.collectSidebarHistoryItems("claude", claudeDoc);
    assert.deepEqual(
      claudeItems.map((i: any) => [i.label, i.externalId]),
      [
        ["讀書報告論文核對", "812b2abf-9c6a-4365-95b2-93e437a62d8e"],
        ["muse 与 hydrogen 跑分对比", "f6d72396-38a4-4172-b00d-7ad3d4f168e0"],
      ]
    );
    assert.equal(
      registry.getAdapterForUrl("https://claude.ai/chat/812b2abf-9c6a-4365-95b2-93e437a62d8e")
        .supportsBatchSidebarBackup,
      true
    );

    // ChatGPT batch: sidebar /c/<uuid> links (live structure unverified).
    const chatgptDoc: any = {
      querySelectorAll: (sel: string) =>
        sel.includes("/c/")
          ? [
              fakeLink("/c/6a6b7c8d-1234-5678-9abc-def012345678", "判定組織切片"),
              fakeLink("/c/11112222-3333-4444-5555-666677778888", "第二篇"),
            ]
          : [],
    };
    const chatgptItems = registry.collectSidebarHistoryItems("chatgpt", chatgptDoc);
    assert.deepEqual(
      chatgptItems.map((i: any) => [i.label, i.externalId]),
      [
        ["判定組織切片", "6a6b7c8d-1234-5678-9abc-def012345678"],
        ["第二篇", "11112222-3333-4444-5555-666677778888"],
      ]
    );
    assert.equal(
      registry.getAdapterForUrl("https://chatgpt.com/c/6a6b7c8d-1234-5678-9abc-def012345678")
        .supportsBatchSidebarBackup,
      true
    );

    const fakeBtn = (text: string, aria = ""): any => ({
      nodeType: 1,
      tagName: "BUTTON",
      textContent: text,
      getAttribute: (a: string) => (a === "aria-label" ? aria : ""),
      closest: () => null,
      getBoundingClientRect: () => ({ width: 180, height: 32 }),
    });
    const grokButtons = [
      fakeBtn("新增對話CtrlJ"),
      fakeBtn("程式庫"),
      fakeBtn("聊天"),
      fakeBtn("", "聊天選項"),
      fakeBtn("感想"),
      fakeBtn("", "感想 的動作"),
      fakeBtn("詢問 AI 模型身份"),
      fakeBtn("", "詢問 AI 模型身份 的動作"),
      fakeBtn("感想"),
      fakeBtn("", "感想 的動作"),
    ];
    const grokScope: any = {
      querySelectorAll: (sel: string) => (sel === "button" ? grokButtons : []),
    };
    const grokDoc: any = {
      querySelectorAll: (sel: string) =>
        sel.includes("nav") ? [grokScope] : [],
    };
    const grokItems = registry.collectSidebarHistoryItems("grok", grokDoc);
    assert.deepEqual(
      grokItems.map((i: any) => [i.label, i.key]),
      [
        ["感想", "grok:感想#0"],
        ["詢問 AI 模型身份", "grok:詢問 AI 模型身份#0"],
        ["感想", "grok:感想#1"],
      ]
    );

    const grokAdapter = registry.getAdapterForUrl(
      "https://grok.com/c/29b26677-54ec-4f66-a275-be284099f9f5?rid=54b566ba"
    );
    assert.equal(grokAdapter.supportsBatchSidebarBackup, true);
    assert.equal(
      grokAdapter.getConversationId(
        "https://grok.com/c/29b26677-54ec-4f66-a275-be284099f9f5?rid=54b566ba"
      ),
      "29b26677-54ec-4f66-a275-be284099f9f5"
    );

    const emailDoc: any = {
      querySelectorAll: () => [
        {
          getAttribute: (a: string) =>
            a === "aria-label" ? "wumingxiugod@gmail.com" : "",
        },
      ],
    };
    assert.equal(registry.detectDomEmailAccountId(emailDoc), "wumingxiugod@gmail.com");
    assert.equal(
      registry.detectDomEmailAccountId({ querySelectorAll: () => [] }),
      "default"
    );

    // Kimi account id from localStorage msh_user_id (no email in DOM).
    const g = globalThis as unknown as Record<string, unknown>;
    const prevStorage = g.localStorage;
    try {
      g.localStorage = {
        getItem: (k: string) => (k === "msh_user_id" ? "d9sq-example-user-id" : null),
      };
      const kimiAdapter = registry.getAdapterForUrl(
        "https://www.kimi.ai/chat/19fef074-c332-8c71-8000-09df18dbb91f"
      );
      assert.equal(kimiAdapter.getAccountId(), "d9sq-example-user-id");
      g.localStorage = { getItem: () => null };
      assert.equal(kimiAdapter.getAccountId(), "default");
    } finally {
      if (prevStorage === undefined) delete g.localStorage;
      else g.localStorage = prevStorage;
    }

    // Account JSON shapes: Claude email_address, nested result email.
    assert.equal(
      netParser.extractAccountIdFromJson({ account: { email_address: "a@b.com" } }),
      "a@b.com"
    );
    assert.equal(
      netParser.extractAccountIdFromJson({ data: { email: "c@d.com" } }),
      "c@d.com"
    );
    // Claude /api/organizations: personal org name carries the email.
    assert.equal(
      netParser.extractAccountIdFromJson([
        { name: "someone@example.com's Organization", uuid: "org-1" },
      ]),
      "someone@example.com"
    );
    assert.equal(netParser.extractAccountIdFromJson([{ name: "Team Org" }]), "");
    // Claude single-org GET /api/organizations/<uuid> object shape.
    assert.equal(
      netParser.extractAccountIdFromJson({
        name: "someone@example.com's Organization",
        uuid: "org-1",
      }),
      "someone@example.com"
    );
    // Active probe extraction (content_core fallback fetch).
    assert.equal(
      contentCore.extractAccountFromProbeJson([
        { name: "someone@example.com's Organization" },
      ]),
      "someone@example.com"
    );
    assert.equal(
      contentCore.extractAccountFromProbeJson({ viewer_id: "viewer-123" }),
      "viewer-123"
    );
    assert.equal(
      contentCore.extractAccountFromProbeJson({ data: { email: "a@b.com" } }),
      "a@b.com"
    );
    assert.equal(contentCore.extractAccountFromProbeJson({ name: "No Email" }), "");
    // Muse /api/auth/check: no email, viewer_id is the identifier;
    // access_token in the same payload must never be picked up.
    assert.equal(
      netParser.extractAccountIdFromJson({
        ok: true,
        access_token: "secret-token-value",
        viewer_id: "viewer-123",
        outcome: "ok",
      }),
      "viewer-123"
    );
  });

  it("AI Studio Build view (/apps/<id>): h3-delimited <main> walk extracts user/model turns when ms-chat-turn selectors find nothing", () => {
    // Fake Build-page DOM: bare text nodes under <main>, one h3 per model
    // turn, an attachment button on the user turn, action buttons closing
    // model turns, and a shadow-root turn at the end.
    const fakeText = (text: string): any => ({ nodeType: 3, textContent: text, childNodes: [] });
    const fakeEl = (tag: string, children: any[] = [], attrs: Record<string, string> = {}): any => ({
      nodeType: 1,
      tagName: tag.toUpperCase(),
      childNodes: children,
      shadowRoot: null,
      textContent: children.map((c: any) => c.textContent || "").join(""),
      getAttribute: (name: string) => attrs[name] || "",
      className: "",
    });
    const shadowHost: any = fakeEl("div");
    shadowHost.shadowRoot = { childNodes: [fakeText("shadow 裡的補充")] };
    const fakeMain: any = fakeEl("main", [
      fakeText("改"),
      fakeEl("button", [fakeText("ai-archive-suite-handoff-round2.md")]),
      fakeEl("h3", [fakeText("Gemini 4 Neon Ran for 43m 38s")]),
      fakeEl("button", [fakeText("Worked for 43m 38s")]),
      fakeEl("ul", [
        fakeEl("li", [fakeText("Plan, 8 of 8 steps done")]),
        fakeEl("li", [fakeText("Implement M2 versioning")]),
      ]),
      fakeText("v3.1.0 後續改善清單中的所有項目皆已完成。"),
      fakeEl("button", [fakeText("Good response")]),
      fakeEl("button", [fakeText("37 files")]),
      fakeText("幫我把測試修好"),
      fakeEl("h3", [fakeText("Gemini 4 Neon Ran for 16m 14s")]),
      fakeText("第二輪報告中的所有修復項目皆已完成。"),
      fakeEl("button", [fakeText("Bad response")]),
      shadowHost,
    ]);
    const fakeDoc: any = {
      title: "ai-archive-suite | Google AI Studio",
      body: fakeMain,
      querySelector: (sel: string) => (sel === "main" ? fakeMain : null),
      querySelectorAll: () => [],
    };
    const g = globalThis as unknown as Record<string, unknown>;
    const prevDoc = g.document;
    const prevLoc = (g as any).location;
    try {
      g.document = fakeDoc;
      (g as any).location = {
        href: "https://aistudio.google.com/apps/bf846e40-bc95-4874-9208-79006fd745f0?showPreview=true&showAssistant=true",
      };

      // /apps/<id> must resolve to the app id, not a draft hash.
      assert.equal(
        registry.resolveStableAiStudioId(
          "https://aistudio.google.com/apps/bf846e40-bc95-4874-9208-79006fd745f0?showPreview=true&showAssistant=true",
          [],
          null
        ),
        "bf846e40-bc95-4874-9208-79006fd745f0"
      );

      const adapter = registry.getAdapterForUrl(
        "https://aistudio.google.com/apps/bf846e40-bc95-4874-9208-79006fd745f0"
      );
      assert.ok(adapter);
      assert.equal(adapter.platform, "aistudio");
      const msgs = adapter.extractMessages(() => ({ markdown: "", images: [], files: [] }));
      assert.equal(msgs.length, 5);
      assert.equal(msgs[0].role, "user");
      assert.equal(msgs[0].content, "改");
      assert.equal(msgs[0].attachments[0].filename, "ai-archive-suite-handoff-round2.md");
      assert.equal(msgs[1].role, "assistant");
      assert.equal(msgs[1].model_name, "Gemini 4 Neon");
      assert.ok(msgs[1].content.includes("Plan, 8 of 8 steps done"));
      assert.ok(msgs[1].content.includes("v3.1.0 後續改善清單"));
      assert.equal(msgs[2].role, "user");
      assert.equal(msgs[2].content, "幫我把測試修好");
      assert.equal(msgs[3].role, "assistant");
      assert.equal(msgs[3].model_name, "Gemini 4 Neon");
      assert.ok(msgs[3].content.includes("第二輪報告"));
      assert.equal(msgs[4].role, "user");
      assert.equal(msgs[4].content, "shadow 裡的補充");

      // Same empty classic DOM on a /prompts/ page must NOT use the Build walk.
      (g as any).location = { href: "https://aistudio.google.com/prompts/1AbCdEfGh" };
      assert.deepEqual(
        adapter.extractMessages(() => ({ markdown: "", images: [], files: [] })),
        []
      );
    } finally {
      if (prevDoc === undefined) delete g.document;
      else g.document = prevDoc;
      if (prevLoc === undefined) delete (g as any).location;
      else (g as any).location = prevLoc;
    }
  });

  it("ChatGPT Dec 2026 DOM: data-conversation-role headings extract user/assistant/image turns when legacy selectors find nothing", () => {
    // Fake DOM mirroring the live console probe on chatgpt.com/c/<id>:
    // legacy markers count 0; each message is an sr-only
    // h4[data-conversation-role] whose parent holds exactly that message;
    // [data-talvt-turn-state] wraps the user+assistant pair;
    // generated image is <button><img alt="產生的圖片 1"></button>.
    const { domToMarkdown } = require("../chrome_extension/shared/dom_to_markdown.js");
    const fakeText = (text: string): any => ({ nodeType: 3, textContent: text, nodeValue: text, childNodes: [] });
    const matchSel = (el: any, sel: string): boolean => {
      const s = sel.trim();
      if (s.includes(" ") || s.includes("*")) return false;
      const m = s.match(/^([a-zA-Z][a-zA-Z0-9]*)?(\[([^\]=^*$]+)(?:([\^*$]?=)'([^']*)')?\])?$/);
      if (!m) return false;
      if (m[1] && el.tagName !== m[1].toUpperCase()) return false;
      if (m[3]) {
        const val = el.getAttribute(m[3]);
        if (val === null || val === undefined) return false;
        if (m[4] === "=" && val !== m[5]) return false;
        if (m[4] === "^=" && !String(val).startsWith(m[5])) return false;
        if (m[4] === "*=" && !String(val).includes(m[5])) return false;
      }
      return true;
    };
    const descendants = (el: any): any[] =>
      (el.childNodes || []).flatMap((c: any) => (c.nodeType === 1 ? [c, ...descendants(c)] : []));
    const fakeEl = (tag: string, children: any[] = [], attrs: Record<string, string> = {}, className = ""): any => {
      const el: any = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        childNodes: children,
        children: children.filter((c: any) => c.nodeType === 1),
        parentElement: null,
        className,
        classList: { contains: (c: string) => className.split(/\s+/).includes(c) },
        textContent: children.map((c: any) => c.textContent || "").join(""),
        getAttribute: (name: string) => (name in attrs ? attrs[name] : null),
        querySelectorAll: (sel: string) =>
          descendants(el).filter((d: any) => sel.split(",").some((part) => matchSel(d, part))),
        querySelector: (sel: string) => el.querySelectorAll(sel)[0] || null,
        closest: (sel: string) => {
          let n: any = el;
          while (n) {
            if (n.nodeType === 1 && matchSel(n, sel)) return n;
            n = n.parentElement;
          }
          return null;
        },
      };
      children.forEach((c: any) => { c.parentElement = el; });
      return el;
    };
    const heading = (role: string, label: string, extra: Record<string, string> = {}) =>
      fakeEl("h4", [fakeEl("span", [fakeText(label)])], { "data-conversation-role": role, ...extra }, "sr-only m-0 select-none");
    const img: any = fakeEl("img", [], { alt: "產生的圖片 1" });
    img.src = "blob:https://chatgpt.com/generated-1";
    img.currentSrc = img.src;
    img.alt = "產生的圖片 1";
    img.naturalWidth = 1254;
    img.naturalHeight = 1254;
    const pair1 = fakeEl("div", [
      fakeEl("div", [
        fakeEl("div", [heading("user", "你說："), fakeEl("div", [fakeText("你")], {}, "sr-only"), fakeEl("div", [fakeText("你猜猜看")])]),
        fakeEl("div", [
          fakeEl("div", [
            heading("assistant", "ChatGPT 說："),
            fakeEl("div", [fakeText("ChatGPT")], {}, "sr-only"),
            fakeEl("div", [fakeEl("p", [fakeText("我先盲猜，不靠標本名稱硬掰：")])]),
          ], { "data-final-response": "", "data-chatgpt-search-message-ids": "63a05a5c-6db6-4498-9c5a-6d1c68cb6ab0 63a05a5c-6db6-4498-9c5a-6d1c68cb6ab0" }),
        ]),
      ], { "data-spacing": "activity" }),
    ], { "data-talvt-turn-state": "complete" });
    const pair2 = fakeEl("div", [
      fakeEl("div", [
        fakeEl("div", [heading("user", "你說："), fakeEl("div", [fakeText("你")], {}, "sr-only"), fakeEl("div", [fakeText("幫我圈出單層柱狀上皮的位置")])]),
        fakeEl("div", [
          heading("assistant", "ChatGPT 說：", { "data-final-response": "" }),
          fakeEl("div", [fakeText("ChatGPT")], {}, "sr-only"),
          fakeEl("button", [img]),
          fakeEl("button", [fakeText("編輯")]),
        ]),
      ], { "data-spacing": "activity" }),
    ], { "data-talvt-turn-state": "complete" });
    const root = fakeEl("main", [pair1, pair2]);
    const fakeDoc: any = {
      title: "判定組織切片",
      querySelector: (sel: string) => root.querySelector(sel),
      querySelectorAll: (sel: string) => root.querySelectorAll(sel),
    };

    const msgs = registry.extractChatGptMessages(domToMarkdown, fakeDoc);
    assert.equal(msgs.length, 4);
    assert.deepEqual(msgs.map((m: any) => m.role), ["user", "assistant", "user", "assistant"]);
    assert.equal(msgs[0].content, "你猜猜看");
    assert.ok(msgs[1].content.includes("我先盲猜"));
    assert.ok(!msgs[1].content.includes("ChatGPT 說"));
    assert.equal(msgs[1].platform_msg_id, "63a05a5c-6db6-4498-9c5a-6d1c68cb6ab0");
    assert.equal(msgs[2].content, "幫我圈出單層柱狀上皮的位置");
    assert.equal(msgs[2].attachments.length, 0);
    assert.equal(msgs[3].attachments.length, 1);
    assert.equal(msgs[3].attachments[0].alt, "產生的圖片 1");
    assert.ok(msgs[3].content.includes("![產生的圖片 1](blob:https://chatgpt.com/generated-1)"));
    assert.ok(!msgs[3].content.includes("編輯"));

    // Legacy DOM still works, and an empty page returns [] instead of crashing.
    const legacyRoot = fakeEl("main", [
      fakeEl("div", [fakeText("舊版問題")], { "data-message-author-role": "user" }),
      fakeEl("div", [fakeText("舊版回答")], { "data-message-author-role": "assistant" }),
    ]);
    const legacyDoc: any = {
      querySelector: (sel: string) => legacyRoot.querySelector(sel),
      querySelectorAll: (sel: string) => legacyRoot.querySelectorAll(sel),
    };
    const legacyMsgs = registry.extractChatGptMessages(domToMarkdown, legacyDoc);
    assert.deepEqual(legacyMsgs.map((m: any) => m.content), ["舊版問題", "舊版回答"]);
    assert.deepEqual(registry.extractChatGptMessages(domToMarkdown, { querySelectorAll: () => [] }), []);
  });

  it("Grok Dec 2026 DOM: user-message/assistant-message testids extract turns, stripping heading/thought/actions chrome", () => {
    // Live probe on grok.com: message-bubble and main [class*='message']
    // count 0; turns are [data-testid='user-message'|'assistant-message']
    // with an h2 speaker heading, conversation-trace-slot thought label,
    // response body, footer section; user turns end with
    // user-message-actions pagination ("2 / 2").
    const { domToMarkdown } = require("../chrome_extension/shared/dom_to_markdown.js");
    const fakeText = (text: string): any => ({ nodeType: 3, textContent: text, nodeValue: text, childNodes: [] });
    const matchSel = (el: any, sel: string): boolean => {
      const s = sel.trim();
      if (s.includes(" ") || s.includes("*")) return false;
      const m = s.match(/^([a-zA-Z][a-zA-Z0-9]*)?(\[([^\]=^*$]+)(?:([\^*$]?=)'([^']*)')?\])?$/);
      if (!m) return false;
      if (m[1] && el.tagName !== m[1].toUpperCase()) return false;
      if (m[3]) {
        const val = el.getAttribute(m[3]);
        if (val === null || val === undefined) return false;
        if (m[4] === "=" && val !== m[5]) return false;
        if (m[4] === "^=" && !String(val).startsWith(m[5])) return false;
      }
      if (s.startsWith(".")) return (el.className || "").split(/\s+/).includes(s.slice(1));
      return true;
    };
    const descendants = (el: any): any[] =>
      (el.childNodes || []).flatMap((c: any) => (c.nodeType === 1 ? [c, ...descendants(c)] : []));
    const fakeEl = (tag: string, children: any[] = [], attrs: Record<string, string> = {}, className = ""): any => {
      const el: any = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        childNodes: children,
        children: children.filter((c: any) => c.nodeType === 1),
        parentElement: null,
        className,
        classList: { contains: (c: string) => className.split(/\s+/).includes(c) },
        textContent: children.map((c: any) => c.textContent || "").join(""),
        getAttribute: (name: string) => (name in attrs ? attrs[name] : null),
        matches: (sel: string) => matchSel(el, sel),
        querySelectorAll: (sel: string) =>
          descendants(el).filter((d: any) => sel.split(",").some((part) => matchSel(d, part))),
        querySelector: (sel: string) => el.querySelectorAll(sel)[0] || null,
        closest: () => null,
      };
      children.forEach((c: any) => { c.parentElement = el; });
      return el;
    };
    const root = fakeEl("main", [
      fakeEl("div", [
        fakeEl("h2", [fakeText("您")]),
        fakeEl("span", [fakeText("什麼變異數之類的")]),
        fakeEl("div", [fakeText("2 / 2")], { "data-testid": "user-message-actions" }),
      ], { "data-testid": "user-message" }),
      fakeEl("div", [
        fakeEl("h2", [fakeText("Grok")]),
        fakeEl("div", [fakeText("思考了54 秒")], { "data-testid": "conversation-trace-slot" }),
        fakeEl("div", [fakeEl("p", [fakeText("如果整份回憶錄都照國小那種詳盡程度來寫")])]),
        fakeEl("section", []),
      ], { "data-testid": "assistant-message" }),
      // Stopped turn with no response body must be dropped, not saved as chrome.
      fakeEl("div", [
        fakeEl("h2", [fakeText("Grok")]),
        fakeEl("div", [fakeText("24 秒 後停止")], { "data-testid": "conversation-trace-slot" }),
        fakeEl("div", []),
        fakeEl("section", []),
      ], { "data-testid": "assistant-message" }),
    ]);
    const fakeDoc: any = {
      querySelector: (sel: string) => root.querySelector(sel),
      querySelectorAll: (sel: string) => root.querySelectorAll(sel),
    };
    const msgs = registry.extractGrokMessages(domToMarkdown, fakeDoc);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].role, "user");
    assert.equal(msgs[0].content, "什麼變異數之類的");
    assert.equal(msgs[1].role, "assistant");
    assert.equal(msgs[1].content, "如果整份回憶錄都照國小那種詳盡程度來寫");
    assert.deepEqual(registry.extractGrokMessages(domToMarkdown, { querySelectorAll: () => [] }), []);
  });

  it("Kimi Dec 2026 DOM: kimi.ai host matches, chat-content-item turns extract once without action rows", () => {
    // Live probe on www.kimi.ai/chat/<id>: extension did not inject at all
    // (kimi.ai missing from manifest/adapter), turns are
    // .chat-content-item-user/-assistant containing .segment-user/-assistant
    // plus segment-*-actions rows ("編輯 複製 分享").
    const fs2 = require("node:fs");
    const manifest = JSON.parse(fs2.readFileSync("chrome_extension/manifest.json", "utf8"));
    const allMatches = [
      ...manifest.host_permissions,
      ...manifest.content_scripts.flatMap((cs: any) => cs.matches),
    ];
    for (const host of ["https://kimi.ai/*", "https://www.kimi.ai/*"]) {
      assert.equal(allMatches.filter((m: string) => m === host).length, 3, host);
    }
    const adapter = registry.getAdapterForUrl("https://www.kimi.ai/chat/abc123def456");
    assert.ok(adapter);
    assert.equal(adapter.platform, "kimi");
    assert.equal(adapter.getConversationId("https://www.kimi.ai/chat/abc123def456"), "abc123def456");

    const { domToMarkdown } = require("../chrome_extension/shared/dom_to_markdown.js");
    const fakeText = (text: string): any => ({ nodeType: 3, textContent: text, nodeValue: text, childNodes: [] });
    const descendants = (el: any): any[] =>
      (el.childNodes || []).flatMap((c: any) => (c.nodeType === 1 ? [c, ...descendants(c)] : []));
    const fakeEl = (tag: string, children: any[] = [], attrs: Record<string, string> = {}, className = ""): any => {
      const el: any = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        childNodes: children,
        children: children.filter((c: any) => c.nodeType === 1),
        parentElement: null,
        className,
        classList: { contains: (c: string) => className.split(/\s+/).includes(c) },
        textContent: children.map((c: any) => c.textContent || "").join(""),
        getAttribute: (name: string) => (name in attrs ? attrs[name] : null),
        querySelectorAll: (sel: string) =>
          descendants(el).filter((d: any) =>
            sel.split(",").some((part) => {
              const s = part.trim();
              if (s.startsWith(".")) return (d.className || "").split(/\s+/).includes(s.slice(1));
              return false;
            })
          ),
        querySelector: (sel: string) => el.querySelectorAll(sel)[0] || null,
        closest: () => null,
      };
      children.forEach((c: any) => { c.parentElement = el; });
      return el;
    };
    const root = fakeEl("main", [
      fakeEl("div", [
        fakeEl("div", [fakeText("4N35的C1不用接東西喔？")], {}, "segment segment-user"),
        fakeEl("div", [fakeText("編輯 複製 分享")], {}, "segment-user-action-row"),
        fakeEl("div", [fakeText("編輯 複製 分享")], {}, "segment-user-actions"),
      ], {}, "chat-content-item chat-content-item-user"),
      fakeEl("div", [
        fakeEl("div", [fakeText("C1 是光電晶體的集極，要接上拉電阻。")], {}, "segment segment-assistant"),
        fakeEl("div", [], {}, "segment-assistant-actions"),
      ], {}, "chat-content-item chat-content-item-assistant"),
    ]);
    const fakeDoc: any = {
      querySelector: (sel: string) => root.querySelector(sel),
      querySelectorAll: (sel: string) => root.querySelectorAll(sel),
    };
    const msgs = registry.extractKimiMessages(domToMarkdown, fakeDoc);
    assert.equal(msgs.length, 2);
    assert.deepEqual(msgs.map((m: any) => m.role), ["user", "assistant"]);
    assert.equal(msgs[0].content, "4N35的C1不用接東西喔？");
    assert.ok(!msgs[0].content.includes("編輯"));
    assert.ok(msgs[1].content.includes("上拉電阻"));
  });

  it("Qwen Dec 2026 DOM: sidebar items without href are collected by chat-item-drag-link with label+occurrence keys", () => {
    // Live probe on chat.qwen.ai/c/<id>: nav/aside count 0, no
    // a[href*='/c/'] anywhere; 60 visible .chat-item-drag-link items in
    // .sidebar-nav__chats, no conversation id in the sidebar DOM,
    // duplicate titles ("Empty Chat History" x2, "New chat" x3).
    const item = (label: string, rect = { width: 296, height: 40 }): any => ({
      textContent: label,
      getAttribute: (name: string) => (name === "aria-label" ? "chat-item" : name === "class" ? "chat-item-drag-link" : null),
      closest: () => null,
      getBoundingClientRect: () => rect,
    });
    const linkEls = [
      item("Empty Chat History"),
      item("GitHub访问能力询问"),
      item("AI Model Academic and 3D"),
      item("Empty Chat History"),
      item("New chat"),
      item("New chat"),
      item("hidden duplicate", { width: 0, height: 0 }),
    ];
    const fakeDoc: any = {
      querySelectorAll: (sel: string) => (sel.includes("chat-item-drag-link") ? linkEls : []),
    };
    const items = registry.collectSidebarHistoryItems("qwen", fakeDoc);
    assert.equal(items.length, 6);
    assert.deepEqual(
      items.map((x: any) => x.label),
      ["Empty Chat History", "GitHub访问能力询问", "AI Model Academic and 3D", "Empty Chat History", "New chat", "New chat"]
    );
    assert.equal(new Set(items.map((x: any) => x.key)).size, 6);
    assert.ok(items.every((x: any) => x.href === "" && x.externalId === "" && x.threadId === ""));

    // Legacy href sidebar still wins when present.
    const legacyEl: any = {
      textContent: "舊版對話",
      getAttribute: (name: string) => (name === "href" ? "/c/abc123def" : null),
      closest: () => null,
    };
    const legacyDoc: any = {
      querySelectorAll: (sel: string) =>
        sel.includes("chat-item-drag-link") ? linkEls : [legacyEl],
    };
    const legacyItems = registry.collectSidebarHistoryItems("qwen", legacyDoc);
    assert.equal(legacyItems.length, 1);
    assert.equal(legacyItems[0].externalId, "abc123def");
    assert.equal(legacyItems[0].key, "abc123def");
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

    // 2) Node version check (>= 22.16.0 for built-in SQLite FTS5)
    assert.equal(checkMinimumNodeVersion("22.15.9").ok, false);
    assert.equal(checkMinimumNodeVersion("22.16.0").ok, true);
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
    assert.equal(pkg.engines?.node, ">=22.16.0");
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

