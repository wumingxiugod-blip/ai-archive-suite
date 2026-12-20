import { DatabaseSync } from "node:sqlite";

export const MIN_NODE_MAJOR = 22;
export const MIN_NODE_MINOR = 16;
export const MIN_NODE_VERSION = `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0`;

export function checkMinimumNodeVersion(versionStr: string = process.versions.node): {
  ok: boolean;
  current: string;
  required: string;
} {
  const [major, minor] = String(versionStr || "")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => Number(n) || 0);
  const ok = major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR);
  return {
    ok,
    current: versionStr,
    required: MIN_NODE_VERSION,
  };
}

export interface SqliteFts5ProbeResult {
  ok: boolean;
  sqliteVersion: string;
  error?: string;
}

export function probeSqliteFts5Trigram(): SqliteFts5ProbeResult {
  let db: DatabaseSync | null = null;
  let sqliteVersion = "unknown";
  try {
    db = new DatabaseSync(":memory:");
    const row = db.prepare("SELECT sqlite_version() AS v").get() as { v?: string } | undefined;
    if (row?.v) sqliteVersion = String(row.v);
    db.exec("CREATE VIRTUAL TABLE _fts5_probe USING fts5(x, tokenize='trigram');");
    return { ok: true, sqliteVersion };
  } catch (err) {
    return {
      ok: false,
      sqliteVersion,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
}

export interface SqliteFts5CheckResult {
  ok: boolean;
  nodeVersion: string;
  sqliteVersion: string;
  requiredNodeVersion: string;
  message?: string;
}

export function checkSqliteFts5Available(options?: {
  probeFn?: () => SqliteFts5ProbeResult;
  nodeVersion?: string;
}): SqliteFts5CheckResult {
  const nodeVersion = options?.nodeVersion || process.versions.node;
  const probe = (options?.probeFn || probeSqliteFts5Trigram)();
  if (probe.ok) {
    return {
      ok: true,
      nodeVersion,
      sqliteVersion: probe.sqliteVersion,
      requiredNodeVersion: MIN_NODE_VERSION,
    };
  }
  const detail = probe.error ? `（原始錯誤：${probe.error}）` : "";
  const message =
    `[Life Archive] 錯誤：目前的 Node.js 內建 SQLite 不支援 FTS5（trigram 全文檢索）模組${detail}。\n` +
    `  目前 Node.js 版本：v${nodeVersion.replace(/^v/i, "")}\n` +
    `  內建 SQLite 版本：${probe.sqliteVersion}\n` +
    `  需求版本：Node.js ${MIN_NODE_VERSION} 以上（22.13–22.15 內建 SQLite 未啟用 FTS5，請升級至 Node.js ${MIN_NODE_VERSION}+ 或 Node 24 LTS）。`;
  return {
    ok: false,
    nodeVersion,
    sqliteVersion: probe.sqliteVersion,
    requiredNodeVersion: MIN_NODE_VERSION,
    message,
  };
}

/**
 * R3: Guards server & CLI startup against Node 22.13–22.15 runtimes whose built-in
 * node:sqlite lacks the FTS5 trigram module. Prints a clear zh-TW error and exits non-zero.
 */
export function assertSqliteFts5Available(options?: {
  probeFn?: () => SqliteFts5ProbeResult;
  nodeVersion?: string;
  exit?: (code: number) => never;
  logger?: (msg: string) => void;
}): SqliteFts5CheckResult {
  const res = checkSqliteFts5Available({
    probeFn: options?.probeFn,
    nodeVersion: options?.nodeVersion,
  });
  if (!res.ok) {
    (options?.logger || console.error)(res.message || "SQLite FTS5 unavailable");
    if (options?.exit) {
      options.exit(1);
    }
    process.exit(1);
  }
  return res;
}
