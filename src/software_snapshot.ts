import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import AdmZip from "adm-zip";
import { PROJECT_ROOT } from "./config.ts";
import { toTaipeiDate, todayTaipei } from "./time.ts";

export interface SoftwareSnapshotResult {
  zip_path: string;
  rel_path: string;
  version: string;
  commit_or_date: string;
  file_count: number;
  created: boolean;
  pruned_files: string[];
}

const EXCLUDED_DIRS = new Set([
  "node_modules",
  "AI_Archive",
  "logs",
  ".git",
  "dist",
  ".playwright-cli",
  "coverage",
  ".cache",
  "tmp",
]);

const EXCLUDED_FILE_NAMES = new Set([
  "config.json",
  ".env",
  ".env.local",
]);

const SNAPSHOT_NAME_RE = /^ai-archive-suite-(\d+)\.(\d+)\.(\d+)(?:-[a-zA-Z0-9._-]+)?-([a-zA-Z0-9_-]+)\.zip$/;

function readPackageVersion(projectRoot: string): string {
  try {
    const pkgPath = path.join(projectRoot, "package.json");
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    const ver = String(parsed.version || "0.0.0").trim();
    return /^\d+\.\d+\.\d+/.test(ver) ? ver : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function getGitShortCommit(projectRoot: string): string | null {
  try {
    if (!fs.existsSync(path.join(projectRoot, ".git"))) return null;
    const out = execFileSync("git", ["rev-parse", "--short=8", "HEAD"], {
      cwd: projectRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim();
    return /^[a-f0-9]{6,12}$/i.test(out) ? out.toLowerCase() : null;
  } catch {
    return null;
  }
}

function listProjectSourceFiles(projectRoot: string): string[] {
  const resolvedRoot = path.resolve(projectRoot);
  const relSet = new Set<string>();

  // Prefer `git ls-files` when inside a git working tree
  let usedGit = false;
  if (fs.existsSync(path.join(resolvedRoot, ".git"))) {
    try {
      const out = execFileSync("git", ["ls-files", "-z"], {
        cwd: resolvedRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 10000,
      });
      for (const rawRel of out.split("\0")) {
        const rel = rawRel.replace(/\\/g, "/").trim();
        if (!rel) continue;
        const top = rel.split("/")[0];
        if (EXCLUDED_DIRS.has(top)) continue;
        if (EXCLUDED_FILE_NAMES.has(path.basename(rel))) continue;
        const abs = path.join(resolvedRoot, ...rel.split("/"));
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          relSet.add(rel);
        }
      }
      usedGit = relSet.size > 0;
    } catch {
      usedGit = false;
    }
  }

  if (!usedGit) {
    const walk = (dir: string, prefix: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name === "." || entry.name === "..") continue;
        if (!prefix && EXCLUDED_DIRS.has(entry.name)) continue;
        if (entry.isDirectory() && EXCLUDED_DIRS.has(entry.name)) continue;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(abs, rel);
        } else if (entry.isFile()) {
          if (EXCLUDED_FILE_NAMES.has(entry.name)) continue;
          if (entry.name.endsWith(".db") || entry.name.endsWith(".db-wal") || entry.name.endsWith(".db-shm")) {
            continue;
          }
          relSet.add(rel);
        }
      }
    };
    walk(resolvedRoot, "");
  }

  // Always ensure package.json and lockfiles are included if present on disk
  for (const mustHave of ["package.json", "package-lock.json", "bun.lock", "tsconfig.json"]) {
    const abs = path.join(resolvedRoot, mustHave);
    if (fs.existsSync(abs)) {
      try {
        if (fs.statSync(abs).isFile()) relSet.add(mustHave);
      } catch {
        // ignore
      }
    }
  }

  return Array.from(relSet).sort();
}

export interface SnapshotRetentionItem {
  name: string;
  major: number;
  mtimeMs: number;
}

/**
 * Pure retention selector for `_software/` snapshots:
 * Keeps the most recent `recentKeep` (default 3) snapshots PLUS the latest snapshot of each major version.
 */
export function selectSoftwareSnapshotsToKeep(
  items: SnapshotRetentionItem[],
  recentKeep = 3
): Set<string> {
  const sortedDesc = [...items].sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return b.name.localeCompare(a.name);
  });

  const keep = new Set<string>();
  for (const item of sortedDesc.slice(0, Math.max(1, recentKeep))) {
    keep.add(item.name);
  }

  const latestPerMajor = new Map<number, string>();
  for (const item of sortedDesc) {
    if (!latestPerMajor.has(item.major)) {
      latestPerMajor.set(item.major, item.name);
    }
  }
  for (const name of latestPerMajor.values()) {
    keep.add(name);
  }

  return keep;
}

