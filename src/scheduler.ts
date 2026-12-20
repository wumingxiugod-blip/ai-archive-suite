import fs from "node:fs";
import { APP_VERSION } from "./version.ts";
import os from "node:os";
import path from "node:path";
import { repairReplica, runDirectoryMirrorBackup, verifyBackupReplica } from "./backup.ts";
import type { DirectoryBackupResult, ReplicaRepairResult, ReplicaVerifyResult } from "./backup.ts";
import {
  detectArchiveDirMismatch,
  findEnclosingGitRepo,
  getDefaultArchiveDir,
  isPathInsideDir,
  PROJECT_ROOT,
} from "./config.ts";
import type { AppConfig, ArchiveDirMismatchInfo, MirrorDbPolicy } from "./config.ts";
import { listInboxFailedFiles, resolveInboxDir, scanInboxOnce } from "./inbox.ts";
import { runLineBackup } from "./line_backup.ts";
import type { LineBackupResult } from "./line_backup.ts";
import type { InboxTrackedFile } from "./inbox.ts";
import {
  verifyArchiveRebuild,
  verifyArchiveRebuildAsync,
  verifyReplicaRebuild,
} from "./rebuild.ts";
import type { RebuildProgress, RebuildVerifyResult, ReplicaRebuildVerifyResult } from "./rebuild.ts";
import { ArchiveStorage, utcNowIso } from "./storage.ts";
import { JobProgressRegistry } from "./job_progress.ts";
import type { JobProgress, JobProgressReport } from "./job_progress.ts";
import { getSharpLoadError, isSharpUnavailable } from "./storage/sharp_loader.ts";
import type { ExportReminderItem, MaintenanceRunRecord, PlatformHealthItem } from "./storage.ts";
import { parseTimestampMs, todayTaipei } from "./time.ts";
import { getYearlyReviewPath, writeYearlyReviewHtml } from "./yearly_review.ts";

// Extension must match the app version: DOM adapters change between
// releases, and an old extension silently captures nothing on new DOM.
export const MIN_COMPATIBLE_EXTENSION_VERSION = APP_VERSION;

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) =>
    String(v || "0.0.0")
      .trim()
      .replace(/^v/i, "")
      .split("-")[0]
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

export interface MaintenanceAlert {
  severity: "critical" | "warning" | "info";
  code: string;
  title: string;
  detail: string;
}

export interface MediaMigrationReminder {
  baseline_date: string;
  years_elapsed: number;
  reminder_years: number;
  due: boolean;
}

export interface MaintenanceStatus {
  checked_at: string;
  archive_dir: string;
  archive_inside_repo: boolean;
  suggested_archive_dir: string;
  integrity: ReturnType<ArchiveStorage["checkIntegrity"]>;
  backup_destinations: string[];
  backup_interval_hours: number;
  verify_interval_days: number;
  backup_encrypt_sensitive: boolean;
  mirror_db_policy: MirrorDbPolicy;
  mirror_prune_orphans: boolean;
  heartbeat_enabled: boolean;
  alert_file_path: string;
  alert_renotify_hours: number;
  inbox_dir: string;
  inbox_failed_count: number;
  line_backup_enabled: boolean;
  line_backup_dest: string;
  line_backup_interval_hours: number;
  extension_version: string | null;
  min_compatible_extension_version: string;
  on_this_day_tray_notify: boolean;
  latest_runs: Record<string, MaintenanceRunRecord>;
  recent_runs: MaintenanceRunRecord[];
  media_migration: MediaMigrationReminder;
  collection_health: {
    platforms: PlatformHealthItem[];
    stale_platforms: PlatformHealthItem[];
    export_reminders: ExportReminderItem[];
    overdue_exports: ExportReminderItem[];
  };
  archive_dir_mismatch?: ArchiveDirMismatchInfo | null;
  alerts: MaintenanceAlert[];
}

export function resolveCriticalAlertFilePath(
  archiveDir: string,
  configuredPath?: string,
  homeDir: string = os.homedir()
): string {
  const custom = String(configuredPath || "").trim();
  if (custom) {
    return path.resolve(custom);
  }
  const desktopDir = path.join(homeDir, "Desktop");
  if (fs.existsSync(desktopDir)) {
    try {
      if (fs.statSync(desktopDir).isDirectory()) {
        return path.join(desktopDir, "!AI_Archive需要處理.txt");
      }
    } catch {
      // fall back to archiveDir
    }
  }
  return path.join(path.resolve(archiveDir), "!AI_Archive需要處理.txt");
}

