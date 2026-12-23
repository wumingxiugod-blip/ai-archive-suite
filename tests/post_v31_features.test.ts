import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import AdmZip from "adm-zip";
import { createApp } from "../server.ts";
import {
  repairReplica,
  runDirectoryMirrorBackup,
  verifyBackupReplica,
} from "../src/backup.ts";
import type { BackupManifest } from "../src/backup.ts";
import { DEFAULT_CONFIG, saveConfig } from "../src/config.ts";
import type { AppConfig } from "../src/config.ts";
import {
  listInboxFailedFiles,
  resolveInboxDir,
  scanInboxOnce,
} from "../src/inbox.ts";
import {
  discoverConversationDirs,
  rebuildDatabaseFromArchiveDir,
  verifyReplicaRebuild,
} from "../src/rebuild.ts";
import {
  MaintenanceScheduler,
  MIN_COMPATIBLE_EXTENSION_VERSION,
  compareSemver,
} from "../src/scheduler.ts";
import {
  ensureSoftwareSnapshot,
  selectSoftwareSnapshotsToKeep,
} from "../src/software_snapshot.ts";
import { writeStandaloneRestoreTool } from "../src/standalone_restore.ts";
import { writeOfflineViewer, writeViewerSearchShards } from "../src/static_viewer.ts";
import { removeTempDir } from "./helpers/test_utils.ts";
import { pythonSkipReason, requirePython } from "./helpers/python.ts";
import { ArchiveStorage } from "../src/storage.ts";
import { searchViewerShardEntries } from "../src/viewer_search_core.ts";
import {
  createPreChangeSnapshot,
  pruneBackupVersions,
  selectVersionDatesToKeep,
} from "../src/versioning.ts";
import {
  computeYearlyReviewData,
  extractTopKeywords,
  writeYearlyReviewHtml,
} from "../src/yearly_review.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

