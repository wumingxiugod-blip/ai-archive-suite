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

/**
 * Rolls back without masking the original error. When SQLite has already
 * auto-rolled-back (e.g. SQLITE_FULL / SQLITE_IOERR), a bare ROLLBACK throws
 * "cannot rollback - no transaction is active" and hides the real cause.
 */
export function rollbackQuietly(db: { exec: (sql: string) => unknown }): void {
  try {
    db.exec("ROLLBACK;");
  } catch {
    // Transaction already gone; caller rethrows the original error.
  }
}

/**
 * Resolve `target` to its real path and confirm it still lives inside
 * `root` after symlinks/junctions are followed. String-prefix checks
 * alone are not enough: a symlink file or directory inside the root can
 * point outside it. Returns the real path, or null when the target does
 * not exist or escapes the root.
 *
 * Windows notes: fs.realpathSync.native resolves junctions via
 * GetFinalPathNameByHandle and may return a `\\?\` (or `\\?\UNC\`)
 * prefixed path, and the filesystem is case-insensitive, so strip the
 * prefix and compare case-insensitively on win32. The root itself may
 * legitimately sit under a junction (archive moved to another drive),
 * so both sides go through realpath before comparing.
 */
export function resolveRealPathInside(root: string, target: string): string | null {
  try {
    const realpath = fs.realpathSync.native ?? fs.realpathSync;
    const stripWinPrefix = (p: string): string =>
      p.startsWith("\\\\?\\UNC\\")
        ? "\\\\" + p.slice("\\\\?\\UNC\\".length)
        : p.startsWith("\\\\?\\")
          ? p.slice("\\\\?\\".length)
          : p;
    const realRoot = stripWinPrefix(realpath(path.resolve(root)));
    const realTarget = stripWinPrefix(realpath(path.resolve(target)));
    const fold = (p: string): string =>
      process.platform === "win32" ? p.toLowerCase() : p;
    const foldedRoot = fold(realRoot);
    const foldedTarget = fold(realTarget);
    if (foldedTarget !== foldedRoot && !foldedTarget.startsWith(foldedRoot + path.sep)) {
      return null;
    }
    return realTarget;
  } catch {
    return null;
  }
}

/** Human-readable storage error; SQLITE_FULL gets an explicit disk hint. */
export function describeStorageError(err: unknown, context?: string): string {
  const msg = err instanceof Error ? err.message : String(err);
  const code = String((err as { code?: unknown })?.code || "");
  const errcode = Number((err as { errcode?: unknown })?.errcode);
  const full =
    errcode === 13 || // SQLITE_FULL
    /SQLITE_FULL|database or disk is full|no space left on device/i.test(msg) ||
    code === "ENOSPC";
  const base = context ? `${context}：${msg}` : msg;
  return full ? `${base}（磁碟空間不足 SQLITE_FULL，請清理暫存/目標磁碟後重試）` : base;
}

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

/** Canonical msg_hash formula; every site that (re)computes a message
 * hash must use this so merge/rebuild/upsert agree. */
