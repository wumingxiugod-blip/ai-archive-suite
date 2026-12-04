import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import sharp from "sharp";
import { loadConfig, saveConfig } from "../src/config.ts";
import { importArchiveBytes } from "../src/importers.ts";
import { ArchiveStorage } from "../src/storage.ts";
import { DesktopWatcherManager } from "../src/watchers.ts";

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

describe("AI Archive Suite — Disk Persistence, WebP, Audit Events & Merge", () => {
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
    assert.equal(fs.existsSync(dbFile), true, "archive.db should exist on disk");
    assert.equal(fs.existsSync(mdFile), true, "conversation.md should exist on disk");
    assert.equal(fs.existsSync(rawFile), true, "raw.json should exist on disk");

    const mdContent = fs.readFileSync(mdFile, "utf8");
    assert.match(mdContent, /SQLite 持久化測試/);
    assert.match(mdContent, /崩潰恢復/);

    s1.close();

    // Reopen fresh ArchiveStorage instance pointing to the same directory
    const s2 = new ArchiveStorage({ archive_dir: dir });
    const reloaded = s2.getConversation(res.conversation_id!);
    assert.ok(reloaded);
    assert.equal(reloaded!.title, "SQLite 持久化測試");
    assert.equal(reloaded!.messages.length, 2);
    assert.equal(reloaded!.messages[0].timestamp_source, "captured");
    assert.ok(reloaded!.messages[0].first_seen_at.endsWith("Z"));

    // Verify FTS5 full-text search survives restart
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

    // Build a 128x96 gradient PNG (larger than WebP so conversion triggers)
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

    const resolved = storage.resolveAssetFile(meta1!.relpath);
    assert.ok(resolved);
    assert.equal(resolved!.mime, "image/webp");
    assert.equal(fs.existsSync(resolved!.filePath), true);

    const meta2 = await storage.storeAssetBytes(pngBuf, "image/png", "sample.png", "sample");
    assert.ok(meta2);
    assert.equal(meta2!.deduplicated, true);
    assert.equal(meta2!.sha256, meta1!.sha256);

    storage.close();
  });

  it("records edits (version history), detects deleted messages (append-only), and enriches timestamps from official import", async () => {
    const dir = makeTempDir("ai-archive-events-");
    const storage = new ArchiveStorage({ archive_dir: dir });

    // Step 1: Initial live capture from web extension (no server timestamps -> captured)
    const r1 = await storage.upsertConversation({
      platform: "chatgpt",
      account_id: "default",
      external_id: "conv-merge-42",
      title: "Live + Import Merge",
      source_type: "web",
      messages: [
        { role: "user", content: "第一句原本問題" },
        { role: "assistant", content: "第一句回答" },
        { role: "user", content: "這句稍後會被我從平台上刪掉" },
      ],
    });
    assert.equal(r1.status, "created");
    const convId = r1.conversation_id!;

    // Step 2: Live capture sees user edited msg[0] and deleted msg[2]
    const r2 = await storage.upsertConversation({
      platform: "chatgpt",
      account_id: "default",
      external_id: "conv-merge-42",
      title: "Live + Import Merge",
      source_type: "web",
      messages: [
        { role: "user", content: "第一句修改後的問題" },
        { role: "assistant", content: "第一句回答" },
      ],
    });
    assert.equal(r2.status, "updated");
    assert.equal(r2.edited_detected, 1);
    assert.equal(r2.deleted_detected, 1);

    const afterEdit = storage.getConversation(convId)!;
    assert.equal(afterEdit.messages.length, 2);
    assert.equal(afterEdit.messages[0].content_md, "第一句修改後的問題");
    assert.ok(afterEdit.messages[0].edited_at);
    assert.equal(afterEdit.messages[0].previous_versions?.length, 1);
    assert.equal(afterEdit.messages[0].previous_versions?.[0].content_md, "第一句原本問題");

    // Append-only guarantee: deleted message is preserved with deleted_at
    assert.equal(afterEdit.deleted_messages.length, 1);
    assert.equal(afterEdit.deleted_messages[0].content_md, "這句稍後會被我從平台上刪掉");
    assert.ok(afterEdit.deleted_messages[0].deleted_at.endsWith("Z"));

    // Markdown file on disk also archives the deleted message
    const mdText = fs.readFileSync(
      path.join(dir, afterEdit.folder_relpath, "conversation.md"),
      "utf8"
    );
    assert.match(mdText, /Deleted Messages Archive/);
    assert.match(mdText, /這句稍後會被我從平台上刪掉/);

    // Step 3: Official ChatGPT export arrives later with exact server timestamps
    const officialChatGptJson = [
      {
        id: "conv-merge-42",
        title: "Live + Import Merge",
        create_time: 1735689600, // 2025-01-01T00:00:00Z
        update_time: 1735689660,
        current_node: "n2",
        mapping: {
          n1: {
            id: "n1",
            parent: null,
            message: {
              author: { role: "user" },
              create_time: 1735689600,
              content: { parts: ["第一句修改後的問題"] },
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

    const impSummary = await importArchiveBytes(
      storage,
      "conversations.json",
      Buffer.from(JSON.stringify(officialChatGptJson), "utf8"),
      "chatgpt",
      "default"
    );
    assert.equal(impSummary.updated, 1);

    const afterImport = storage.getConversation(convId)!;
    assert.equal(afterImport.messages[0].created_at, "2025-01-01T00:00:00Z");
    assert.equal(afterImport.messages[0].timestamp_source, "source");
    assert.equal(afterImport.messages[1].created_at, "2025-01-01T00:01:00Z");
    assert.equal(afterImport.messages[1].timestamp_source, "source");
    // Deleted message & previous version MUST survive official import!
    assert.equal(afterImport.deleted_messages.length, 1);
    assert.equal(afterImport.messages[0].previous_versions?.length, 1);

    // Verify audit events recorded all event types
    const events = storage.listEvents({ conversation_id: convId, limit: 50 }).items;
    const types = new Set(events.map((e) => e.event_type));
    assert.ok(types.has("conversation_created"));
    assert.ok(types.has("message_added"));
    assert.ok(types.has("message_edited"));
    assert.ok(types.has("message_deleted"));
    assert.ok(types.has("timestamp_enriched"));

    // Step 4: Subsequent web capture must NOT downgrade "source" timestamp back to "captured"
    const r4 = await storage.upsertConversation({
      platform: "chatgpt",
      account_id: "default",
      external_id: "conv-merge-42",
      title: "Live + Import Merge",
      source_type: "web",
      messages: [
        { role: "user", content: "第一句修改後的問題", created_at: "2026-01-01T00:00:00Z" },
        { role: "assistant", content: "第一句回答", created_at: "2026-01-01T00:00:05Z" },
      ],
    });
    assert.equal(r4.status, "unchanged");
    const afterWebAgain = storage.getConversation(convId)!;
    assert.equal(afterWebAgain.messages[0].created_at, "2025-01-01T00:00:00Z");
    assert.equal(afterWebAgain.messages[0].timestamp_source, "source");

    // Step 5: Soft-delete and restore conversation + Corpus JSONL export
    const softDel = storage.softDeleteConversation(convId)!;
    assert.equal(softDel.is_deleted, true);
    assert.ok(softDel.deleted_at);
    assert.equal(storage.listConversations({ include_deleted: false }).total, 0);
    assert.equal(storage.listConversations({ include_deleted: true }).total, 1);

    const restored = storage.restoreConversation(convId)!;
    assert.equal(restored.is_deleted, false);

    const selfCorpus = storage.exportCorpusJsonl({ mode: "self_only" });
    assert.equal(selfCorpus.recordCount, 1);
    const parsedSelf = JSON.parse(selfCorpus.content.trim());
    assert.equal(parsedSelf.self_text, "第一句修改後的問題");
    assert.equal(parsedSelf.ts, "2025-01-01T00:00:00Z");

    storage.close();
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
    cfg.archive_dir = archiveDir;
    cfg.desktop_paths.codex = path.join(rootDir, "codex");
    cfg.desktop_paths.vscode_copilot = path.join(rootDir, "vscode");
    cfg.desktop_paths.cursor = path.join(rootDir, "missing-cursor");
    cfg.desktop_paths.antigravity = path.join(rootDir, "missing-antigravity");
    saveConfig(cfg, cfgPath);

    const reloadedCfg = loadConfig(cfgPath);
    assert.equal(reloadedCfg.desktop_paths.codex, cfg.desktop_paths.codex);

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
