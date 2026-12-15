import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ChannelType, StoredAttachmentMeta } from "./types.ts";

export const PLATFORM_LABELS: Record<string, string> = {
  google_ai: "Google AI Mode",
  aistudio: "Google AI Studio",
  chatgpt: "ChatGPT",
  qwen: "Qwen",
  claude: "Claude",
  grok: "Grok",
  cursor: "Cursor",
  gemini: "Gemini",
  notebooklm: "NotebookLM",
  antigravity: "Antigravity",
  codex: "Codex",
  deepseek: "DeepSeek",
  kimi: "Kimi",
  muse: "Muse",
  copilot: "Copilot",
  instagram: "Instagram",
  facebook: "Facebook",
  messenger: "Messenger",
  discord: "Discord",
  line: "LINE",
  youtube: "YouTube",
  chrome: "Chrome",
  google_search: "Google Search",
  google_lens: "Google Lens",
  google_maps: "Google Maps",
  google_play: "Google Play",
  google_assistant: "Google Assistant",
  google_activity: "Google Activity",
  calendar: "行事曆",
  notes: "個人筆記／草稿",
};

export const MAX_PREVIOUS_VERSIONS = 20;

export const SOCIAL_PLATFORMS = new Set(["instagram", "facebook", "messenger", "discord", "line"]);
export const ACTIVITY_PLATFORMS = new Set([
  "youtube",
  "chrome",
  "google_activity",
  "google_search",
  "google_lens",
  "google_maps",
  "google_play",
  "google_assistant",
  "calendar",
]);
export const NOTES_PLATFORMS = new Set(["notes"]);

export function inferChannelType(platform: string): ChannelType {
  const key = (platform || "").toLowerCase();
  if (SOCIAL_PLATFORMS.has(key)) return "social";
  if (ACTIVITY_PLATFORMS.has(key)) return "activity";
  if (NOTES_PLATFORMS.has(key)) return "notes";
  return "ai";
}

export function sniffMimeFromBytes(rawBytes: Buffer): { mime: string; ext: string } | null {
  if (!rawBytes || rawBytes.length < 4) return null;
  if (rawBytes.subarray(0, 4).toString("ascii") === "%PDF") {
    return { mime: "application/pdf", ext: ".pdf" };
  }
  if (
    rawBytes.length >= 8 &&
    rawBytes[0] === 0x89 &&
    rawBytes[1] === 0x50 &&
    rawBytes[2] === 0x4e &&
    rawBytes[3] === 0x47
  ) {
    return { mime: "image/png", ext: ".png" };
  }
  if (rawBytes[0] === 0xff && rawBytes[1] === 0xd8 && rawBytes[2] === 0xff) {
    return { mime: "image/jpeg", ext: ".jpg" };
  }
  if (rawBytes.subarray(0, 4).toString("ascii") === "GIF8") {
    return { mime: "image/gif", ext: ".gif" };
  }
  if (rawBytes[0] === 0x42 && rawBytes[1] === 0x4d) {
    return { mime: "image/bmp", ext: ".bmp" };
  }
  if (
    rawBytes.length >= 12 &&
    rawBytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    rawBytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { mime: "image/webp", ext: ".webp" };
  }
  if (
    rawBytes.length >= 12 &&
    rawBytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    rawBytes.subarray(8, 12).toString("ascii") === "WAVE"
  ) {
    return { mime: "audio/wav", ext: ".wav" };
  }
  if (rawBytes.subarray(0, 4).toString("ascii") === "OggS") {
    return { mime: "audio/ogg", ext: ".ogg" };
  }
  if (
    rawBytes.subarray(0, 3).toString("ascii") === "ID3" ||
    (rawBytes[0] === 0xff && (rawBytes[1] & 0xe0) === 0xe0 && (rawBytes[1] & 0x06) !== 0)
  ) {
    return { mime: "audio/mpeg", ext: ".mp3" };
  }
  if (rawBytes.length >= 12 && rawBytes.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = rawBytes.subarray(8, 12).toString("ascii");
    if (brand === "M4A " || brand === "M4B ") {
      return { mime: "audio/mp4", ext: ".m4a" };
    }
  }
  if (rawBytes[0] === 0x50 && rawBytes[1] === 0x4b && rawBytes[2] === 0x03 && rawBytes[3] === 0x04) {
    const headAscii = rawBytes.subarray(0, Math.min(rawBytes.length, 8192)).toString("latin1");
    if (headAscii.includes("word/")) {
      return {
        mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ext: ".docx",
      };
    }
    if (headAscii.includes("xl/")) {
      return {
        mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ext: ".xlsx",
      };
    }
    if (headAscii.includes("ppt/")) {
      return {
        mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        ext: ".pptx",
      };
    }
    return { mime: "application/zip", ext: ".zip" };
  }
  return null;
}