export function computeMsgHash(msg: {
  attachments?: Array<{ sha256?: string; relpath?: string }>;
  content_md: string;
  role: string;
  speaker: string;
}): string {
  return shortHash(
    JSON.stringify({
      attachments: (msg.attachments || []).map((a) => a.sha256 || a.relpath),
      content_md: msg.content_md,
      role: msg.role,
      speaker: msg.speaker,
    }),
    16
  );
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

/**
 * Minimum normalized length before a normalized-only match may count as
 * "same message". Short greetings ("你好！") must match exactly; only
 * longer messages may match through punctuation/wrapper normalization,
 * so two different short messages can never collapse into one.
 */
export const NORMALIZED_MATCH_MIN_LENGTH = 12;

// Capture-packaging lines Google AI Mode appends to a message (date/time
// stamps and share/manage buttons). Only stripped for that platform
// (stored platform code "google_ai"), and only when they are trailing
// standalone lines, never from the middle of content. For every other
// platform — and when the platform is unknown — a trailing time/date is
// real content: "…會議時間。\n15:00" and "…\n16:00" are different
// messages and must never compare equal or have their tails unioned.
export const GOOGLE_AI_MODE_PLATFORM = "google_ai";

export function stripsTrailingPackaging(platform?: string | null): boolean {
  return String(platform || "").trim().toLowerCase() === GOOGLE_AI_MODE_PLATFORM;
}
const TRAILING_PACKAGING_LINE =
  /^(?:\d{4}年\d{1,2}月\d{1,2}日|(?:上午|下午|凌晨|中午|晚上)?\s*\d{1,2}:\d{2}(?::\d{2})?|管理收藏|已分享|\d+\s*個檔案|跳至上一個提示詞|轉錄中\.{0,3}|詢問相關資訊|已複製到剪貼簿.*|無法複製到剪貼簿.*)$/;

const PUNCTUATION_MAP: Record<string, string> = {
  "，": ",", "、": ",", "。": ".", "！": "!", "？": "?", "：": ":",
  "；": ";", "（": "(", "）": ")", "【": "[", "】": "]", "《": "<",
  "》": ">", "〈": "<", "〉": ">", "「": '"', "」": '"', "『": '"',
  "』": '"', "“": '"', "”": '"', "‘": "'", "’": "'", "…": "...",
  "⋯": "...", "—": "-", "–": "-", "～": "~", "·": ".", "・": ".",
};

/**
 * Normalizes a message for duplicate COMPARISON only (never stored):
 * NFKC (full-width -> half-width, incl. digits), CJK punctuation mapped
 * to half-width equivalents, markdown wrapper markers (headings, quotes,
 * bold/italic/strike, link syntax keeping text + URL), trailing capture
 * packaging lines, whitespace collapse, lower-case. Digits and decimal
 * points are preserved, so different numbers stay different.
 */
export function normalizeMessageForCompare(text: string, platform?: string | null): string {
  let out = normalizeLoneSurrogates(String(text || "")).normalize("NFKC");
  // Drop trailing packaging lines (date/time stamps, UI buttons) —
  // Google AI Mode only; other/unknown platforms keep them as content.
  const lines = out.split(/\r?\n/);
  while (stripsTrailingPackaging(platform) && lines.length > 1) {
    const last = lines[lines.length - 1].trim().replace(/^#+\s*/, "");
    if (!last) { lines.pop(); continue; }
    if (TRAILING_PACKAGING_LINE.test(last)) { lines.pop(); continue; }
    break;
  }
  out = lines.join("\n");
  // Markdown wrappers: heading/quote markers at line start, emphasis and
  // strike markers, code fences (keep the language tag), links/images
  // reduced to "text <url>" so different targets stay different.
  out = out
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, "$1 <$2>")
    .replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, "$1 <$2>")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1");
  // Collapse ellipsis runs (⋯⋯ vs ... vs …) to a single "...".
  out = out.replace(/(?:\.{3,}|…+|⋯+)/g, "...");
  out = Array.from(out, (ch) => PUNCTUATION_MAP[ch] ?? ch).join("");
  return out.replace(/\s+/g, " ").trim().toLowerCase();
}

const TRAILING_DATE_LINE = /^\d{4}年\d{1,2}月\d{1,2}日$/;
const TRAILING_TIME_LINE =
  /^(?:上午|下午|凌晨|中午|晚上)?\s*\d{1,2}:\d{2}(?::\d{2})?$/;

/** Splits trailing capture-packaging lines off a message, mirroring the
 * stripping normalizeMessageForCompare does. Core keeps its original
 * text (minus trailing blank lines); tails are the packaging lines in
 * original order, canonicalised (trimmed, heading markers removed). */
