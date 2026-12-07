import { runDirectoryMirrorBackup, verifyBackupReplica } from "./backup.ts";
import type { DirectoryBackupResult, ReplicaVerifyResult } from "./backup.ts";
import type { AppConfig, MirrorDbPolicy } from "./config.ts";
import { verifyArchiveRebuild, verifyArchiveRebuildAsync } from "./rebuild.ts";
import type { RebuildVerifyResult } from "./rebuild.ts";
import { ArchiveStorage, utcNowIso } from "./storage.ts";
import type { ExportReminderItem, MaintenanceRunRecord, PlatformHealthItem } from "./storage.ts";
import { parseTimestampMs } from "./time.ts";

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
  integrity: ReturnType<ArchiveStorage["checkIntegrity"]>;
  backup_destinations: string[];
  backup_interval_hours: number;
  verify_interval_days: number;
  backup_encrypt_sensitive: boolean;
  mirror_db_policy: MirrorDbPolicy;
  mirror_prune_orphans: boolean;
  latest_runs: Record<string, MaintenanceRunRecord>;
  recent_runs: MaintenanceRunRecord[];
  media_migration: MediaMigrationReminder;
  collection_health: {
    platforms: PlatformHealthItem[];
    stale_platforms: PlatformHealthItem[];
    export_reminders: ExportReminderItem[];
    overdue_exports: ExportReminderItem[];
  };
  alerts: MaintenanceAlert[];
}

export class MaintenanceScheduler {
  private storage: ArchiveStorage;
  private getConfig: () => AppConfig;
  private configPath: string;
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  constructor(storage: ArchiveStorage, getConfig: () => AppConfig, configPath: string) {
    this.storage = storage;
    this.getConfig = getConfig;
    this.configPath = configPath;
  }

