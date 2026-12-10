import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertNoOpenDatabasesUnder, removeTempDir } from "./helpers/test_utils.ts";

test("Windows 檔案鎖守門：未關閉的 SQLite 連線會讓 removeTempDir 失敗，關閉後才能清理", () => {
  assert.ok(
    (globalThis as { __openDatabases?: unknown }).__openDatabases,
    "找不到連線追蹤器，請用 npm test 執行（會自動載入 tests/setup/track_sqlite.cjs）"
  );
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-archive-guard-"));
  const db = new DatabaseSync(path.join(tmp, "x.db"));
  db.exec("CREATE TABLE t (a)");
  assert.throws(() => removeTempDir(tmp), /SQLite 連線未關閉/);
  assert.ok(fs.existsSync(tmp), "守門失敗時不應該先刪資料夾");
  db.close();
  assert.doesNotThrow(() => assertNoOpenDatabasesUnder(tmp));
  removeTempDir(tmp);
  assert.equal(fs.existsSync(tmp), false);
});

test("removeTempDir 能清掉含唯讀檔（0444）的資料夾", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-archive-ro-"));
  const vault = path.join(tmp, "_imports_raw", "chatgpt");
  fs.mkdirSync(vault, { recursive: true });
  const f = path.join(vault, "export.zip");
  fs.writeFileSync(f, "x");
  fs.chmodSync(f, 0o444);
  removeTempDir(tmp);
  assert.equal(fs.existsSync(tmp), false);
});