export function splitTrailingPackaging(
  text: string,
  platform?: string | null
): {
  core: string;
  tails: string[];
} {
  const lines = String(text || "").split(/\r?\n/);
  const tails: string[] = [];
  // Non-Google-AI-Mode (or unknown platform): nothing is packaging.
  while (stripsTrailingPackaging(platform) && lines.length > 1) {
    // Canonicalise like normalizeMessageForCompare (NFKC turns
    // full-width digits/colon into half-width) so a full-width tail
    // is recognised and dedupes against its half-width twin.
    let last = normalizeLoneSurrogates(lines[lines.length - 1].trim())
      .normalize("NFKC")
      .replace(/^#+\s*/, "");
    if (!last) { lines.pop(); continue; }
    if (TRAILING_PACKAGING_LINE.test(last)) {
      if (TRAILING_TIME_LINE.test(last)) last = last.replace(/\s+/g, "");
      tails.unshift(last);
      lines.pop();
      continue;
    }
    break;
  }
  return { core: lines.join("\n"), tails };
}

/**
 * Union of two copies' trailing packaging lines for merge: when the
 * same message was captured once with a date tail (「2026年12月8日」)
 * and once with a time tail (「下午4:54」), the merged message keeps
 * BOTH, date first, time second, each on its own line so
 * normalizeMessageForCompare (google_ai) still strips them (rebuild/compare stay
 * consistent, re-merge is idempotent). Core text is the target's;
 * non-packaging differences are never spliced. Returns the target
 * text unchanged when the normalized cores differ or the union adds
 * nothing.
 */
export function unionTrailingPackaging(
  targetText: string,
  sourceText: string,
  platform?: string | null
): string {
  const target = String(targetText || "");
  const source = String(sourceText || "");
  if (target === source) return target;
  // Tail union is a Google AI Mode capture-packaging behaviour only.
  // Callers merging across platforms must pass a platform only when
  // BOTH sides are Google AI Mode; otherwise tails stay untouched.
  if (!stripsTrailingPackaging(platform)) return target;
  if (
    normalizeMessageForCompare(target, platform) !==
    normalizeMessageForCompare(source, platform)
  ) {
    return target;
  }
  const t = splitTrailingPackaging(target, platform);
  const s = splitTrailingPackaging(source, platform);
  if (!t.core) return target;
  const seen = new Set<string>();
  const union: string[] = [];
  for (const tail of [...t.tails, ...s.tails]) {
    if (seen.has(tail)) continue;
    seen.add(tail);
    union.push(tail);
  }
  const rank = (tail: string): number =>
    TRAILING_DATE_LINE.test(tail) ? 0 : TRAILING_TIME_LINE.test(tail) ? 1 : 2;
  const ordered = union
    .map((tail, idx) => ({ tail, idx }))
    .sort((a, b) => rank(a.tail) - rank(b.tail) || a.idx - b.idx)
    .map((x) => x.tail);
  if (ordered.length === 0) return target;
  const merged = `${t.core}\n\n${ordered.join("\n")}`;
  return merged === target ? target : merged;
}

/**
 * First-prompt similarity for duplicate listing/compare: trigram Jaccard
 * over the NORMALIZED prompt (same wrapper/packaging cleanup as message
 * matching, so a Google AI date-vs-time trailing line cannot drag an
 * identical prompt to 63%). Returns null when either normalized prompt
 * is too short to judge (<20 chars) — short/empty prompts never report
 * a misleading 100%.
 */
export function firstPromptSimilarity(
  aText: string,
  bText: string,
  aPlatform?: string | null,
  bPlatform?: string | null
): number | null {
  // Normalize BEFORE slicing: slicing raw text first can cut a trailing
  // date/time line in half so packaging stripping no longer matches.
  // Raw cap only bounds pathological megabyte prompts.
  const compactOf = (t: string, platform?: string | null) =>
    normalizeMessageForCompare(String(t || "").slice(0, 10000), platform)
      .replace(/[^\p{L}\p{N}]+/gu, "")
      .slice(0, 240);
  const a = compactOf(aText, aPlatform);
  const b = compactOf(bText, bPlatform);
  if (a.length < 20 || b.length < 20) return null;
  const grams = (compact: string): Set<string> => {
    const out = new Set<string>();
    for (let i = 0; i <= compact.length - 3; i += 1) out.add(compact.slice(i, i + 3));
    return out;
  };
  const ga = grams(a);
  const gb = grams(b);
  if (ga.size === 0 || gb.size === 0) return null;
  let inter = 0;
  for (const x of ga) if (gb.has(x)) inter += 1;
  const union = ga.size + gb.size - inter;
  return union > 0 ? Number((inter / union).toFixed(4)) : null;
}

export interface MessageMatchKeys {
  /** Exact loose key (role + whitespace-collapsed text + attachments). */
  exact: string;
  /**
   * Normalized key, or null when the normalized text is too short to
   * trust a normalized-only match (see NORMALIZED_MATCH_MIN_LENGTH).
   */
  normalized: string | null;
  /** False for empty text with no attachments: cannot prove sameness. */
  matchable: boolean;
}

export function messageMatchKeys(msg: {
  role: string;
  content_md: string;
  attachments?: StoredAttachmentMeta[];
  attachment_signature?: string;
  /** Conversation platform; trailing packaging is stripped only for google_ai. */
  platform?: string | null;
}): MessageMatchKeys {
  const role = String(msg.role || "").trim().toLowerCase();
  const attSig =
    msg.attachment_signature ?? attachmentSignature(msg.attachments || []);
  const exact = `${role}::${normalizeForLooseMatch(normalizeLoneSurrogates(msg.content_md || ""))}::${attSig}`;
  const normalizedText = normalizeMessageForCompare(msg.content_md || "", msg.platform);
  const compactLength = normalizedText.replace(/\s+/g, "").length;
  return {
    exact,
    normalized:
      compactLength >= NORMALIZED_MATCH_MIN_LENGTH
        ? `${role}::${normalizedText}::${attSig}`
        : null,
    matchable: Boolean(normalizedText || attSig),
  };
}

/** True when two messages match exactly or (long enough) normalized. */
export function messageKeysMatch(a: MessageMatchKeys, b: MessageMatchKeys): boolean {
  if (!a.matchable || !b.matchable) return false;
  if (a.exact === b.exact) return true;
  return Boolean(a.normalized && b.normalized && a.normalized === b.normalized);
}

/**
 * Multiset pairing between two message lists: exact matches first, then
 * normalized matches for the remainder, so a punctuation-variant copy
 * pairs with its original without stealing an exact match. Returns
 * aIndex -> bIndex.
 */
export function matchMessageIndices(
  aKeys: MessageMatchKeys[],
  bKeys: MessageMatchKeys[]
): Map<number, number> {
  const pairs = new Map<number, number>();
  const usedB = new Set<number>();
  const pairBy = (keyOf: (k: MessageMatchKeys) => string | null) => {
    const queues = new Map<string, number[]>();
    bKeys.forEach((k, idx) => {
      if (usedB.has(idx) || !k.matchable) return;
      const key = keyOf(k);
      if (!key) return;
      const q = queues.get(key) || [];
      q.push(idx);
      queues.set(key, q);
    });
    aKeys.forEach((k, idx) => {
      if (pairs.has(idx) || !k.matchable) return;
      const key = keyOf(k);
      if (!key) return;
      const q = queues.get(key);
      if (q && q.length > 0) {
        const bIdx = q.shift()!;
        pairs.set(idx, bIdx);
        usedB.add(bIdx);
      }
    });
  };
  pairBy((k) => k.exact);
  pairBy((k) => k.normalized);
  return pairs;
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

/**
 * Replace lone UTF-16 surrogates (a high surrogate not followed by a low
 * surrogate, or a stray low surrogate) with U+FFFD. SQLite and UTF-8 file
 * writes already turn lone surrogates into U+FFFD, while JSON.stringify
 * preserves them as \uXXXX escapes — normalizing up front keeps the DB,
 * _audit_events.jsonl and raw.json byte-consistent.
 */
export function normalizeLoneSurrogates(text: string): string {
  const s = String(text ?? "");
  let out = "";
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += s[i] + s[i + 1];
        i += 1;
      } else {
        out += "\uFFFD";
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += "\uFFFD";
    } else {
      out += s[i];
    }
  }
  return out;
}

