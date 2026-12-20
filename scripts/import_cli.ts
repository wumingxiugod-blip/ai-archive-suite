import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { importArchiveFile } from "../src/importers.ts";
import { assertSqliteFts5Available } from "../src/runtime_check.ts";
import { ArchiveStorage } from "../src/storage.ts";

async function main(): Promise<void> {
  assertSqliteFts5Available();
  const args = process.argv.slice(2);
  let filePath = "";
  let platform = "auto";
  let accountId = "default";
  let selfNames = "";
  let archiveDir = "";

  for (const arg of args) {
    if (arg.startsWith("--platform=")) {
      platform = arg.slice("--platform=".length).trim() || "auto";
    } else if (arg.startsWith("--account=")) {
      accountId = arg.slice("--account=".length).trim() || "default";
    } else if (arg.startsWith("--self=")) {
      selfNames = arg.slice("--self=".length).trim();
    } else if (arg.startsWith("--archive-dir=")) {
      archiveDir = arg.slice("--archive-dir=".length).trim();
    } else if (!arg.startsWith("--") && !filePath) {
      filePath = arg.trim();
    }
  }

  if (!filePath) {
    console.error(
      "用法：npm run import -- <檔案路徑> [--platform=auto] [--account=default] [--self=你的名稱] [--archive-dir=...]"
    );
    process.exit(1);
  }

  const resolvedFile = path.resolve(filePath);
  if (!fs.existsSync(resolvedFile)) {
    console.error(`找不到檔案：${resolvedFile}`);
    process.exit(1);
  }

  const cfg = loadConfig();
  const storage = new ArchiveStorage({
    archive_dir: archiveDir || cfg.archive_dir,
    convert_images_to_webp: cfg.convert_images_to_webp,
    keep_original_images: cfg.keep_original_images,
    webp_quality: cfg.webp_quality,
    save_raw_json: cfg.save_raw_json,
  });

  try {
    console.log(`[Life Archive] 正在匯入大檔：${resolvedFile}`);
    const summary = await importArchiveFile(
      storage,
      resolvedFile,
      path.basename(resolvedFile),
      platform,
      accountId,
      selfNames
    );
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    storage.close();
  }
}

main().catch((err) => {
  console.error("[Life Archive] CLI 匯入失敗：", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
