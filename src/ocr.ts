import type { JobProgressReport } from "./job_progress.ts";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { ArchiveStorage } from "./storage.ts";
import { extractDocxText } from "./watchers.ts";

const execFileAsync = promisify(execFile);

const TEXT_EXTS = new Set([".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".log", ".xml", ".yaml", ".yml"]);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff"]);
const MAX_TEXT_READ_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_STORED_OCR_CHARS = 120_000;

export interface AssetExtractResult {
  status: "done" | "skipped" | "failed";
  text: string;
  method: "plain_text" | "docx" | "windows_ocr" | "unsupported" | "error";
  error?: string;
}

export interface OcrScanSummary {
  scanned: number;
  extracted: number;
  skipped: number;
  failed: number;
  enable_image_ocr: boolean;
}

function isPathInsideDir(baseDir: string, candidatePath: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidatePath);
  return resolvedCandidate === resolvedBase || resolvedCandidate.startsWith(resolvedBase + path.sep);
}

/**
 * Invokes Windows built-in WinRT OCR (`Windows.Media.Ocr.OcrEngine`) without shell interpolation.
 * Passes the validated file path strictly via the `AI_ARCHIVE_OCR_PATH` environment variable.
 */
async function runWindowsWinRtOcr(absPath: string): Promise<string> {
  if (process.platform !== "win32") {
    throw new Error("Windows OCR 僅支援 Windows 環境");
  }
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "$imgPath = $env:AI_ARCHIVE_OCR_PATH",
    "if (-not $imgPath -or -not (Test-Path -LiteralPath $imgPath)) { exit 0 }",
    "Add-Type -AssemblyName System.Runtime.WindowsRuntime",
    "$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]",
    "function Await($WinRtTask, $ResultType) {",
    "  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)",
    "  $netTask = $asTask.Invoke($null, @($WinRtTask))",
    "  $netTask.Wait(-1) | Out-Null",
    "  return $netTask.Result",
    "}",
    "[Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime] | Out-Null",
    "[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime] | Out-Null",
    "[Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime] | Out-Null",
    "[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null",
    "$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($imgPath)) ([Windows.Storage.StorageFile])",
    "$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])",
    "$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])",
    "$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])",
    "$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()",
    "if ($null -eq $engine) { exit 0 }",
    "$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "Write-Output $result.Text",
  ].join("; ");

  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psScript],
    {
      env: { ...process.env, AI_ARCHIVE_OCR_PATH: absPath },
      timeout: 25_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    }
  );
  return String(stdout || "").trim();
}

/**
 * P3-2: Extracts searchable text from a local asset file (.txt/.md/.csv/.json/.docx, and
 * optionally Windows built-in OCR for images when enabled).
 */
export async function extractAssetText(
  absPath: string,
  mimeType: string = "",
  options?: { enableImageOcr?: boolean }
): Promise<AssetExtractResult> {
  if (!absPath || !fs.existsSync(absPath)) {
    return { status: "failed", text: "", method: "error", error: "檔案不存在" };
  }
  const ext = path.extname(absPath).toLowerCase();
  const mime = String(mimeType || "").toLowerCase();

  try {
    if (ext === ".docx" || mime.includes("wordprocessingml.document")) {
      const text = extractDocxText(absPath).slice(0, MAX_STORED_OCR_CHARS);
      return { status: "done", text, method: "docx" };
    }

    if (TEXT_EXTS.has(ext) || mime.startsWith("text/") || mime === "application/json") {
      const st = fs.statSync(absPath);
      if (st.size > MAX_TEXT_READ_BYTES) {
        const fd = fs.openSync(absPath, "r");
        try {
          const buf = Buffer.alloc(MAX_TEXT_READ_BYTES);
          const bytesRead = fs.readSync(fd, buf, 0, MAX_TEXT_READ_BYTES, 0);
          const text = buf
            .subarray(0, bytesRead)
            .toString("utf8")
            .replace(/^\uFEFF/, "")
            .trim()
            .slice(0, MAX_STORED_OCR_CHARS);
          return { status: "done", text, method: "plain_text" };
        } finally {
          fs.closeSync(fd);
        }
      }
      const text = fs
        .readFileSync(absPath, "utf8")
        .replace(/^\uFEFF/, "")
        .trim()
        .slice(0, MAX_STORED_OCR_CHARS);
      return { status: "done", text, method: "plain_text" };
    }

    if (IMAGE_EXTS.has(ext) || mime.startsWith("image/")) {
      if (!options?.enableImageOcr || process.platform !== "win32") {
        return { status: "skipped", text: "", method: "unsupported" };
      }
      const text = (await runWindowsWinRtOcr(absPath)).slice(0, MAX_STORED_OCR_CHARS);
      return { status: "done", text, method: "windows_ocr" };
    }

    return { status: "skipped", text: "", method: "unsupported" };
  } catch (err) {
    return {
      status: "failed",
      text: "",
      method: "error",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Scans pending assets in storage, extracts text / runs optional OCR, and updates SQLite + FTS5 index.
 */
export async function scanPendingAssetsForOcr(
  storage: ArchiveStorage,
  options?: { enableImageOcr?: boolean; limit?: number; onProgress?: JobProgressReport }
): Promise<OcrScanSummary> {
  const enableImageOcr = Boolean(options?.enableImageOcr);
  const limit = Math.max(1, Math.min(500, options?.limit ?? 100));
  const pending = storage.listPendingOcrAssets(limit);
  const summary: OcrScanSummary = {
    scanned: 0,
    extracted: 0,
    skipped: 0,
    failed: 0,
    enable_image_ocr: enableImageOcr,
  };

  options?.onProgress?.({ phase: "擷取附件文字", done: 0, total: pending.length });
  for (const asset of pending) {
    summary.scanned += 1;
    options?.onProgress?.({ phase: "擷取附件文字", done: summary.scanned - 1, total: pending.length });
    const absPath = path.resolve(storage.archive_dir, ...String(asset.relpath || "").split("/"));
    if (!isPathInsideDir(storage.assets_dir, absPath)) {
      storage.updateAssetOcr(asset.sha256, "", "failed");
      summary.failed += 1;
      continue;
    }
    const res = await extractAssetText(absPath, asset.stored_mime, { enableImageOcr });
    storage.updateAssetOcr(asset.sha256, res.text, res.status);
    if (res.status === "done") summary.extracted += 1;
    else if (res.status === "skipped") summary.skipped += 1;
    else summary.failed += 1;
  }

  return summary;
}
