import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

import { createApp } from "../server.ts";
import { ArchiveStorage } from "../src/storage.ts";
import { probeSharpAtStartup, setSharpLoaderForTest } from "../src/storage/sharp_loader.ts";
import {
  checkMinimumNodeVersion,
  checkSqliteFts5Available,
  MIN_NODE_VERSION,
} from "../src/runtime_check.ts";
import {
  getDefaultArchiveDir,
  loadConfig,
  loadConfigWithMeta,
  saveConfig,
  type AppConfig,
} from "../src/config.ts";
import { MaintenanceScheduler } from "../src/scheduler.ts";
import { pruneBackupVersions } from "../src/versioning.ts";
import { parseMarkdownConversation, rebuildDatabaseFromArchiveDir } from "../src/rebuild.ts";
import { writeStandaloneRestoreTool } from "../src/standalone_restore.ts";
import { generateFutureMeReadme } from "../src/schema_doc.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { pythonSkipReason, requirePython } from "./helpers/python.ts";
import { removeTempDir } from "./helpers/test_utils.ts";

const REPO_ROOT = process.cwd();

// Valid 1x1 red PNG (base64)
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTestConfig(archiveDir: string, overrides?: Partial<AppConfig>): AppConfig {
  return {
    ...DEFAULT_CONFIG,
    archive_dir: archiveDir,
    host: "127.0.0.1",
    port: 0,
    api_token: "round2-test-token-1234567890",
    convert_images_to_webp: true,
    keep_original_images: true,
    webp_quality: 85,
    save_raw_json: true,
    watch_desktop_apps: false,
    desktop_watch_enabled: false,
    desktop_scan_interval_sec: 300,
    notes_watch_dirs: [],
    backup_destinations: [],
    platform_stale_days: 14,
    export_reminder_days: 120,
    ...overrides,
  };
}

async function startServer(app: ReturnType<typeof createApp>["app"]): Promise<{
  server: http.Server;
  baseUrl: string;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

function collectFilesByExt(root: string, ext: string): string[] {
  const results: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "AI_Archive") {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(ext)) {
        results.push(full);
      }
    }
  };
  walk(root);
  return results;
}

function assertPs1BomHelper(filePath: string, buf: Buffer): void {
  const hasNonAscii = buf.some((b) => b >= 0x80);
  if (!hasNonAscii) return;
  const hasUtf8Bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  assert.ok(
    hasUtf8Bom,
    `PowerShell 檔案 ${path.basename(filePath)} 含非 ASCII 字元但缺少 UTF-8 BOM (EF BB BF)`
  );
}

// ============================================================================
// R1: Cross-platform package-lock.json + lazy sharp fallback + sharp_unavailable alert
// ============================================================================
test("R1: package-lock.json contains win32-x64 and darwin-arm64 entries for esbuild and sharp", () => {
  const lockPath = path.join(REPO_ROOT, "package-lock.json");
  assert.ok(fs.existsSync(lockPath), "package-lock.json must exist");
  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8")) as {
    packages?: Record<string, unknown>;
  };
  const pkgs = lock.packages || {};
  for (const key of [
    "node_modules/@esbuild/win32-x64",
    "node_modules/@esbuild/darwin-arm64",
    "node_modules/@img/sharp-win32-x64",
    "node_modules/@img/sharp-darwin-arm64",
  ]) {
    assert.ok(key in pkgs, `package-lock.json is missing cross-platform optional entry: ${key}`);
  }
});