async function startTestServer(app: ReturnType<typeof createApp>["app"]): Promise<{
  base: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// Minimal 1x1 PNG buffer
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("Post-v3.1.0 Archival Hardening & UX Suite (M2, M6, M3, M5, U3, U1, U2, S1, S2, S4)", () => {
  it("M2: backup versioning preserves pre-overwrite files, enforces same-day first-copy, 400-day retention, orphan immunity, and local pre-change snapshots", async () => {
    const tmp = makeTempDir("ai-archive-m2-");
    const archiveDir = path.join(tmp, "AI_Archive");
    const replicaDir = path.join(tmp, "Replica");
    const storage = new ArchiveStorage({
      archive_dir: archiveDir,
      keep_original_images: true,
      convert_images_to_webp: false,
      save_raw_json: true,
    });

    try {
      const res = await storage.upsertConversation({
        platform: "chatgpt",
        external_id: "m2-conv-1",
        title: "M2 Versioned Conversation",
        created_at: "2025-05-01T02:00:00Z",
        updated_at: "2025-05-01T02:05:00Z",
        messages: [
          {
            role: "user",
            speaker: "Alice",
            content_md: "Original intact message v1",
            created_at: "2025-05-01T02:00:00Z",
          },
          {
            role: "assistant",
            speaker: "ChatGPT",
            content_md: "Original intact reply v1",
            created_at: "2025-05-01T02:01:00Z",
          },
        ],
      });

      const conv = storage.getConversation(res.conversation_id!)!;
      const rawRel = `${conv.folder_relpath}/raw.json`;
      const sourceRaw = path.join(archiveDir, ...rawRel.split("/"));
      const replicaRaw = path.join(replicaDir, ...rawRel.split("/"));
      const day1Ms = Date.parse("2026-06-15T02:00:00Z"); // 2026-06-15 Asia/Taipei

      // 1. Initial backup
      const b1 = await runDirectoryMirrorBackup(storage, replicaDir, {
        nowMs: day1Ms,
        mirrorDbPolicy: "always",
      });
      assert.equal(b1.ok, true);
      const originalHash = sha256File(replicaRaw);
      assert.equal(originalHash, sha256File(sourceRaw));

      // 2. Corrupt/overwrite source raw.json and backup again same day
      fs.writeFileSync(sourceRaw, '{"corrupted": "bad_write_1"}\n', "utf8");
      const b2 = await runDirectoryMirrorBackup(storage, replicaDir, {
        nowMs: day1Ms + 3600_000,
        mirrorDbPolicy: "always",
      });
      assert.equal(b2.ok, true);
      assert.ok((b2.versioned_files || 0) >= 1, "Must record versioned files");
      assert.equal(fs.readFileSync(replicaRaw, "utf8"), '{"corrupted": "bad_write_1"}\n');

      const versionedRaw = path.join(replicaDir, "_versions", "2026-06-15", ...rawRel.split("/"));
      assert.equal(fs.existsSync(versionedRaw), true, "Pre-overwrite copy must exist in _versions/<taipeiDate>/");
      assert.equal(sha256File(versionedRaw), originalHash, "Versioned copy hash must match first backup");

      // 3. Second overwrite on the same Taipei day MUST NOT overwrite the morning's first snapshot
      fs.writeFileSync(sourceRaw, '{"corrupted": "bad_write_2"}\n', "utf8");
      await runDirectoryMirrorBackup(storage, replicaDir, {
        nowMs: day1Ms + 7200_000,
        mirrorDbPolicy: "always",
      });
      assert.equal(sha256File(versionedRaw), originalHash, "Same-day second overwrite must keep first snapshot");

      // 4. verifyBackupReplica and mirrorPruneOrphans: true must NOT flag or remove _versions/
      const vRes = await verifyBackupReplica(replicaDir);
      assert.equal(vRes.ok, true, "verifyBackupReplica must pass with _versions/ present");
      const b3 = await runDirectoryMirrorBackup(storage, replicaDir, {
        nowMs: day1Ms + 10800_000,
        mirrorPruneOrphans: true,
        mirrorDbPolicy: "always",
      });
      assert.equal(b3.ok, true);
      assert.equal(fs.existsSync(versionedRaw), true, "mirrorPruneOrphans must never delete _versions/");

      // 5. Simulate 400 days of snapshots via injectable nowMs and verify retention policy
      const allDates: string[] = [];
      const endDateMs = Date.parse("2026-06-15T04:00:00Z");
      for (let i = 0; i < 400; i++) {
        const d = new Date(endDateMs - i * 86400_000);
        const ymd = d.toISOString().slice(0, 10);
        allDates.push(ymd);
        const dayDir = path.join(replicaDir, "_versions", ymd);
        fs.mkdirSync(dayDir, { recursive: true });
        fs.writeFileSync(path.join(dayDir, "sample.txt"), `day-${ymd}`, "utf8");
        fs.writeFileSync(path.join(dayDir, "archive.db"), `db-${ymd}`, "utf8");
      }

      const expectedKeep = selectVersionDatesToKeep(allDates, "2026-06-15", {
        dailyDays: 30,
        quarterlyKeep: true,
      });
      assert.ok(expectedKeep.size >= 33 && expectedKeep.size <= 36, `Expected ~34 kept dates (30 daily + 4-5 quarters), got ${expectedKeep.size}`);

      const pruneRes = await pruneBackupVersions(replicaDir, {
        nowMs: endDateMs,
        dailyDays: 30,
        quarterlyKeep: true,
        dbMaxKeep: 3,
      });
      assert.ok(pruneRes.pruned_dirs > 350, "Old non-quarterly daily dirs must be pruned");
      assert.equal(pruneRes.kept_db_dates.length, 3, "archive.db historical copies must be capped at 3");

      // Verify kept dirs match selector and archive.db only exists in top 3
      const surviving = fs
        .readdirSync(path.join(replicaDir, "_versions"))
        .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
      assert.equal(surviving.length, expectedKeep.size);
      const dbCount = surviving.filter((d) =>
        fs.existsSync(path.join(replicaDir, "_versions", d, "archive.db"))
      ).length;
      assert.equal(dbCount, 3, "Only 3 archive.db historical snapshots may remain");

      // 6. Local pre-change snapshots before reclassifySelfSpeaker (capped at 5, excludes _assets/)
      await storage.upsertConversation({
        platform: "line",
        external_id: "m2-line-1",
        title: "LINE Reclassify Test",
        messages: [
          {
            role: "assistant",
            speaker: "MyLineNick",
            content_md: "Hello from LINE",
            created_at: "2026-05-01T02:00:00Z",
            attachments: [{ data_url: `data:image/png;base64,${TINY_PNG_BASE64}`, mime: "image/png", alt: "pic.png" }],
          },
        ],
      });

      // Trigger 6 snapshots (1 via reclassifySelfSpeaker + 5 direct calls) -> max 5 retained
      const reclassRes = storage.reclassifySelfSpeaker({
        platform: "line",
        speaker_names: ["MyLineNick"],
        is_self: true,
      });
      assert.equal(reclassRes.updated_messages, 1);

      const lineFolders = storage.getConversationFolderRelpaths({ platform: "line" });
      for (let i = 0; i < 6; i++) {
        createPreChangeSnapshot(archiveDir, "reparse_vault", lineFolders, {
          nowMs: Date.parse("2026-06-15T04:00:00Z") + i * 2000,
          maxKeep: 5,
        });
      }

      const snapRoot = path.join(archiveDir, "_pre_change_snapshots");
      const snapDirs = fs.readdirSync(snapRoot);
      assert.equal(snapDirs.length, 5, "Pre-change snapshots must retain at most 5 entries");
      const latestSnap = path.join(snapRoot, snapDirs.sort().at(-1)!);
      const latestLineFolder = path.join(latestSnap, ...lineFolders[0].split("/"));
      assert.equal(fs.existsSync(path.join(latestLineFolder, "conversation.md")), true);
      assert.equal(fs.existsSync(path.join(latestLineFolder, "raw.json")), true);
      assert.equal(fs.existsSync(path.join(latestSnap, "_assets")), false, "Snapshots must NEVER copy _assets/");
      assert.equal(
        discoverConversationDirs(archiveDir).some((d) => d.relPath.startsWith("_pre_change_snapshots")),
        false,
        "discoverConversationDirs must skip _pre_change_snapshots/"
      );
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("M6: detects authoritative asset bit-rot (excluding thumbs), auto-repairs from source or sibling replica, raises critical when unrepairable, and fixes missing-manifest hash trap", async () => {
    const tmp = makeTempDir("ai-archive-m6-");
    const archiveDir = path.join(tmp, "AI_Archive");
    const replicaA = path.join(tmp, "ReplicaA");
    const replicaB = path.join(tmp, "ReplicaB");
    const storage = new ArchiveStorage({
      archive_dir: archiveDir,
      keep_original_images: true,
      convert_images_to_webp: true,
      save_raw_json: true,
    });

    try {
      await storage.upsertConversation({
        platform: "chatgpt",
        external_id: "m6-conv-1",
        title: "M6 Asset Bit-Rot Test",
        messages: [
          {
            role: "user",
            speaker: "User",
            content_md: "Check this image",
            created_at: "2026-05-10T04:00:00Z",
            attachments: [{ data_url: `data:image/png;base64,${TINY_PNG_BASE64}`, mime: "image/png", alt: "sample.png" }],
          },
        ],
      });

      const cfgPath = path.join(tmp, "config.json");
      const cfg: AppConfig = {
        ...DEFAULT_CONFIG,
        archive_dir: archiveDir,
        backup_destinations: [replicaA, replicaB],
        alert_file_path: path.join(tmp, "!AI_Archive需要處理.txt"),
      };
      saveConfig(cfg, cfgPath);
      const scheduler = new MaintenanceScheduler(storage, () => cfg, cfgPath);

      const backupRes = await scheduler.runMultiLocationBackup();
      assert.equal(backupRes.ok, true);

      // Find the original asset file (NOT under _assets/thumbs/)
      const manifestA = JSON.parse(
        fs.readFileSync(path.join(replicaA, "backup_manifest.json"), "utf8")
      ) as BackupManifest;
      const assetEntry = manifestA.files.find(
        (f) => f.path.startsWith("_assets/") && !f.path.startsWith("_assets/thumbs/")
      );
      assert.ok(assetEntry, "Must have an original asset file in backup manifest");
      const thumbEntry = manifestA.files.find((f) => f.path.startsWith("_assets/thumbs/"));
      assert.ok(thumbEntry, "Must have a derived WebP thumbnail in backup manifest");

      // Verify healthy replica does NOT falsely flag _assets/thumbs/<sha256>.webp
      const cleanVerify = await verifyBackupReplica(replicaA);
      assert.equal(cleanVerify.ok, true, "Derived WebP thumbnail must NOT trigger filename hash mismatch");

      // 1. Flip 1 bit in replicaA original asset (same byte size!)
      const replicaAAssetPath = path.join(replicaA, ...assetEntry.path.split("/"));
      const origBytes = fs.readFileSync(replicaAAssetPath);
      const flipped = Buffer.from(origBytes);
      flipped[0] ^= 0x01;
      fs.writeFileSync(replicaAAssetPath, flipped);
      assert.equal(fs.statSync(replicaAAssetPath).size, origBytes.length, "Bit-flip keeps identical size");

      // Pure verify detects corruption
      const badVerify = await verifyBackupReplica(replicaA);
      assert.equal(badVerify.ok, false);
      assert.ok(badVerify.corrupted_files.some((c) => c.path === assetEntry.path));

      // verifyAllReplicas auto-repairs from intact active source and clears replica_corrupted
      const autoRepairRes = await scheduler.verifyAllReplicas([replicaA, replicaB], {
        autoRepair: true,
      });
      assert.equal(autoRepairRes.ok, true, "Auto-repair from active source must restore replicaA");
      assert.equal(
        sha256File(replicaAAssetPath),
        assetEntry.sha256,
        "Repaired replicaA asset must match authoritative SHA-256"
      );
      const statusAfterRepair = scheduler.getMaintenanceStatus();
      assert.equal(
        statusAfterRepair.alerts.some((a) => a.code === "replica_corrupted"),
        false,
        "replica_corrupted alert must be cleared after successful repair"
      );

      // 2. Corrupt BOTH active source AND replicaA while replicaB stays intact -> repair from sibling replicaB
      const sourceAssetPath = path.join(archiveDir, ...assetEntry.path.split("/"));
      fs.writeFileSync(sourceAssetPath, flipped);
      fs.writeFileSync(replicaAAssetPath, flipped);
      const repairFromSibling = await repairReplica(storage, replicaA, {
        otherDestinations: [replicaB],
        configPath: cfgPath,
        recordRun: true,
      });
      assert.equal(repairFromSibling.ok, true, "ReplicaA must be repaired from intact sibling replicaB");
      assert.ok(
        repairFromSibling.repaired_files.some(
          (r) => r.path === assetEntry.path && r.repaired_from.startsWith("replica:")
        )
      );
      assert.equal(sha256File(replicaAAssetPath), assetEntry.sha256);

      // Restore active source before testing hash trap
      fs.writeFileSync(sourceAssetPath, origBytes);

      // 3. Immutable-file hash trap: delete replicaA's backup_manifest.json AND corrupt replicaA asset (same size)
      // Next runDirectoryMirrorBackup MUST NOT record corrupted replica hash and MUST repair replicaA from source!
      fs.rmSync(path.join(replicaA, "backup_manifest.json"), { force: true });
      fs.writeFileSync(replicaAAssetPath, flipped);
      const trapBackup = await runDirectoryMirrorBackup(storage, replicaA, {
        configPath: cfgPath,
        mirrorDbPolicy: "always",
      });
      assert.equal(trapBackup.ok, true);
      assert.equal(
        sha256File(replicaAAssetPath),
        assetEntry.sha256,
        "Mirror backup without prev manifest must detect corrupted dest and overwrite from intact source"
      );
      const manifestAfterTrap = JSON.parse(
        fs.readFileSync(path.join(replicaA, "backup_manifest.json"), "utf8")
      ) as BackupManifest;
      const trappedEntry = manifestAfterTrap.files.find((f) => f.path === assetEntry.path);
      assert.equal(trappedEntry?.sha256, assetEntry.sha256, "Manifest must record authoritative intact hash");

      // 4. Corrupt source, replicaA, AND replicaB -> unrepairable -> critical alert listing file
      const replicaBAssetPath = path.join(replicaB, ...assetEntry.path.split("/"));
      fs.writeFileSync(sourceAssetPath, flipped);
      fs.writeFileSync(replicaAAssetPath, flipped);
      fs.writeFileSync(replicaBAssetPath, flipped);
      const unrepairableRes = await scheduler.verifyAllReplicas([replicaA, replicaB], {
        autoRepair: true,
      });
      assert.equal(unrepairableRes.ok, false);
      const critStatus = scheduler.getMaintenanceStatus();
      const critAlert = critStatus.alerts.find(
        (a) => a.code === "replica_corrupted" && a.severity === "critical"
      );
      assert.ok(critAlert, "Unrepairable corruption must raise critical replica_corrupted alert");
      assert.ok(
        critAlert.detail.includes(assetEntry.path),
        `Critical alert detail must list unrepairable file path, got: ${critAlert.detail}`
      );
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("M3: external heartbeat sends GET on backup success only (stripped from backed-up config), creates/deletes critical alert file, and escalates all_platforms_silent", async () => {
    const tmp = makeTempDir("ai-archive-m3-");
    const archiveDir = path.join(tmp, "AI_Archive");
    const replicaDir = path.join(tmp, "Replica");
    const alertFile = path.join(tmp, "!AI_Archive需要處理.txt");
    // Isolated fake project root: without this, MaintenanceScheduler defaults
    // projectRoot to the real repo root, and detectArchiveDirMismatch() would
    // flag a real AI_Archive/ sitting in the repo (e.g. a developer's own
    // archive) as a critical alert, making this test depend on the machine.
    const fakeProjectRoot = path.join(tmp, "project");
    fs.mkdirSync(fakeProjectRoot, { recursive: true });
    const storage = new ArchiveStorage({ archive_dir: archiveDir });

    // Local HTTP receiver for heartbeat_url
    const heartbeatHits: Array<{ method: string; ua: string; body: string }> = [];
    const hbServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += String(c);
      });
      req.on("end", () => {
        heartbeatHits.push({
          method: req.method || "",
          ua: String(req.headers["user-agent"] || ""),
          body,
        });
        res.statusCode = 200;
        res.end("OK");
      });
    });
    await new Promise<void>((resolve) => hbServer.listen(0, "127.0.0.1", resolve));
    const hbPort = (hbServer.address() as { port: number }).port;
    const heartbeatUrl = `http://127.0.0.1:${hbPort}/ping/secret-uuid-123`;

    try {
      await storage.upsertConversation({
        platform: "chatgpt",
        external_id: "m3-old-1",
        title: "Old Conversation",
        created_at: "2026-01-01T02:00:00Z",
        updated_at: "2026-01-01T02:00:00Z",
        messages: [
          {
            role: "user",
            speaker: "User",
            content_md: "Old message",
            created_at: "2026-01-01T02:00:00Z",
          },
        ],
      });

      const cfgPath = path.join(tmp, "config.json");
      const cfg: AppConfig = {
        ...DEFAULT_CONFIG,
        archive_dir: archiveDir,
        backup_destinations: [replicaDir],
        heartbeat_url: heartbeatUrl,
        alert_file_path: alertFile,
        platform_stale_days: 14,
      };
      saveConfig(cfg, cfgPath);
      const scheduler = new MaintenanceScheduler(storage, () => cfg, cfgPath, {
        projectRoot: fakeProjectRoot,
      });

      // 1. Successful backup triggers exactly 1 heartbeat GET with zero private payload
      const okBackup = await scheduler.runMultiLocationBackup();
      assert.equal(okBackup.ok, true);
      assert.equal(heartbeatHits.length, 1);
      assert.equal(heartbeatHits[0].method, "GET");
      assert.equal(heartbeatHits[0].body, "");

      // Backed-up config.json must NOT contain heartbeat_url or api_token
      const backedUpConfig = JSON.parse(
        fs.readFileSync(path.join(replicaDir, "config.json"), "utf8")
      ) as Record<string, unknown>;
      assert.equal("heartbeat_url" in backedUpConfig, false, "heartbeat_url must be stripped from backed-up config.json");
      assert.equal("api_token" in backedUpConfig, false, "api_token must be stripped from backed-up config.json");

      // 2. Failed backup (destination is an existing regular file, not a directory) MUST NOT ping heartbeat
      const invalidDest = path.join(tmp, "not_a_dir_file");
      fs.writeFileSync(invalidDest, "blocking-file", "utf8");
      const failBackup = await scheduler.runMultiLocationBackup({ destinations: [invalidDest] });
      assert.equal(failBackup.ok, false);
      assert.equal(heartbeatHits.length, 1, "Failed backup must NOT trigger external heartbeat");

      // 3. All platforms silent: > 14 days => warning, > 28 days => critical + alert file created
      // Force conversation updated_at/last_seen_at to 20 days ago vs 35 days ago using nowMs
      const latestMs = Date.parse(storage.getCollectionHealth().platforms[0].last_collected_at);
      const status20d = scheduler.getMaintenanceStatus(latestMs + 20 * 86400_000);
      const warnSilent = status20d.alerts.find((a) => a.code === "all_platforms_silent");
      assert.equal(warnSilent?.severity, "warning", "20 days silent (>14, <28) must be warning");

      const status35d = scheduler.getMaintenanceStatus(latestMs + 35 * 86400_000);
      const critSilent = status35d.alerts.find((a) => a.code === "all_platforms_silent");
      assert.equal(critSilent?.severity, "critical", "35 days silent (>=28) must be critical");
      assert.equal(fs.existsSync(alertFile), true, "Critical alert must create persistent alert file");
      const alertText = fs.readFileSync(alertFile, "utf8");
      assert.ok(alertText.includes("全部平台已連續"), "Alert file must list critical alert summary");

      // 4. Clearing all critical alerts (run a clean backup to clear previous failed-backup alert) deletes the alert file automatically
      const recoverBackup = await scheduler.runMultiLocationBackup();
      assert.equal(recoverBackup.ok, true);
      const okStatus = scheduler.getMaintenanceStatus(latestMs + 86400_000);
      assert.equal(
        okStatus.alerts.filter((a) => a.severity === "critical").length,
        0,
        "Expected 0 critical alerts when recently active and backed up"
      );
      assert.equal(fs.existsSync(alertFile), false, "Alert file must be auto-deleted once 0 critical alerts remain");
    } finally {
      storage.close();
      await new Promise<void>((resolve) => hbServer.close(() => resolve()));
      removeTempDir(tmp);
    }
  });

  it("M5: creates reproducible _software snapshot with package-lock.json, enforces retention, and runs Python 3 _tools/standalone_restore.py matching Node rebuild", { skip: pythonSkipReason() }, async () => {
    const tmp = makeTempDir("ai-archive-m5-");
    const archiveDir = path.join(tmp, "AI_Archive");
    const replicaDir = path.join(tmp, "Replica");
    const storage = new ArchiveStorage({ archive_dir: archiveDir });

    try {
      await storage.upsertConversation({
        platform: "claude",
        external_id: "m5-conv-1",
        title: "Standalone Python Restore Test",
        created_at: "2025-11-20T03:00:00Z",
        updated_at: "2025-11-20T03:10:00Z",
        messages: [
          {
            role: "user",
            speaker: "User",
            content_md: "請測試 Python 獨立還原工具",
            created_at: "2025-11-20T03:00:00Z",
          },
          {
            role: "assistant",
            speaker: "Claude",
            content_md: "沒問題，僅用 Python 3 標準函式庫即可重建 SQLite 與 CSV！",
            created_at: "2025-11-20T03:01:00Z",
          },
        ],
      });
      await storage.upsertConversation({
        platform: "notes",
        external_id: "m5-note-1",
        title: "Markdown Only Note",
        created_at: "2025-12-01T04:00:00Z",
        updated_at: "2025-12-01T04:00:00Z",
        messages: [
          {
            role: "user",
            speaker: "Me",
            content_md: "Standalone fallback check.",
            created_at: "2025-12-01T04:00:00Z",
          },
        ],
      });

      // 1. Software snapshot retention pure test (latest 3 + latest per major)
      const keptSnaps = selectSoftwareSnapshotsToKeep(
        [
          { name: "ai-archive-suite-1.0.0-aaa.zip", major: 1, mtimeMs: 100 },
          { name: "ai-archive-suite-1.2.0-bbb.zip", major: 1, mtimeMs: 200 },
          { name: "ai-archive-suite-2.0.0-ccc.zip", major: 2, mtimeMs: 300 },
          { name: "ai-archive-suite-2.5.0-ddd.zip", major: 2, mtimeMs: 400 },
          { name: "ai-archive-suite-3.0.0-eee.zip", major: 3, mtimeMs: 500 },
          { name: "ai-archive-suite-3.1.0-fff.zip", major: 3, mtimeMs: 600 },
          { name: "ai-archive-suite-3.2.0-ggg.zip", major: 3, mtimeMs: 700 },
          { name: "ai-archive-suite-3.3.0-hhh.zip", major: 3, mtimeMs: 800 },
        ],
        3
      );
      assert.equal(keptSnaps.has("ai-archive-suite-3.3.0-hhh.zip"), true);
      assert.equal(keptSnaps.has("ai-archive-suite-3.2.0-ggg.zip"), true);
      assert.equal(keptSnaps.has("ai-archive-suite-3.1.0-fff.zip"), true);
      assert.equal(keptSnaps.has("ai-archive-suite-2.5.0-ddd.zip"), true, "Latest major v2 must be kept");
      assert.equal(keptSnaps.has("ai-archive-suite-1.2.0-bbb.zip"), true, "Latest major v1 must be kept");
      assert.equal(keptSnaps.has("ai-archive-suite-1.0.0-aaa.zip"), false);
      assert.equal(keptSnaps.has("ai-archive-suite-2.0.0-ccc.zip"), false);
      assert.equal(keptSnaps.has("ai-archive-suite-3.0.0-eee.zip"), false);

      // 2. Run mirror backup -> produces _software/*.zip and _tools/standalone_restore.py
      const backupRes = await runDirectoryMirrorBackup(storage, replicaDir);
      assert.equal(backupRes.ok, true);

      const softwareDir = path.join(archiveDir, "_software");
      const zips = fs.readdirSync(softwareDir).filter((f) => f.endsWith(".zip"));
      assert.ok(zips.length >= 1, "_software/ must contain software snapshot ZIP");
      const snapZip = new AdmZip(path.join(softwareDir, zips[0]));
      const zipEntries = new Set(snapZip.getEntries().map((e) => e.entryName));
      assert.equal(zipEntries.has("package.json"), true);
      assert.equal(zipEntries.has("package-lock.json"), true);
      assert.equal(zipEntries.has("SNAPSHOT_METADATA.json"), true);
      assert.equal(zipEntries.has("config.json"), false, "Software snapshot must never include config.json");

      // Re-running ensureSoftwareSnapshot is idempotent
      const snap2 = ensureSoftwareSnapshot(archiveDir);
      assert.equal(snap2.created, false);

      // 3. Execute _tools/standalone_restore.py with real python3 and compare counts against Node rebuild
      const pyScript = writeStandaloneRestoreTool(archiveDir);
      assert.equal(fs.existsSync(pyScript), true);

      const pyOutDb = path.join(tmp, "py_rebuilt.sqlite");
      const pyCsvDir = path.join(tmp, "py_csv_out");
      const nodeOutDb = path.join(tmp, "node_rebuilt.sqlite");

      const PY = requirePython();
      const pyStdout = execFileSync(
        PY.command,
        [...PY.prefixArgs, pyScript, "--archive", archiveDir, "--out", pyOutDb, "--csv", pyCsvDir],
        { encoding: "utf8", timeout: 15000 }
      );
      assert.ok(pyStdout.includes("conversations"), `Unexpected python3 output: ${pyStdout}`);
      assert.equal(fs.existsSync(pyOutDb), true);
      assert.equal(fs.existsSync(path.join(pyCsvDir, "messages.csv")), true);

      const nodeRebuild = rebuildDatabaseFromArchiveDir(archiveDir, {
        targetDbPath: nodeOutDb,
        replaceExisting: true,
      });
      const pyDb = new DatabaseSync(pyOutDb, { readOnly: true });
      try {
        const pyConvs = (pyDb.prepare("SELECT COUNT(*) AS c FROM conversations").get() as { c: number }).c;
        const pyMsgs = (pyDb.prepare("SELECT COUNT(*) AS c FROM messages").get() as { c: number }).c;
        assert.equal(pyConvs, nodeRebuild.conversations_rebuilt, "Python rebuilt conversation count must match Node");
        assert.equal(pyMsgs, nodeRebuild.messages_rebuilt, "Python rebuilt message count must match Node");
      } finally {
        pyDb.close();
      }
      const csvText = fs.readFileSync(path.join(pyCsvDir, "messages.csv"), "utf8");
      assert.ok(csvText.includes("請測試 Python 獨立還原工具"), "CSV export must include message text");
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("U3: _inbox/ settles files, imports & vaults originals, deduplicates repeats, quarantines corrupt files to _failed/, and upgrades export reminders to warning", async () => {
    const tmp = makeTempDir("ai-archive-u3-");
    const archiveDir = path.join(tmp, "AI_Archive");
    const storage = new ArchiveStorage({ archive_dir: archiveDir });

    try {
      const inboxDir = resolveInboxDir(archiveDir);
      fs.mkdirSync(inboxDir, { recursive: true });

      const sampleChatGptJson = JSON.stringify([
        {
          id: "u3-inbox-chatgpt-1",
          title: "Inbox Auto Import Chat",
          create_time: 1740000000,
          update_time: 1740000100,
          mapping: {
            n1: {
              id: "n1",
              parent: null,
              children: ["n2"],
              message: {
                id: "m1",
                author: { role: "user" },
                create_time: 1740000000,
                content: { content_type: "text", parts: ["Dropped into _inbox!"] },
              },
            },
            n2: {
              id: "n2",
              parent: "n1",
              children: [],
              message: {
                id: "m2",
                author: { role: "assistant" },
                create_time: 1740000050,
                content: { content_type: "text", parts: ["Imported automatically."] },
              },
            },
          },
        },
      ]);

      // 1. Growing / unsettled file (mtime == nowMs) must wait
      const tracker = new Map<string, { size: number; firstStableMs: number }>();
      const validFile = path.join(inboxDir, "conversations.json");
      fs.writeFileSync(validFile, sampleChatGptJson, "utf8");
      const t0 = Date.now();
      const firstScan = await scanInboxOnce(storage, inboxDir, {
        settleMs: 30_000,
        nowMs: t0,
        sizeTracker: tracker,
      });
      assert.equal(firstScan.waiting_settle.includes("conversations.json"), true, "Fresh file must wait for settle");
      assert.equal(fs.existsSync(validFile), true);

      // Ignored temp file (.crdownload) must be ignored
      const tempDl = path.join(inboxDir, "takeout.zip.crdownload");
      fs.writeFileSync(tempDl, "partial", "utf8");

      // 2. After settleMs elapses without size change -> imports, vaults to _imports_raw/, removes from _inbox/
      const secondScan = await scanInboxOnce(storage, inboxDir, {
        settleMs: 30_000,
        nowMs: t0 + 35_000,
        sizeTracker: tracker,
      });
      assert.equal(secondScan.imported_files.includes("conversations.json"), true);
      assert.equal(fs.existsSync(validFile), false, "Successfully imported file must be removed from _inbox/");
      assert.equal(fs.existsSync(tempDl), true, ".crdownload temp file must remain untouched");
      assert.ok(storage.listRawImports().length >= 1, "Original file must be vaulted in _imports_raw/");

      // 3. Dropping the exact same file again -> SHA-256 dedup skips and removes cleanly
      fs.writeFileSync(validFile, sampleChatGptJson, "utf8");
      const tDup = t0 + 100_000;
      await scanInboxOnce(storage, inboxDir, { settleMs: 30_000, nowMs: tDup, sizeTracker: tracker });
      const dupScan = await scanInboxOnce(storage, inboxDir, {
        settleMs: 30_000,
        nowMs: tDup + 35_000,
        sizeTracker: tracker,
      });
      assert.equal(dupScan.skipped_duplicates.includes("conversations.json"), true);
      assert.equal(fs.existsSync(validFile), false);

      // 4. Corrupt/unrecognized file -> moved to _inbox/_failed/ + warning alert
      const badFile = path.join(inboxDir, "corrupt_export.json");
      fs.writeFileSync(badFile, "{not valid json at all!!!", "utf8");
      const tBad = t0 + 200_000;
      await scanInboxOnce(storage, inboxDir, { settleMs: 30_000, nowMs: tBad, sizeTracker: tracker });
      const badScan = await scanInboxOnce(storage, inboxDir, {
        settleMs: 30_000,
        nowMs: tBad + 35_000,
        sizeTracker: tracker,
      });
      assert.equal(badScan.failed_files.length, 1);
      assert.equal(fs.existsSync(badFile), false);
      assert.equal(listInboxFailedFiles(inboxDir).length, 1);

      // 5. _inbox/ is skipped by discoverConversationDirs
      assert.equal(
        discoverConversationDirs(archiveDir).some((d) => d.relPath.startsWith("_inbox")),
        false
      );

      // 6. Export reminder upgraded to warning mentioning _inbox/
      await storage.upsertConversation({
        platform: "claude",
        external_id: "u3-claude-web-only",
        title: "Web-only Claude",
        source_type: "web",
        messages: [{ role: "user", speaker: "Me", content_md: "hi", created_at: "2026-01-01T00:00:00Z" }],
      });
      const cfgPath = path.join(tmp, "config.json");
      const cfg: AppConfig = {
        ...DEFAULT_CONFIG,
        archive_dir: archiveDir,
        alert_file_path: path.join(tmp, "!AI_Archive需要處理.txt"),
      };
      saveConfig(cfg, cfgPath);
      const scheduler = new MaintenanceScheduler(storage, () => cfg, cfgPath);
      const status = scheduler.getMaintenanceStatus();
      assert.ok(
        status.alerts.some((a) => a.code === "inbox_failed_files" && a.severity === "warning"),
        "Failed inbox file must emit inbox_failed_files warning"
      );
      const expAlert = status.alerts.find((a) => a.code === "official_export_due_claude");
      assert.equal(expAlert?.severity, "warning", "Official export due must be warning");
      assert.ok(
        expAlert?.detail.includes("_inbox/"),
        `Export reminder detail must mention _inbox/, got: ${expAlert?.detail}`
      );
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("U1: writes sharded _viewer_index/ within size cap, searches buried message phrases via shared viewer_search_core, and skips _viewer_index in discoverConversationDirs", async () => {
    const tmp = makeTempDir("ai-archive-u1-");
    const archiveDir = path.join(tmp, "AI_Archive");
    const storage = new ArchiveStorage({ archive_dir: archiveDir });

    try {
      const filler = "這是一段很長的測試封存文字用於測試分片大小上限與離線全文檢索功能。".repeat(18);
      await storage.upsertConversation({
        platform: "chatgpt",
        external_id: "u1-conv-jan",
        title: "January Notes",
        created_at: "2025-01-15T04:00:00Z",
        updated_at: "2025-01-15T04:00:00Z",
        messages: [
          {
            role: "user",
            speaker: "Me",
            content_md: `${filler}\n深埋在內文裡的秘密關鍵詞：量子鳳梨酥_9942\n${filler}`,
            created_at: "2025-01-15T04:00:00Z",
          },
        ],
      });
      await storage.upsertConversation({
        platform: "claude",
        external_id: "u1-conv-feb",
        title: "February Notes",
        created_at: "2025-02-20T04:00:00Z",
        updated_at: "2025-02-20T04:00:00Z",
        messages: [
          {
            role: "assistant",
            speaker: "Claude",
            content_md: `${filler}\n二月專有詞彙：海王星拿鐵\n${filler}`,
            created_at: "2025-02-20T04:00:00Z",
          },
        ],
      });

      // Test small shard ceiling (6 KB) to force monthly / part splitting
      const shards = writeViewerSearchShards(storage, { maxShardBytes: 6 * 1024 });
      assert.ok(shards.length >= 2, `Expected multiple split shards, got ${shards.length}`);
      for (const sh of shards) {
        assert.ok(sh.bytes <= 6 * 1024, `Shard ${sh.relpath} (${sh.bytes}B) exceeded 6 KB cap`);
      }

      // Also write full offline viewer with default 5 MB cap
      const viewerRes = writeOfflineViewer(storage);
      assert.ok(viewerRes.shards_count >= 1);
      const viewerHtml = fs.readFileSync(viewerRes.path, "utf8");
      assert.ok(viewerHtml.includes("_viewer_index/"), "offline_viewer.html must reference _viewer_index shards");
      assert.equal(
        viewerHtml.includes("量子鳳梨酥_9942"),
        false,
        "Full message body must NOT be embedded directly inside offline_viewer.html"
      );

      // Load shards and verify searchViewerShardEntries directly finds buried phrase
      const allEntries = [];
      const indexDir = path.join(archiveDir, "_viewer_index");
      for (const fname of fs.readdirSync(indexDir).filter((f) => f.endsWith(".json"))) {
        const raw = JSON.parse(fs.readFileSync(path.join(indexDir, fname), "utf8")) as {
          entries: Parameters<typeof searchViewerShardEntries>[0];
        };
        assert.ok(fs.statSync(path.join(indexDir, fname)).size <= 5 * 1024 * 1024);
        allEntries.push(...raw.entries);
      }

      const hits = searchViewerShardEntries(allEntries, "量子鳳梨酥_9942");
      assert.equal(hits.length, 1);
      assert.equal(hits[0].title, "January Notes");
      assert.ok(hits[0].matched_messages[0].snippet.includes("量子鳳梨酥_9942"));

      assert.equal(
        discoverConversationDirs(archiveDir).some((d) => d.relPath.startsWith("_viewer_index")),
        false
      );
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("U2: On This Day returns past-year same-day entries with captured uncertainty flag, handles Feb 29, and Yearly Review HTML has zero external URLs & is idempotent", async () => {
    const tmp = makeTempDir("ai-archive-u2-");
    const archiveDir = path.join(tmp, "AI_Archive");
    const storage = new ArchiveStorage({ archive_dir: archiveDir });

    try {
      // 2 years ago on 05-15 (source timestamp)
      await storage.upsertConversation({
        platform: "chatgpt",
        external_id: "u2-2024",
        title: "2024 Memory",
        created_at: "2024-05-15T02:00:00Z",
        updated_at: "2024-05-15T02:00:00Z",
        messages: [
          {
            role: "user",
            speaker: "Me",
            content_md: "兩年前的今天我在學 TypeScript 與 SQLite 封存設計",
            created_at: "2024-05-15T02:00:00Z",
            timestamp_source: "source",
          },
        ],
      });

      // 1 year ago on 05-15 (captured timestamp -> must flag time_uncertain)
      await storage.upsertConversation({
        platform: "gemini",
        external_id: "u2-2025",
        title: "2025 Captured Memory",
        created_at: "2025-05-15T06:00:00Z",
        updated_at: "2025-05-15T06:00:00Z",
        messages: [
          {
            role: "user",
            speaker: "Me",
            content_md: "一年前的今天側錄到的對話記錄，討論資料庫備份與離線閱讀",
            created_at: "2025-05-15T06:00:00Z",
            timestamp_source: "captured",
          },
          {
            role: "assistant",
            speaker: "Gemini",
            content_md: "資料庫備份與離線閱讀是很棒的長期方案！",
            created_at: "2025-05-15T06:05:00Z",
            timestamp_source: "source",
          },
        ],
      });

      // Same year (2026-05-15) should NOT appear in past-year "On This Day" for 2026-05-15
      await storage.upsertConversation({
        platform: "notes",
        external_id: "u2-2026",
        title: "Today 2026",
        created_at: "2026-05-15T01:00:00Z",
        updated_at: "2026-05-15T01:00:00Z",
        messages: [
          {
            role: "user",
            speaker: "Me",
            content_md: "今天的筆記",
            created_at: "2026-05-15T01:00:00Z",
          },
        ],
      });

      const cfgPath = path.join(tmp, "config.json");
      const cfg: AppConfig = {
        ...DEFAULT_CONFIG,
        archive_dir: archiveDir,
        api_token: "test-u2-token-123456",
        alert_file_path: path.join(tmp, "!AI_Archive需要處理.txt"),
      };
      saveConfig(cfg, cfgPath);
      const { app, config: appCfg } = createApp({ config: cfg, configPath: cfgPath, storage, strictLoopback: true });
      const srv = await startTestServer(app);

      try {
        const res = await fetch(`${srv.base}/api/memories/on-this-day?date=2026-05-15`, {
          headers: { "X-Archive-Token": appCfg.api_token },
        });
        assert.equal(res.status, 200);
        const data = (await res.json()) as {
          date: string;
          years: Array<{
            year: number;
            years_ago: number;
            conversations: Array<{ title: string; has_uncertain_timestamps: boolean }>;
          }>;
        };
        assert.equal(data.date, "2026-05-15");
        assert.equal(data.years.length, 2, "Must return 2025 and 2024 only");
        assert.equal(data.years[0].year, 2025);
        assert.equal(data.years[0].years_ago, 1);
        assert.equal(data.years[0].conversations[0].has_uncertain_timestamps, true);
        assert.equal(data.years[1].year, 2024);
        assert.equal(data.years[1].years_ago, 2);
        assert.equal(data.years[1].conversations[0].has_uncertain_timestamps, false);

        // Leap day 02-29 does not throw
        const leapRes = await fetch(`${srv.base}/api/memories/on-this-day?date=2024-02-29`, {
          headers: { "X-Archive-Token": appCfg.api_token },
        });
        assert.equal(leapRes.status, 200);

        // Yearly Review generation & idempotence & zero external URLs
        const kws = extractTopKeywords(["資料庫備份非常重要，資料庫備份需要定期驗證。"]);
        assert.ok(kws.length > 0);
        const reviewData = computeYearlyReviewData(storage, 2025);
        assert.equal(reviewData.total_messages, 2);

        const rev1 = writeYearlyReviewHtml(storage, 2025);
        const html1 = fs.readFileSync(rev1.file_path, "utf8");
        assert.equal(/https?:\/\//i.test(html1), false, "Yearly review HTML must have ZERO external http(s) URLs");
        assert.ok(html1.includes("2025 年度回顧"));

        // Re-running must be byte-for-byte idempotent
        const rev2 = writeYearlyReviewHtml(storage, 2025);
        const html2 = fs.readFileSync(rev2.file_path, "utf8");
        assert.equal(html1, html2, "Yearly review HTML generation must be deterministic/idempotent");

        // HTTP endpoints for reviews
        const listRes = await fetch(`${srv.base}/api/reviews`, {
          headers: { "X-Archive-Token": appCfg.api_token },
        });
        const listJson = (await listRes.json()) as { generated_years: number[] };
        assert.equal(listJson.generated_years.includes(2025), true);

        const viewRes = await fetch(`${srv.base}/api/reviews/2025`, {
          headers: { "X-Archive-Token": appCfg.api_token },
        });
        assert.equal(viewRes.status, 200);
        assert.equal(await viewRes.text(), html1);

        assert.equal(
          discoverConversationDirs(archiveDir).some((d) => d.relPath.startsWith("_reviews")),
          false
        );
      } finally {
        await srv.close();
      }
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("S1: Windows-hostile titles (illegal chars, reserved device names CON/NUL/COM1, trailing dots, >200 chars) write cleanly and survive DB rebuild", async () => {
    const tmp = makeTempDir("ai-archive-s1-");
    const archiveDir = path.join(tmp, "AI_Archive");
    const storage = new ArchiveStorage({ archive_dir: archiveDir });

    const hostileTitles = [
      'A<b>C:D"E/F\\G|H?I*J',
      "CON",
      "NUL",
      "COM1.txt",
      "trailing dots and spaces...   ",
      "長標題測試".repeat(60),
    ];

    try {
      for (let i = 0; i < hostileTitles.length; i++) {
        const res = await storage.upsertConversation({
          platform: "chatgpt",
          external_id: `s1-hostile-${i}`,
          title: hostileTitles[i],
          messages: [
            {
              role: "user",
              speaker: "Me",
              content_md: `Message for hostile title #${i}`,
              created_at: "2026-04-01T02:00:00Z",
            },
          ],
        });
        const conv = storage.getConversation(res.conversation_id!)!;
        const folderName = path.basename(conv.folder_relpath);
        assert.equal(/[<>:"/\\|?*]/.test(folderName), false, `Illegal Windows char in folder: ${folderName}`);
        assert.equal(/[. ]$/.test(folderName), false, `Trailing dot/space in folder: ${folderName}`);
        assert.ok(folderName.length <= 100, `Folder name unexpectedly long: ${folderName.length}`);
        assert.equal(fs.existsSync(path.join(archiveDir, ...conv.folder_relpath.split("/"), "raw.json")), true);
      }

      const rebuiltDb = path.join(tmp, "rebuilt.db");
      const rebuildRes = rebuildDatabaseFromArchiveDir(archiveDir, {
        targetDbPath: rebuiltDb,
        replaceExisting: true,
      });
      assert.equal(rebuildRes.ok, true);
      assert.equal(rebuildRes.conversations_rebuilt, hostileTitles.length);
      assert.equal(rebuildRes.errors.length, 0);
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("S2: verifyReplicaRebuild catches corrupted replica conversation even when backup_manifest.json SHA-256 matches", async () => {
    const tmp = makeTempDir("ai-archive-s2-");
    const archiveDir = path.join(tmp, "AI_Archive");
    const replicaDir = path.join(tmp, "Replica");
    const storage = new ArchiveStorage({ archive_dir: archiveDir });

    try {
      const created = await storage.upsertConversation({
        platform: "chatgpt",
        external_id: "s2-conv-1",
        title: "S2 Rebuild Check",
        messages: [
          {
            role: "user",
            speaker: "Me",
            content_md: "Valid content",
            created_at: "2026-04-10T02:00:00Z",
          },
        ],
      });
      const conv = storage.getConversation(created.conversation_id!)!;

      const cfgPath = path.join(tmp, "config.json");
      const cfg: AppConfig = {
        ...DEFAULT_CONFIG,
        archive_dir: archiveDir,
        backup_destinations: [replicaDir],
        alert_file_path: path.join(tmp, "!AI_Archive需要處理.txt"),
      };
      saveConfig(cfg, cfgPath);
      const scheduler = new MaintenanceScheduler(storage, () => cfg, cfgPath);

      const bRes = await scheduler.runMultiLocationBackup();
      assert.equal(bRes.ok, true);

      // Healthy replica passes verifyReplicaRebuild
      const okRebuild = verifyReplicaRebuild(replicaDir);
      assert.equal(okRebuild.ok, true);
      assert.equal(okRebuild.rebuilt_conversations, 1);

      // Corrupt BOTH raw.json AND conversation.md in replica AND forge manifest SHA-256 so hash check passes!
      const rawRel = `${conv.folder_relpath}/raw.json`;
      const mdRel = `${conv.folder_relpath}/conversation.md`;
      const repRawPath = path.join(replicaDir, ...rawRel.split("/"));
      const repMdPath = path.join(replicaDir, ...mdRel.split("/"));
      fs.writeFileSync(repRawPath, "{BROKEN_JSON", "utf8");
      fs.writeFileSync(repMdPath, "totally unreadable garbage without frontmatter or messages", "utf8");

      const manifestPath = path.join(replicaDir, "backup_manifest.json");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as BackupManifest;
      for (const entry of manifest.files) {
        if (entry.path === rawRel) {
          entry.sha256 = sha256File(repRawPath);
          entry.size_bytes = fs.statSync(repRawPath).size;
        } else if (entry.path === mdRel) {
          entry.sha256 = sha256File(repMdPath);
          entry.size_bytes = fs.statSync(repMdPath).size;
        }
      }
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

      // Hash check passes, but S2 rebuild check MUST fail and raise critical alert!
      const hashVerify = await verifyBackupReplica(replicaDir);
      assert.equal(hashVerify.ok, true, "Forged manifest makes hash-only verify pass");

      const fullVerify = await scheduler.verifyAllReplicas([replicaDir], { autoRepair: false });
      assert.equal(fullVerify.ok, false, "S2 replica rebuild verification must catch broken replica");
      assert.equal(fullVerify.rebuild_results[0].ok, false);

      const status = scheduler.getMaintenanceStatus();
      assert.ok(
        status.alerts.some((a) => a.code === "replica_rebuild_failed" && a.severity === "critical"),
        "Failed S2 replica rebuild must raise critical replica_rebuild_failed alert"
      );
    } finally {
      storage.close();
      removeTempDir(tmp);
    }
  });

  it("S4: Chrome extension version synced to package.json (3.2.0), X-Extension-Version recorded in /api/health, and outdated version raises extension_outdated warning", async () => {
    const manifestJson = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), "chrome_extension/manifest.json"), "utf8")
    ) as { version: string };
    const pkgJson = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8")
    ) as { version: string };
    assert.equal(manifestJson.version, pkgJson.version, "chrome_extension/manifest.json version must match package.json");
    assert.equal(compareSemver("2.4.0", MIN_COMPATIBLE_EXTENSION_VERSION) < 0, true);
    assert.equal(compareSemver("3.1.0", MIN_COMPATIBLE_EXTENSION_VERSION) < 0, true, "3.1.0 extension must be below the 3.2.0 minimum");
    assert.equal(compareSemver(pkgJson.version, MIN_COMPATIBLE_EXTENSION_VERSION) >= 0, true);

    const tmp = makeTempDir("ai-archive-s4-");
    const archiveDir = path.join(tmp, "AI_Archive");
    const cfgPath = path.join(tmp, "config.json");
    const cfg: AppConfig = {
      ...DEFAULT_CONFIG,
      archive_dir: archiveDir,
      alert_file_path: path.join(tmp, "!AI_Archive需要處理.txt"),
      api_token: "test-token-s4-extension-version",
    };
    saveConfig(cfg, cfgPath);
    const { app, storage, scheduler } = createApp({
      config: cfg,
      configPath: cfgPath,
      strictLoopback: true,
    });
    const srv = await startTestServer(app);

    try {
      // Version events are only recorded for authenticated callers
      // (valid token or pinned extension); unauthenticated probes used
      // to be able to forge version history. The real extension sends
      // this header on its token-bearing API calls.
      const h1 = await fetch(`${srv.base}/api/health`, {
        headers: {
          "X-Extension-Version": "2.4.0",
          "X-Archive-Token": cfg.api_token,
        },
      });
      assert.equal(h1.status, 200);
      const health1 = (await h1.json()) as {
        extension_version: string | null;
        min_compatible_extension_version: string;
      };
      assert.equal(health1.extension_version, "2.4.0");
      assert.equal(health1.min_compatible_extension_version, MIN_COMPATIBLE_EXTENSION_VERSION);

      const st1 = scheduler.getMaintenanceStatus();
      assert.ok(
        st1.alerts.some((a) => a.code === "extension_outdated" && a.severity === "warning"),
        "Outdated extension version 2.4.0 must emit extension_outdated warning"
      );

      // Update extension to the current version -> warning clears
      const h2 = await fetch(`${srv.base}/api/health`, {
        headers: {
          "X-Extension-Version": pkgJson.version,
          "X-Archive-Token": cfg.api_token,
        },
      });
      const health2 = (await h2.json()) as { extension_version: string | null };
      assert.equal(health2.extension_version, pkgJson.version);

      const st2 = scheduler.getMaintenanceStatus();
      assert.equal(
        st2.alerts.some((a) => a.code === "extension_outdated"),
        false,
        "Up-to-date extension version must clear extension_outdated warning"
      );
    } finally {
      await srv.close();
      storage.close();
      removeTempDir(tmp);
    }
  });
});
