import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { importArchiveFile } from "../src/importers.ts";
import { assertSqliteFts5Available } from "../src/runtime_check.ts";
import { ArchiveStorage } from "../src/storage.ts";
import { createPreChangeSnapshot } from "../src/versioning.ts";

function parseArgs(argv: string[]) {
  let id: number | null = null;
  let platform = "";
  let all = false;
  let archiveDir = "";
  let selfNames = "";
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--all") {
      all = true;
    } else if (a === "--id" && argv[i + 1]) {
      id = Number(argv[++i]);
    } else if (a.startsWith("--id=")) {
      id = Number(a.slice("--id=".length));
    } else if (a === "--platform" && argv[i + 1]) {
      platform = String(argv[++i]).trim().toLowerCase();
    } else if (a.startsWith("--platform=")) {
      platform = a.slice("--platform=".length).trim().toLowerCase();
    } else if (a === "--archive-dir" && argv[i + 1]) {
      archiveDir = path.resolve(argv[++i]);
    } else if (a.startsWith("--archive-dir=")) {
      archiveDir = path.resolve(a.slice("--archive-dir=".length));
    } else if ((a === "--self-names" || a === "--self") && argv[i + 1]) {
      selfNames = String(argv[++i]);
    } else if (a.startsWith("--self-names=")) {
      selfNames = a.slice("--self-names=".length);
    } else if (a.startsWith("--self=")) {
      selfNames = a.slice("--self=".length);
    }
  }
  return { id, platform, all, archiveDir, selfNames };
}

async function main() {
  assertSqliteFts5Available();
  const args = parseArgs(process.argv.slice(2));
  if (!args.all && (args.id === null || !Number.isFinite(args.id)) && !args.platform) {
    console.log(
      "Usage: npm run reparse-vault -- [--id <n> | --platform <name> | --all] [--archive-dir <dir>] [--self-names \"Name1,Name2\"]"
    );
    process.exit(1);
  }

  const cfg = loadConfig();
  const archiveDir = args.archiveDir || path.resolve(cfg.archive_dir);
  const storage = new ArchiveStorage({
    archive_dir: archiveDir,
    convert_images_to_webp: cfg.convert_images_to_webp,
    keep_original_images: cfg.keep_original_images,
    webp_quality: cfg.webp_quality,
    save_raw_json: cfg.save_raw_json,
    skip_readme_write: true,
    skip_startup_integrity_check: true,
  });

  try {
    const records =
      args.id !== null
        ? [storage.getRawImport(args.id)].filter((r): r is NonNullable<typeof r> => Boolean(r))
        : storage.listRawImports(200).filter((r) => {
            if (args.all) return true;
            return r.platform.toLowerCase().includes(args.platform);
          });

    if (records.length === 0) {
      console.log("找不到符合條件的原始匯入紀錄。");
      return;
    }

    const vaultRoot = path.resolve(storage.imports_raw_dir);
    for (const rec of records) {
      const absPath = path.resolve(storage.archive_dir, rec.vault_relpath);
      if (!absPath.startsWith(vaultRoot + path.sep) || !fs.existsSync(absPath)) {
        console.warn(`[SKIP] #${rec.id} 檔案不存在或路徑無效：${rec.vault_relpath}`);
        continue;
      }
      // M2: Snapshot existing text files before reparsing
      const affectedFolders = storage.getConversationFolderRelpaths({
        platform: rec.platform,
        account_id: rec.account_id,
      });
      if (affectedFolders.length > 0) {
        const snap = createPreChangeSnapshot(storage.archive_dir, "reparse_vault", affectedFolders);
        if (snap.snapshot_dir) {
          console.log(`[SNAPSHOT] 已建立變更前本機快照：${snap.snapshot_dir}（${snap.copied_files} 檔）`);
        }
      }
      console.log(`[REPARSE] #${rec.id} ${rec.original_filename} (${rec.platform}, account=${rec.account_id})...`);
      const summary = await importArchiveFile(
        storage,
        absPath,
        rec.original_filename,
        "auto",
        rec.account_id,
        args.selfNames,
        { vaultRaw: false }
      );
      storage.updateRawImportReparsed(rec.id, {
        platform: summary.platform,
        created_count: summary.created,
        updated_count: summary.updated,
        unchanged_count: summary.unchanged,
        skipped_count: summary.skipped,
      });
      console.log(
        `  -> 完成：新增 ${summary.created}、更新 ${summary.updated}、未變動 ${summary.unchanged}、略過 ${summary.skipped}（偵測平台：${summary.platform}）`
      );
    }
  } finally {
    storage.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