export const EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".doc": "application/msword",
  ".xls": "application/vnd.ms-excel",
  ".csv": "text/csv",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".json": "application/json",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".zip": "application/zip",
};

export const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "image/bmp": ".bmp",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/mp4": ".m4a",
  "audio/aac": ".aac",
  "application/pdf": ".pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "application/msword": ".doc",
  "application/vnd.ms-excel": ".xls",
  "text/csv": ".csv",
  "text/markdown": ".md",
  "text/plain": ".txt",
  "application/json": ".json",
  "application/xml": ".xml",
  "text/html": ".html",
  "application/zip": ".zip",
};

export function utcNowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
// eslint-disable-next-line no-control-regex
const UNSAFE_FILENAME_RE = /[\x00-\x1f\x7f\\/:*?"<>|]+/g;

export function sanitizeFilename(name: string, maxLen = 48): string {
  let cleaned = (name || "untitled").trim().replace(UNSAFE_FILENAME_RE, "_");
  cleaned = cleaned.replace(/\s+/g, "_").replace(/^[._ ]+|[._ ]+$/g, "");
  cleaned = cleaned.slice(0, maxLen).replace(/[._ ]+$/g, "");
  if (!cleaned) cleaned = "untitled";
  if (WINDOWS_RESERVED_NAME_RE.test(cleaned)) {
    cleaned = `_${cleaned}`.slice(0, maxLen).replace(/[._ ]+$/g, "");
  }
  return cleaned || "untitled";
}

export function sanitizeAccountId(accountId?: string | null): string {
  const raw = (accountId || "").trim();
  if (!raw) return "default";
  let cleaned = raw
    .replace(UNSAFE_FILENAME_RE, "_")
    .replace(/\s+/g, "_")
    .replace(/^[._ ]+|[._ ]+$/g, "");
  cleaned = cleaned.slice(0, 40).replace(/[._ ]+$/g, "");
  if (!cleaned) return "default";
  if (WINDOWS_RESERVED_NAME_RE.test(cleaned)) {
    cleaned = `_${cleaned}`.slice(0, 40).replace(/[._ ]+$/g, "");
  }
  return cleaned || "default";
}

export function shortHash(value: string, length = 8): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex").slice(0, length);
}

export const SNIPPET_MARK_START = "\uE000";
export const SNIPPET_MARK_END = "\uE001";

export function stripSnippetSentinels(text: string): string {
  return String(text || "").replace(/[\uE000\uE001]/g, "");
}

export function escapeHtmlText(text: string): string {
  return String(text || "").replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return ch;
    }
  });
}

export function renderSafeSnippetHtml(rawSentinelSnippet: string): string {
  if (!rawSentinelSnippet) return "";
  const escaped = escapeHtmlText(rawSentinelSnippet);
  return escaped
    .split(SNIPPET_MARK_START)
    .join("<mark>")
    .split(SNIPPET_MARK_END)
    .join("</mark>");
}

export function escapeSqlLike(value: string): string {
  return String(value || "").replace(/[\\%_]/g, "\\$&");
}