export function syncCriticalAlertFile(
  filePath: string,
  criticalAlerts: MaintenanceAlert[],
  dashboardUrl: string
): boolean {
  try {
    if (criticalAlerts.length === 0) {
      if (fs.existsSync(filePath)) {
        fs.rmSync(filePath, { force: true });
      }
      return false;
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const lines: string[] = [
      "============================================================",
      "Life Archive Suite — 需要立即處理的重大封存警示",
      "============================================================",
      `更新時間：${utcNowIso()}`,
      `本機儀表板：${dashboardUrl}`,
      "",
      `目前共有 ${criticalAlerts.length} 項重大警示（所有項目解決後此檔會自動刪除）：`,
      "",
    ];
    for (let i = 0; i < criticalAlerts.length; i += 1) {
      const a = criticalAlerts[i];
      lines.push(`${i + 1}. [${a.code}] ${a.title}`);
      lines.push(`   ${a.detail}`);
      lines.push("");
    }
    const content = `${lines.join("\n")}\n`;
    const tmpPath = `${filePath}.tmp_${process.pid}`;
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * M3: Sends a dead-man's switch GET ping to `heartbeat_url`.
 * Contains ONLY a fixed liveness User-Agent — NEVER conversation data, filenames, or paths.
 * Errors are logged only and NEVER fail a backup.
 */
export async function sendExternalHeartbeat(heartbeatUrl: string): Promise<boolean> {
  const url = String(heartbeatUrl || "").trim();
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    timer.unref();
    try {
      const resp = await fetch(parsed.toString(), {
        method: "GET",
        headers: {
          "User-Agent": "ai-archive-suite-heartbeat/1.0",
        },
        signal: ctrl.signal,
      });
      return resp.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    console.warn(
      "[Life Archive] 外部心跳請求失敗（不影響備份）：",
      err instanceof Error ? err.message : String(err)
    );
    return false;
  }
}

export class MaintenanceScheduler {
  private storage: ArchiveStorage;
  private getConfig: () => AppConfig;
  private configPath: string;
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private inboxTracker = new Map<string, InboxTrackedFile>();
  private projectRoot: string;
  private isWriteLocked?: () => boolean;
  /** Shared progress registry for every long-running dashboard job. */
  readonly jobs = new JobProgressRegistry();
  constructor(
    storage: ArchiveStorage,
    getConfig: () => AppConfig,
    configPath: string,
    options?: { projectRoot?: string; isWriteLocked?: () => boolean }
  ) {
    this.storage = storage;
    this.getConfig = getConfig;
    this.configPath = configPath;
    this.projectRoot = path.resolve(options?.projectRoot || PROJECT_ROOT);
    this.isWriteLocked = options?.isWriteLocked;
  }

  async runMultiLocationBackup(options?: {
    destinations?: string[];
    encryptSensitive?: boolean;
    passphrase?: string;
    nowMs?: number;
    includeSoftwareSnapshot?: boolean;
  }): Promise<{ ok: boolean; results: DirectoryBackupResult[]; heartbeat_sent: boolean; ran_at: string }> {
    return this.jobs.run("backup-run", "準備備份", (report) =>
      this.runMultiLocationBackupInner(options, report)
    );
  }

  private async runMultiLocationBackupInner(
    options:
      | {
          destinations?: string[];
          encryptSensitive?: boolean;
          passphrase?: string;
          nowMs?: number;
          includeSoftwareSnapshot?: boolean;
        }
      | undefined,
    report: JobProgressReport
  ): Promise<{ ok: boolean; results: DirectoryBackupResult[]; heartbeat_sent: boolean; ran_at: string }> {
    const cfg = this.getConfig();
    const dests = (options?.destinations ?? cfg.backup_destinations ?? []).filter(Boolean);
    const ranAt = options?.nowMs
      ? new Date(options.nowMs).toISOString().replace(/\.\d{3}Z$/, "Z")
      : utcNowIso();

    if (dests.length === 0) {
      return { ok: false, results: [], heartbeat_sent: false, ran_at: ranAt };
    }

    const encryptSensitive = options?.encryptSensitive ?? cfg.backup_encrypt_sensitive;
    const passphrase = options?.passphrase || process.env.ARCHIVE_BACKUP_PASSPHRASE || "";
    const results: DirectoryBackupResult[] = [];

    for (let destIdx = 0; destIdx < dests.length; destIdx += 1) {
      const dest = dests[destIdx];
      const res = await runDirectoryMirrorBackup(this.storage, dest, {
        onProgress: (u) =>
          report({
            ...u,
            phase: `備份目標 ${destIdx + 1}/${dests.length}：${u.phase || "複製檔案"}`,
          }),
        configPath: this.configPath,
        encryptSensitive: Boolean(encryptSensitive && passphrase),
        passphrase,
        mirrorDbPolicy: cfg.mirror_db_policy || "weekly",
        mirrorPruneOrphans: Boolean(cfg.mirror_prune_orphans),
        nowMs: options?.nowMs,
        versionDailyDays: cfg.backup_version_daily_days ?? 30,
        versionQuarterlyKeep: cfg.backup_version_quarterly_keep !== false,
        versionDbMaxKeep: cfg.backup_version_db_max_keep ?? 3,
        includeSoftwareSnapshot: options?.includeSoftwareSnapshot,
      });
      results.push(res);
    }

    const allOk = results.every((r) => r.ok);
    const okCount = results.filter((r) => r.ok).length;
    const totalFiles = results[0]?.files_count ?? 0;

    this.storage.recordMaintenanceRun({
      task_type: "backup",
      status: allOk ? "ok" : "error",
      summary: allOk
        ? `已備份至 ${okCount} 個異地目標（各 ${totalFiles} 檔，含 SHA-256 清單）`
        : `異地備份部分失敗（成功 ${okCount}/${results.length}）：${results
            .filter((r) => !r.ok)
            .map((r) => `${r.destination}: ${r.error}`)
            .join("; ")}`,
      details: { results },
      ran_at: ranAt,
    });

    // M3: Send dead-man's switch heartbeat ONLY when backup succeeds
    let heartbeatSent = false;
    if (allOk && cfg.heartbeat_url) {
      heartbeatSent = await sendExternalHeartbeat(cfg.heartbeat_url);
      this.storage.recordMaintenanceRun({
        task_type: "heartbeat",
        status: heartbeatSent ? "ok" : "warning",
        summary: heartbeatSent
          ? "備份成功後已送出外部存活心跳"
          : "備份成功，但外部心跳連線失敗（已記錄、不影響備份）",
        details: { ok: heartbeatSent, trigger: "backup_success" },
        ran_at: ranAt,
      });
    }

    return { ok: allOk, results, heartbeat_sent: heartbeatSent, ran_at: ranAt };
  }

  /**
   * A4 + M6 + S2: Verifies every backup replica via streaming SHA-256 (including authoritative
   * `_assets/` filename hashes and `raw_imports.sha256`). Whenever missing or corrupted files are
   * found, automatically invokes `repairReplica` (Source 1 active archive -> Source 2 sibling
   * replicas) and re-verifies. Also runs S2 read-only rebuild verification on every replica.
   */
  async verifyAllReplicas(
    destinations?: string[],
    options?: { autoRepair?: boolean; verifyRebuild?: boolean }
  ): Promise<{
    ok: boolean;
    results: ReplicaVerifyResult[];
    repairs: ReplicaRepairResult[];
    rebuild_results: ReplicaRebuildVerifyResult[];
    checked_at: string;
  }> {
    return this.jobs.run("backup-verify", "校驗備份副本", (report) =>
      this.verifyAllReplicasInner(destinations, options, report)
    );
  }

  private async verifyAllReplicasInner(
    destinations: string[] | undefined,
    options: { autoRepair?: boolean; verifyRebuild?: boolean } | undefined,
    report: JobProgressReport
  ): Promise<{
    ok: boolean;
    results: ReplicaVerifyResult[];
    repairs: ReplicaRepairResult[];
    rebuild_results: ReplicaRebuildVerifyResult[];
    checked_at: string;
  }> {
    const cfg = this.getConfig();
    const dests = (destinations ?? cfg.backup_destinations ?? []).filter(Boolean);
    const checkedAt = utcNowIso();
    const autoRepair = options?.autoRepair !== false;
    const doRebuildCheck = options?.verifyRebuild !== false;

    if (dests.length === 0) {
      return { ok: true, results: [], repairs: [], rebuild_results: [], checked_at: checkedAt };
    }

    const expectedHashes = this.storage.getRawImportsSha256Map();
    const finalResults: ReplicaVerifyResult[] = [];
    const repairs: ReplicaRepairResult[] = [];
    const rebuildResults: ReplicaRebuildVerifyResult[] = [];

    for (let destIdx = 0; destIdx < dests.length; destIdx += 1) {
      const dest = dests[destIdx];
      const destReport: JobProgressReport = (u) =>
        report({
          ...u,
          phase: `副本 ${destIdx + 1}/${dests.length}：${u.phase || "校驗 SHA-256"}`,
        });
      let verifyRes = await verifyBackupReplica(dest, {
        expectedHashes,
        onProgress: destReport,
      });

      // M6: Automatically repair missing or corrupted files without waiting for user action
      if (
        autoRepair &&
        verifyRes.manifest_found &&
        !verifyRes.ok &&
        (verifyRes.missing_files.length > 0 || verifyRes.corrupted_files.length > 0)
      ) {
        const repairRes = await repairReplica(this.storage, dest, {
          otherDestinations: dests.filter((d) => path.resolve(d) !== path.resolve(dest)),
          verifyResult: verifyRes,
          expectedHashes,
          configPath: this.configPath,
          recordRun: true,
          onProgress: destReport,
        });
        repairs.push(repairRes);
        verifyRes = repairRes.post_verify;
      }

      finalResults.push(verifyRes);

      // S2: Read-only rebuild verification on each replica with a manifest
      if (doRebuildCheck && verifyRes.manifest_found) {
        destReport({ phase: "副本重建驗證", done: 0, total: 0 });
        rebuildResults.push(verifyReplicaRebuild(dest));
      }
    }

    const allVerifyOk = finalResults.every((r) => r.ok);
    const failedVerify = finalResults.filter((r) => !r.ok);
    const repairedCount = repairs.reduce((sum, r) => sum + r.repaired_files.length, 0);
    const unrepairablePaths = repairs.flatMap((r) => r.unrepairable_files.map((u) => u.path));

    let verifySummary: string;
    if (allVerifyOk) {
      verifySummary =
        repairedCount > 0
          ? `全部 ${finalResults.length} 個備份副本 SHA-256 校驗通過（自動修復 ${repairedCount} 檔）`
          : `全部 ${finalResults.length} 個備份副本 SHA-256 校驗通過`;
    } else {
      const unrepNote =
        unrepairablePaths.length > 0
          ? `；無法修復檔案：${unrepairablePaths.join(", ")}`
          : "";
      verifySummary = `${failedVerify.length}/${finalResults.length} 個副本異常：${failedVerify
        .map((f) => `${f.destination} (${f.error})`)
        .join("; ")}${unrepNote}`;
    }

    this.storage.recordMaintenanceRun({
      task_type: "replica_verify",
      status: allVerifyOk ? "ok" : "error",
      summary: verifySummary,
      details: {
        results: finalResults,
        repairs,
        unrepairable_files: unrepairablePaths,
      },
      ran_at: checkedAt,
    });

    const allRebuildOk = rebuildResults.every((r) => r.ok);
    if (doRebuildCheck && rebuildResults.length > 0) {
      const failedRebuilds = rebuildResults.filter((r) => !r.ok);
      this.storage.recordMaintenanceRun({
        task_type: "replica_rebuild_verify",
        status: allRebuildOk ? "ok" : "error",
        summary: allRebuildOk
          ? `全部 ${rebuildResults.length} 個備份副本皆通過唯讀暫存重建驗證`
          : `${failedRebuilds.length}/${rebuildResults.length} 個備份副本無法完整重建：${failedRebuilds
              .map((f) => `${f.destination} (${f.errors.slice(0, 3).join("; ")})`)
              .join("; ")}`,
        details: { rebuild_results: rebuildResults },
        ran_at: checkedAt,
      });
    }

    return {
      ok: allVerifyOk && allRebuildOk,
      results: finalResults,
      repairs,
      rebuild_results: rebuildResults,
      checked_at: checkedAt,
    };
  }

  runRebuildVerification(): RebuildVerifyResult {
    return verifyArchiveRebuild(this.storage);
  }

  getRebuildVerifyProgress(): JobProgress {
    return this.jobs.get("rebuild-verify");
  }

  async runRebuildVerificationAsync(): Promise<RebuildVerifyResult> {
    return this.jobs.run("rebuild-verify", "assets", (report) =>
      verifyArchiveRebuildAsync(this.storage, (progress) =>
        report({ phase: progress.phase, done: progress.done, total: progress.total })
      )
    );
  }
  getMaintenanceStatus(nowMs: number = Date.now()): MaintenanceStatus {
    const cfg = this.getConfig();
    const checkedAt = utcNowIso();
    const integrity = this.storage.lastIntegrityCheck;
    const latestRuns = this.storage.getLatestMaintenanceRuns();
    const recentRuns = this.storage.listMaintenanceRuns(20);
    const staleDays = Math.max(1, cfg.platform_stale_days || 14);
    const health = this.storage.getCollectionHealth({
      staleDays,
      exportReminderDays: cfg.export_reminder_days || 120,
      nowMs,
    });

    const baselineDate = cfg.last_media_migration_at || cfg.archive_created_at || "";
    const baselineMs = parseTimestampMs(baselineDate);
    const reminderYears = Math.max(1, cfg.media_migration_reminder_years || 5);
    const yearsElapsed =
      baselineMs !== null ? Math.max(0, (nowMs - baselineMs) / (365.25 * 86400_000)) : 0;
    const mediaMigration: MediaMigrationReminder = {
      baseline_date: baselineDate,
      years_elapsed: Math.round(yearsElapsed * 10) / 10,
      reminder_years: reminderYears,
      due: yearsElapsed >= reminderYears,
    };

    const alerts: MaintenanceAlert[] = [];

    if (!integrity.ok) {
      alerts.push({
        severity: "critical",
        code: "db_integrity_failed",
        title: "資料庫完整性檢查失敗",
        detail: integrity.messages.join("; "),
      });
    }

    const enclosingGitRepo = findEnclosingGitRepo(this.storage.archive_dir);
    const insideProjectRoot = isPathInsideDir(this.storage.archive_dir, this.projectRoot);
    const archiveInsideRepoOrApp = enclosingGitRepo !== null || insideProjectRoot;
    if (archiveInsideRepoOrApp) {
      const containerPath = enclosingGitRepo || this.projectRoot;
      alerts.push({
        severity: "warning",
        code: "archive_inside_repo",
        title: enclosingGitRepo ? "封存資料夾位於 Git 程式碼目錄內" : "封存資料夾位於程式專案目錄內",
        detail: `目前封存路徑（${this.storage.archive_dir}）位於程式碼目錄（${containerPath}）內，重新 clone、git clean 或刪除專案資料夾都可能連帶刪除封存；請點擊「搬移封存資料夾」將資料移至專案目錄外。`,
      });
    }

    // R7: Detect split-brain when projectRoot/AI_Archive has data while active archive_dir is elsewhere
    const archiveMismatch = detectArchiveDirMismatch(this.storage.archive_dir, this.projectRoot);
    if (archiveMismatch) {
      alerts.push({
        severity: "critical",
        code: "archive_dir_mismatch",
        title: "偵測到兩處封存資料夾（可能造成資料分岔）",
        detail: `目前啟用的封存路徑（${archiveMismatch.active_dir}，約 ${archiveMismatch.active_conversations} 篇對話）與專案目錄內的既有 AI_Archive（${archiveMismatch.project_archive_dir}，約 ${archiveMismatch.project_conversations} 篇對話）不同。請立即確認要沿用哪一份資料，並在 config.json 指定正確的 archive_dir，避免資料分散寫入兩處。`,
      });
    }

    if ((cfg.backup_destinations || []).length === 0) {
      const createdMs = parseTimestampMs(cfg.archive_created_at || "");
      const daysSinceCreated =
        createdMs !== null ? Math.max(0, (nowMs - createdMs) / 86400_000) : 0;
      const isOverdue = daysSinceCreated >= 7;
      alerts.push({
        severity: isOverdue ? "critical" : "warning",
        code: "no_backup_destination",
        title: isOverdue ? "建立已逾 7 天仍未設定異地備份目標" : "尚未設定異地備份目標",
        detail: isOverdue
          ? `封存建立至今已過 ${Math.floor(daysSinceCreated)} 天，目前仍只有本機單份！請儘速在設定中加入外接硬碟或雲端同步資料夾路徑（至少三份、兩種媒體、一份異地）。`
          : "目前資料只有本機單份，建議在設定中加入外接硬碟或雲端同步資料夾路徑（至少三份、兩種媒體、一份異地）。",
      });
    } else {
      const lastBackup = latestRuns.backup;
      if (!lastBackup) {
        alerts.push({
          severity: "warning",
          code: "backup_never_run",
          title: "尚未執行過異地備份",
          detail: `已設定 ${cfg.backup_destinations.length} 個備份目標，請點擊「立即備份到異地」或等待排程執行。`,
        });
      } else if (lastBackup.status !== "ok") {
        alerts.push({
          severity: "critical",
          code: "backup_failed",
          title: "最近一次異地備份失敗",
          detail: lastBackup.summary,
        });
      } else {
        const lastMs = parseTimestampMs(lastBackup.ran_at);
        const intervalMs = Math.max(1, cfg.backup_interval_hours || 24) * 3600_000;
        if (lastMs !== null && nowMs - lastMs > intervalMs * 2) {
          alerts.push({
            severity: "warning",
            code: "backup_overdue",
            title: "異地備份已逾時未執行",
            detail: `上次成功備份時間：${lastBackup.ran_at}`,
          });
        }
      }

      const lastVerify = latestRuns.replica_verify;
      if (lastVerify && lastVerify.status !== "ok") {
        alerts.push({
          severity: "critical",
          code: "replica_corrupted",
          title: "備份副本 SHA-256 校驗異常（疑似檔案遺失或損毀）",
          detail: lastVerify.summary,
        });
      }

      // S2: Surface critical alert if replica read-only rebuild failed
      const lastReplicaRebuild = latestRuns.replica_rebuild_verify;
      if (lastReplicaRebuild && lastReplicaRebuild.status !== "ok") {
        alerts.push({
          severity: "critical",
          code: "replica_rebuild_failed",
          title: "備份副本重建驗證失敗",
          detail: lastReplicaRebuild.summary,
        });
      }
    }

    const lastRebuild = latestRuns.rebuild_verify;
    if (lastRebuild && lastRebuild.status !== "ok") {
      alerts.push({
        severity: "critical",
        code: "rebuild_mismatch",
        title: "資料庫重建驗證不一致",
        detail: lastRebuild.summary,
      });
    }

    // M3: Overall silence detection — ALL platforms with data have been silent >= staleDays (2x => critical)
    const platformsWithData = health.platforms.filter(
      (p) => p.total_conversations > 0 && p.days_since_last !== null
    );
    if (platformsWithData.length > 0) {
      const minDaysSinceLast = Math.min(
        ...platformsWithData.map((p) => Number(p.days_since_last))
      );
      if (minDaysSinceLast >= staleDays) {
        const isCritical = minDaysSinceLast >= staleDays * 2;
        alerts.push({
          severity: isCritical ? "critical" : "warning",
          code: "all_platforms_silent",
          title: isCritical
            ? `全部平台已連續 ${minDaysSinceLast} 天無任何新資料`
            : `全部平台已 ${minDaysSinceLast} 天無新資料`,
          detail: `所有曾有紀錄的 ${platformsWithData.length} 個平台皆超過 ${staleDays} 天未收到新資料，請確認 Chrome 擴充是否被停用、桌機監控是否正常，或已更換瀏覽器。`,
        });
      }
    }

    if (mediaMigration.due) {
      alerts.push({
        severity: "warning",
        code: "media_migration_due",
        title: "儲存媒體遷移提醒（已滿 5 年）",
        detail: `距離上次媒體建立／遷移（${mediaMigration.baseline_date}）已過 ${mediaMigration.years_elapsed} 年，建議將封存轉移至新的硬碟或雲端儲存媒體以防實體老化。`,
      });
    }

    for (const stale of health.stale_platforms) {
      alerts.push({
        severity: "warning",
        code: `platform_stale_${stale.platform}`,
        title: `${stale.label} 已超過 ${stale.days_since_last} 天無新資料`,
        detail: `其他平台持續有新收集，但 ${stale.label} 最後收集於 ${stale.last_collected_at}；請檢查擴充功能或網站是否改版。`,
      });
    }

    for (const plat of health.platforms) {
      if (plat.zero_capture_events_7d >= 3) {
        alerts.push({
          severity: "warning",
          code: `adapter_zero_${plat.platform}`,
          title: `${plat.label} 近 7 天出現 ${plat.zero_capture_events_7d} 次 0 訊息擷取`,
          detail: "平台頁面結構可能已變動，請開啟該網站確認收集器是否正常。",
        });
      }
    }

    // U3: Upgrade official export reminders to warning & include _inbox/ drop instruction
    for (const exp of health.overdue_exports) {
      alerts.push({
        severity: "warning",
        code: `official_export_due_${exp.platform}`,
        title: `建議重新匯入 ${exp.label} 官方匯出檔`,
        detail: exp.last_official_import_at
          ? `距上次官方匯入（${exp.last_official_import_at}）已過 ${exp.days_since_import} 天（提醒門檻 ${cfg.export_reminder_days || 120} 天）。下載後放進 _inbox/ 即可自動匯入。`
          : `已有 ${exp.label} 資料但尚未匯入過官方完整備份檔，建議定期下載官方匯出，下載後放進 _inbox/ 即可自動匯入。`,
      });
    }

    // U3: Warn if _inbox/_failed/ contains failed files
    const resolvedInbox = resolveInboxDir(this.storage.archive_dir, cfg.inbox_dir);
    const failedInboxFiles = listInboxFailedFiles(resolvedInbox);
    if (failedInboxFiles.length > 0) {
      alerts.push({
        severity: "warning",
        code: "inbox_failed_files",
        title: `官方匯出收件匣有 ${failedInboxFiles.length} 個失敗檔案待處理`,
        detail: `以下檔案無法辨識或匯入失敗，已移至 ${path.join(resolvedInbox, "_failed")}：${failedInboxFiles.slice(0, 5).join(", ")}`,
      });
    }

    // S4: Check connected Chrome extension version against minimum compatible version
    const extInfo = this.storage.getLatestExtensionVersion();
    if (extInfo && compareSemver(extInfo.version, MIN_COMPATIBLE_EXTENSION_VERSION) < 0) {
      alerts.push({
        severity: "warning",
        code: "extension_outdated",
        title: `Chrome 擴充版本過舊（v${extInfo.version}）`,
        detail: `目前連線的擴充版本為 v${extInfo.version}，低於本機服務最低相容版本 v${MIN_COMPATIBLE_EXTENSION_VERSION}，請至 chrome://extensions 重新載入新版 chrome_extension 資料夾，避免收集靜默失效。`,
      });
    }

    // R1: Warn if optional native sharp library failed to load (original images are still saved)
    if (isSharpUnavailable()) {
      const sharpErr = getSharpLoadError();
      alerts.push({
        severity: "warning",
        code: "sharp_unavailable",
        title: "影像處理套件（sharp）無法載入，縮圖轉換已暫停",
        detail: `原始圖片仍會完整逐位元保存，核心封存功能不受影響，但 WebP 縮圖與尺寸解析已暫停${sharpErr ? `（原因：${sharpErr}）` : ""}。建議於該平台重新執行 npm ci 或 npm install 以補齊原生二進位檔。`,
      });
    }

    // M3: Maintain persistent critical alert file (`!AI_Archive需要處理.txt`)
    const alertFilePath = resolveCriticalAlertFilePath(
      this.storage.archive_dir,
      cfg.alert_file_path
    );
    const criticalAlerts = alerts.filter((a) => a.severity === "critical");
    const dashboardUrl = `http://127.0.0.1:${cfg.port || 18765}`;
    syncCriticalAlertFile(alertFilePath, criticalAlerts, dashboardUrl);

    return {
      checked_at: checkedAt,
      archive_dir: this.storage.archive_dir,
      archive_inside_repo: archiveInsideRepoOrApp,
      suggested_archive_dir: getDefaultArchiveDir(),
      integrity,
      backup_destinations: cfg.backup_destinations || [],
      backup_interval_hours: cfg.backup_interval_hours || 24,
      verify_interval_days: cfg.verify_interval_days || 90,
      backup_encrypt_sensitive: Boolean(cfg.backup_encrypt_sensitive),
      mirror_db_policy: cfg.mirror_db_policy || "weekly",
      mirror_prune_orphans: Boolean(cfg.mirror_prune_orphans),
      heartbeat_enabled: Boolean(String(cfg.heartbeat_url || "").trim()),
      alert_file_path: alertFilePath,
      alert_renotify_hours: Math.max(1, cfg.alert_renotify_hours || 24),
      inbox_dir: resolvedInbox,
      inbox_failed_count: failedInboxFiles.length,
      line_backup_enabled: Boolean(cfg.line_backup_enabled),
      line_backup_dest: cfg.line_backup_dest || path.join(this.storage.archive_dir, "_line_backup"),
      line_backup_interval_hours: Math.max(1, cfg.line_backup_interval_hours || 24),
      extension_version: extInfo?.version || null,
      min_compatible_extension_version: MIN_COMPATIBLE_EXTENSION_VERSION,
      on_this_day_tray_notify: Boolean(cfg.on_this_day_tray_notify),
      latest_runs: latestRuns,
      recent_runs: recentRuns,
      media_migration: mediaMigration,
      collection_health: health,
      archive_dir_mismatch: archiveMismatch,
      alerts,
    };
  }

  async runLineBackupNow(options?: {
    adb?: boolean;
    dryRun?: boolean;
    nowMs?: number;
  }): Promise<LineBackupResult> {
    const cfg = this.getConfig();
    const dest = cfg.line_backup_dest || path.join(this.storage.archive_dir, "_line_backup");
    const result = await runLineBackup({
      destDir: dest,
      lineDir: cfg.line_backup_dir || undefined,
      includeEncrypted: cfg.line_backup_include_encrypted !== false,
      dbSnapshot: cfg.line_backup_db_snapshot !== false,
      minKb: cfg.line_backup_min_kb ?? 10,
      dryRun: Boolean(options?.dryRun),
      adb: Boolean(options?.adb),
      txtDir: cfg.line_backup_txt_dir || undefined,
      inboxDir: resolveInboxDir(this.storage.archive_dir, cfg.inbox_dir),
    });
    if (!options?.dryRun) {
      const st = result.stats;
      this.storage.recordMaintenanceRun({
        task_type: "line_backup",
        status: result.ok ? "ok" : "warning",
        summary: `LINE 本機媒體備份：新備份 ${st.copied} 檔（${(st.copied_bytes / 1e6).toFixed(1)} MB），重複略過 ${st.duplicates}，錯誤 ${st.errors}`,
        details: {
          dest_dir: result.dest_dir,
          line_dir: result.line_dir,
          adb: Boolean(options?.adb),
          stats: st,
          notes: result.notes,
        },
        ran_at: options?.nowMs
          ? new Date(options.nowMs).toISOString().replace(/\.\d{3}Z$/, "Z")
          : utcNowIso(),
      });
    }
    return result;
  }

  async tickScheduledTasks(nowMs: number = Date.now()): Promise<void> {
    if (this.busy || this.isWriteLocked?.()) return;
    this.busy = true;
    try {
      const cfg = this.getConfig();
      const latest = this.storage.getLatestMaintenanceRuns();

      // 0. U3: Periodic inbox sweep (every 30 min when tickScheduledTasks runs)
      try {
        const inboxDir = resolveInboxDir(this.storage.archive_dir, cfg.inbox_dir);
        if (fs.existsSync(inboxDir)) {
          await scanInboxOnce(this.storage, inboxDir, {
            settleMs: Math.max(1, cfg.inbox_settle_seconds || 30) * 1000,
            nowMs,
            sizeTracker: this.inboxTracker,
          });
        }
      } catch (err) {
        console.warn("[Life Archive] 收件匣定期掃描異常：", err);
      }

      // 1. Scheduled multi-location backup (or 24h liveness heartbeat if no backup destinations)
      if ((cfg.backup_destinations || []).length > 0) {
        const lastBackupMs = parseTimestampMs(latest.backup?.ran_at);
        const backupIntervalMs = Math.max(1, cfg.backup_interval_hours || 24) * 3600_000;
        if (lastBackupMs === null || nowMs - lastBackupMs >= backupIntervalMs) {
          await this.runMultiLocationBackup({ nowMs });
        }

        // 2. Quarterly replica SHA-256 verification (+ M6 auto-repair + S2 replica rebuild verify)
        const lastVerifyMs = parseTimestampMs(latest.replica_verify?.ran_at);
        const verifyIntervalMs = Math.max(1, cfg.verify_interval_days || 90) * 86400_000;
        if (lastVerifyMs === null || nowMs - lastVerifyMs >= verifyIntervalMs) {
          await this.verifyAllReplicas();
        }
      } else if (cfg.heartbeat_url) {
        // M3: No backup destination configured — send 24h liveness heartbeat
        const lastHbMs = parseTimestampMs(latest.heartbeat?.ran_at);
        if (lastHbMs === null || nowMs - lastHbMs >= 24 * 3600_000) {
          const ok = await sendExternalHeartbeat(cfg.heartbeat_url);
          this.storage.recordMaintenanceRun({
            task_type: "heartbeat",
            status: ok ? "ok" : "warning",
            summary: ok
              ? "已送出每日存活心跳（尚未設定異地備份目標）"
              : "每日存活心跳連線失敗",
            details: { ok, trigger: "daily_liveness" },
            ran_at: new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, "Z"),
          });
        }
      }

      // 3. Weekly DB rebuild verification into temp SQLite (non-blocking worker)
      const lastRebuildMs = parseTimestampMs(latest.rebuild_verify?.ran_at);
      const rebuildIntervalMs = 7 * 86400_000;
      if (lastRebuildMs === null || nowMs - lastRebuildMs >= rebuildIntervalMs) {
        await this.runRebuildVerificationAsync();
      }

      // 3b. LINE 本機媒體自動備份（opt-in；adb 需接線，只跑電腦端）
      if (cfg.line_backup_enabled) {
        const lastLineMs = parseTimestampMs(latest.line_backup?.ran_at);
        const lineIntervalMs = Math.max(1, cfg.line_backup_interval_hours || 24) * 3600_000;
        if (lastLineMs === null || nowMs - lastLineMs >= lineIntervalMs) {
          try {
            await this.runLineBackupNow({ nowMs });
          } catch (err) {
            console.warn("[Life Archive] LINE 備份異常：", err);
          }
        }
      }

      // 4. U2: Missing-file check for previous Taipei year's offline yearly review HTML
      try {
        const currentTaipeiYear = Number(todayTaipei().slice(0, 4));
        const prevYear = currentTaipeiYear - 1;
        if (Number.isInteger(prevYear) && prevYear >= 2000) {
          const reviewPath = getYearlyReviewPath(this.storage.archive_dir, prevYear);
          const availableYears = this.storage.getAvailableArchiveYears();
          if (!fs.existsSync(reviewPath) && availableYears.includes(prevYear)) {
            const generated = writeYearlyReviewHtml(this.storage, prevYear);
            this.storage.recordMaintenanceRun({
              task_type: "yearly_review",
              status: "ok",
              summary: `已自動補產 ${prevYear} 年度回顧離線網頁（${generated.rel_path}）`,
              details: { year: prevYear, rel_path: generated.rel_path },
              ran_at: new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, "Z"),
            });
          }
        }
      } catch (err) {
        console.warn("[Life Archive] 年度回顧自動產生失敗：", err);
      }

      // 5. Sync persistent critical alert file on every scheduled tick
      this.getMaintenanceStatus(nowMs);
    } catch (err) {
      console.error("[Life Archive] 自動維護排程執行失敗：", err);
    } finally {
      this.busy = false;
    }
  }

  start(): void {
    if (this.timer) return;
    // Check 15 seconds after startup, then every 30 minutes
    setTimeout(() => {
      void this.tickScheduledTasks();
    }, 15_000).unref();
    this.timer = setInterval(() => {
      void this.tickScheduledTasks();
    }, 30 * 60_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
