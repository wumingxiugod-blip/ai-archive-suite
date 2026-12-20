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
      liveDbPath: string;
    }
  | {
      task: "integrity_check";
      dbPath: string;
    };

export interface RebuildWorkerResult {
  rebuildSummary: RebuildResult;
  liveSnap: ReturnType<ArchiveStorage["getRebuildComparisonSnapshot"]>;
  rebuiltSnap: ReturnType<ArchiveStorage["getRebuildComparisonSnapshot"]>;
  currentSnap: ReturnType<ArchiveStorage["getRebuildComparisonSnapshot"]>;
}

function snapshotLiveDb(
  archiveDir: string,
  liveDbPath: string,
  phase: "live-snapshot" | "current-snapshot",
  onProgress?: RebuildProgressCallback
): RebuildWorkerResult["liveSnap"] {
  // Read-only open of the live DB: WAL lets captures/merges keep writing
  // while the snapshot read transaction pins a consistent as-of view.
  const live = new ArchiveStorage({
    archive_dir: archiveDir,
    db_path: liveDbPath,
    read_only: true,
  });
  try {
    return live.getRebuildComparisonSnapshot((done, total) =>
      onProgress?.({ phase, done, total })
    );
  } finally {
    live.close();
  }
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
  // Freeze the as-of baseline first; anything captured/merged after this
  // point is a period change, not a mismatch (see compareRebuildSnapshots).
  const liveSnap = snapshotLiveDb(payload.archiveDir, payload.liveDbPath, "live-snapshot", onProgress);
  const rebuildSummary = rebuildDatabaseFromArchiveDir(payload.archiveDir, {
    targetDbPath: payload.targetDbPath,
    replaceExisting: true,
    onProgress,
    skipFtsIndex: true,
  });
  const rebuiltStorage = new ArchiveStorage({
    archive_dir: payload.archiveDir,
    db_path: payload.targetDbPath,
    skip_readme_write: true,
    skip_audit_log_write: true,
    skip_user_metadata_sync: true,
    skip_fts_index: true,
    skip_startup_integrity_check: true,
  });
  try {
    const rebuiltSnap = rebuiltStorage.getRebuildComparisonSnapshot((done, total) =>
      onProgress?.({ phase: "snapshot", done, total })
    );
    const currentSnap = snapshotLiveDb(
      payload.archiveDir, payload.liveDbPath, "current-snapshot", onProgress
    );
    return { rebuildSummary, liveSnap, rebuiltSnap, currentSnap };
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
    let sawProgress = false;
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
          sawProgress = true;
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

    // Fallback to a local run ONLY when the worker never got started
    // (loader cannot execute .ts). Once progress was reported the task
    // genuinely ran; rerunning it on the main thread would freeze the
    // server and mask the real error, so reject instead.
    const fallbackOrReject = (err: Error) => {
      if (settled) return;
      settled = true;
      void worker.terminate().catch(() => undefined);
      if (sawProgress) {
        reject(err);
        return;
      }
      setImmediate(() => {
        try {
          resolve(executeTaskLocally(payload, onProgress) as T);
        } catch (localErr) {
          reject(localErr);
        }
      });
    };
    worker.once("error", (err) => fallbackOrReject(err instanceof Error ? err : new Error(String(err))));
    worker.once("exit", (code) => {
      if (settled) return;
      if (code === 0) {
        settled = true;
        reject(new Error("Worker exited without returning a result"));
        return;
      }
      fallbackOrReject(new Error(`Worker exited with code ${code}`));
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
