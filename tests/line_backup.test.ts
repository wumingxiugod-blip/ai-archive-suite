import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runLineBackup, sniffMedia } from "../src/line_backup.ts";
import { loadConfig, saveConfig, createDefaultConfig } from "../src/config.ts";

function makeFakeLineDir(root: string): string {
  const lineDir = path.join(root, "LINE");
  const write = (rel: string, data: Buffer) => {
    const full = path.join(lineDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
  };
  // 程式本體（應略過）
  write("bin/current/LINE.msix", Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(50_000, 0x4d)]));
  write("bin/update_log.txt", Buffer.alloc(20_000, 0x6c));
  // Data：貼圖 png + 加密資料庫
  write("Data/Sticker/11537/a.png", Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20_000, 0x50)]));
  write("Data/db/qw123.edb", Buffer.alloc(30_000, 0x45));
  // Cache：明文圖/影片（無副檔名）+ .eimg 加密縮圖 + 小檔
  write("Cache/acct/chat1/c/photo", Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20_000, 0x41)]));
  write("Cache/acct/chat1/c/video", Buffer.concat([
    Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(30_000, 0x42),
  ]));
  write("Cache/acct/chat1/enc/x.eimg", Buffer.concat([Buffer.from("ENC"), Buffer.alloc(30_000, 0x45)]));
  write("Cache/acct/chat1/t/tiny", Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(100, 0x54)]));
  write("Cache/qmlcache/y.png", Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20_000, 0x51)]));
  return lineDir;
}

describe("LINE 本機媒體備份", () => {
  it("sniffMedia 辨識無副檔名媒體檔頭", () => {
    assert.equal(sniffMedia(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))?.ext, ".jpg");
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42")]);
    assert.equal(sniffMedia(mp4)?.category, "videos");
    assert.equal(sniffMedia(Buffer.from("ENCxxxx")), null);
  });

  it("掃 Data+Cache、略過 bin、冷備份 eimg、增量第二跑 0", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "line-backup-test-"));
    try {
      const lineDir = makeFakeLineDir(root);
      const dest = path.join(root, "dest");
      const first = await runLineBackup({ destDir: dest, lineDir });
      assert.equal(first.ok, true);
      assert.equal(first.stats.by_category.images, 2); // 貼圖 png + Cache 明文圖
      assert.equal(first.stats.by_category.videos, 1);
      assert.equal(first.stats.by_category.encrypted_cache, 1);
      assert.equal(first.stats.errors, 0);
      assert.ok(fs.existsSync(path.join(dest, "manifest.jsonl")));
      assert.ok(fs.existsSync(path.join(dest, "encrypted_cache")));
      const snapRoot = path.join(dest, "db_snapshots");
      assert.ok(fs.existsSync(snapRoot), "edb 快照應存在");

      const second = await runLineBackup({ destDir: dest, lineDir });
      assert.equal(second.stats.copied, 0, "增量第二跑不應複製新檔");
      assert.ok(second.stats.duplicates >= 4);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("dryRun 不複製、不寫狀態", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "line-backup-dry-"));
    try {
      const lineDir = makeFakeLineDir(root);
      const dest = path.join(root, "dest");
      const res = await runLineBackup({ destDir: dest, lineDir, dryRun: true });
      assert.ok(res.stats.copied > 0);
      assert.equal(fs.existsSync(path.join(dest, ".line_backup_state.json")), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("LINE 對話 txt 同步到 _inbox 且只同步變更", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "line-txt-sync-"));
    try {
      const lineDir = makeFakeLineDir(root);
      const txtDir = path.join(root, "line_txt");
      fs.mkdirSync(txtDir, { recursive: true });
      fs.writeFileSync(path.join(txtDir, "[LINE]某人.txt"), "2026/01/01（四）\n10:00\t某人\t你好\n");
      const inbox = path.join(root, "_inbox");
      const dest = path.join(root, "dest");
      const first = await runLineBackup({ destDir: dest, lineDir, txtDir, inboxDir: inbox });
      assert.ok(first.notes.some((n) => n.includes("txt 同步 1 檔")));
      assert.ok(fs.existsSync(path.join(inbox, "[LINE]某人.txt")));
      const second = await runLineBackup({ destDir: dest, lineDir, txtDir, inboxDir: inbox });
      assert.ok(!second.notes.some((n) => n.includes("txt 同步")), "未變更不應重複同步");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("設定頁有 LINE 開關、路徑欄位與立即備份按鈕，且會存進 settings payload", () => {
    const html = fs.readFileSync(path.resolve(process.cwd(), "public/index.html"), "utf8");
    for (const id of [
      "setLineBackupEnabled",
      "setLineBackupDest",
      "setLineBackupTxtDir",
      "setLineBackupIntervalHours",
      "setLineBackupMinKb",
      "setLineBackupIncludeEncrypted",
      "setLineBackupDbSnapshot",
      "btnLineBackupNow",
      "btnLineBackupAdb",
      "btnLineBackupDryRun",
      "lineBackupStatus",
    ]) {
      assert.match(html, new RegExp(`id="${id}"`), `缺少 #${id}`);
    }
    // 載入設定時回填、儲存時送出、立即備份先存設定再觸發 scan
    assert.match(html, /setLineBackupEnabled"\)\.checked = !!data\.settings\.line_backup_enabled/);
    assert.match(html, /line_backup_enabled: document\.getElementById\("setLineBackupEnabled"\)\.checked/);
    assert.match(html, /line_backup_txt_dir: document\.getElementById\("setLineBackupTxtDir"\)\.value\.trim\(\)/);
    assert.match(html, /await saveSettingsPayload\(\);\s+const res = await fetch\("\/api\/line-backup\/scan"/);
    assert.match(html, /runLineBackupFromSettings\(e\.currentTarget, \{ adb: true \}\)/);
    assert.match(html, /runLineBackupFromSettings\(e\.currentTarget, \{ dry_run: true \}\)/);
  });

  it("config line_backup_* 欄位可存讀且有預設值", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "line-backup-cfg-"));
    try {
      const cfgPath = path.join(root, "config.json");
      const cfg = createDefaultConfig();
      assert.equal(cfg.line_backup_enabled, false);
      assert.equal(cfg.line_backup_include_encrypted, true);
      cfg.line_backup_enabled = true;
      cfg.line_backup_dest = "D:\\LINE_Backup";
      cfg.line_backup_interval_hours = 12;
      saveConfig(cfg, cfgPath);
      const loaded = loadConfig(cfgPath, { projectRoot: root });
      assert.equal(loaded.line_backup_enabled, true);
      assert.equal(loaded.line_backup_dest, "D:\\LINE_Backup");
      assert.equal(loaded.line_backup_interval_hours, 12);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