test("R1: server starts, preserves original PNG bytes, and surfaces sharp_unavailable alert when sharp fails to load", async () => {
  const tmpRoot = makeTempDir("ai-archive-r1-");
  const archiveDir = path.join(tmpRoot, "archive");
  const configPath = path.join(tmpRoot, "config.json");
  const cfg = makeTestConfig(archiveDir, {
    convert_images_to_webp: true,
    keep_original_images: true,
  });
  saveConfig(cfg, configPath);

  setSharpLoaderForTest(() => Promise.reject(new Error("Simulated missing native sharp binary")));
  let server: http.Server | null = null;
  let storageRef: ArchiveStorage | null = null;

  try {
    const bundle = createApp({ configPath, config: cfg, projectRoot: tmpRoot });
    storageRef = bundle.storage;
    const started = await startServer(bundle.app);
    server = started.server;

    const headers = {
      "Content-Type": "application/json",
      "X-Archive-Token": cfg.api_token,
    };

    const upsertRes = await fetch(`${started.baseUrl}/api/ingest`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        platform: "chatgpt",
        account_id: "default",
        external_id: "r1-sharp-fallback-1",
        title: "R1 Sharp Fallback Test",
        messages: [
          {
            role: "user",
            speaker: "Me",
            content_md: "Here is an image without sharp",
            created_at: "2026-01-10T10:00:00Z",
            attachments: [
              {
                data_url: `data:image/png;base64,${TINY_PNG_BASE64}`,
                mime: "image/png",
                filename: "pixel.png",
              },
            ],
          },
        ],
      }),
    });
    assert.equal(upsertRes.status, 200);
    const upsertJson = (await upsertRes.json()) as { conversation_id: number };
    assert.ok(upsertJson.conversation_id > 0);

    // Original PNG must be saved bit-exact in _assets
    const expectedBytes = Buffer.from(TINY_PNG_BASE64, "base64");
    const checkDb = new DatabaseSync(path.join(archiveDir, "archive.db"), { readOnly: true });
    let assetRow: { relpath: string; stored_mime: string; thumb_relpath: string } | undefined;
    try {
      assetRow = checkDb
        .prepare("SELECT relpath, stored_mime, thumb_relpath FROM assets LIMIT 1")
        .get() as { relpath: string; stored_mime: string; thumb_relpath: string } | undefined;
    } finally {
      checkDb.close();
    }
    assert.ok(assetRow, "Original image asset should be stored even without sharp");
    assert.equal(assetRow.stored_mime, "image/png");
    assert.equal(assetRow.thumb_relpath, "", "WebP thumb should gracefully degrade to empty string");
    const savedBytes = fs.readFileSync(path.join(archiveDir, assetRow.relpath));
    assert.ok(savedBytes.equals(expectedBytes), "Original PNG bytes must be preserved bit-exact");

    // Maintenance status must surface warning alert `sharp_unavailable`
    const statusRes = await fetch(`${started.baseUrl}/api/maintenance/status`, {
      headers: { "X-Archive-Token": cfg.api_token },
    });
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as {
      alerts: Array<{ severity: string; code: string; title: string }>;
    };
    const sharpAlert = statusJson.alerts.find((a) => a.code === "sharp_unavailable");
    assert.ok(sharpAlert, "Expected sharp_unavailable alert in /api/maintenance/status");
    assert.equal(sharpAlert.severity, "warning");
  } finally {
    setSharpLoaderForTest(null);
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    storageRef?.close();
    removeTempDir(tmpRoot);
  }
});

// ============================================================================
// R2: UTF-8 BOM enforcement on all non-ASCII .ps1 files
// ============================================================================
test("R2: all non-ASCII .ps1 files in repo start with UTF-8 BOM (EF BB BF)", () => {
  const ps1Files = collectFilesByExt(REPO_ROOT, ".ps1");
  assert.ok(ps1Files.length > 0, "Expected at least tray_daemon.ps1 in repo");
  assert.ok(
    ps1Files.some((f) => path.basename(f) === "tray_daemon.ps1"),
    "tray_daemon.ps1 should be checked"
  );

  for (const filePath of ps1Files) {
    const buf = fs.readFileSync(filePath);
    assertPs1BomHelper(filePath, buf);
  }

  // Verify the check itself actually catches a missing BOM on non-ASCII PowerShell
  assert.throws(
    () => assertPs1BomHelper("broken.ps1", Buffer.from('Write-Host "中文亂碼測試"\n', "utf8")),
    /broken\.ps1.*UTF-8 BOM/
  );
});

// ============================================================================
// R3: Minimum Node 22.16.0 + SQLite FTS5 trigram runtime probe + CI matrix
// ============================================================================
test("R3: Node 22.16.0 minimum version, SQLite FTS5 trigram probe, and CI workflow checks", () => {
  assert.equal(MIN_NODE_VERSION, "22.16.0");
  assert.equal(checkMinimumNodeVersion("22.15.9").ok, false);
  assert.equal(checkMinimumNodeVersion("22.16.0").ok, true);
  assert.equal(checkMinimumNodeVersion("24.0.0").ok, true);

  // Real runtime probe must succeed on this environment
  const realProbe = checkSqliteFts5Available();
  assert.equal(realProbe.ok, true, `Expected real FTS5 trigram probe to pass: ${realProbe.message}`);

  // Simulated older SQLite without FTS5 trigram must report Node version, SQLite version, and 22.16.0
  const failProbe = checkSqliteFts5Available({
    probeFn: () => ({ ok: false, sqliteVersion: "3.46.1", error: "no such module: fts5" }),
  });
  assert.equal(failProbe.ok, false);
  const failMsg = failProbe.message || "";
  assert.match(failMsg, new RegExp(process.versions.node.replace(/\./g, "\\.")));
  assert.match(failMsg, /3\.46\.1/);
  assert.match(failMsg, /22\.16\.0/);
  assert.match(failMsg, /SQLite/);

  // Verify CI workflow specifies 22.16.0 + 24 and Windows sharp/tsx smoke step
  const ciYaml = fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
  assert.match(ciYaml, /node-version:\s*\["22\.16\.0",\s*"24"\]/);
  assert.match(ciYaml, /sharp/);
  assert.match(ciYaml, /tsx/);
});

