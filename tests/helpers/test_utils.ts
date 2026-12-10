import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";

/**
 * Creates a per-test-file temp directory factory that automatically removes
 * every created temp root in an `after()` hook.
 */
export function useTempDirHelper(): { makeTempDir: (prefix: string) => string } {
  const tmpRoots: string[] = [];

  after(() => {
    for (const dir of tmpRoots) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  });

  return {
    makeTempDir(prefix: string): string {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      tmpRoots.push(dir);
      return dir;
    },
  };
}

type TrackedDb = { __trackedPath: string; __trackedStack: string };

/** 若還有開啟中的 SQLite 連線位於 dir 之下就丟出錯誤（需由 tests/setup/track_sqlite.cjs 前置載入才會生效）。 */
export function assertNoOpenDatabasesUnder(dir: string): void {
  const live = (globalThis as { __openDatabases?: Set<TrackedDb> }).__openDatabases;
  if (!live) return;
  const root = path.resolve(dir);
  const leaked = [...live].filter((d) => {
    const p = path.resolve(d.__trackedPath);
    return p === root || p.startsWith(root + path.sep);
  });
  if (leaked.length === 0) return;
  throw new Error(
    `測試清理時仍有 ${leaked.length} 個 SQLite 連線未關閉（在 Windows 上刪除會失敗：EBUSY/EPERM）：\n` +
      leaked
        .map((d) => `  ${d.__trackedPath}\n    建立於：${d.__trackedStack.split("\n").slice(2, 6).map((s) => s.trim()).join("\n            ")}`)
        .join("\n")
  );
}

function makeWritable(target: string): void {
  try {
    const st = fs.lstatSync(target);
    if (st.isDirectory()) {
      fs.chmodSync(target, 0o777);
      for (const name of fs.readdirSync(target)) makeWritable(path.join(target, name));
    } else {
      fs.chmodSync(target, 0o666);
    }
  } catch {
    // ignore
  }
}

/** 測試清理暫存資料夾：先檢查有沒有沒關的資料庫；遇到唯讀檔（例如 _imports_raw/ 的 0444）時先解除唯讀再刪。 */
export function removeTempDir(dir: string): void {
  assertNoOpenDatabasesUnder(dir);
  const opts = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const;
  try {
    fs.rmSync(dir, opts);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES") throw err;
    makeWritable(dir);
    fs.rmSync(dir, opts);
  }
}
