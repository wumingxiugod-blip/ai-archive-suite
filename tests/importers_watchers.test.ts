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

describe("Muse Export (manifest.json turns + transcript .txt)", () => {
  const museManifest = {
    exported_at: "2026-12-11T05:08:48.116+00:00",
    file_name: "EYI Package_12-11-2026_1796965728.zip",
    workspace_files: [],
    voice_audio: [],
    mail: { mailbox_file_path: null, inventory_unavailable: true, messages: [] },
    blobs: null,
    turns: [
      {
        turn_id: "assistant-msg-11111111-1111-4111-8111-111111111111",
        role: "assistant",
        content: "Hello, I am Muse.",
        source: "runtime",
        created_at: "2026-12-10T07:52:22.585+00:00",
        channels: ["main"],
        transcript_file: "Test Chat_12-11-2026_1796965728.txt",
        resources: [],
      },
      {
        turn_id: "22222222-2222-4222-8222-222222222222",
        role: "user",
        content: "Please check this file [[hatch_widget:widget-aaaaaaaa-bbbb-4ccc-dddd-eeeeeeeeeeee]]",
        source: "runtime",
        created_at: "2026-12-10T07:52:28.562+00:00",
        channels: ["main"],
        transcript_file: "Test Chat_12-11-2026_1796965728.txt",
        resources: [
          {
            kind: "citation",
            uri: "https://example.com/docs",
            label: "Example Docs",
            mime_type: null,
            size_bytes: null,
            metadata_json: "{}",
            bundled_file_path: null,
            unresolved_reason: "resource URI is not a readable local file reference",
          },
          {
            kind: "file",
            uri: "workspace/user/files/notes.pdf",
            label: "notes.pdf",
            mime_type: "application/pdf",
            size_bytes: 1234,
            metadata_json: "{}",
            bundled_file_path: "workspace/user/files/notes.pdf",
            unresolved_reason: null,
          },
        ],
      },
      {
        turn_id: "assistant-msg-33333333-3333-4333-8333-333333333333",
        role: "assistant",
        content: "   ",
        source: "runtime",
        created_at: "2026-12-10T07:53:00.000+00:00",
        channels: ["main"],
        transcript_file: "Test Chat_12-11-2026_1796965728.txt",
        resources: [],
      },
      {
        turn_id: "assistant-msg-44444444-4444-4444-8444-444444444444",
        role: "assistant",
        content: "Done.",
        source: "runtime",
        created_at: "2026-12-10T07:53:10.000+00:00",
        channels: ["main"],
        transcript_file: "Test Chat_12-11-2026_1796965728.txt",
        resources: [],
      },
    ],
  };

  const museTranscript = [
    "Test Chat",
    "",
    "[2026-12-10 07:52:22] Muse AI: Hello, I am Muse.",
    "[2026-12-10 07:52:28] You: Please check this file",
    "which spans two lines.",
    "[2026-12-10 07:53:10] Muse AI: Done.",
    "",
  ].join("\n");

  it("imports manifest.json: roles, timestamps, platform_msg_id, citations, file references, strips widget tokens, skips empty turns", async () => {
    const dir = makeTempDir("ai-archive-muse-manifest-");
    const storage = new ArchiveStorage({ archive_dir: dir });
    const imp = await importArchiveBytes(
      storage,
      "manifest.json",
      Buffer.from(JSON.stringify(museManifest), "utf8"),
      "auto",
      "default",
      "",
      { vaultRaw: false }
    );
    assert.equal(imp.created, 1);
    assert.deepEqual(imp.platforms_detected, ["muse"]);

    const listed = storage.listConversations({ platform: "muse", account_id: "default" });
    assert.equal(listed.total, 1);
    const conv = storage.getConversation(listed.items[0].id)!;
    assert.equal(conv.title, "Test Chat");
    assert.equal(conv.external_id, "muse_test_chat");
    assert.equal(conv.messages.length, 3);

    assert.equal(conv.messages[0].role, "assistant");
    assert.equal(conv.messages[0].content_md, "Hello, I am Muse.");
    assert.equal(conv.messages[0].platform_msg_id, "assistant-msg-11111111-1111-4111-8111-111111111111");
    assert.ok(conv.messages[0].created_at.startsWith("2026-12-10T07:52:22"));
    assert.equal(conv.messages[0].timestamp_source, "source");

    assert.equal(conv.messages[1].role, "user");
    assert.equal(conv.messages[1].content_md, "Please check this file\n[附件: notes.pdf]");
    assert.ok(!conv.messages[1].content_md.includes("hatch_widget"));
    assert.equal(conv.messages[1].citations?.length, 1);
    assert.equal(conv.messages[1].citations?.[0].url, "https://example.com/docs");
    assert.equal(conv.messages[1].citations?.[0].title, "Example Docs");
    assert.equal(conv.messages[1].platform_msg_id, "22222222-2222-4222-8222-222222222222");

    assert.equal(conv.messages[2].role, "assistant");
    assert.equal(conv.messages[2].content_md, "Done.");
    storage.close();
  });

  it("imports a transcript .txt fallback with multi-line turns", async () => {
    const dir = makeTempDir("ai-archive-muse-txt-");
    const srcDir = makeTempDir("ai-archive-muse-txt-src-");
    const txtPath = path.join(srcDir, "Test Chat_12-11-2026_1796965728.txt");
    fs.writeFileSync(txtPath, museTranscript, "utf8");
    const storage = new ArchiveStorage({ archive_dir: dir });
    const imp = await importArchiveFile(
      storage,
      txtPath,
      "Test Chat_12-11-2026_1796965728.txt",
      "auto",
      "default",
      "",
      { vaultRaw: false }
    );
    assert.equal(imp.created, 1);
    assert.deepEqual(imp.platforms_detected, ["muse"]);

    const listed = storage.listConversations({ platform: "muse", account_id: "default" });
    assert.equal(listed.total, 1);
    const conv = storage.getConversation(listed.items[0].id)!;
    assert.equal(conv.title, "Test Chat");
    assert.equal(conv.external_id, "muse_test_chat");
    assert.equal(conv.messages.length, 3);
    assert.equal(conv.messages[0].role, "assistant");
    assert.equal(conv.messages[0].content_md, "Hello, I am Muse.");
    assert.ok(conv.messages[0].created_at.startsWith("2026-12-10T07:52:22"));
    assert.equal(conv.messages[1].role, "user");
    assert.equal(conv.messages[1].content_md, "Please check this file\nwhich spans two lines.");
    assert.equal(conv.messages[2].role, "assistant");
    assert.equal(conv.messages[2].content_md, "Done.");
    storage.close();
  });

  it("imports an EYI-style zip with manifest.json + transcript once, ignoring bundled workspace files", async () => {
    const exportZip = new AdmZip();
    exportZip.addFile("manifest.json", Buffer.from(JSON.stringify(museManifest), "utf8"));
    exportZip.addFile("Test Chat_12-11-2026_1796965728.txt", Buffer.from(museTranscript, "utf8"));
    exportZip.addFile("workspace/notes.md", Buffer.from("# unrelated workspace file\n", "utf8"));

    const dir = makeTempDir("ai-archive-muse-zip-");
    const storage = new ArchiveStorage({ archive_dir: dir });
    const imp = await importArchiveBytes(storage, "EYI Package.zip", exportZip.toBuffer(), "auto", "default", "", {
      vaultRaw: false,
    });
    assert.equal(imp.created, 1);
    assert.equal(imp.updated, 0);
    assert.equal(imp.unchanged, 0);
    assert.deepEqual(imp.platforms_detected, ["muse"]);

    const listed = storage.listConversations({ platform: "muse", account_id: "default" });
    assert.equal(listed.total, 1);
    const conv = storage.getConversation(listed.items[0].id)!;
    assert.equal(conv.title, "Test Chat");
    assert.equal(conv.messages.length, 3);
    assert.equal(conv.messages[1].content_md, "Please check this file\n[附件: notes.pdf]");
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

