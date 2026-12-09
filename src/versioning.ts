import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { toTaipeiDate, toTaipeiIso, todayTaipei } from "./time.ts";

export interface VersionRetentionOptions {
  nowMs?: number;
  dailyDays?: number;
  quarterlyKeep?: boolean;
  dbMaxKeep?: number;
}

export interface PruneVersionsResult {
  pruned_files: number;
  pruned_dirs: number;
  kept_dates: string[];
  kept_db_dates: string[];
}

export interface PreChangeSnapshotResult {
  snapshot_dir: string | null;
  copied_files: number;
  copied_folders: number;
  pruned_snapshots: number;
}

const DATE_DIR_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseYmdToUtcDayNumber(ymd: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const utc = Date.UTC(y, mo - 1, d);
  if (!Number.isFinite(utc)) return null;
  return Math.floor(utc / 86400_000);
}

function getQuarterKey(ymd: string): string {
  const year = ymd.slice(0, 4);
  const month = Number(ymd.slice(5, 7));
  const q = Math.floor((month - 1) / 3) + 1;
  return `${year}-Q${q}`;
}

/**
 * Pure retention selector for replica `_versions/<YYYY-MM-DD>/` directories:
 * - Keeps 1 snapshot per day for the most recent `dailyDays` days (inclusive of today; default 30).
 * - For older dates (> dailyDays old): if `quarterlyKeep` is true, keeps 1 snapshot per calendar
 *   quarter (choosing the latest available date within each quarter, excluding quarters already
 *   represented only if strictly older than the daily window).
 */
export function selectVersionDatesToKeep(
  dates: string[],
  referenceTaipeiDate: string,
  opts?: { dailyDays?: number; quarterlyKeep?: boolean }
): Set<string> {
  const dailyDays = Math.max(1, Math.floor(opts?.dailyDays ?? 30));
  const quarterlyKeep = opts?.quarterlyKeep !== false;
  const refDay = parseYmdToUtcDayNumber(referenceTaipeiDate);

  const validDates = Array.from(new Set(dates.filter((d) => DATE_DIR_RE.test(d)))).sort();
  if (refDay === null) {
    return new Set(validDates);
  }

  const keep = new Set<string>();
  const olderByQuarter = new Map<string, string>();

  for (const d of validDates) {
    const dayNum = parseYmdToUtcDayNumber(d);
    if (dayNum === null) continue;
    const ageDays = refDay - dayNum;
    // Future-dated (clock skew) or within recent daily window [0, dailyDays - 1]
    if (ageDays < dailyDays) {
      keep.add(d);
    } else if (quarterlyKeep) {
      const qKey = getQuarterKey(d);
      const existing = olderByQuarter.get(qKey);
      // Keep the latest snapshot in each older quarter
      if (!existing || d > existing) {
        olderByQuarter.set(qKey, d);
      }
    }
  }

  for (const qDate of olderByQuarter.values()) {
    keep.add(qDate);
  }

  return keep;
}

/**
 * Preserves an existing file at `destPath` inside `<destDir>/_versions/<taipeiDate>/<relPath>`
 * BEFORE it is overwritten by a newer backup.
 * Same-day rule: if `<destDir>/_versions/<taipeiDate>/<relPath>` already exists, keeps the first
 * version saved on that Taipei day and does NOT overwrite it.
 */