// ============================================================================
// R4: .gitattributes prevents CRLF conversion of tests/fixtures/**
// ============================================================================
test("R4: .gitattributes exists and marks tests/fixtures/** as binary (-text)", () => {
  const gitattrsPath = path.join(REPO_ROOT, ".gitattributes");
  assert.ok(fs.existsSync(gitattrsPath), ".gitattributes must exist at repo root");
  const content = fs.readFileSync(gitattrsPath, "utf8");
  assert.match(content, /^tests\/fixtures\/\*\*\s+-text\b/m);
});

// ============================================================================
// R5: Per-file retention in pruneBackupVersions
// ============================================================================
test("R5: pruneBackupVersions retains versions per-file (30d daily + quarterly + archive.db max 3 + idempotent)", async () => {
  const tmpReplica = makeTempDir("ai-archive-r5-");
  try {
    const writeVer = (date: string, relPath: string, content: string) => {
      const full = path.join(tmpReplica, "_versions", date, ...relPath.split("/"));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    };
    const verExists = (date: string, relPath: string) =>
      fs.existsSync(path.join(tmpReplica, "_versions", date, ...relPath.split("/")));

    // Reference date: 2026-08-15 (UTC+8)
    const nowMs = Date.parse("2026-08-15T04:00:00Z");

    // (a) Different files in same old quarter (2026-Q1): File A on 03-03, File B on 03-10 -> BOTH must survive!
    writeVer("2026-03-03", "chatgpt/convA/raw.json", "A-q1");
    writeVer("2026-03-10", "chatgpt/convB/raw.json", "B-q1");

    // (b) Same file modified twice in same old quarter (2026-Q1): 03-03 and 03-10 -> ONLY 03-10 kept
    writeVer("2026-03-03", "claude/shared/raw.json", "shared-q1-old");
    writeVer("2026-03-10", "claude/shared/raw.json", "shared-q1-new");

    // (c) Same file across two old quarters (2026-Q1 and 2026-Q2) -> 1 kept per quarter
    writeVer("2026-05-01", "claude/shared/raw.json", "shared-q2-old");
    writeVer("2026-06-15", "claude/shared/raw.json", "shared-q2-new");

    // (d) Recent versions within 30 days (2026-07-20 .. 2026-08-14) -> ALL kept
    writeVer("2026-07-20", "claude/shared/raw.json", "shared-recent-1");
    writeVer("2026-08-10", "claude/shared/raw.json", "shared-recent-2");

    // (e) An old date directory with only a superseded file should be completely removed after pruning
    writeVer("2026-01-15", "claude/shared/raw.json", "shared-q1-earliest");

    // (f) archive.db has 5 versions across recent + older dates -> strictly latest 3 kept
    writeVer("2026-03-03", "archive.db", "db-1");
    writeVer("2026-06-15", "archive.db", "db-2");
    writeVer("2026-07-25", "archive.db", "db-3");
    writeVer("2026-08-05", "archive.db", "db-4");
    writeVer("2026-08-14", "archive.db", "db-5");

    const run1 = await pruneBackupVersions(tmpReplica, {
      nowMs,
      dailyDays: 30,
      quarterlyKeep: true,
      dbMaxKeep: 3,
    });

    // File A & File B both kept in Q1
    assert.equal(verExists("2026-03-03", "chatgpt/convA/raw.json"), true);
    assert.equal(verExists("2026-03-10", "chatgpt/convB/raw.json"), true);

    // Shared file: 01-15 & 03-03 pruned, 03-10 kept (Q1); 05-01 pruned, 06-15 kept (Q2); 07-20 & 08-10 kept (recent)
    assert.equal(verExists("2026-01-15", "claude/shared/raw.json"), false);
    assert.equal(verExists("2026-03-03", "claude/shared/raw.json"), false);
    assert.equal(verExists("2026-03-10", "claude/shared/raw.json"), true);
    assert.equal(verExists("2026-05-01", "claude/shared/raw.json"), false);
    assert.equal(verExists("2026-06-15", "claude/shared/raw.json"), true);
    assert.equal(verExists("2026-07-20", "claude/shared/raw.json"), true);
    assert.equal(verExists("2026-08-10", "claude/shared/raw.json"), true);

    // Empty date directories pruned
    assert.equal(fs.existsSync(path.join(tmpReplica, "_versions", "2026-01-15")), false);
    assert.equal(fs.existsSync(path.join(tmpReplica, "_versions", "2026-05-01")), false);

    // archive.db max 3 copies (07-25, 08-05, 08-14)
    assert.equal(verExists("2026-03-03", "archive.db"), false);
    assert.equal(verExists("2026-06-15", "archive.db"), false);
    assert.equal(verExists("2026-07-25", "archive.db"), true);
    assert.equal(verExists("2026-08-05", "archive.db"), true);
    assert.equal(verExists("2026-08-14", "archive.db"), true);
    assert.deepEqual([...run1.kept_db_dates].sort(), ["2026-07-25", "2026-08-05", "2026-08-14"]);
    assert.ok(run1.pruned_files > 0);
    assert.ok(run1.pruned_dirs >= 2);

    // Idempotency: second run changes nothing
    const run2 = await pruneBackupVersions(tmpReplica, {
      nowMs,
      dailyDays: 30,
      quarterlyKeep: true,
      dbMaxKeep: 3,
    });
    assert.equal(run2.pruned_files, 0);
    assert.equal(run2.pruned_dirs, 0);
    assert.deepEqual(run2.kept_dates, run1.kept_dates);
    assert.deepEqual(run2.kept_db_dates, run1.kept_db_dates);
  } finally {
    removeTempDir(tmpReplica);
  }
});