export function pruneSoftwareSnapshots(softwareDir: string, recentKeep = 3): string[] {
  if (!fs.existsSync(softwareDir)) return [];
  const entries = fs.readdirSync(softwareDir, { withFileTypes: true });
  const items: SnapshotRetentionItem[] = [];
  for (const e of entries) {
    if (!e.isFile()) continue;
    const m = SNAPSHOT_NAME_RE.exec(e.name);
    if (!m) continue;
    const major = Number(m[1]);
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(path.join(softwareDir, e.name)).mtimeMs;
    } catch {
      mtimeMs = 0;
    }
    items.push({ name: e.name, major, mtimeMs });
  }

  const keep = selectSoftwareSnapshotsToKeep(items, recentKeep);
  const pruned: string[] = [];
  for (const item of items) {
    if (!keep.has(item.name)) {
      try {
        fs.rmSync(path.join(softwareDir, item.name), { force: true });
        pruned.push(item.name);
      } catch {
        // ignore
      }
    }
  }
  return pruned;
}

/**
 * M5(b): Packages the running Life Archive Suite source code, package.json, lockfile,
 * Node version & build timestamp into `AI_Archive/_software/ai-archive-suite-<ver>-<commitOrDate>.zip`.
 * Retains the most recent 3 snapshots + latest snapshot per major version.
 */
export function ensureSoftwareSnapshot(
  archiveDir: string,
  options?: { projectRoot?: string; nowMs?: number; force?: boolean; recentKeep?: number }
): SoftwareSnapshotResult {
  const projectRoot = path.resolve(options?.projectRoot || PROJECT_ROOT);
  const resolvedArchive = path.resolve(archiveDir);
  const softwareDir = path.join(resolvedArchive, "_software");
  fs.mkdirSync(softwareDir, { recursive: true });

  const version = readPackageVersion(projectRoot);
  const gitCommit = getGitShortCommit(projectRoot);
  const dateStamp =
    typeof options?.nowMs === "number" && Number.isFinite(options.nowMs)
      ? (toTaipeiDate(new Date(options.nowMs).toISOString()) || todayTaipei()).replace(/-/g, "")
      : todayTaipei().replace(/-/g, "");
  const commitOrDate = gitCommit || dateStamp;

  const zipName = `ai-archive-suite-${version}-${commitOrDate}.zip`;
  const zipPath = path.join(softwareDir, zipName);
  const relPath = `_software/${zipName}`;

  let created = false;
  let fileCount = 0;

  if (options?.force || !fs.existsSync(zipPath)) {
    const files = listProjectSourceFiles(projectRoot);
    const zip = new AdmZip();
    for (const rel of files) {
      const abs = path.join(projectRoot, ...rel.split("/"));
      try {
        const buf = fs.readFileSync(abs);
        zip.addFile(rel, buf);
        fileCount += 1;
      } catch {
        // Skip transient unreadable files
      }
    }

    const builtAt = new Date(options?.nowMs ?? Date.now()).toISOString().replace(/\.\d{3}Z$/, "Z");
    const metadata = {
      name: "ai-archive-suite",
      version,
      git_commit: gitCommit || "",
      node_version: process.version,
      platform: process.platform,
      created_at: builtAt,
      files_count: fileCount,
    };
    zip.addFile("SNAPSHOT_METADATA.json", Buffer.from(`${JSON.stringify(metadata, null, 2)}\n`, "utf8"));
    fileCount += 1;

    const tmpPath = `${zipPath}.tmp_${process.pid}_${Date.now()}`;
    try {
      zip.writeZip(tmpPath);
      fs.renameSync(tmpPath, zipPath);
      created = true;
    } catch (err) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }
  } else {
    try {
      const existingZip = new AdmZip(zipPath);
      fileCount = existingZip.getEntries().length;
    } catch {
      fileCount = 0;
    }
  }

  const pruned = pruneSoftwareSnapshots(softwareDir, options?.recentKeep ?? 3);

  return {
    zip_path: zipPath,
    rel_path: relPath,
    version,
    commit_or_date: commitOrDate,
    file_count: fileCount,
    created,
    pruned_files: pruned,
  };
}