export function buildSafeLikeSnippet(text: string, query: string): string {
  const cleanText = stripSnippetSentinels(String(text || "")).replace(/\s+/g, " ").trim();
  const cleanQuery = stripSnippetSentinels(String(query || "")).trim();
  if (!cleanText || !cleanQuery) return "";
  const lowerText = cleanText.toLowerCase();
  const lowerQuery = cleanQuery.toLowerCase();
  const idx = lowerText.indexOf(lowerQuery);
  if (idx < 0) return "";
  const contextRadius = 48;
  const start = Math.max(0, idx - contextRadius);
  const end = Math.min(cleanText.length, idx + cleanQuery.length + contextRadius);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < cleanText.length ? "…" : "";
  const before = cleanText.slice(start, idx);
  const match = cleanText.slice(idx, idx + cleanQuery.length);
  const after = cleanText.slice(idx + cleanQuery.length, end);
  return renderSafeSnippetHtml(
    `${prefix}${before}${SNIPPET_MARK_START}${match}${SNIPPET_MARK_END}${after}${suffix}`
  );
}

export function sanitizeExternalUrl(url?: string | null): string {
  const raw = String(url || "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.href;
    }
    return "";
  } catch {
    return "";
  }
}

export function guessMimeFromFilename(filename: string): string {
  const ext = path.extname(filename || "").toLowerCase();
  return EXT_TO_MIME[ext] || "application/octet-stream";
}

const GENERIC_CONTAINER_EXTS = new Set(["dat", "bin", "tmp", "raw", "octet"]);

export function guessExtension(mime: string, filename = ""): string {
  const normalizedMime = (mime || "").split(";")[0].trim().toLowerCase();
  const mimeExt = MIME_TO_EXT[normalizedMime];
  if (filename && filename.includes(".")) {
    const ext = filename.split(".").pop()?.toLowerCase() || "";
    if (ext.length >= 1 && ext.length <= 5 && /^[a-z0-9]+$/.test(ext)) {
      if (!GENERIC_CONTAINER_EXTS.has(ext)) {
        const extMime = EXT_TO_MIME[`.${ext}`];
        if (!normalizedMime || normalizedMime === "application/octet-stream" || !extMime || extMime === normalizedMime) {
          return `.${ext}`;
        }
      }
    }
  }
  return mimeExt || ".bin";
}

export function normalizeForLooseMatch(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

export function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function attachmentSignature(attachments: StoredAttachmentMeta[]): string {
  if (!attachments || attachments.length === 0) return "";
  return attachments
    .map((a) => a.sha256 || a.relpath || a.alt || "")
    .filter(Boolean)
    .sort()
    .join(",");
}

export function looseMatchKey(msg: { role: string; content_md: string; attachments: StoredAttachmentMeta[] }): string {
  return `${msg.role}::${normalizeForLooseMatch(msg.content_md)}::${attachmentSignature(msg.attachments)}`;
}

export function isPrefixContinuation(older: string, newer: string): boolean {
  const a = normalizeForLooseMatch(older);
  const b = normalizeForLooseMatch(newer);
  if (a.length < 4 || b.length <= a.length) return false;
  return b.startsWith(a);
}

export function parseIsoMs(iso: string | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Atomic file write: write to a temp file in the same directory, fsync,
 * then rename over the target. A crash / taskkill / power loss mid-write
 * leaves either the old file or the complete new file, never a truncated
 * one. Rename on Windows can transiently fail with EPERM/EBUSY/EACCES
 * while antivirus or the search indexer holds the target, so retry a
 * few times with a short synchronous sleep.
 */
export function writeFileAtomic(
  targetPath: string,
  data: string | Buffer,
  encoding: BufferEncoding = "utf8"
): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.tmp_${process.pid}_${crypto.randomBytes(6).toString("hex")}_${path.basename(targetPath)}`
  );
  try {
    const fd = fs.openSync(tmpPath, "w");
    try {
      if (typeof data === "string") {
        fs.writeSync(fd, data, null, encoding);
      } else {
        fs.writeSync(fd, data);
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(tmpPath, targetPath);
        return;
      } catch (err) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException)?.code || "";
        if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") throw err;
        if (attempt < 4) {
          // Short synchronous backoff (50/100/200/400 ms); Atomics.wait
          // is allowed on Node's main thread.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * 2 ** attempt);
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(`writeFileAtomic rename failed: ${targetPath}`);
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Leftover .tmp_* is harmless; next write uses a fresh name.
    }
  }
}