  async runMultiLocationBackup(options?: {
    destinations?: string[];
    encryptSensitive?: boolean;
    passphrase?: string;
  }): Promise<{ ok: boolean; results: DirectoryBackupResult[]; ran_at: string }> {
    const cfg = this.getConfig();
    const dests = (options?.destinations ?? cfg.backup_destinations ?? []).filter(Boolean);
    const ranAt = utcNowIso();

    if (dests.length === 0) {
      return { ok: false, results: [], ran_at: ranAt };
    }

    const encryptSensitive = options?.encryptSensitive ?? cfg.backup_encrypt_sensitive;
    const passphrase = options?.passphrase || process.env.ARCHIVE_BACKUP_PASSPHRASE || "";
    const results: DirectoryBackupResult[] = [];

    for (const dest of dests) {
      const res = await runDirectoryMirrorBackup(this.storage, dest, {
        configPath: this.configPath,
        encryptSensitive: Boolean(encryptSensitive && passphrase),
        passphrase,
        mirrorDbPolicy: cfg.mirror_db_policy || "weekly",
        mirrorPruneOrphans: Boolean(cfg.mirror_prune_orphans),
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

    return { ok: allOk, results, ran_at: ranAt };
  }

  async verifyAllReplicas(
    destinations?: string[]
  ): Promise<{ ok: boolean; results: ReplicaVerifyResult[]; checked_at: string }> {
    const cfg = this.getConfig();
    const dests = (destinations ?? cfg.backup_destinations ?? []).filter(Boolean);
    const checkedAt = utcNowIso();

    if (dests.length === 0) {
      return { ok: true, results: [], checked_at: checkedAt };
    }

    const results: ReplicaVerifyResult[] = [];
    for (const dest of dests) {
      results.push(await verifyBackupReplica(dest));
    }

    const allOk = results.every((r) => r.ok);
    const failed = results.filter((r) => !r.ok);
    this.storage.recordMaintenanceRun({
      task_type: "replica_verify",
      status: allOk ? "ok" : "error",
      summary: allOk
        ? `全部 ${results.length} 個備份副本 SHA-256 校驗通過`
        : `${failed.length}/${results.length} 個副本異常：${failed
            .map((f) => `${f.destination} (${f.error})`)
            .join("; ")}`,
      details: { results },
      ran_at: checkedAt,
    });

    return { ok: allOk, results, checked_at: checkedAt };
  }

  runRebuildVerification(): RebuildVerifyResult {
    return verifyArchiveRebuild(this.storage);
  }

  async runRebuildVerificationAsync(): Promise<RebuildVerifyResult> {
    return verifyArchiveRebuildAsync(this.storage);
  }

  getMaintenanceStatus(nowMs: number = Date.now()): MaintenanceStatus {
    const cfg = this.getConfig();
    const checkedAt = utcNowIso();
    const integrity = this.storage.lastIntegrityCheck;
    const latestRuns = this.storage.getLatestMaintenanceRuns();
    const recentRuns = this.storage.listMaintenanceRuns(20);
    const health = this.storage.getCollectionHealth({
      staleDays: cfg.platform_stale_days || 14,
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

    if ((cfg.backup_destinations || []).length === 0) {
      alerts.push({
        severity: "warning",
        code: "no_backup_destination",
        title: "尚未設定異地備份目標",
        detail: "目前資料只有本機單份，建議在設定中加入外接硬碟或雲端同步資料夾路徑（至少三份、兩種媒體、一份異地）。",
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

    for (const exp of health.overdue_exports) {
      alerts.push({
        severity: "info",
        code: `official_export_due_${exp.platform}`,
        title: `建議重新匯入 ${exp.label} 官方匯出檔`,
        detail: exp.last_official_import_at
          ? `距上次官方匯入（${exp.last_official_import_at}）已過 ${exp.days_since_import} 天（提醒門檻 ${cfg.export_reminder_days || 120} 天）。`
          : `已有 ${exp.label} 資料但尚未匯入過官方完整備份檔，建議定期下載官方匯出並匯入。`,
      });
    }

    return {
      checked_at: checkedAt,
      integrity,
      backup_destinations: cfg.backup_destinations || [],
      backup_interval_hours: cfg.backup_interval_hours || 24,
      verify_interval_days: cfg.verify_interval_days || 90,
      backup_encrypt_sensitive: Boolean(cfg.backup_encrypt_sensitive),
      mirror_db_policy: cfg.mirror_db_policy || "weekly",
      mirror_prune_orphans: Boolean(cfg.mirror_prune_orphans),
      latest_runs: latestRuns,
      recent_runs: recentRuns,
      media_migration: mediaMigration,
      collection_health: health,
      alerts,
    };
  }

  async tickScheduledTasks(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const cfg = this.getConfig();
      const nowMs = Date.now();
      const latest = this.storage.getLatestMaintenanceRuns();

      // 1. Scheduled multi-location backup
      if ((cfg.backup_destinations || []).length > 0) {
        const lastBackupMs = parseTimestampMs(latest.backup?.ran_at);
        const backupIntervalMs = Math.max(1, cfg.backup_interval_hours || 24) * 3600_000;
        if (lastBackupMs === null || nowMs - lastBackupMs >= backupIntervalMs) {
          await this.runMultiLocationBackup();
        }

        // 2. Quarterly replica SHA-256 verification
        const lastVerifyMs = parseTimestampMs(latest.replica_verify?.ran_at);
        const verifyIntervalMs = Math.max(1, cfg.verify_interval_days || 90) * 86400_000;
        if (lastVerifyMs === null || nowMs - lastVerifyMs >= verifyIntervalMs) {
          await this.verifyAllReplicas();
        }
      }

      // 3. Weekly DB rebuild verification into temp SQLite (non-blocking worker)
      const lastRebuildMs = parseTimestampMs(latest.rebuild_verify?.ran_at);
      const rebuildIntervalMs = 7 * 86400_000;
      if (lastRebuildMs === null || nowMs - lastRebuildMs >= rebuildIntervalMs) {
        await this.runRebuildVerificationAsync();
      }
    } catch (err) {
      console.error("[AI Archive] 自動維護排程執行失敗：", err);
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
