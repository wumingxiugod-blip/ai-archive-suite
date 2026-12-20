import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { rebuildDatabaseFromArchiveDir } from "../src/rebuild.ts";
import { assertSqliteFts5Available } from "../src/runtime_check.ts";

function main(): void {
  assertSqliteFts5Available();
  const args = process.argv.slice(2);
  let archiveDir = "";
  let targetDb = "";

  for (const arg of args) {
    if (arg.startsWith("--archive-dir=")) {
      archiveDir = arg.slice("--archive-dir=".length).trim();
    } else if (arg.startsWith("--db=")) {
      targetDb = arg.slice("--db=".length).trim();
    } else if (!arg.startsWith("--") && !archiveDir) {
      archiveDir = arg.trim();
    }
  }

  const cfg = loadConfig();
  const resolvedArchive = path.resolve(archiveDir || cfg.archive_dir);
  const resolvedDb = path.resolve(targetDb || path.join(resolvedArchive, "archive.db"));

  console.log(`[Life Archive] 開始從封存資料夾重建資料庫...`);
  console.log(`  封存目錄：${resolvedArchive}`);
  console.log(`  目標 DB ：${resolvedDb}`);

  const result = rebuildDatabaseFromArchiveDir(resolvedArchive, {
    targetDbPath: resolvedDb,
    replaceExisting: true,
  });

  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) {
    process.exitCode = 1;
  }
}

main();
