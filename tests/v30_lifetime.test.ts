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

describe("Life Archive Suite v3.0.0 — Lifetime Archival Edition (F1–F4, A1–A4, B1–B4, C1–C5)", () => {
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
        body: JSON.stringify({ auto_repair: false }),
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

