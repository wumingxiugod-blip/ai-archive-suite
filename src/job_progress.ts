import { utcNowIso } from "./storage/utils.ts";

/**
 * Shared progress state for long-running dashboard operations.
 *
 * One registry holds every job by key so the HTTP layer can expose a
 * single progress endpoint and the frontend a single polling helper,
 * instead of each operation inventing its own mechanism. Jobs with a
 * known total report done/total (real percentage); jobs that are a
 * single indivisible step report only a phase and rely on started_at
 * for elapsed time — never a fake percentage.
 */
export interface JobProgress {
  key: string;
  running: boolean;
  phase: string;
  done: number;
  total: number;
  started_at: string;
  finished_at: string;
}

export type JobProgressReport = (update: {
  phase?: string;
  done?: number;
  total?: number;
}) => void;

export class JobProgressRegistry {
  private states = new Map<string, JobProgress>();
  private inFlight = new Map<string, Promise<unknown>>();

  get(key: string): JobProgress {
    const state = this.states.get(key);
    if (state) return { ...state };
    return {
      key,
      running: false,
      phase: "idle",
      done: 0,
      total: 0,
      started_at: "",
      finished_at: "",
    };
  }

  all(): JobProgress[] {
    return Array.from(this.states.values()).map((s) => ({ ...s }));
  }

  isRunning(key: string): boolean {
    return this.inFlight.has(key);
  }

  /**
   * Runs fn as job `key`, reporting progress through the callback.
   * Re-entry with the same key joins the in-flight promise instead of
   * starting a second copy of the work.
   */
  run<T>(
    key: string,
    initialPhase: string,
    fn: (report: JobProgressReport) => Promise<T> | T
  ): Promise<T> {
    const existing = this.inFlight.get(key) as Promise<T> | undefined;
    if (existing) return existing;

    this.states.set(key, {
      key,
      running: true,
      phase: initialPhase,
      done: 0,
      total: 0,
      started_at: utcNowIso(),
      finished_at: "",
    });

    const report: JobProgressReport = (update) => {
      const state = this.states.get(key);
      if (!state || !state.running) return;
      const phaseChanged =
        update.phase !== undefined && update.phase !== state.phase;
      if (update.phase !== undefined) state.phase = update.phase;
      if (phaseChanged) {
        // New phase starts fresh unless the caller says otherwise, so a
        // previous phase's done/total never leaks into the next one.
        state.done = update.done ?? 0;
        state.total = update.total ?? 0;
      } else {
        if (update.done !== undefined) state.done = update.done;
        if (update.total !== undefined) state.total = update.total;
      }
    };

    const promise = (async () => fn(report))()
      .then((result) => {
        const state = this.states.get(key);
        if (state) {
          state.running = false;
          state.phase = "done";
          if (state.total > 0) state.done = state.total;
          state.finished_at = utcNowIso();
        }
        return result;
      })
      .catch((err) => {
        const state = this.states.get(key);
        if (state) {
          state.running = false;
          state.phase = "error";
          state.finished_at = utcNowIso();
        }
        throw err;
      })
      .finally(() => {
        if (this.inFlight.get(key) === promise) {
          this.inFlight.delete(key);
        }
      });

    this.inFlight.set(key, promise);
    return promise;
  }
}