// ============================================================================
// R6: Two-phase locked archive move, mid-move write sync, post-move 503, POSIX mode/mtime, markers
// ============================================================================
test("R6: POST /api/archive/move syncs mid-migration writes, preserves 0444/mtime, writes markers, and locks writes with 503", async () => {
  const tmpRoot = makeTempDir("ai-archive-r6-");
  const oldArchiveDir = path.join(tmpRoot, "old_archive");
  const newArchiveDir = path.join(tmpRoot, "new_archive");
  const configPath = path.join(tmpRoot, "config.json");
  const cfg = makeTestConfig(oldArchiveDir);
  saveConfig(cfg, configPath);

  let server: http.Server | null = null;
  let storageRef: ArchiveStorage | null = null;
  let baseUrl = "";
  let midWriteDone = false;

  const headers = {
    "Content-Type": "application/json",
    "X-Archive-Token": cfg.api_token,
  };

  try {
    const bundle = createApp({
      configPath,
      config: cfg,
      projectRoot: tmpRoot,
      onAfterMigrationPhase1: async () => {
        // Simulate a concurrent conversation write arriving AFTER Phase 1 copy but BEFORE Phase 2 write lock!
        const midRes = await fetch(`${baseUrl}/api/ingest`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            platform: "claude",
            account_id: "default",
            external_id: "r6-mid-migration-conv",
            title: "Mid-Migration Delta Conversation",
            messages: [
              {
                role: "user",
                speaker: "Me",
                content_md: "Written between Phase 1 and Phase 2!",
                created_at: "2026-04-02T08:30:00Z",
              },
            ],
          }),
        });
        assert.equal(midRes.status, 200, "Write before Phase 2 lock should succeed");
        midWriteDone = true;
      },
    });
    storageRef = bundle.storage;
    const started = await startServer(bundle.app);
    server = started.server;
    baseUrl = started.baseUrl;

    // Seed initial conversation
    const seedRes = await fetch(`${baseUrl}/api/ingest`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        platform: "chatgpt",
        account_id: "default",
        external_id: "r6-initial-conv",
        title: "Initial Conversation Before Move",
        messages: [
          {
            role: "user",
            speaker: "Me",
            content_md: "Hello before move",
            created_at: "2026-04-01T12:00:00Z",
          },
        ],
      }),
    });
    assert.equal(seedRes.status, 200);

    // Seed a read-only (0o444) file inside _imports_raw/ with explicit historical mtime
    const rawVaultDir = path.join(oldArchiveDir, "_imports_raw", "chatgpt");
    fs.mkdirSync(rawVaultDir, { recursive: true });
    const rawVaultFile = path.join(rawVaultDir, "2026-04-01_sample.json");
    fs.writeFileSync(rawVaultFile, '{"demo":true}\n', "utf8");
    const targetMtime = new Date("2025-11-11T11:11:11.000Z");
    fs.utimesSync(rawVaultFile, targetMtime, targetMtime);
    fs.chmodSync(rawVaultFile, 0o444);

    // Execute two-phase locked migration
    const moveRes = await fetch(`${baseUrl}/api/archive/move`, {
      method: "POST",
      headers,
      body: JSON.stringify({ target_dir: newArchiveDir }),
    });
    assert.equal(moveRes.status, 200);
    const moveJson = (await moveRes.json()) as {
      ok: boolean;
      verified_files: number;
      phase2_synced_files: number;
      restart_required: boolean;
    };
    assert.equal(moveJson.ok, true);
    assert.equal(midWriteDone, true, "onAfterMigrationPhase1 hook must have fired");
    assert.ok(moveJson.phase2_synced_files >= 1, "Phase 2 must have synced mid-migration delta files");
    assert.equal(moveJson.restart_required, true);

    // Verify marker files
    const movedToTxt = path.join(oldArchiveDir, "MOVED_TO.txt");
    const migratedFromJson = path.join(newArchiveDir, "migrated_from.json");
    assert.ok(fs.existsSync(movedToTxt), "MOVED_TO.txt must exist in old directory");
    assert.ok(fs.readFileSync(movedToTxt, "utf8").includes(newArchiveDir));
    assert.ok(fs.existsSync(migratedFromJson), "migrated_from.json must exist in new directory");
    const meta = JSON.parse(fs.readFileSync(migratedFromJson, "utf8")) as {
      source_dir: string;
      target_dir: string;
    };
    assert.equal(path.resolve(meta.source_dir), path.resolve(oldArchiveDir));
    assert.equal(path.resolve(meta.target_dir), path.resolve(newArchiveDir));

    // Verify POSIX 0o444 mode & mtime preserved on _imports_raw/ file
    const copiedVaultFile = path.join(newArchiveDir, "_imports_raw", "chatgpt", "2026-04-01_sample.json");
    assert.ok(fs.existsSync(copiedVaultFile));
    const copiedStat = fs.statSync(copiedVaultFile);
    if (process.platform !== "win32") {
      assert.equal(copiedStat.mode & 0o777, 0o444, "Read-only 0444 permission must be preserved");
    }
    assert.ok(
      Math.abs(copiedStat.mtimeMs - targetMtime.getTime()) < 2000,
      `Expected mtime preserved (~${targetMtime.getTime()}), got ${copiedStat.mtimeMs}`
    );

    // Snapshot old dir file list & DB mtime right after move
    const oldDbMtimeAfterMove = fs.statSync(path.join(oldArchiveDir, "archive.db")).mtimeMs;

    // Post-move: all mutating endpoints must return HTTP 503 with Retry-After
    const postMoveUpsert = await fetch(`${baseUrl}/api/ingest`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        platform: "chatgpt",
        account_id: "default",
        external_id: "r6-blocked-after-move",
        title: "Should Be Rejected",
        messages: [{ role: "user", speaker: "Me", content_md: "blocked" }],
      }),
    });
    assert.equal(postMoveUpsert.status, 503);
    assert.ok(postMoveUpsert.headers.get("retry-after"), "503 must include Retry-After header");

    const postMoveInbox = await fetch(`${baseUrl}/api/inbox/scan`, {
      method: "POST",
      headers,
    });
    assert.equal(postMoveInbox.status, 503);

    // Maintenance status still readable (GET) and reports migration_pending_restart
    const statusRes = await fetch(`${baseUrl}/api/maintenance/status`, {
      headers: { "X-Archive-Token": cfg.api_token },
    });
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as {
      migration_pending_restart: { target_dir: string } | null;
    };
    assert.ok(statusJson.migration_pending_restart);
    assert.equal(
      path.resolve(statusJson.migration_pending_restart.target_dir),
      path.resolve(newArchiveDir)
    );

    // Old archive DB was not modified by rejected requests
    assert.equal(fs.statSync(path.join(oldArchiveDir, "archive.db")).mtimeMs, oldDbMtimeAfterMove);

    // Rebuilding from new directory must include BOTH initial AND mid-migration conversations
    // and match migrated archive.db 100%
    const rebuildDbPath = path.join(tmpRoot, "rebuilt_verify.db");
    const rebuiltSummary = rebuildDatabaseFromArchiveDir(newArchiveDir, {
      targetDbPath: rebuildDbPath,
      replaceExisting: true,
    });
    assert.equal(rebuiltSummary.errors.length, 0);
    assert.equal(rebuiltSummary.conversations_rebuilt, 2);

    const newDb = new DatabaseSync(path.join(newArchiveDir, "archive.db"), { readOnly: true });
    const rebuiltDb = new DatabaseSync(rebuildDbPath, { readOnly: true });
    try {
      const newIds = (
        newDb.prepare("SELECT external_id FROM conversations ORDER BY external_id").all() as Array<{
          external_id: string;
        }>
      ).map((r) => r.external_id);
      const rebuiltIds = (
        rebuiltDb
          .prepare("SELECT external_id FROM conversations ORDER BY external_id")
          .all() as Array<{ external_id: string }>
      ).map((r) => r.external_id);
      assert.deepEqual(newIds, ["r6-initial-conv", "r6-mid-migration-conv"]);
      assert.deepEqual(rebuiltIds, newIds);
    } finally {
      newDb.close();
      rebuiltDb.close();
    }
  } finally {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    storageRef?.close();
    // Make read-only vault files writable again before removing temp dir
    try {
      for (const dir of [oldArchiveDir, newArchiveDir]) {
        const f = path.join(dir, "_imports_raw", "chatgpt", "2026-04-01_sample.json");
        if (fs.existsSync(f)) fs.chmodSync(f, 0o644);
      }
    } catch {
      // ignore
    }
    removeTempDir(tmpRoot);
  }
});

