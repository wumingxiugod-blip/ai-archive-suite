import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { rebuildDatabaseFromArchiveDir } from "../rebuild.ts";
import type { RebuildProgress, RebuildProgressCallback, RebuildResult } from "../rebuild.ts";
import { ArchiveStorage, utcNowIso } from "../storage.ts";
import type { IntegrityCheckResult } from "../storage.ts";

export type WorkerTaskPayload =
  | {
      task: "rebuild_to_temp";
      archiveDir: string;
      targetDbPath: string;
    }
  | {
      task: "integrity_check";
      dbPath: string;
    };

export interface RebuildWorkerResult {
  rebuildSummary: RebuildResult;
  rebuiltSnap: ReturnType<ArchiveStorage["getRebuildComparisonSnapshot"]>;
}

function runIntegrityCheckReadOnly(dbPath: string): IntegrityCheckResult {
  const checkedAt = utcNowIso();
  if (!dbPath || !fs.existsSync(dbPath)) {
    return {
      ok: false,
      messages: ["資料庫檔案不存在"],
      checked_at: checkedAt,
      db_size_bytes: 0,
    };
  }
  const dbSizeBytes = (() => {
    try {
      return fs.statSync(dbPath).size;
    } catch {
      return 0;
    }
  })();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare("PRAGMA integrity_check").all() as Array<Record<string, unknown>>;
    const messages = rows.map((r) => String(Object.values(r)[0] ?? "")).filter(Boolean);
    const ok = messages.length === 1 && messages[0].toLowerCase() === "ok";
    return { ok, messages, checked_at: checkedAt, db_size_bytes: dbSizeBytes };
  } catch (err) {
    return {
      ok: false,
      messages: [err instanceof Error ? err.message : String(err)],
      checked_at: checkedAt,
      db_size_bytes: dbSizeBytes,
    };
  } finally {
    db.close();
  }
}

function executeTaskLocally(
  payload: WorkerTaskPayload,
  onProgress?: RebuildProgressCallback
): RebuildWorkerResult | IntegrityCheckResult {
  if (payload.task === "integrity_check") {
    return runIntegrityCheckReadOnly(payload.dbPath);
  }
  const rebuildSummary = rebuildDatabaseFromArchiveDir(payload.archiveDir, {
    targetDbPath: payload.targetDbPath,
    replaceExisting: true,
    onProgress,
  });
  const rebuiltStorage = new ArchiveStorage({
    archive_dir: payload.archiveDir,
    db_path: payload.targetDbPath,
    skip_readme_write: true,
    skip_audit_log_write: true,
    skip_user_metadata_sync: true,
  });
  try {
    const rebuiltSnap = rebuiltStorage.getRebuildComparisonSnapshot();
    return { rebuildSummary, rebuiltSnap };
  } finally {
    rebuiltStorage.close();
  }
}

if (!isMainThread && parentPort && workerData) {
  try {
    const result = executeTaskLocally(workerData as WorkerTaskPayload, (progress) => {
      parentPort?.postMessage({ type: "progress", progress });
    });
    parentPort.postMessage({ ok: true, result });
  } catch (err) {
    parentPort.postMessage({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Runs a heavy synchronous archive task inside a Node.js worker_thread so the main Express event loop
 * remains responsive. Automatically falls back to a deferred local run if worker_threads cannot load
 * TypeScript in the current runtime environment.
 */
export function runWorkerTask<T>(
  payload: WorkerTaskPayload,
  onProgress?: RebuildProgressCallback
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let worker: Worker;
    try {
      worker = new Worker(new URL("./task_worker.ts", import.meta.url), {
        workerData: payload,
        execArgv: process.execArgv,
      });
    } catch {
      setImmediate(() => {
        try {
          resolve(executeTaskLocally(payload, onProgress) as T);
        } catch (err) {
          reject(err);
        }
      });
      return;
    }

    worker.on(
      "message",
      (msg: {
        type?: string;
        progress?: RebuildProgress;
        ok?: boolean;
        result?: T;
        error?: string;
      }) => {
        if (settled) return;
        if (msg && msg.type === "progress" && msg.progress) {
          try {
            onProgress?.(msg.progress);
          } catch {
            // Progress reporting must never break the task itself.
          }
          return;
        }
        settled = true;
        if (msg && msg.ok) {
          resolve(msg.result as T);
        } else {
          reject(new Error(msg?.error || "Worker task failed"));
        }
      }
    );

    worker.once("error", () => {
      if (settled) return;
      settled = true;
      // Fallback safely if the runtime loader inside worker_threads cannot execute .ts directly
      setImmediate(() => {
        try {
          resolve(executeTaskLocally(payload, onProgress) as T);
        } catch (err) {
          reject(err);
        }
      });
    });

    worker.once("exit", (code) => {
      if (settled) return;
      settled = true;
      if (code !== 0) {
        setImmediate(() => {
          try {
            resolve(executeTaskLocally(payload, onProgress) as T);
          } catch (err) {
            reject(err);
          }
        });
      }
    });
  });
}

/**
 * P1-2: Runs PRAGMA integrity_check in a worker thread without blocking the main event loop.
 */
export async function checkIntegrityAsync(storage: ArchiveStorage): Promise<IntegrityCheckResult> {
  try {
    const res = await runWorkerTask<IntegrityCheckResult>({
      task: "integrity_check",
      dbPath: storage.db_path,
    });
    storage.lastIntegrityCheck = res;
    return res;
  } catch {
    return storage.checkIntegrity();
  }
}