export async function preserveExistingReplicaFile(
  destDir: string,
  relPath: string,
  destPath: string,
  taipeiDate: string
): Promise<boolean> {
  if (!relPath || relPath.startsWith("_versions/") || relPath.startsWith("_archived_removed/")) {
    return false;
  }
  const versionTarget = path.join(destDir, "_versions", taipeiDate, ...relPath.split("/"));
  try {
    const existing = await fsp.stat(versionTarget);
    if (existing.isFile()) {
      // Same-day rule: keep the first snapshot of the day
      return false;
    }
  } catch {
    // Not yet saved today — proceed to preserve
  }

  await fsp.mkdir(path.dirname(versionTarget), { recursive: true });
  const tmpTarget = `${versionTarget}.tmp_${process.pid}_${Date.now()}`;
  try {
    await fsp.copyFile(destPath, tmpTarget);
    await fsp.rename(tmpTarget, versionTarget);
    return true;
  } catch (err) {
    try {
      await fsp.rm(tmpTarget, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

async function removeEmptyDirsRecursive(dirPath: string, stopAt: string): Promise<number> {
  let removed = 0;
  let cur = path.resolve(dirPath);
  const root = path.resolve(stopAt);
  while (cur !== root && cur.startsWith(root + path.sep)) {
    try {
      const entries = await fsp.readdir(cur);
      if (entries.length === 0) {
        await fsp.rmdir(cur);
        removed += 1;
        cur = path.dirname(cur);
      } else {
        break;
      }
    } catch {
      break;
    }
  }
  return removed;
}

async function walkVersionFiles(
  rootDir: string,
  relPrefix = ""
): Promise<string[]> {
  const out: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const abs = path.join(rootDir, e.name);
    const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
    if (e.isDirectory()) {
      const sub = await walkVersionFiles(abs, rel);
      out.push(...sub);
    } else if (e.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

async function pruneEmptyTree(dirPath: string): Promise<{ empty: boolean; removedDirs: number }> {
  let removedDirs = 0;
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dirPath, { withFileTypes: true });
  } catch {
    return { empty: false, removedDirs: 0 };
  }
  let remaining = 0;
  for (const e of entries) {
    const full = path.join(dirPath, e.name);
    if (e.isDirectory()) {
      const sub = await pruneEmptyTree(full);
      removedDirs += sub.removedDirs;
      if (sub.empty) {
        try {
          await fsp.rmdir(full);
          removedDirs += 1;
        } catch {
          remaining += 1;
        }
      } else {
        remaining += 1;
      }
    } else {
      remaining += 1;
    }
  }
  return { empty: remaining === 0, removedDirs };
}

/**
 * Applies M2 + R5 per-file retention policy to `<destDir>/_versions/`:
 * - For each relative file path independently:
 *   - Keeps ALL versions within the most recent `dailyDays` days (default 30)
 *   - For older versions (> dailyDays old): if `quarterlyKeep` is true, keeps the latest
 *     version of THAT file in each calendar quarter (YYYY-Q1..Q4)
 * - `archive.db` keeps only the latest `dbMaxKeep` (default 3) dated snapshots
 * - Cleans up empty subdirectories and empty date folders after pruning (idempotent)
 */
export async function pruneBackupVersions(
  destDir: string,
  opts?: VersionRetentionOptions
): Promise<PruneVersionsResult> {
  const versionsRoot = path.join(path.resolve(destDir), "_versions");
  if (!fs.existsSync(versionsRoot)) {
    return { pruned_files: 0, pruned_dirs: 0, kept_dates: [], kept_db_dates: [] };
  }

  const refTaipeiDate =
    typeof opts?.nowMs === "number" && Number.isFinite(opts.nowMs)
      ? toTaipeiDate(new Date(opts.nowMs).toISOString()) || todayTaipei()
      : todayTaipei();
  const dailyDays = Math.max(1, Math.floor(opts?.dailyDays ?? 30));
  const quarterlyKeep = opts?.quarterlyKeep !== false;
  const dbMaxKeep = Math.max(1, Math.floor(opts?.dbMaxKeep ?? 3));

  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(versionsRoot, { withFileTypes: true });
  } catch {
    return { pruned_files: 0, pruned_dirs: 0, kept_dates: [], kept_db_dates: [] };
  }

  const dateDirs = entries
    .filter((e) => e.isDirectory() && DATE_DIR_RE.test(e.name))
    .map((e) => e.name)
    .sort();

  // Group all version dates per relative file path
  const datesByFile = new Map<string, string[]>();
  for (const d of dateDirs) {
    const dayRoot = path.join(versionsRoot, d);
    const relFiles = await walkVersionFiles(dayRoot);
    for (const rel of relFiles) {
      let arr = datesByFile.get(rel);
      if (!arr) {
        arr = [];
        datesByFile.set(rel, arr);
      }
      arr.push(d);
    }
  }

  let prunedFiles = 0;
  let prunedDirs = 0;
  let keptDbDates: string[] = [];

  for (const [relPath, fileDates] of datesByFile.entries()) {
    const sortedAsc = Array.from(new Set(fileDates)).sort();
    let keepSet: Set<string>;
    if (relPath === "archive.db") {
      const sortedDesc = sortedAsc.slice().reverse();
      keptDbDates = sortedDesc.slice(0, dbMaxKeep);
      keepSet = new Set(keptDbDates);
    } else {
      keepSet = selectVersionDatesToKeep(sortedAsc, refTaipeiDate, {
        dailyDays,
        quarterlyKeep,
      });
    }

    for (const d of sortedAsc) {
      if (keepSet.has(d)) continue;
      const targetFile = path.join(versionsRoot, d, ...relPath.split("/"));
      try {
        await fsp.chmod(targetFile, 0o644);
      } catch {
        // ignore chmod error
      }
      try {
        await fsp.rm(targetFile, { force: true });
        prunedFiles += 1;
      } catch {
        // ignore unlink error
      }
    }
  }

  // Remove empty subdirectories and empty date folders cleanly
  for (const d of dateDirs) {
    const dayRoot = path.join(versionsRoot, d);
    if (!fs.existsSync(dayRoot)) continue;
    const treeRes = await pruneEmptyTree(dayRoot);
    prunedDirs += treeRes.removedDirs;
    if (treeRes.empty) {
      try {
        await fsp.rmdir(dayRoot);
        prunedDirs += 1;
      } catch {
        // ignore
      }
    }
  }

  const finalDates: string[] = [];
  for (const d of dateDirs) {
    if (fs.existsSync(path.join(versionsRoot, d))) {
      finalDates.push(d);
    }
  }

  return {
    pruned_files: prunedFiles,
    pruned_dirs: prunedDirs,
    kept_dates: finalDates,
    kept_db_dates: keptDbDates,
  };
}

function formatTaipeiSnapshotStamp(nowMs: number = Date.now()): string {
  const iso = new Date(nowMs).toISOString();
  const dt = toTaipeiIso(iso); // YYYY-MM-DDTHH:MM:SS+08:00
  const ms = String(new Date(nowMs).getMilliseconds()).padStart(3, "0");
  if (dt) {
    return `${dt.slice(0, 19).replace(/[-:]/g, "").replace("T", "_")}_${ms}`;
  }
  return iso.replace(/[-:T.Z]/g, "").slice(0, 17);
}

function sanitizeOpName(op: string): string {
  const cleaned = String(op || "change")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return cleaned || "change";
}

/**
 * M2: Creates a local-only pre-change snapshot under `AI_Archive/_pre_change_snapshots/<ts>_<op>/`
 * copying ONLY text files (`conversation.md`, `raw.json`) from affected conversation folders
 * (never `_assets/`). Automatically retains only the most recent `maxKeep` (default 5) snapshots.
 */
export function createPreChangeSnapshot(
  archiveDir: string,
  opName: string,
  folderRelpaths: string[],
  opts?: { nowMs?: number; maxKeep?: number }
): PreChangeSnapshotResult {
  const uniqueFolders = Array.from(
    new Set(
      (folderRelpaths || [])
        .map((p) => String(p || "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
        .filter((p) => p && !p.includes("..") && !p.startsWith("_"))
    )
  );
  if (uniqueFolders.length === 0) {
    return { snapshot_dir: null, copied_files: 0, copied_folders: 0, pruned_snapshots: 0 };
  }

  const resolvedArchive = path.resolve(archiveDir);
  const snapshotsRoot = path.join(resolvedArchive, "_pre_change_snapshots");
  const stamp = formatTaipeiSnapshotStamp(opts?.nowMs ?? Date.now());
  const safeOp = sanitizeOpName(opName);
  let snapshotDir = path.join(snapshotsRoot, `${stamp}_${safeOp}`);
  let suffix = 1;
  while (fs.existsSync(snapshotDir)) {
    snapshotDir = path.join(snapshotsRoot, `${stamp}_${safeOp}_${suffix}`);
    suffix += 1;
  }

  const TEXT_FILES = ["conversation.md", "raw.json"];
  let copiedFiles = 0;
  let copiedFolders = 0;

  for (const relFolder of uniqueFolders) {
    const srcDir = path.resolve(resolvedArchive, ...relFolder.split("/"));
    if (!srcDir.startsWith(resolvedArchive + path.sep)) continue;
    if (!fs.existsSync(srcDir)) continue;

    let folderCopied = false;
    for (const fname of TEXT_FILES) {
      const srcFile = path.join(srcDir, fname);
      if (!fs.existsSync(srcFile)) continue;
      try {
        if (!fs.statSync(srcFile).isFile()) continue;
      } catch {
        continue;
      }
      const dstFile = path.join(snapshotDir, ...relFolder.split("/"), fname);
      fs.mkdirSync(path.dirname(dstFile), { recursive: true });
      fs.copyFileSync(srcFile, dstFile);
      copiedFiles += 1;
      folderCopied = true;
    }
    if (folderCopied) {
      copiedFolders += 1;
    }
  }

  if (copiedFiles === 0) {
    return { snapshot_dir: null, copied_files: 0, copied_folders: 0, pruned_snapshots: 0 };
  }

  // Enforce retention: keep only the most recent `maxKeep` (default 5) snapshots
  const maxKeep = Math.max(1, Math.floor(opts?.maxKeep ?? 5));
  let prunedSnapshots = 0;
  try {
    const existingDirs = fs
      .readdirSync(snapshotsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    if (existingDirs.length > maxKeep) {
      const toRemove = existingDirs.slice(0, existingDirs.length - maxKeep);
      for (const name of toRemove) {
        fs.rmSync(path.join(snapshotsRoot, name), { recursive: true, force: true });
        prunedSnapshots += 1;
      }
    }
  } catch {
    // ignore retention error
  }

  return {
    snapshot_dir: snapshotDir,
    copied_files: copiedFiles,
    copied_folders: copiedFolders,
    pruned_snapshots: prunedSnapshots,
  };
}