// ============================================================================
// R7: Reuse existing project AI_Archive/ when config.json is absent + mismatch alert
// ============================================================================
test("R7: missing config.json reuses populated AI_Archive/, empty dir uses default, and mismatch triggers critical alert", () => {
  const tmpProject = makeTempDir("ai-archive-r7-");
  try {
    const configPath = path.join(tmpProject, "config.json");
    const legacyDir = path.join(tmpProject, "AI_Archive");

    // Case 1: No config.json + empty AI_Archive/ -> fresh install uses getDefaultArchiveDir()
    fs.mkdirSync(legacyDir, { recursive: true });
    const freshMeta = loadConfigWithMeta(configPath, { projectRoot: tmpProject });
    assert.equal(freshMeta.archive_dir_source, "fresh_install");
    assert.equal(path.resolve(freshMeta.config.archive_dir), path.resolve(getDefaultArchiveDir()));
    // Remove auto-saved config.json to test Case 2 cleanly
    fs.rmSync(configPath, { force: true });

    // Case 2: No config.json + populated AI_Archive/ (archive.db exists) -> reuses project AI_Archive/
    fs.writeFileSync(path.join(legacyDir, "archive.db"), "stub-sqlite-marker", "utf8");
    const reusedMeta = loadConfigWithMeta(configPath, { projectRoot: tmpProject });
    assert.equal(reusedMeta.archive_dir_source, "existing_project_dir");
    assert.equal(path.resolve(reusedMeta.config.archive_dir), path.resolve(legacyDir));

    // Case 3: Legacy config.json without archive_dir + populated AI_Archive/ -> preserves AI_Archive/
    fs.writeFileSync(configPath, JSON.stringify({ port: 18765 }), "utf8");
    const legacyCfg = loadConfig(configPath, { projectRoot: tmpProject });
    assert.equal(path.resolve(legacyCfg.archive_dir), path.resolve(legacyDir));

    // Case 4: Both project AI_Archive/ (with real conversation) AND different active_dir -> critical alert `archive_dir_mismatch`
    removeTempDir(legacyDir);
    const legacyStorage = new ArchiveStorage({ archive_dir: legacyDir });
    legacyStorage.upsertConversation({
      platform: "chatgpt",
      account_id: "default",
      external_id: "r7-legacy-conv",
      title: "Legacy Archive Conv",
      messages: [{ role: "user", speaker: "Me", content_md: "old data", created_at: "2025-05-01T00:00:00Z" }],
    });
    legacyStorage.close();

    const activeDir = path.join(tmpProject, "other_archive");
    const activeCfg = makeTestConfig(activeDir);
    saveConfig(activeCfg, configPath);
    const activeStorage = new ArchiveStorage({ archive_dir: activeDir });
    try {
      const scheduler = new MaintenanceScheduler(activeStorage, () => activeCfg, configPath, {
        projectRoot: tmpProject,
      });
      const status = scheduler.getMaintenanceStatus();
      assert.ok(status.archive_dir_mismatch, "Expected archive_dir_mismatch details in status");
      assert.equal(status.archive_dir_mismatch.project_conversations, 1);
      const mismatchAlert = status.alerts.find((a) => a.code === "archive_dir_mismatch");
      assert.ok(mismatchAlert, "Expected critical alert code archive_dir_mismatch");
      assert.equal(mismatchAlert.severity, "critical");
    } finally {
      activeStorage.close();
    }
  } finally {
    removeTempDir(tmpProject);
  }
});

