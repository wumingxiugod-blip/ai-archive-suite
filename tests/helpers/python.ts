import { spawnSync } from "node:child_process";

export interface PythonRunner {
  /** 要執行的指令，例如 "python3"、"python" 或 "py" */
  command: string;
  /** 放在腳本路徑之前的固定參數，例如 Windows 的 py launcher 需要 ["-3"] */
  prefixArgs: string[];
}

const CANDIDATES: Array<[string, string[]]> = [
  ["python3", []],
  ["python", []],
  ["py", ["-3"]], // Windows 的 py launcher
];

let cached: PythonRunner | null | undefined;

/**
 * 找出可用的 Python 3.8+。
 * 不能只看指令存不存在：Windows 的 python3.exe 可能是 Microsoft Store 的空殼，
 * 所以要真的執行並檢查輸出。找不到時回傳 null（呼叫端應該跳過測試，而不是失敗）。
 */
export function findPython(): PythonRunner | null {
  if (cached !== undefined) return cached;
  for (const [command, prefixArgs] of CANDIDATES) {
    const r = spawnSync(
      command,
      [...prefixArgs, "-c", "import sys; print('ok' if sys.version_info >= (3, 8) else 'old')"],
      { encoding: "utf8", timeout: 10_000, windowsHide: true }
    );
    if (!r.error && r.status === 0 && String(r.stdout).trim() === "ok") {
      cached = { command, prefixArgs };
      return cached;
    }
  }
  cached = null;
  return null;
}

/** 供 node:test 的 `skip` 選項使用：找不到 Python 時回傳跳過原因；CI 設 REQUIRE_PYTHON_TESTS=1 時永遠不跳過。 */
export function pythonSkipReason(): string | false {
  if (process.env.REQUIRE_PYTHON_TESTS === "1") return false;
  return findPython() ? false : "找不到 Python 3.8+（已嘗試 python3、python、py -3），略過此測試";
}

/** 測試內使用：取得 Python；取不到時丟出清楚的錯誤（只會在 REQUIRE_PYTHON_TESTS=1 時發生，其餘情況測試已被跳過）。 */
export function requirePython(): PythonRunner {
  const py = findPython();
  if (!py) throw new Error("找不到 Python 3.8+（已嘗試 python3、python、py -3）；請安裝 Python，或移除環境變數 REQUIRE_PYTHON_TESTS=1");
  return py;
}
