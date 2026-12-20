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

describe("Life Archive Suite v3.1 — P0/P1/P2/P3 Scale, Importers, Workers, Offline Viewer, OCR, MCP & Embeddings", () => {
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

  it("Section 2: discoverConversationDirs & offline viewer skip all top-level underscore dirs while backup filter preserves archival dirs", async () => {
    const dir = makeTempDir("p0-batch1-");
    const storage = new ArchiveStorage({ archive_dir: dir, save_raw_json: true });
    await storage.upsertConversation({
      platform: "chatgpt",
      external_id: "real-conv-1",
      title: "Real Conversation",
      source_type: "web",
      messages: [
        { role: "user", content: "Real message 1", created_at: "2026-09-01T10:00:00Z" },
        { role: "assistant", content: "Real reply 1", created_at: "2026-09-01T10:01:00Z" },
      ],
    });
    storage.close();

    // Plant decoy raw.json and conversation.md inside every top-level underscore directory
    const underscoreDirs = [
      "_assets",
      "_imports_raw",
      "_user_metadata",
      "_software",
      "_tools",
      "_viewer_index",
      "_reviews",
      "_inbox",
      "_pre_change_snapshots",
      "_versions",
      "_archived_removed",
      "_custom_future_dir",
    ];
    for (const u of underscoreDirs) {
      const sub = path.join(dir, u, "nested_decoy");
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(
        path.join(sub, "raw.json"),
        JSON.stringify({
          platform: "chatgpt",
          external_id: `decoy-${u}`,
          title: `Decoy ${u}`,
          messages: [{ seq: 0, role: "user", content_md: "decoy" }],
        }),
        "utf8"
      );
      fs.writeFileSync(path.join(sub, "conversation.md"), "# Decoy\n\n## user\ndecoy\n", "utf8");
    }
    fs.writeFileSync(path.join(dir, "!AI_Archive需要處理.txt"), "alert file", "utf8");

    // 1. discoverConversationDirs must return ONLY the real conversation
    const discovered = discoverConversationDirs(dir);
    assert.equal(discovered.length, 1);
    assert.ok(!discovered[0].relPath.startsWith("_"));

    // 2. Rebuild must not import any decoy conversations
    const tmpDb = path.join(makeTempDir("p0-batch1-"), "rebuilt.db");
    const rebuilt = rebuildDatabaseFromArchiveDir(dir, { targetDbPath: tmpDb, replaceExisting: true });
    assert.equal(rebuilt.ok, true, rebuilt.errors.join("; "));
    assert.equal(rebuilt.conversations_rebuilt, 1);

    // 3. collectArchiveFilesAsync must include archival underscore dirs and exclude local/replica-only ones
    const collected = await collectArchiveFilesAsync(dir);
    const relPaths = new Set(collected.map((f) => f.relPath));
    for (const kept of ["_user_metadata", "_software", "_tools", "_viewer_index", "_reviews", "_assets", "_imports_raw"]) {
      assert.ok(
        relPaths.has(`${kept}/nested_decoy/raw.json`),
        `Expected ${kept} to be included in backup manifest`
      );
    }
    for (const excluded of ["_pre_change_snapshots", "_inbox", "_versions", "_archived_removed"]) {
      assert.ok(
        !relPaths.has(`${excluded}/nested_decoy/raw.json`),
        `Expected ${excluded} to be excluded from backup manifest`
      );
    }
    assert.ok(!relPaths.has("!AI_Archive需要處理.txt"), "Persistent alert text file must be excluded from backup");

    // 4. Offline viewer HTML must contain underscore filter guard
    const reopen = new ArchiveStorage({ archive_dir: dir, skip_user_metadata_sync: true });
    const viewer = generateOfflineViewerHtml(reopen);
    assert.equal(viewer.entries_count, 1);
    assert.ok(viewer.html.includes('startsWith("_")'));
    reopen.close();
  });

  it("M1: life_stages & people plain-text _user_metadata backup, exact-ID rebuild, mismatch detection, and startup sync", async () => {
    const dir = makeTempDir("p0-batch1-");
    const mirrorDir = makeTempDir("p0-batch1-");
    const storage = new ArchiveStorage({ archive_dir: dir, save_raw_json: true });

    await storage.upsertConversation({
      platform: "line",
      external_id: "line-m1-room",
      title: "M1 Family Chat",
      source_type: "import",
      messages: [
        { role: "user", speaker: "小名", content: "早安", created_at: "2025-05-01T08:00:00Z" },
        { role: "other", speaker: "阿華", content: "早安呀", created_at: "2025-05-01T08:01:00Z" },
      ],
    });

    // Create stages with a deleted gap so IDs are non-contiguous (1 and 3)
    const st1 = storage.createLifeStage({
      name: "研究所時期",
      start_date: "2022-09-01",
      end_date: "2024-06-30",
      color: "#10b981",
      note: "論文衝刺",
    });
    const stTemp = storage.createLifeStage({
      name: "暫時階段",
      start_date: "2024-07-01",
      end_date: "2024-07-31",
    });
    assert.equal(storage.deleteLifeStage(stTemp.id), true);
    const st2 = storage.createLifeStage({
      name: "第一份工作",
      start_date: "2024-08-01",
      end_date: "2026-12-31",
      color: "#f59e0b",
      note: "工程師",
    });
    assert.equal(st1.id, 1);
    assert.equal(st2.id, 3);

    // Create person with is_self=true and multiple aliases (also with an ID gap)
    const tempPerson = storage.createPerson({ display_name: "暫時人物" });
    assert.equal(storage.deletePerson(tempPerson.id), true);
    const selfPerson = storage.createPerson({
      display_name: "我自己",
      note: "本人帳號彙整",
      is_self: true,
      aliases: [
        { platform: "line", speaker_name: "小名" },
        { platform: "discord", speaker_name: "ming_dev" },
      ],
    });
    assert.equal(selfPerson.id, 2);
    const friendPerson = storage.createPerson({
      display_name: "阿華",
      note: "大學同學",
      is_self: false,
      aliases: [{ platform: "line", speaker_name: "阿華" }],
    });

    // Verify plain-text JSON files were written atomically under _user_metadata/
    const stagesJsonPath = path.join(dir, "_user_metadata", "life_stages.json");
    const peopleJsonPath = path.join(dir, "_user_metadata", "people.json");
    assert.ok(fs.existsSync(stagesJsonPath));
    assert.ok(fs.existsSync(peopleJsonPath));

    const stagesDisk = JSON.parse(fs.readFileSync(stagesJsonPath, "utf8")) as {
      schema_version: number;
      updated_at: string;
      life_stages: Array<{ id: number; name: string }>;
    };
    assert.equal(stagesDisk.schema_version, ARCHIVE_SCHEMA_VERSION);
    assert.ok(stagesDisk.updated_at);
    assert.deepEqual(
      stagesDisk.life_stages.map((s) => [s.id, s.name]),
      [
        [1, "研究所時期"],
        [3, "第一份工作"],
      ]
    );

    const peopleDisk = JSON.parse(fs.readFileSync(peopleJsonPath, "utf8")) as {
      schema_version: number;
      people: Array<{ id: number; display_name: string; is_self: boolean; aliases: Array<{ platform: string; speaker_name: string }> }>;
    };
    assert.equal(peopleDisk.schema_version, ARCHIVE_SCHEMA_VERSION);
    const diskSelf = peopleDisk.people.find((p) => p.id === selfPerson.id);
    assert.ok(diskSelf);
    assert.equal(diskSelf.is_self, true);
    assert.equal(diskSelf.aliases.length, 2);

    // Mirror backup manifest must include both _user_metadata files
    const mirrorRes = await runDirectoryMirrorBackup(storage, mirrorDir);
    assert.equal(mirrorRes.ok, true);
    const manifest = JSON.parse(fs.readFileSync(mirrorRes.manifest_path, "utf8")) as {
      files: Array<{ path: string }>;
    };
    const manifestPaths = new Set(manifest.files.map((f) => f.path));
    assert.ok(manifestPaths.has("_user_metadata/life_stages.json"));
    assert.ok(manifestPaths.has("_user_metadata/people.json"));

    // Verify rebuild passes cleanly before corruption
    const verifyOk = verifyArchiveRebuild(storage);
    assert.equal(verifyOk.ok, true, verifyOk.mismatches.join("; "));
    assert.equal(verifyOk.rebuilt.life_stages, 2);
    assert.equal(verifyOk.rebuilt.people, 2);
    assert.equal(verifyOk.rebuilt.person_aliases, 3);

    // Delete archive.db completely and rebuild from folder -> exact IDs, is_self, notes & aliases must match
    storage.close();
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const p = path.join(dir, `archive.db${suffix}`);
      if (fs.existsSync(p)) fs.rmSync(p, { force: true });
    }

    const rebuildRes = rebuildDatabaseFromArchiveDir(dir);
    assert.equal(rebuildRes.ok, true, rebuildRes.errors.join("; "));
    assert.equal(rebuildRes.life_stages_rebuilt, 2);
    assert.equal(rebuildRes.people_rebuilt, 2);
    assert.equal(rebuildRes.person_aliases_rebuilt, 3);

    const reopened = new ArchiveStorage({ archive_dir: dir });
    const stagesAfter = reopened.listLifeStages().sort((a, b) => a.id - b.id);
    assert.deepEqual(
      stagesAfter.map((s) => ({ id: s.id, name: s.name, note: s.note, color: s.color })),
      [
        { id: 1, name: "研究所時期", note: "論文衝刺", color: "#10b981" },
        { id: 3, name: "第一份工作", note: "工程師", color: "#f59e0b" },
      ]
    );
    const peopleAfter = reopened.listPeople();
    const restoredSelf = peopleAfter.find((p) => p.id === selfPerson.id);
    const restoredFriend = peopleAfter.find((p) => p.id === friendPerson.id);
    assert.ok(restoredSelf);
    assert.equal(restoredSelf.display_name, "我自己");
    assert.equal(restoredSelf.note, "本人帳號彙整");
    assert.equal(restoredSelf.is_self, true);
    assert.equal(restoredSelf.aliases.length, 2);
    assert.ok(restoredFriend);
    assert.equal(restoredFriend.is_self, false);
    assert.ok(reopened.getThirdPartyPrivacyNames().includes("阿華"));
    assert.ok(!reopened.getThirdPartyPrivacyNames().includes("我自己"));

    // Next insert after rebuild must NOT collide with preserved IDs
    const stNext = reopened.createLifeStage({
      name: "未來階段",
      start_date: "2027-01-01",
      end_date: "2027-12-31",
    });
    assert.ok(stNext.id > 3);

    // Corrupt people.json -> verifyArchiveRebuild MUST fail and trigger rebuild_mismatch alert
    const backupPeopleJson = fs.readFileSync(peopleJsonPath, "utf8");
    fs.writeFileSync(peopleJsonPath, "{ broken json !!!", "utf8");
    const cfg = createDefaultConfig();
    cfg.archive_dir = dir;
    const scheduler = new MaintenanceScheduler(reopened, () => cfg, path.join(makeTempDir("p0-batch1-"), "cfg.json"));
    const verifyBad = verifyArchiveRebuild(reopened);
    assert.equal(verifyBad.ok, false);
    assert.ok(verifyBad.mismatches.length >= 1);
    const maintAlerts = scheduler.getMaintenanceStatus().alerts;
    assert.ok(
      maintAlerts.some((a) => a.code === "rebuild_mismatch" && a.severity === "critical"),
      "Corrupt _user_metadata JSON must trigger critical rebuild_mismatch alert"
    );

    // Restore valid JSON, then tamper a value -> startup reconciliation must let DB win & log event
    fs.writeFileSync(peopleJsonPath, backupPeopleJson.replace("大學同學", "外部被篡改備註"), "utf8");
    reopened.close();
    const reconciled = new ArchiveStorage({ archive_dir: dir });
    const rewrittenPeople = fs.readFileSync(peopleJsonPath, "utf8");
    assert.ok(rewrittenPeople.includes("大學同學"), "DB must win on startup reconciliation");
    assert.ok(!rewrittenPeople.includes("外部被篡改備註"));
    const syncRuns = reconciled.listMaintenanceRuns(10).filter((r) => r.task_type === "user_metadata_sync");
    assert.ok(syncRuns.length >= 1, "Reconciliation must record a user_metadata_sync event");
    reconciled.close();

    // Startup auto-restore when all 3 DB tables are empty and _user_metadata/*.json exists
    const freshDbDir = makeTempDir("p0-batch1-");
    fs.mkdirSync(path.join(freshDbDir, "_user_metadata"), { recursive: true });
    fs.copyFileSync(stagesJsonPath, path.join(freshDbDir, "_user_metadata", "life_stages.json"));
    fs.copyFileSync(peopleJsonPath, path.join(freshDbDir, "_user_metadata", "people.json"));
    const autoRestored = new ArchiveStorage({ archive_dir: freshDbDir });
    assert.equal(autoRestored.listLifeStages().length, 3);
    assert.equal(autoRestored.listPeople().length, 2);
    assert.equal(autoRestored.listPeople().find((p) => p.id === selfPerson.id)?.is_self, true);
    autoRestored.close();
  });

  it("M4: default archive_dir outside PROJECT_ROOT, archive_inside_repo warning, 7-day no_backup_destination escalation, and SHA-256 verified folder migration", async () => {
    // 1. Fresh default archive_dir must be outside PROJECT_ROOT
    const defaultCfg = createDefaultConfig();
    const relFromProj = path.relative(PROJECT_ROOT, path.resolve(defaultCfg.archive_dir));
    assert.ok(
      relFromProj.startsWith("..") || path.isAbsolute(relFromProj),
      `Default archive_dir (${defaultCfg.archive_dir}) must be outside PROJECT_ROOT (${PROJECT_ROOT})`
    );
    assert.equal(
      getDefaultArchiveDir("win32", "/home/ignored", "C:\\Users\\Alice"),
      path.join("C:\\Users\\Alice", "Documents", "AI_Archive")
    );
    assert.equal(
      getDefaultArchiveDir("linux", "/home/alice"),
      path.join("/home/alice", "AI_Archive")
    );

    // 2. Existing config.json archive_dir must NOT be altered on loadConfig()
    const cfgDir = makeTempDir("p0-batch1-");
    const customArchiveDir = path.join(cfgDir, "Legacy_AI_Archive");
    const cfgPath = path.join(cfgDir, "config.json");
    saveConfig({ ...createDefaultConfig(), archive_dir: customArchiveDir }, cfgPath);
    const loadedExisting = loadConfig(cfgPath);
    assert.equal(loadedExisting.archive_dir, customArchiveDir);

    // 3. archive_dir inside a directory with .git triggers archive_inside_repo warning
    const fakeRepoRoot = makeTempDir("p0-batch1-");
    fs.mkdirSync(path.join(fakeRepoRoot, ".git"), { recursive: true });
    const inRepoArchive = path.join(fakeRepoRoot, "AI_Archive");
    assert.equal(isPathInsideGitRepo(inRepoArchive), true);

    const storage = new ArchiveStorage({ archive_dir: inRepoArchive, save_raw_json: true });
    await storage.upsertConversation({
      platform: "claude",
      external_id: "m4-conv-1",
      title: "M4 Migration Test",
      source_type: "web",
      messages: [
        { role: "user", content: "Move me safely outside git repo", created_at: "2026-09-02T10:00:00Z" },
      ],
    });
    storage.createLifeStage({
      name: "搬移前階段",
      start_date: "2026-01-01",
      end_date: "2026-12-31",
    });

    const nowMs = Date.parse("2026-09-20T12:00:00Z");
    const recentCfg = {
      ...createDefaultConfig(),
      archive_dir: inRepoArchive,
      backup_destinations: [],
      archive_created_at: "2026-09-18", // 2 days ago (< 7 days)
    };
    const schedulerRecent = new MaintenanceScheduler(storage, () => recentCfg, cfgPath);
    const statusRecent = schedulerRecent.getMaintenanceStatus(nowMs);
    assert.equal(statusRecent.archive_inside_repo, true);
    assert.ok(
      statusRecent.alerts.some((a) => a.code === "archive_inside_repo" && a.severity === "warning"),
      "Expected archive_inside_repo warning when archive_dir is inside a git repo"
    );
    const noBackupRecent = statusRecent.alerts.find((a) => a.code === "no_backup_destination");
    assert.ok(noBackupRecent);
    assert.equal(noBackupRecent.severity, "warning");

    // 4. After 7+ days without backup destination, no_backup_destination escalates to critical
    const oldCfg = {
      ...recentCfg,
      archive_created_at: "2026-09-10", // 10 days ago (>= 7 days)
    };
    const schedulerOld = new MaintenanceScheduler(storage, () => oldCfg, cfgPath);
    const statusOld = schedulerOld.getMaintenanceStatus(nowMs);
    const noBackupOld = statusOld.alerts.find((a) => a.code === "no_backup_destination");
    assert.ok(noBackupOld);
    assert.equal(noBackupOld.severity, "critical");

    // 5. Guided SHA-256 verified directory migration keeps old folder & updates config
    const outsideTarget = path.join(makeTempDir("p0-batch1-"), "Safe_AI_Archive");
    assert.equal(isPathInsideGitRepo(outsideTarget), false);
    let updatedCfgDir = "";
    const migRes = await migrateArchiveDirectory(storage, outsideTarget, {
      updateConfig: (nextDir) => {
        updatedCfgDir = nextDir;
        saveConfig({ ...oldCfg, archive_dir: nextDir }, cfgPath);
      },
    });
    assert.equal(migRes.ok, true);
    assert.equal(migRes.old_dir_kept, true);
    assert.equal(migRes.db_integrity_ok, true);
    assert.equal(migRes.target_inside_git_repo, false);
    assert.ok(migRes.verified_files >= 4);
    assert.equal(updatedCfgDir, path.resolve(outsideTarget));
    assert.equal(loadConfig(cfgPath).archive_dir, path.resolve(outsideTarget));

    // Old directory must still exist intact
    assert.ok(fs.existsSync(path.join(inRepoArchive, "archive.db")));
    assert.ok(fs.existsSync(path.join(inRepoArchive, "_user_metadata", "life_stages.json")));

    // New directory must open cleanly with all conversations & user metadata
    storage.close();
    const migratedStorage = new ArchiveStorage({ archive_dir: outsideTarget });
    assert.equal(migratedStorage.listConversations({}).total, 1);
    assert.equal(migratedStorage.listLifeStages().length, 1);
    assert.equal(migratedStorage.listLifeStages()[0].name, "搬移前階段");
    migratedStorage.close();
  });
});