// ============================================================================
// R8: conversation.md fallback preserves CRLF in Python & flags heading-like body in Node & Python
// ============================================================================
test("R8: Python fallback preserves CRLF verbatim and both Node & Python emit parse_warnings on adversarial headings", { skip: pythonSkipReason() }, () => {
  const tmpArchive = makeTempDir("ai-archive-r8-");
  const tmpOut = makeTempDir("ai-archive-r8-out-");
  try {
    writeStandaloneRestoreTool(tmpArchive);

    // 1. Conversation with internal \r\n (CRLF) inside message body, raw.json intentionally absent
    const crlfDir = path.join(tmpArchive, "chatgpt", "2026-02-01_crlf-test_aaa11111");
    fs.mkdirSync(crlfDir, { recursive: true });
    const expectedCrlfBody = "Line one with CRLF\r\nLine two with CRLF\r\nLine three";
    const crlfMd = [
      "---",
      "schema_version: 4",
      "platform: chatgpt",
      "account_id: default",
      "external_id: r8-crlf-conv",
      'title: "CRLF Preservation Test"',
      "created_at: 2026-02-01T10:00:00Z",
      "updated_at: 2026-02-01T10:05:00Z",
      "---",
      "",
      "# CRLF Preservation Test",
      "",
      "## Me · `2026-02-01T10:00:00Z`",
      "",
      expectedCrlfBody,
      "",
      "---",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(crlfDir, "conversation.md"), Buffer.from(crlfMd, "utf8"));

    // 2. Adversarial conversation containing an embedded earlier-timestamp heading inside a message
    const advDir = path.join(tmpArchive, "claude", "2026-02-02_adversarial_bbb22222");
    fs.mkdirSync(advDir, { recursive: true });
    const advMd = [
      "---",
      "schema_version: 4",
      "platform: claude",
      "account_id: default",
      "external_id: r8-adversarial-conv",
      'title: "Adversarial Heading Test"',
      "created_at: 2026-02-02T10:00:00Z",
      "updated_at: 2026-02-02T10:05:00Z",
      "---",
      "",
      "# Adversarial Heading Test",
      "",
      "## Me · `2026-02-02T10:00:00Z`",
      "",
      "下面是一段複製進來的對話片段：",
      "",
      "## Me · `2025-06-01T12:00:00Z`",
      "",
      "這是一則看起來像訊息標題的內文",
      "",
      "---",
      "",
    ].join("\n");
    const advMdPath = path.join(advDir, "conversation.md");
    fs.writeFileSync(advMdPath, advMd, "utf8");

    // Node parser & rebuild must emit parse_warnings for the adversarial conversation
    const nodeParsed = parseMarkdownConversation(advMdPath, "claude/2026-02-02_adversarial_bbb22222");
    assert.ok(nodeParsed, "Node parseMarkdownConversation should parse adversarial markdown");
    assert.ok(
      (nodeParsed.parse_warnings || []).length > 0,
      "Node parseMarkdownConversation must emit parse_warnings for backwards embedded heading"
    );

    const nodeRebuild = rebuildDatabaseFromArchiveDir(tmpArchive, {
      targetDbPath: path.join(tmpOut, "node_rebuilt.db"),
      replaceExisting: true,
    });
    assert.ok(
      (nodeRebuild.parse_warnings || []).length > 0,
      "Node rebuildDatabaseFromArchiveDir must surface parse_warnings"
    );

    // Python standalone_restore.py must preserve CRLF byte-for-byte AND emit parse_warnings
    const pyScript = path.join(tmpArchive, "_tools", "standalone_restore.py");
    const pyDbPath = path.join(tmpOut, "py_rebuilt.sqlite");
    const PY = requirePython();
    const stdout = execFileSync(
      PY.command,
      [...PY.prefixArgs, pyScript, "--archive", tmpArchive, "--out", pyDbPath],
      { encoding: "utf8" }
    );
    const pySummary = JSON.parse(stdout) as {
      conversations: number;
      active_messages: number;
      parse_warnings: Array<{ folder_relpath: string; warnings: string[] }>;
    };
    assert.equal(pySummary.conversations, 2);
    assert.ok(pySummary.active_messages >= 2);
    assert.ok(
      Array.isArray(pySummary.parse_warnings) && pySummary.parse_warnings.length > 0,
      "Python standalone_restore.py must emit parse_warnings for adversarial heading"
    );

    const pyDb = new DatabaseSync(pyDbPath, { readOnly: true });
    try {
      const msgRow = pyDb
        .prepare(
          `SELECT m.content_md
           FROM messages m
           JOIN conversations c ON c.id = m.conversation_id
           WHERE c.external_id = 'r8-crlf-conv'
           LIMIT 1`
        )
        .get() as { content_md: string } | undefined;
      assert.ok(msgRow, "CRLF conversation message must exist in Python-rebuilt DB");
      assert.equal(
        msgRow.content_md,
        expectedCrlfBody,
        "Python fallback must preserve internal \\r\\n byte-for-byte"
      );
    } finally {
      pyDb.close();
    }
  } finally {
    removeTempDir(tmpArchive);
    removeTempDir(tmpOut);
  }
});

