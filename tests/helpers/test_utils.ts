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