export function hasLoneSurrogate(text: string): boolean {
  const s = String(text ?? "");
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
      else return true;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Truncate to at most maxLen UTF-16 code units without splitting a
 * surrogate pair (emoji etc.): if the cut would leave a lone high
 * surrogate at the end, drop it. Result is also lone-surrogate normalized.
 */
export function safePreview(text: string, maxLen = 140): string {
  const s = normalizeLoneSurrogates(String(text ?? ""));
  if (s.length <= maxLen) return s;
  let end = maxLen;
  const lastCode = s.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return s.slice(0, end);
}

/**
 * Shared SQL for backup consistency markers (live DB and snapshot DB must use
 * the identical query). Covers every table's count/max-rowid plus timestamp
 * and length sums so in-place updates (last_seen_at, related ids, OCR text,
 * people/stages, ignored pairs...) also move the marker.
 */
export const CONSISTENCY_MARKER_SQL = `SELECT
  (SELECT COUNT(*) FROM conversations) AS conversations,
  (SELECT COALESCE(MAX(id), 0) FROM conversations) AS max_conversation_id,
  (SELECT COALESCE(MAX(updated_at), '') FROM conversations) AS max_conv_updated_at,
  (SELECT COALESCE(MAX(last_seen_at), '') FROM conversations) AS max_conv_last_seen_at,
  (SELECT COALESCE(SUM(LENGTH(related_conversation_ids_json) + LENGTH(sensitive_types_json) + message_count + deleted_message_count + is_deleted), 0) FROM conversations) AS conv_shape,
  (SELECT COUNT(*) FROM messages) AS messages,
  (SELECT COALESCE(MAX(id), 0) FROM messages) AS max_message_id,
  (SELECT COALESCE(MAX(last_seen_at), '') FROM messages) AS max_msg_last_seen_at,
  (SELECT COALESCE(SUM(is_deleted + LENGTH(content_md)), 0) FROM messages) AS msg_shape,
  (SELECT COUNT(*) FROM audit_events) AS events,
  (SELECT COALESCE(MAX(id), 0) FROM audit_events) AS max_event_id,
  (SELECT COUNT(*) FROM assets) AS assets,
  (SELECT COALESCE(MAX(rowid), 0) FROM assets) AS max_asset_rowid,
  (SELECT COALESCE(SUM(size_bytes + LENGTH(ocr_text)), 0) FROM assets) AS asset_shape,
  (SELECT COUNT(*) FROM raw_imports) AS raw_imports,
  (SELECT COALESCE(MAX(id), 0) FROM raw_imports) AS max_raw_import_id,
  (SELECT COUNT(*) FROM maintenance_runs) AS maintenance_runs,
  (SELECT COALESCE(MAX(id), 0) FROM maintenance_runs) AS max_maintenance_id,
  (SELECT COUNT(*) FROM adapter_events) AS adapter_events,
  (SELECT COALESCE(MAX(id), 0) FROM adapter_events) AS max_adapter_event_id,
  (SELECT COUNT(*) FROM life_stages) AS life_stages,
  (SELECT COALESCE(MAX(id), 0) FROM life_stages) AS max_life_stage_id,
  (SELECT COALESCE(SUM(LENGTH(name) + LENGTH(note)), 0) FROM life_stages) AS life_stage_shape,
  (SELECT COUNT(*) FROM people) AS people,
  (SELECT COALESCE(MAX(id), 0) FROM people) AS max_person_id,
  (SELECT COALESCE(MAX(updated_at), '') FROM people) AS max_person_updated_at,
  (SELECT COUNT(*) FROM person_aliases) AS person_aliases,
  (SELECT COALESCE(MAX(id), 0) FROM person_aliases) AS max_alias_id,
  (SELECT COUNT(*) FROM fts_row_map) AS fts_row_map,
  (SELECT COALESCE(SUM(fts_rowid + trigram_rowid), 0) FROM fts_row_map) AS fts_shape,
  (SELECT COUNT(*) FROM conversation_embeddings) AS embeddings,
  (SELECT COALESCE(MAX(updated_at), '') FROM conversation_embeddings) AS max_embedding_updated_at,
  (SELECT COUNT(*) FROM duplicate_review_ignored) AS duplicate_ignored,
  (SELECT COALESCE(MAX(created_at), '') FROM duplicate_review_ignored) AS max_duplicate_ignored_at,
  (SELECT COUNT(*) FROM schema_meta) AS schema_meta`;