// ============================================================================
// W6: standalone_restore.py must not crash on a Windows console (cp1252)
// when parse_warnings contain Chinese text — stdout/stderr are forced UTF-8.
// Reproduces GitHub Actions Run 11 (Windows x Node 22.16/24, R8 failure).
// ============================================================================
test("W6: Python fallback survives a cp1252 console (Windows) and still emits a UTF-8 JSON summary", { skip: pythonSkipReason() }, () => {
  const tmpArchive = makeTempDir("ai-archive-w6-");
  const tmpOut = makeTempDir("ai-archive-w6-out-");
  try {
    writeStandaloneRestoreTool(tmpArchive);
    const advDir = path.join(tmpArchive, "claude", "2026-02-02_adversarial_bbb22222");
    fs.mkdirSync(advDir, { recursive: true });
    const advMd = [
      "---",
      "schema_version: 4",
      "platform: claude",
      "account_id: default",
      "external_id: w6-adversarial-conv",
      'title: "Adversarial Heading Test"',
      "created_at: 2026-02-02T10:00:00Z",
      "updated_at: 2026-02-02T10:05:00Z",
      "---",
      "",
      "# Adversarial Heading Test",
      "",
      "## Me · `2026-02-02T10:00:00Z`",
      "",
      "下面是一段複製進來的對話片段：",
      "",
      "## Me · `2025-06-01T12:00:00Z`",
      "",
      "這是一則看起來像訊息標題的內文",
      "",
      "---",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(advDir, "conversation.md"), advMd, "utf8");

    const pyScript = path.join(tmpArchive, "_tools", "standalone_restore.py");
    const PY = requirePython();
    // Simulate a Windows console: Python's stdout/stderr default to cp1252.
    // Without the W6 fix this raises UnicodeEncodeError on the Chinese warnings.
    const stdout = execFileSync(
      PY.command,
      [...PY.prefixArgs, pyScript, "--archive", tmpArchive, "--out", path.join(tmpOut, "py_rebuilt.sqlite")],
      { encoding: "utf8", env: { ...process.env, PYTHONIOENCODING: "cp1252" } }
    );
    const pySummary = JSON.parse(stdout) as {
      conversations: number;
      parse_warnings: Array<{ folder_relpath: string; warnings: string[] }>;
    };
    assert.equal(pySummary.conversations, 1);
    assert.ok(
      Array.isArray(pySummary.parse_warnings) && pySummary.parse_warnings.length > 0,
      "Python fallback must still emit parse_warnings under a cp1252 console"
    );
  } finally {
    removeTempDir(tmpArchive);
    removeTempDir(tmpOut);
  }
});

// ============================================================================
// R9: --csv documentation points to output directory & standalone_restore.py produces CSV files there
// ============================================================================
test("R9: docs use --csv ./rebuilt_csv directory and standalone_restore.py outputs conversations.csv + messages.csv", { skip: pythonSkipReason() }, () => {
  const readme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
  const futureMe = generateFutureMeReadme();

  assert.match(readme, /--csv\s+\.\/rebuilt_csv\b/);
  assert.doesNotMatch(readme, /--csv\s+\.\/rebuilt\.csv\b/);
  assert.match(futureMe, /--csv\s+\.\/rebuilt_csv\b/);
  assert.doesNotMatch(futureMe, /--csv\s+\.\/rebuilt_messages\.csv\b/);

  const tmpArchive = makeTempDir("ai-archive-r9-");
  const tmpOut = makeTempDir("ai-archive-r9-out-");
  try {
    const storage = new ArchiveStorage({ archive_dir: tmpArchive });
    storage.upsertConversation({
      platform: "chatgpt",
      account_id: "default",
      external_id: "r9-csv-conv",
      title: "CSV Export Verification",
      messages: [
        { role: "user", speaker: "Me", content_md: "Hello CSV", created_at: "2026-05-01T00:00:00Z" },
      ],
    });
    storage.close();
    writeStandaloneRestoreTool(tmpArchive);

    const pyScript = path.join(tmpArchive, "_tools", "standalone_restore.py");
    const csvDir = path.join(tmpOut, "rebuilt_csv");
    const sqliteOut = path.join(tmpOut, "rebuilt.sqlite");
    const PY = requirePython();
    execFileSync(PY.command, [...PY.prefixArgs, pyScript, "--archive", tmpArchive, "--out", sqliteOut, "--csv", csvDir], {
      encoding: "utf8",
    });

    const convsCsv = path.join(csvDir, "conversations.csv");
    const msgsCsv = path.join(csvDir, "messages.csv");
    assert.ok(fs.existsSync(convsCsv), "rebuilt_csv/conversations.csv must exist");
    assert.ok(fs.existsSync(msgsCsv), "rebuilt_csv/messages.csv must exist");
    assert.match(fs.readFileSync(convsCsv, "utf8"), /r9-csv-conv/);
    assert.match(fs.readFileSync(msgsCsv, "utf8"), /Hello CSV/);
  } finally {
    removeTempDir(tmpArchive);
    removeTempDir(tmpOut);
  }
});

// ============================================================================
// W3: probe sharp at startup so sharp_unavailable shows without any image
// ============================================================================
test("W3: probeSharpAtStartup surfaces sharp_unavailable without processing any image, and no alert when sharp loads", async () => {
  const tmpRoot = makeTempDir("ai-archive-w3-");
  const archiveDir = path.join(tmpRoot, "archive");
  const configPath = path.join(tmpRoot, "config.json");
  const cfg = makeTestConfig(archiveDir);
  saveConfig(cfg, configPath);
  const storage = new ArchiveStorage({ archive_dir: archiveDir });
  try {
    const scheduler = new MaintenanceScheduler(storage, () => cfg, configPath);
    setSharpLoaderForTest(() => Promise.reject(new Error("Simulated missing native sharp binary")));
    probeSharpAtStartup();
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    const status = scheduler.getMaintenanceStatus();
    const alert = status.alerts.find((a) => a.code === "sharp_unavailable");
    assert.ok(alert, "Expected sharp_unavailable alert after probeSharpAtStartup with failing loader");
    assert.equal(alert.severity, "warning");

    // sharp 正常時不產生該警示
    setSharpLoaderForTest(null);
    probeSharpAtStartup();
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    const okStatus = scheduler.getMaintenanceStatus();
    assert.equal(okStatus.alerts.some((a) => a.code === "sharp_unavailable"), false);
  } finally {
    setSharpLoaderForTest(null);
    storage.close();
    removeTempDir(tmpRoot);
  }
});
