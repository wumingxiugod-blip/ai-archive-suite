import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Writable } from "node:stream";
import sharp from "sharp";
import {
  detectSensitivePatterns,
  redactPrivacyText,
  sanitizeBranches,
  sanitizeCitations,
  sanitizeModelParams,
} from "./detectors.ts";
import type { CitationItem, ConversationBranch } from "./detectors.ts";
import { ARCHIVE_SCHEMA_VERSION, ensureFutureMeReadme, SCHEMA_MIGRATIONS } from "./schema_doc.ts";
import {
  isTimestampInTaipeiRange,
  isValidDateString,
  parseTimestampMs,
  toTaipeiDate,
  toTaipeiTime,
} from "./time.ts";

export type { CitationItem, ConversationBranch };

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

const MAX_PREVIOUS_VERSIONS = 20;

const SOCIAL_PLATFORMS = new Set(["instagram", "facebook", "messenger", "discord", "line"]);
const ACTIVITY_PLATFORMS = new Set([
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
const NOTES_PLATFORMS = new Set(["notes"]);

export type ChannelType = "ai" | "social" | "activity" | "notes";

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

const EXT_TO_MIME: Record<string, string> = {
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

const MIME_TO_EXT: Record<string, string> = {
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

export interface AttachmentInput {
  data_url?: string | null;
  raw_bytes?: Buffer;
  local_path?: string;
  mime?: string;
  filename?: string;
  alt?: string;
  original_url?: string;
  relpath?: string;
  sha256?: string;
}

export interface StoredAttachmentMeta {
  sha256: string;
  relpath: string;
  thumb_relpath?: string;
  mime: string;
  width: number;
  height: number;
  size_bytes: number;
  alt: string;
  deduplicated?: boolean;
}

export interface IntegrityCheckResult {
  ok: boolean;
  messages: string[];
  checked_at: string;
  db_size_bytes: number;
}

export interface RawImportRecord {
  id: number;
  platform: string;
  account_id: string;
  original_filename: string;
  vault_relpath: string;
  sha256: string;
  size_bytes: number;
  imported_at: string;
  created_count: number;
  updated_count: number;
  unchanged_count: number;
  skipped_count: number;
}

export interface MaintenanceRunRecord {
  id: number;
  task_type: string;
  status: "ok" | "warning" | "error";
  summary: string;
  details: Record<string, unknown>;
  ran_at: string;
}

export interface LifeStageRecord {
  id: number;
  name: string;
  start_date: string;
  end_date: string;
  color: string;
  note: string;
  created_at: string;
}

export interface PersonAliasRecord {
  id: number;
  person_id: number;
  platform: string;
  speaker_name: string;
}

export interface PersonRecord {
  id: number;
  display_name: string;
  note: string;
  is_self: boolean;
  created_at: string;
  updated_at: string;
  aliases: PersonAliasRecord[];
  message_count: number;
  first_seen_at: string;
  last_seen_at: string;
}

export interface SpeakerSuggestion {
  platform: string;
  speaker_name: string;
  message_count: number;
  first_seen_at: string;
  last_seen_at: string;
}

export interface TimelineDaySummary {
  date: string;
  message_count: number;
  captured_count: number;
  platforms: string[];
  life_stages: Array<{ id: number; name: string; color: string }>;
}

export interface TimelineMessageItem {
  id: number;
  conversation_id: number;
  conversation_title: string;
  platform: string;
  account_id: string;
  channel_type: ChannelType;
  seq: number;
  role: string;
  speaker: string;
  person_id?: number;
  person_name?: string;
  person_note?: string;
  content_md: string;
  created_at: string;
  first_seen_at: string;
  taipei_date: string;
  taipei_time: string;
  timestamp_source: "source" | "captured";
  model_name?: string;
  sensitive_tags?: string[];
  attachments: StoredAttachmentMeta[];
}

export interface PlatformHealthItem {
  platform: string;
  label: string;
  channel_type: ChannelType;
  total_conversations: number;
  total_messages: number;
  last_collected_at: string;
  days_since_last: number | null;
  messages_last_7d: number;
  zero_capture_events_7d: number;
  is_stale: boolean;
}

export interface ExportReminderItem {
  platform: string;
  label: string;
  last_official_import_at: string;
  days_since_import: number | null;
  overdue: boolean;
}

export interface MessageInput {
  role?: string;
  speaker?: string;
  content?: string;
  content_md?: string;
  created_at?: string;
  timestamp_source?: "source" | "captured";
  platform_msg_id?: string;
  model_name?: string;
  citations?: CitationItem[];
  attachments?: AttachmentInput[];
}

export interface MessageVersion {
  content_md: string;
  edited_at: string;
  msg_hash: string;
}

export interface StoredMessage {
  seq: number;
  role: string;
  speaker: string;
  content_md: string;
  created_at: string;
  first_seen_at: string;
  last_seen_at: string;
  timestamp_source: "source" | "captured";
  platform_msg_id?: string;
  model_name?: string;
  citations?: CitationItem[];
  sensitive_tags?: string[];
  missing_strikes?: number;
  partial_missing_strikes?: number;
  pending_deletion?: boolean;
  edited_at?: string;
  previous_versions?: MessageVersion[];
  attachments: StoredAttachmentMeta[];
  msg_hash: string;
}

export interface DeletedMessageRecord extends StoredMessage {
  deleted_at: string;
}

export type AuditEventType =
  | "conversation_created"
  | "message_added"
  | "message_edited"
  | "message_deleted"
  | "timestamp_enriched"
  | "conversation_deleted"
  | "conversation_restored"
  | "conversation_merged";

export interface AuditEvent {
  id: number;
  event_type: AuditEventType;
  occurred_at: string;
  recorded_at: string;
  last_seen_at?: string;
  conversation_id: number;
  platform: string;
  account_id: string;
  conversation_title: string;
  role?: string;
  speaker?: string;
  seq?: number;
  content_preview?: string;
  previous_content?: string;
  new_content?: string;
}

export interface PersistedAuditEvent {
  schema_version?: number;
  event_type: AuditEventType | string;
  occurred_at: string;
  recorded_at: string;
  last_seen_at: string;
  platform: string;
  account_id: string;
  external_id: string;
  conversation_title: string;
  role: string;
  speaker: string;
  seq: number;
  content_preview: string;
  previous_content: string;
  new_content: string;
}

export interface StoredConversation {
  id: number;
  platform: string;
  account_id: string;
  external_id: string;
  title: string;
  url: string;
  source_type: string;
  model_name: string;
  system_prompt: string;
  custom_instructions: string;
  project_name: string;
  model_params: Record<string, string | number | boolean>;
  has_sensitive: boolean;
  sensitive_types: string[];
  branches: ConversationBranch[];
  created_at: string;
  updated_at: string;
  last_seen_at: string;
  is_deleted: boolean;
  deleted_at: string;
  message_count: number;
  deleted_message_count: number;
  folder_relpath: string;
  content_hash: string;
  related_conversation_ids?: number[];
  messages: StoredMessage[];
  deleted_messages: DeletedMessageRecord[];
}

export interface ConversationSummary {
  id: number;
  platform: string;
  account_id: string;
  external_id: string;
  title: string;
  url: string;
  source_type: string;
  model_name: string;
  project_name: string;
  has_sensitive: boolean;
  sensitive_types: string[];
  branch_count: number;
  created_at: string;
  updated_at: string;
  last_seen_at: string;
  is_deleted: boolean;
  deleted_at: string;
  message_count: number;
  deleted_message_count: number;
  folder_relpath: string;
  content_hash: string;
  snippet: string;
}

export interface UpsertConversationParams {
  platform: string;
  external_id?: string;
  title?: string;
  messages: MessageInput[];
  url?: string;
  source_type?: string;
  model_name?: string;
  system_prompt?: string;
  custom_instructions?: string;
  project_name?: string;
  model_params?: Record<string, unknown>;
  branches?: ConversationBranch[];
  created_at?: string;
  updated_at?: string;
  account_id?: string;
  is_partial_snapshot?: boolean;
  is_streaming?: boolean;
  deletion_cooldown_strikes?: number;
  merge_mode?: "replace" | "append_window" | "merge_preserve";
}

export interface UpsertResult {
  status: "created" | "updated" | "unchanged" | "skipped";
  reason?: string;
  conversation_id?: number;
  platform?: string;
  account_id?: string;
  folder_relpath?: string;
  message_count?: number;
  enriched_timestamps?: number;
  deleted_detected?: number;
  pending_deletion_strikes?: number;
  partial_snapshot_detected?: boolean;
  edited_detected?: number;
  has_sensitive?: boolean;
  sensitive_types?: string[];
  branch_count?: number;
}

export interface ReconcileSidebarParams {
  platform: string;
  account_id?: string;
  visible_external_ids: string[];
  threshold?: number;
  sidebar_complete?: boolean;
  is_filtered?: boolean;
  is_collapsed?: boolean;
}

export interface ReconcileSidebarResult {
  platform: string;
  account_id: string;
  checked: number;
  present: number;
  pending_missing: number;
  auto_deleted: number;
  protected_older?: number;
  window_bounded?: boolean;
  deleted_ids: number[];
  skipped?: boolean;
  reason?: string;
}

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

const SNIPPET_MARK_START = "\uE000";
const SNIPPET_MARK_END = "\uE001";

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

function guessExtension(mime: string, filename = ""): string {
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

function normalizeForLooseMatch(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function attachmentSignature(attachments: StoredAttachmentMeta[]): string {
  if (!attachments || attachments.length === 0) return "";
  return attachments
    .map((a) => a.sha256 || a.relpath || a.alt || "")
    .filter(Boolean)
    .sort()
    .join(",");
}

function looseMatchKey(msg: { role: string; content_md: string; attachments: StoredAttachmentMeta[] }): string {
  return `${msg.role}::${normalizeForLooseMatch(msg.content_md)}::${attachmentSignature(msg.attachments)}`;
}

function isPrefixContinuation(older: string, newer: string): boolean {
  const a = normalizeForLooseMatch(older);
  const b = normalizeForLooseMatch(newer);
  if (a.length < 4 || b.length <= a.length) return false;
  return b.startsWith(a);
}

function parseIsoMs(iso: string | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function toStoredMessage(row: Record<string, unknown>): StoredMessage {
  const prevVers = parseJsonSafe<MessageVersion[]>(row.previous_versions_json, []);
  const citations = sanitizeCitations(parseJsonSafe<CitationItem[]>(row.citations_json, []));
  const sensitiveTags = parseJsonSafe<string[]>(row.sensitive_tags_json, []).filter(
    (t): t is string => typeof t === "string" && Boolean(t)
  );
  const firstSeen = String(row.first_seen_at || row.created_at || "");
  const msg: StoredMessage = {
    seq: Number(row.seq ?? 0),
    role: String(row.role ?? "assistant"),
    speaker: String(row.speaker ?? ""),
    content_md: String(row.content_md ?? ""),
    created_at: String(row.created_at ?? ""),
    first_seen_at: firstSeen,
    last_seen_at: String(row.last_seen_at || firstSeen || ""),
    timestamp_source: row.timestamp_source === "captured" ? "captured" : "source",
    attachments: parseJsonSafe<StoredAttachmentMeta[]>(row.attachments_json, []),
    msg_hash: String(row.msg_hash ?? ""),
  };
  if (row.platform_msg_id) msg.platform_msg_id = String(row.platform_msg_id);
  if (row.model_name) msg.model_name = String(row.model_name);
  if (citations.length > 0) msg.citations = citations;
  if (sensitiveTags.length > 0) msg.sensitive_tags = sensitiveTags;
  const strikes = Number(row.missing_strikes || 0);
  if (strikes > 0) msg.missing_strikes = strikes;
  const partialStrikes = Number(row.partial_missing_strikes || 0);
  if (partialStrikes > 0) msg.partial_missing_strikes = partialStrikes;
  if (strikes > 0 || partialStrikes > 0) msg.pending_deletion = true;
  if (row.edited_at) msg.edited_at = String(row.edited_at);
  if (prevVers.length > 0) msg.previous_versions = prevVers;
  return msg;
}

function toDeletedMessage(row: Record<string, unknown>): DeletedMessageRecord {
  return {
    ...toStoredMessage(row),
    deleted_at: String(row.deleted_at ?? ""),
  };
}

export class ArchiveStorage {
  archive_dir: string;
  assets_dir: string;
  imports_raw_dir: string;
  audit_log_path: string;
  db_path: string;
  convert_images_to_webp: boolean;
  keep_original_images: boolean;
  webp_quality: number;
  save_raw_json: boolean;
  schema_version: number;
  is_read_only: boolean;
  lastIntegrityCheck: IntegrityCheckResult;

  private db: DatabaseSync;
  private skip_audit_log_write: boolean;

  constructor(options?: {
    archive_dir?: string;
    db_path?: string;
    convert_images_to_webp?: boolean;
    keep_original_images?: boolean;
    webp_quality?: number;
    save_raw_json?: boolean;
    skip_readme_write?: boolean;
    skip_audit_log_write?: boolean;
    skip_startup_integrity_check?: boolean;
    read_only?: boolean;
  }) {
    this.archive_dir = path.resolve(options?.archive_dir || path.resolve(process.cwd(), "AI_Archive"));
    this.assets_dir = path.join(this.archive_dir, "_assets");
    this.imports_raw_dir = path.join(this.archive_dir, "_imports_raw");
    this.audit_log_path = path.join(this.archive_dir, "_audit_events.jsonl");
    this.db_path = path.resolve(options?.db_path || path.join(this.archive_dir, "archive.db"));
    this.schema_version = ARCHIVE_SCHEMA_VERSION;
    this.is_read_only = Boolean(options?.read_only);
    this.skip_audit_log_write = this.is_read_only || Boolean(options?.skip_audit_log_write);

    this.convert_images_to_webp = options?.convert_images_to_webp ?? true;
    this.keep_original_images = options?.keep_original_images ?? true;
    this.webp_quality = options?.webp_quality ?? 88;
    this.save_raw_json = options?.save_raw_json ?? true;

    const getDbSize = (): number => {
      try {
        return fs.statSync(this.db_path).size;
      } catch {
        return 0;
      }
    };

    if (this.is_read_only) {
      if (!fs.existsSync(this.db_path)) {
        throw new Error(`找不到封存資料庫：${this.db_path}`);
      }
      this.db = new DatabaseSync(this.db_path, { readOnly: true });
      this.db.exec("PRAGMA busy_timeout=5000;");
      this.lastIntegrityCheck = {
        ok: true,
        messages: ["skipped"],
        checked_at: utcNowIso(),
        db_size_bytes: getDbSize(),
      };
      return;
    }

    fs.mkdirSync(this.archive_dir, { recursive: true });
    fs.mkdirSync(this.assets_dir, { recursive: true });
    fs.mkdirSync(path.dirname(this.db_path), { recursive: true });

    this.db = new DatabaseSync(this.db_path);
    this.initDb();
    this.lastIntegrityCheck = options?.skip_startup_integrity_check
      ? {
          ok: true,
          messages: ["skipped"],
          checked_at: utcNowIso(),
          db_size_bytes: getDbSize(),
        }
      : this.checkStartupIntegrity();

    if (!this.skip_audit_log_write) {
      this.backfillAuditLogIfNeeded();
    }

    if (!options?.skip_readme_write) {
      ensureFutureMeReadme(this.archive_dir);
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // ignore if already closed
    }
  }

  private checkStartupIntegrity(): IntegrityCheckResult {
    const checkedAt = utcNowIso();
    let dbSize = 0;
    try {
      dbSize = fs.statSync(this.db_path).size;
    } catch {
      dbSize = 0;
    }
    const STARTUP_FULL_CHECK_MAX_BYTES = 64 * 1024 * 1024;
    if (dbSize <= STARTUP_FULL_CHECK_MAX_BYTES) {
      return this.checkIntegrity();
    }
    try {
      this.db.prepare("SELECT COUNT(*) AS cnt FROM sqlite_master").get();
      const result: IntegrityCheckResult = {
        ok: true,
        messages: ["ok (startup quick-check; click 立即檢查完整性 for full PRAGMA integrity_check)"],
        checked_at: checkedAt,
        db_size_bytes: dbSize,
      };
      this.lastIntegrityCheck = result;
      return result;
    } catch (err) {
      const result: IntegrityCheckResult = {
        ok: false,
        messages: [err instanceof Error ? err.message : String(err)],
        checked_at: checkedAt,
        db_size_bytes: dbSize,
      };
      this.lastIntegrityCheck = result;
      return result;
    }
  }

  checkIntegrity(): IntegrityCheckResult {
    const checkedAt = utcNowIso();
    let dbSize = 0;
    try {
      dbSize = fs.statSync(this.db_path).size;
    } catch {
      dbSize = 0;
    }
    try {
      const rows = this.db.prepare("PRAGMA integrity_check;").all() as Array<Record<string, unknown>>;
      const messages = rows.map((r) => String(Object.values(r)[0] ?? "")).filter(Boolean);
      const ok = messages.length === 1 && messages[0].toLowerCase() === "ok";
      const result: IntegrityCheckResult = {
        ok,
        messages: messages.length > 0 ? messages : ["unknown"],
        checked_at: checkedAt,
        db_size_bytes: dbSize,
      };
      this.lastIntegrityCheck = result;
      return result;
    } catch (err) {
      const result: IntegrityCheckResult = {
        ok: false,
        messages: [err instanceof Error ? err.message : String(err)],
        checked_at: checkedAt,
        db_size_bytes: dbSize,
      };
      this.lastIntegrityCheck = result;
      return result;
    }
  }

  /**
   * Creates an online WAL-safe SQLite snapshot at snapshotPath via VACUUM INTO.
   */
  createVacuumSnapshot(snapshotPath: string): void {
    const escapedSnapshotPath = path.resolve(snapshotPath).replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escapedSnapshotPath}';`);
  }

  private initDb(): void {
    this.db.exec("PRAGMA busy_timeout=5000;");
    this.db.exec("PRAGMA journal_mode=WAL;");
    this.db.exec("PRAGMA synchronous=NORMAL;");
    this.db.exec("PRAGMA cache_size=-65536;");
    this.db.exec("PRAGMA temp_store=MEMORY;");
    this.db.exec("PRAGMA foreign_keys=ON;");

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS conversations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        platform TEXT NOT NULL,
        account_id TEXT NOT NULL DEFAULT 'default',
        external_id TEXT NOT NULL,
        title TEXT NOT NULL,
        url TEXT DEFAULT '',
        source_type TEXT DEFAULT 'web',
        model_name TEXT NOT NULL DEFAULT '',
        system_prompt TEXT NOT NULL DEFAULT '',
        custom_instructions TEXT NOT NULL DEFAULT '',
        project_name TEXT NOT NULL DEFAULT '',
        model_params_json TEXT NOT NULL DEFAULT '{}',
        has_sensitive INTEGER NOT NULL DEFAULT 0,
        sensitive_types_json TEXT NOT NULL DEFAULT '[]',
        branches_json TEXT NOT NULL DEFAULT '[]',
        related_conversation_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL DEFAULT '',
        sidebar_missing_strikes INTEGER NOT NULL DEFAULT 0,
        is_deleted INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT NOT NULL DEFAULT '',
        message_count INTEGER DEFAULT 0,
        deleted_message_count INTEGER DEFAULT 0,
        folder_relpath TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        UNIQUE(platform, account_id, external_id)
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        speaker TEXT NOT NULL DEFAULT '',
        content_md TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT '',
        taipei_date TEXT NOT NULL DEFAULT '',
        first_seen_at TEXT NOT NULL DEFAULT '',
        last_seen_at TEXT NOT NULL DEFAULT '',
        timestamp_source TEXT NOT NULL DEFAULT 'source',
        platform_msg_id TEXT NOT NULL DEFAULT '',
        model_name TEXT NOT NULL DEFAULT '',
        citations_json TEXT NOT NULL DEFAULT '[]',
        sensitive_tags_json TEXT NOT NULL DEFAULT '[]',
        missing_strikes INTEGER NOT NULL DEFAULT 0,
        partial_missing_strikes INTEGER NOT NULL DEFAULT 0,
        edited_at TEXT NOT NULL DEFAULT '',
        previous_versions_json TEXT NOT NULL DEFAULT '[]',
        is_deleted INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT NOT NULL DEFAULT '',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        msg_hash TEXT NOT NULL,
        FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_messages_conv
        ON messages(conversation_id, is_deleted, seq);

      CREATE TABLE IF NOT EXISTS assets (
        sha256 TEXT PRIMARY KEY,
        relpath TEXT NOT NULL,
        thumb_relpath TEXT NOT NULL DEFAULT '',
        original_mime TEXT DEFAULT '',
        stored_mime TEXT DEFAULT '',
        width INTEGER DEFAULT 0,
        height INTEGER DEFAULT 0,
        size_bytes INTEGER DEFAULT 0,
        ocr_text TEXT NOT NULL DEFAULT '',
        ocr_status TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL DEFAULT '',
        conversation_id INTEGER NOT NULL,
        platform TEXT NOT NULL,
        account_id TEXT NOT NULL DEFAULT 'default',
        conversation_title TEXT NOT NULL,
        role TEXT DEFAULT '',
        speaker TEXT DEFAULT '',
        seq INTEGER DEFAULT -1,
        content_preview TEXT DEFAULT '',
        previous_content TEXT DEFAULT '',
        new_content TEXT DEFAULT ''
      );

      CREATE INDEX IF NOT EXISTS idx_audit_conv ON audit_events(conversation_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_type ON audit_events(event_type, id DESC);

      CREATE TABLE IF NOT EXISTS schema_meta (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS raw_imports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        platform TEXT NOT NULL,
        account_id TEXT NOT NULL DEFAULT 'default',
        original_filename TEXT NOT NULL,
        vault_relpath TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        imported_at TEXT NOT NULL,
        created_count INTEGER NOT NULL DEFAULT 0,
        updated_count INTEGER NOT NULL DEFAULT 0,
        unchanged_count INTEGER NOT NULL DEFAULT 0,
        skipped_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_raw_imports_plat ON raw_imports(platform, imported_at DESC);

      CREATE TABLE IF NOT EXISTS maintenance_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_type TEXT NOT NULL,
        status TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        details_json TEXT NOT NULL DEFAULT '{}',
        ran_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_maint_type ON maintenance_runs(task_type, id DESC);

      CREATE TABLE IF NOT EXISTS adapter_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        platform TEXT NOT NULL,
        account_id TEXT NOT NULL DEFAULT 'default',
        event_type TEXT NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        url TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        recorded_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_adapter_events_plat ON adapter_events(platform, recorded_at DESC);

      CREATE TABLE IF NOT EXISTS life_stages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        start_date TEXT NOT NULL,
        end_date TEXT NOT NULL,
        color TEXT NOT NULL DEFAULT '#3b82f6',
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS people (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        display_name TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        is_self INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS person_aliases (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        person_id INTEGER NOT NULL,
        platform TEXT NOT NULL,
        speaker_name TEXT NOT NULL,
        UNIQUE(platform, speaker_name),
        FOREIGN KEY(person_id) REFERENCES people(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_person_aliases_pid ON person_aliases(person_id);

      CREATE TABLE IF NOT EXISTS fts_row_map (
        conversation_id INTEGER PRIMARY KEY,
        fts_rowid INTEGER NOT NULL DEFAULT 0,
        trigram_rowid INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS conversation_embeddings (
        conversation_id INTEGER PRIMARY KEY,
        model TEXT NOT NULL,
        vector_json TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_conv_active_updated
        ON conversations(is_deleted, updated_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_conv_all_updated
        ON conversations(updated_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_conv_plat_updated
        ON conversations(is_deleted, platform, updated_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_conv_plat_acct_updated
        ON conversations(is_deleted, platform, account_id, updated_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_conv_sens_updated
        ON conversations(is_deleted, has_sensitive, updated_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_conv_stats_cover
        ON conversations(is_deleted, has_sensitive, platform, account_id, source_type, message_count, deleted_message_count, last_seen_at, updated_at);
      CREATE INDEX IF NOT EXISTS idx_conv_account
        ON conversations(account_id);
      CREATE INDEX IF NOT EXISTS idx_messages_stats
        ON messages(is_deleted, role, conversation_id, LENGTH(content_md));
      CREATE INDEX IF NOT EXISTS idx_messages_weekly
        ON messages(is_deleted, COALESCE(NULLIF(first_seen_at, ''), created_at), conversation_id, created_at, first_seen_at, timestamp_source);
      CREATE INDEX IF NOT EXISTS idx_messages_speaker_stats
        ON messages(is_deleted, speaker, conversation_id, created_at, first_seen_at);
      CREATE INDEX IF NOT EXISTS idx_assets_size
        ON assets(size_bytes);
    `);

    this.migrateColumnsIfNeeded();
    this.ensureSchemaVersion();
    this.ensureFtsTable();
  }

  private ensureSchemaVersion(): void {
    const existingRows = this.db
      .prepare("SELECT version FROM schema_meta")
      .all() as Array<{ version: number }>;
    const applied = new Set(existingRows.map((r) => Number(r.version)));
    const userVerRow = this.db.prepare("PRAGMA user_version").get() as
      | { user_version?: number }
      | undefined;
    const allMigrationsApplied = SCHEMA_MIGRATIONS.every((m) => applied.has(m.version));
    if (allMigrationsApplied && Number(userVerRow?.user_version || 0) === ARCHIVE_SCHEMA_VERSION) {
      return;
    }
    const now = utcNowIso();
    const ins = this.db.prepare(
      "INSERT OR IGNORE INTO schema_meta (version, applied_at, summary) VALUES (?, ?, ?)"
    );
    for (const m of SCHEMA_MIGRATIONS) {
      if (!applied.has(m.version)) {
        ins.run(m.version, now, m.summary);
      }
    }
    this.db.exec(`PRAGMA user_version = ${ARCHIVE_SCHEMA_VERSION};`);
  }

  private migrateColumnsIfNeeded(): void {
    const convCols = new Set(
      (this.db.prepare("PRAGMA table_info(conversations)").all() as Array<Record<string, unknown>>).map(
        (r) => String(r.name)
      )
    );
    const convMigrations: Array<[string, string]> = [
      ["account_id", "ALTER TABLE conversations ADD COLUMN account_id TEXT NOT NULL DEFAULT 'default';"],
      ["model_name", "ALTER TABLE conversations ADD COLUMN model_name TEXT NOT NULL DEFAULT '';"],
      ["system_prompt", "ALTER TABLE conversations ADD COLUMN system_prompt TEXT NOT NULL DEFAULT '';"],
      ["custom_instructions", "ALTER TABLE conversations ADD COLUMN custom_instructions TEXT NOT NULL DEFAULT '';"],
      ["project_name", "ALTER TABLE conversations ADD COLUMN project_name TEXT NOT NULL DEFAULT '';"],
      ["model_params_json", "ALTER TABLE conversations ADD COLUMN model_params_json TEXT NOT NULL DEFAULT '{}';"],
      ["has_sensitive", "ALTER TABLE conversations ADD COLUMN has_sensitive INTEGER NOT NULL DEFAULT 0;"],
      ["sensitive_types_json", "ALTER TABLE conversations ADD COLUMN sensitive_types_json TEXT NOT NULL DEFAULT '[]';"],
      ["branches_json", "ALTER TABLE conversations ADD COLUMN branches_json TEXT NOT NULL DEFAULT '[]';"],
      ["last_seen_at", "ALTER TABLE conversations ADD COLUMN last_seen_at TEXT NOT NULL DEFAULT '';"],
      ["sidebar_missing_strikes", "ALTER TABLE conversations ADD COLUMN sidebar_missing_strikes INTEGER NOT NULL DEFAULT 0;"],
      ["is_deleted", "ALTER TABLE conversations ADD COLUMN is_deleted INTEGER NOT NULL DEFAULT 0;"],
      ["deleted_at", "ALTER TABLE conversations ADD COLUMN deleted_at TEXT NOT NULL DEFAULT '';"],
      ["deleted_message_count", "ALTER TABLE conversations ADD COLUMN deleted_message_count INTEGER DEFAULT 0;"],
      [
        "related_conversation_ids_json",
        "ALTER TABLE conversations ADD COLUMN related_conversation_ids_json TEXT NOT NULL DEFAULT '[]';",
      ],
    ];
    for (const [col, sql] of convMigrations) {
      if (!convCols.has(col)) this.db.exec(sql);
    }

    const msgCols = new Set(
      (this.db.prepare("PRAGMA table_info(messages)").all() as Array<Record<string, unknown>>).map(
        (r) => String(r.name)
      )
    );
    const msgMigrations: Array<[string, string]> = [
      ["speaker", "ALTER TABLE messages ADD COLUMN speaker TEXT NOT NULL DEFAULT '';"],
      ["taipei_date", "ALTER TABLE messages ADD COLUMN taipei_date TEXT NOT NULL DEFAULT '';"],
      ["first_seen_at", "ALTER TABLE messages ADD COLUMN first_seen_at TEXT NOT NULL DEFAULT '';"],
      ["last_seen_at", "ALTER TABLE messages ADD COLUMN last_seen_at TEXT NOT NULL DEFAULT '';"],
      ["timestamp_source", "ALTER TABLE messages ADD COLUMN timestamp_source TEXT NOT NULL DEFAULT 'source';"],
      ["platform_msg_id", "ALTER TABLE messages ADD COLUMN platform_msg_id TEXT NOT NULL DEFAULT '';"],
      ["model_name", "ALTER TABLE messages ADD COLUMN model_name TEXT NOT NULL DEFAULT '';"],
      ["citations_json", "ALTER TABLE messages ADD COLUMN citations_json TEXT NOT NULL DEFAULT '[]';"],
      ["sensitive_tags_json", "ALTER TABLE messages ADD COLUMN sensitive_tags_json TEXT NOT NULL DEFAULT '[]';"],
      ["missing_strikes", "ALTER TABLE messages ADD COLUMN missing_strikes INTEGER NOT NULL DEFAULT 0;"],
      ["partial_missing_strikes", "ALTER TABLE messages ADD COLUMN partial_missing_strikes INTEGER NOT NULL DEFAULT 0;"],
      ["edited_at", "ALTER TABLE messages ADD COLUMN edited_at TEXT NOT NULL DEFAULT '';"],
      ["previous_versions_json", "ALTER TABLE messages ADD COLUMN previous_versions_json TEXT NOT NULL DEFAULT '[]';"],
      ["is_deleted", "ALTER TABLE messages ADD COLUMN is_deleted INTEGER NOT NULL DEFAULT 0;"],
      ["deleted_at", "ALTER TABLE messages ADD COLUMN deleted_at TEXT NOT NULL DEFAULT '';"],
    ];
    for (const [col, sql] of msgMigrations) {
      if (!msgCols.has(col)) this.db.exec(sql);
    }

    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_messages_taipei_date ON messages(is_deleted, taipei_date, conversation_id, created_at, seq);"
    );

    const assetCols = new Set(
      (this.db.prepare("PRAGMA table_info(assets)").all() as Array<Record<string, unknown>>).map(
        (r) => String(r.name)
      )
    );
    if (!assetCols.has("thumb_relpath")) {
      this.db.exec("ALTER TABLE assets ADD COLUMN thumb_relpath TEXT NOT NULL DEFAULT '';");
    }
    if (!assetCols.has("ocr_text")) {
      this.db.exec("ALTER TABLE assets ADD COLUMN ocr_text TEXT NOT NULL DEFAULT '';");
    }
    if (!assetCols.has("ocr_status")) {
      this.db.exec("ALTER TABLE assets ADD COLUMN ocr_status TEXT NOT NULL DEFAULT '';");
    }

    const peopleCols = new Set(
      (this.db.prepare("PRAGMA table_info(people)").all() as Array<Record<string, unknown>>).map(
        (r) => String(r.name)
      )
    );
    if (!peopleCols.has("is_self")) {
      this.db.exec("ALTER TABLE people ADD COLUMN is_self INTEGER NOT NULL DEFAULT 0;");
    }

    const evCols = new Set(
      (this.db.prepare("PRAGMA table_info(audit_events)").all() as Array<Record<string, unknown>>).map(
        (r) => String(r.name)
      )
    );
    if (!evCols.has("last_seen_at")) {
      this.db.exec("ALTER TABLE audit_events ADD COLUMN last_seen_at TEXT NOT NULL DEFAULT '';");
    }

    // Linear primary-key cursor backfill of messages.taipei_date for pre-v4 databases
    const hasBlankTaipeiDate = this.db
      .prepare("SELECT 1 FROM messages WHERE taipei_date = '' LIMIT 1")
      .get();
    if (hasBlankTaipeiDate) {
      const selectBlank = this.db.prepare(
        `SELECT m.id, m.created_at, m.first_seen_at, c.created_at AS conv_created_at
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE m.id > ? AND m.taipei_date = ''
         ORDER BY m.id ASC
         LIMIT 2000`
      );
      const updateDate = this.db.prepare("UPDATE messages SET taipei_date = ? WHERE id = ?");
      let lastId = 0;
      while (true) {
        const batch = selectBlank.all(lastId) as Array<Record<string, unknown>>;
        if (batch.length === 0) break;
        this.db.exec("BEGIN IMMEDIATE;");
        try {
          for (const r of batch) {
            const effTs = String(r.created_at || r.first_seen_at || r.conv_created_at || "");
            const td = toTaipeiDate(effTs) || "0000-00-00";
            updateDate.run(td, Number(r.id));
          }
          this.db.exec("COMMIT;");
        } catch (err) {
          this.db.exec("ROLLBACK;");
          throw err;
        }
        lastId = Number(batch[batch.length - 1].id);
        if (batch.length < 2000) break;
      }
    }
  }

  private ensureFtsTable(): void {
    const ftsRow = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='conversations_fts'")
      .get() as Record<string, unknown> | undefined;
    const ftsSql = ftsRow ? String(ftsRow.sql || "") : "";
    const needsMainRebuild = !ftsRow || !ftsSql.includes("account_id");

    const trigramRow = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='conversations_fts_trigram'")
      .get() as Record<string, unknown> | undefined;
    const trigramSql = trigramRow ? String(trigramRow.sql || "") : "";
    const needsTrigramRebuild = !trigramRow || !trigramSql.includes("trigram");

    if (!needsMainRebuild && !needsTrigramRebuild) return;

    if (needsMainRebuild) {
      if (ftsRow) {
        this.db.exec("DROP TABLE conversations_fts;");
      }
      this.db.exec(`
        CREATE VIRTUAL TABLE conversations_fts USING fts5(
          conversation_id UNINDEXED,
          platform,
          account_id,
          title,
          full_text,
          tokenize='unicode61'
        );
      `);
    }

    if (needsTrigramRebuild) {
      if (trigramRow) {
        this.db.exec("DROP TABLE conversations_fts_trigram;");
      }
      this.db.exec(`
        CREATE VIRTUAL TABLE conversations_fts_trigram USING fts5(
          conversation_id UNINDEXED,
          platform,
          account_id,
          title,
          full_text,
          tokenize='trigram'
        );
      `);
    }

    const convs = this.db
      .prepare("SELECT id, platform, account_id, title, system_prompt, branches_json FROM conversations")
      .all() as Array<Record<string, unknown>>;
    const getMsgs = this.db.prepare(
      "SELECT content_md FROM messages WHERE conversation_id = ? ORDER BY is_deleted ASC, seq ASC"
    );
    const insFts = needsMainRebuild
      ? this.db.prepare(
          "INSERT INTO conversations_fts (rowid, conversation_id, platform, account_id, title, full_text) VALUES (?, ?, ?, ?, ?, ?)"
        )
      : null;
    const insTrigram = needsTrigramRebuild
      ? this.db.prepare(
          "INSERT INTO conversations_fts_trigram (rowid, conversation_id, platform, account_id, title, full_text) VALUES (?, ?, ?, ?, ?, ?)"
        )
      : null;
    const upsertMap = this.db.prepare(
      `INSERT INTO fts_row_map (conversation_id, fts_rowid, trigram_rowid)
       VALUES (?, ?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET
         fts_rowid = CASE WHEN excluded.fts_rowid > 0 THEN excluded.fts_rowid ELSE fts_row_map.fts_rowid END,
         trigram_rowid = CASE WHEN excluded.trigram_rowid > 0 THEN excluded.trigram_rowid ELSE fts_row_map.trigram_rowid END`
    );
    for (const c of convs) {
      const convId = Number(c.id);
      const msgs = getMsgs.all(convId) as Array<Record<string, unknown>>;
      const branches = sanitizeBranches(parseJsonSafe<ConversationBranch[]>(c.branches_json, []));
      const branchTexts = branches.flatMap((b) => b.messages.map((bm) => bm.content_md));
      const safeTitle = stripSnippetSentinels(String(c.title || ""));
      const fullText = stripSnippetSentinels(
        [
          String(c.system_prompt || ""),
          ...msgs.map((m) => String(m.content_md || "")),
          ...branchTexts,
        ]
          .filter(Boolean)
          .join("\n\n")
      );
      if (insFts) {
        insFts.run(convId, convId, String(c.platform), String(c.account_id), safeTitle, fullText);
      }
      if (insTrigram) {
        insTrigram.run(convId, convId, String(c.platform), String(c.account_id), safeTitle, fullText);
      }
      upsertMap.run(convId, needsMainRebuild ? convId : 0, needsTrigramRebuild ? convId : 0);
    }
  }

  private backfillAuditLogIfNeeded(): void {
    try {
      if (fs.existsSync(this.audit_log_path)) return;
      const rows = this.db
        .prepare(
          `SELECT e.event_type, e.occurred_at, e.recorded_at, e.last_seen_at,
                  e.platform, e.account_id, COALESCE(c.external_id, '') AS external_id,
                  e.conversation_title, e.role, e.speaker, e.seq,
                  e.content_preview, e.previous_content, e.new_content
           FROM audit_events e
           LEFT JOIN conversations c ON c.id = e.conversation_id
           ORDER BY e.id ASC`
        )
        .all() as Array<Record<string, unknown>>;
      if (rows.length === 0) return;
      const lines = rows.map((r) =>
        JSON.stringify({
          schema_version: ARCHIVE_SCHEMA_VERSION,
          event_type: String(r.event_type || ""),
          occurred_at: String(r.occurred_at || ""),
          recorded_at: String(r.recorded_at || ""),
          last_seen_at: String(r.last_seen_at || ""),
          platform: String(r.platform || ""),
          account_id: String(r.account_id || "default"),
          external_id: String(r.external_id || ""),
          conversation_title: String(r.conversation_title || ""),
          role: String(r.role || ""),
          speaker: String(r.speaker || ""),
          seq: Number(r.seq ?? -1),
          content_preview: String(r.content_preview || ""),
          previous_content: String(r.previous_content || ""),
          new_content: String(r.new_content || ""),
        } satisfies PersistedAuditEvent)
      );
      fs.writeFileSync(this.audit_log_path, `${lines.join("\n")}\n`, "utf8");
    } catch {
      // Non-fatal if archive_dir is temporarily read-only
    }
  }

  private recordEvent(event: Omit<AuditEvent, "id" | "recorded_at">): void {
    const recordedAt = utcNowIso();
    this.db
      .prepare(
        `INSERT INTO audit_events
        (event_type, occurred_at, recorded_at, last_seen_at, conversation_id, platform, account_id, conversation_title, role, speaker, seq, content_preview, previous_content, new_content)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        event.event_type,
        event.occurred_at,
        recordedAt,
        event.last_seen_at || "",
        event.conversation_id,
        event.platform,
        event.account_id,
        event.conversation_title,
        event.role || "",
        event.speaker || "",
        event.seq ?? -1,
        event.content_preview || "",
        event.previous_content || "",
        event.new_content || ""
      );

    if (!this.skip_audit_log_write) {
      try {
        let externalId = "";
        if (event.conversation_id > 0) {
          const crow = this.db
            .prepare("SELECT external_id FROM conversations WHERE id = ?")
            .get(event.conversation_id) as Record<string, unknown> | undefined;
          if (crow?.external_id) externalId = String(crow.external_id);
        }
        const persisted: PersistedAuditEvent = {
          schema_version: ARCHIVE_SCHEMA_VERSION,
          event_type: event.event_type,
          occurred_at: event.occurred_at,
          recorded_at: recordedAt,
          last_seen_at: event.last_seen_at || "",
          platform: event.platform,
          account_id: event.account_id,
          external_id: externalId,
          conversation_title: event.conversation_title,
          role: event.role || "",
          speaker: event.speaker || "",
          seq: event.seq ?? -1,
          content_preview: event.content_preview || "",
          previous_content: event.previous_content || "",
          new_content: event.new_content || "",
        };
        fs.appendFileSync(this.audit_log_path, `${JSON.stringify(persisted)}\n`, "utf8");
      } catch {
        // Non-fatal if disk audit log cannot be appended
      }
    }
  }

  async storeAssetBytes(
    rawBytes: Buffer,
    mime = "image/png",
    filename = "",
    alt = ""
  ): Promise<StoredAttachmentMeta | null> {
    if (!rawBytes || rawBytes.length === 0) return null;

    // Always deduplicate by bit-exact original SHA-256 (A2)
    const digest = crypto.createHash("sha256").update(rawBytes).digest("hex");
    const existing = this.db
      .prepare(
        "SELECT sha256, relpath, thumb_relpath, original_mime, stored_mime, width, height, size_bytes FROM assets WHERE sha256 = ?"
      )
      .get(digest) as Record<string, unknown> | undefined;

    if (existing) {
      const thumbRel = String(existing.thumb_relpath || "");
      return {
        sha256: String(existing.sha256),
        relpath: String(existing.relpath),
        ...(thumbRel ? { thumb_relpath: thumbRel } : {}),
        mime: String(existing.stored_mime || mime),
        width: Number(existing.width || 0),
        height: Number(existing.height || 0),
        size_bytes: Number(existing.size_bytes || 0),
        alt: alt || filename || "image",
        deduplicated: true,
      };
    }

    let storedBytes = rawBytes;
    const sniffed = sniffMimeFromBytes(rawBytes);
    const originalMime =
      mime ||
      (filename ? guessMimeFromFilename(filename) : "") ||
      sniffed?.mime ||
      "application/octet-stream";
    let storedMime = originalMime;
    if (!storedMime || storedMime === "application/octet-stream") {
      storedMime = sniffed?.mime || "application/octet-stream";
    } else if (
      sniffed &&
      sniffed.mime !== "application/zip" &&
      storedMime !== sniffed.mime &&
      (storedMime.startsWith("image/") || storedMime.startsWith("audio/"))
    ) {
      storedMime = sniffed.mime;
    }
    let ext = guessExtension(storedMime, filename);
    let width = 0;
    let height = 0;
    let thumbRelpath = "";

    const isRasterImage =
      storedMime.startsWith("image/") &&
      storedMime !== "image/svg+xml";

    if (isRasterImage) {
      try {
        const meta = await sharp(rawBytes, { animated: true }).metadata();
        width = meta.width || 0;
        height = meta.height || 0;
        const isAnimated = (meta.pages || 1) > 1;
        const isConvertible =
          this.convert_images_to_webp &&
          !isAnimated &&
          storedMime !== "image/webp" &&
          storedMime !== "image/gif";

        if (isConvertible) {
          const webpBuf = await sharp(rawBytes)
            .webp({ quality: this.webp_quality, effort: 4 })
            .toBuffer();
          if (this.keep_original_images) {
            // A2: Preserve original bytes bit-for-bit; write WebP ONLY as a derived thumbnail
            if (webpBuf.length > 0) {
              const thumbsDir = path.join(this.assets_dir, "thumbs");
              fs.mkdirSync(thumbsDir, { recursive: true });
              const thumbFile = path.join(thumbsDir, `${digest}.webp`);
              if (!fs.existsSync(thumbFile)) {
                fs.writeFileSync(thumbFile, webpBuf);
              }
              thumbRelpath = `_assets/thumbs/${digest}.webp`;
            }
          } else if (webpBuf.length > 0 && webpBuf.length < rawBytes.length) {
            storedBytes = webpBuf;
            storedMime = "image/webp";
            ext = ".webp";
          }
        }
      } catch {
        // Keep original bytes if image metadata/conversion fails
      }
    }

    const subdir = path.join(this.assets_dir, digest.slice(0, 2));
    fs.mkdirSync(subdir, { recursive: true });
    const outFile = path.join(subdir, `${digest}${ext}`);
    if (!fs.existsSync(outFile)) {
      fs.writeFileSync(outFile, storedBytes);
    }

    const relpath = `_assets/${digest.slice(0, 2)}/${digest}${ext}`;
    const now = utcNowIso();

    this.db
      .prepare(
        `INSERT OR IGNORE INTO assets
        (sha256, relpath, thumb_relpath, original_mime, stored_mime, width, height, size_bytes, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        digest,
        relpath,
        thumbRelpath,
        originalMime,
        storedMime,
        width,
        height,
        storedBytes.length,
        now
      );

    return {
      sha256: digest,
      relpath,
      ...(thumbRelpath ? { thumb_relpath: thumbRelpath } : {}),
      mime: storedMime,
      width,
      height,
      size_bytes: storedBytes.length,
      alt: alt || filename || "image",
      deduplicated: false,
    };
  }

  async storeAssetDataUrl(
    dataUrl: string,
    filename = "",
    alt = ""
  ): Promise<StoredAttachmentMeta | null> {
    if (!dataUrl) return null;
    let mime = "image/png";
    let b64Part = dataUrl;
    if (dataUrl.startsWith("data:")) {
      const match = /^data:([^;]+);base64,([\s\S]*)$/.exec(dataUrl);
      if (!match) return null;
      mime = match[1].trim();
      b64Part = match[2];
    }
    try {
      const raw = Buffer.from(b64Part, "base64");
      if (raw.length === 0) return null;
      return await this.storeAssetBytes(raw, mime, filename, alt);
    } catch {
      return null;
    }
  }

  resolveAssetFile(assetPath: string): { filePath: string; mime: string } | null {
    let clean = assetPath.replace(/^\/+/, "");
    if (!clean || clean.includes("..")) return null;
    if (clean.startsWith("_assets/")) {
      clean = clean.slice("_assets/".length);
    }
    const target = path.resolve(this.assets_dir, clean);
    const rootResolved = path.resolve(this.assets_dir);
    if (!target.startsWith(rootResolved + path.sep) || !fs.existsSync(target)) {
      return null;
    }
    const rel = `_assets/${clean.replace(/\\/g, "/")}`;
    const row = this.db
      .prepare("SELECT stored_mime FROM assets WHERE relpath = ?")
      .get(rel) as Record<string, unknown> | undefined;
    const mime = row?.stored_mime ? String(row.stored_mime) : guessMimeFromFilename(target);
    return { filePath: target, mime };
  }

  async upsertConversation(params: UpsertConversationParams): Promise<UpsertResult> {
    if (this.is_read_only) throw new Error("ArchiveStorage is opened in read-only mode");
    const platformKey =
      (params.platform || "").toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") ||
      "unknown";
    const acctKey = sanitizeAccountId(params.account_id);
    const cleanTitle = (params.title || "Untitled Conversation").trim() || "Untitled Conversation";
    const url = sanitizeExternalUrl(params.url);
    const sourceType = params.source_type || "web";
    const extId =
      (params.external_id || "").trim() ||
      shortHash(`${platformKey}:${acctKey}:${cleanTitle}:${url}`, 16);

    const now = utcNowIso();
    const createdAt = params.created_at || now;
    const updatedAt = params.updated_at || now;

    const existingRow = this.db
      .prepare(
        "SELECT * FROM conversations WHERE platform = ? AND account_id = ? AND external_id = ?"
      )
      .get(platformKey, acctKey, extId) as Record<string, unknown> | undefined;

    let targetFolderRelpath: string;
    if (existingRow) {
      targetFolderRelpath = String(existingRow.folder_relpath);
    } else {
      const datePrefix = createdAt.length >= 10 ? createdAt.slice(0, 10) : now.slice(0, 10);
      const folderName = `${datePrefix}_${sanitizeFilename(cleanTitle)}_${shortHash(extId, 6)}`;
      targetFolderRelpath =
        acctKey === "default"
          ? `${platformKey}/${folderName}`
          : `${platformKey}/${acctKey}/${folderName}`;
    }

    const depth = targetFolderRelpath.split("/").filter(Boolean).length;
    const relPrefix = "../".repeat(depth);

    const normalizedMsgs: StoredMessage[] = [];
    for (const msg of params.messages || []) {
      const role = String(msg.role || "assistant").trim().toLowerCase();
      const speaker = String(msg.speaker || "").trim();
      let contentMd = String(msg.content ?? msg.content_md ?? "").trim();
      const rawCreated = String(msg.created_at || "").trim();
      const storedAttachments: StoredAttachmentMeta[] = [];

      for (const att of msg.attachments || []) {
        if (!att || typeof att !== "object") continue;
        let meta: StoredAttachmentMeta | null = null;
        if (att.data_url) {
          meta = await this.storeAssetDataUrl(att.data_url, att.filename || "", att.alt || "");
        } else if (att.raw_bytes) {
          meta = await this.storeAssetBytes(
            att.raw_bytes,
            att.mime || "",
            att.filename || "",
            att.alt || ""
          );
        } else if (att.local_path && fs.existsSync(att.local_path)) {
          const rawFile = fs.readFileSync(att.local_path);
          const fname = path.basename(att.local_path);
          meta = await this.storeAssetBytes(
            rawFile,
            att.mime || guessMimeFromFilename(fname),
            fname,
            att.alt || fname
          );
        } else if (att.relpath) {
          meta = {
            sha256: att.sha256 || "",
            relpath: att.relpath,
            mime: att.mime || "image/png",
            width: 0,
            height: 0,
            size_bytes: 0,
            alt: att.alt || "image",
          };
        }
        if (meta) {
          const origUrl = att.original_url || "";
          if (origUrl && contentMd.includes(origUrl)) {
            contentMd = contentMd.split(origUrl).join(`${relPrefix}${meta.relpath}`);
          }
          storedAttachments.push(meta);
        }
      }

      if (!contentMd && storedAttachments.length === 0) continue;

      const msgHash = shortHash(
        JSON.stringify({
          attachments: storedAttachments.map((a) => a.sha256 || a.relpath),
          content_md: contentMd,
          role,
          speaker,
        }),
        16
      );

      // Determine timestamp_source: explicit DOM/import source > captured fallback
      let timestampSource: "source" | "captured";
      if (!rawCreated) {
        timestampSource = "captured";
      } else if (msg.timestamp_source === "source" || msg.timestamp_source === "captured") {
        timestampSource = msg.timestamp_source;
      } else {
        timestampSource = sourceType === "web" || sourceType === "web_captured" ? "captured" : "source";
      }

      const modelName = String(msg.model_name || "").trim().slice(0, 120);
      const citations = sanitizeCitations(msg.citations);
      const sensitiveTags = detectSensitivePatterns(contentMd);

      normalizedMsgs.push({
        seq: normalizedMsgs.length,
        role,
        speaker,
        content_md: contentMd,
        created_at: rawCreated || now,
        first_seen_at: now,
        last_seen_at: now,
        timestamp_source: timestampSource,
        ...(msg.platform_msg_id ? { platform_msg_id: String(msg.platform_msg_id).trim() } : {}),
        ...(modelName ? { model_name: modelName } : {}),
        ...(citations.length > 0 ? { citations } : {}),
        ...(sensitiveTags.length > 0 ? { sensitive_tags: sensitiveTags } : {}),
        attachments: storedAttachments,
        msg_hash: msgHash,
      });
    }

    if (normalizedMsgs.length === 0) {
      return { status: "skipped", reason: "no_messages" };
    }

    const incomingModelName = String(params.model_name || "").trim().slice(0, 120);
    const incomingSystemPrompt = String(params.system_prompt || "").trim();
    const incomingCustomInstructions = String(params.custom_instructions || "").trim();
    const incomingProjectName = String(params.project_name || "").trim().slice(0, 160);
    const incomingModelParams = sanitizeModelParams(params.model_params);
    const incomingBranches = sanitizeBranches(params.branches);

    const existingModelName = existingRow ? String(existingRow.model_name || "") : "";
    const existingSystemPrompt = existingRow ? String(existingRow.system_prompt || "") : "";
    const existingCustomInstructions = existingRow ? String(existingRow.custom_instructions || "") : "";
    const existingProjectName = existingRow ? String(existingRow.project_name || "") : "";
    const existingModelParams = existingRow
      ? sanitizeModelParams(parseJsonSafe<Record<string, unknown>>(existingRow.model_params_json, {}))
      : {};
    const existingBranches = existingRow
      ? sanitizeBranches(parseJsonSafe<ConversationBranch[]>(existingRow.branches_json, []))
      : [];

    const inferredModelFromMsgs =
      normalizedMsgs.find((m) => m.model_name)?.model_name || "";
    const mergedModelName = incomingModelName || existingModelName || inferredModelFromMsgs;
    const mergedSystemPrompt = incomingSystemPrompt || existingSystemPrompt;
    const mergedCustomInstructions = incomingCustomInstructions || existingCustomInstructions;
    const mergedProjectName = incomingProjectName || existingProjectName;
    const mergedModelParams = {
      ...existingModelParams,
      ...incomingModelParams,
    };
    const mergedBranches =
      incomingBranches.length > 0 ? incomingBranches : existingBranches;

    const collectSensitiveTypes = (
      active: StoredMessage[],
      deleted: DeletedMessageRecord[],
      branches: ConversationBranch[],
      sysPrompt: string,
      custInstr: string
    ): string[] => {
      const tags = new Set<string>();
      for (const m of active) {
        for (const t of m.sensitive_tags || []) tags.add(t);
      }
      for (const dm of deleted) {
        for (const t of dm.sensitive_tags || []) tags.add(t);
      }
      for (const b of branches) {
        for (const bm of b.messages) {
          for (const t of bm.sensitive_tags || []) tags.add(t);
        }
      }
      for (const t of detectSensitivePatterns(sysPrompt)) tags.add(t);
      for (const t of detectSensitivePatterns(custInstr)) tags.add(t);
      return Array.from(tags).sort();
    };

    const computeContentHash = (
      msgs: StoredMessage[],
      meta: {
        modelName: string;
        systemPrompt: string;
        customInstructions: string;
        projectName: string;
        modelParams: Record<string, string | number | boolean>;
        branches: ConversationBranch[];
      }
    ) =>
      shortHash(
        JSON.stringify({
          title: cleanTitle,
          account_id: acctKey,
          model_name: meta.modelName,
          system_prompt: meta.systemPrompt,
          custom_instructions: meta.customInstructions,
          project_name: meta.projectName,
          model_params: meta.modelParams,
          branches_count: meta.branches.length,
          branches_ids: meta.branches.map((b) => `${b.branch_id}:${b.messages.length}`),
          msgs: msgs.map(
            (m) =>
              `${m.msg_hash}:${m.missing_strikes || 0}:${m.partial_missing_strikes || 0}:${m.model_name || ""}:${(m.citations || []).length}`
          ),
        }),
        24
      );

    const metaBundle = {
      modelName: mergedModelName,
      systemPrompt: mergedSystemPrompt,
      customInstructions: mergedCustomInstructions,
      projectName: mergedProjectName,
      modelParams: mergedModelParams,
      branches: mergedBranches,
    };
    const incomingContentHash = computeContentHash(normalizedMsgs, metaBundle);

    // Fast path: identical content hash, not deleted, no pending strikes, and no timestamp upgrades needed
    if (
      existingRow &&
      String(existingRow.content_hash) === incomingContentHash &&
      Number(existingRow.is_deleted || 0) === 0
    ) {
      const convIdFast = Number(existingRow.id);
      const pendingStrikesRow = this.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = ? AND is_deleted = 0 AND (missing_strikes > 0 OR partial_missing_strikes > 0)"
        )
        .get(convIdFast) as Record<string, unknown>;
      const hasPendingStrikes = Number(pendingStrikesRow?.cnt || 0) > 0;

      const incomingHasSourceTs = normalizedMsgs.some((m) => m.timestamp_source === "source");
      let needsTsEnrichment = false;
      if (incomingHasSourceTs) {
        const existingCaptured = this.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = ? AND is_deleted = 0 AND timestamp_source = 'captured'"
          )
          .get(convIdFast) as Record<string, unknown>;
        needsTsEnrichment = Number(existingCaptured?.cnt || 0) > 0;
      }

      if (!hasPendingStrikes && !needsTsEnrichment) {
        this.db.exec("BEGIN IMMEDIATE;");
        try {
          this.db
            .prepare("UPDATE conversations SET last_seen_at = ?, sidebar_missing_strikes = 0 WHERE id = ?")
            .run(now, convIdFast);
          this.db
            .prepare("UPDATE messages SET last_seen_at = ? WHERE conversation_id = ? AND is_deleted = 0")
            .run(now, convIdFast);
          this.db.exec("COMMIT;");
        } catch (err) {
          this.db.exec("ROLLBACK;");
          throw err;
        }
        return {
          status: "unchanged",
          conversation_id: convIdFast,
          platform: platformKey,
          account_id: acctKey,
          folder_relpath: String(existingRow.folder_relpath),
          message_count: normalizedMsgs.length,
          has_sensitive: Number(existingRow.has_sensitive || 0) === 1,
          sensitive_types: parseJsonSafe<string[]>(existingRow.sensitive_types_json, []),
          branch_count: mergedBranches.length,
        };
      }
    }

    if (existingRow) {
      const convId = Number(existingRow.id);
      const prevActiveRows = this.db
        .prepare(
          "SELECT * FROM messages WHERE conversation_id = ? AND is_deleted = 0 ORDER BY seq ASC"
        )
        .all(convId) as Array<Record<string, unknown>>;
      const prevDeletedRows = this.db
        .prepare(
          "SELECT * FROM messages WHERE conversation_id = ? AND is_deleted = 1 ORDER BY deleted_at ASC, seq ASC"
        )
        .all(convId) as Array<Record<string, unknown>>;

      const prevMsgs = prevActiveRows.map(toStoredMessage);
      const deletedMsgs: DeletedMessageRecord[] = prevDeletedRows.map(toDeletedMessage);

      const prevByPlatformId = new Map<string, StoredMessage>();
      const prevQueuesByHash = new Map<string, StoredMessage[]>();
      const prevQueuesByLoose = new Map<string, StoredMessage[]>();
      for (const pm of prevMsgs) {
        if (pm.platform_msg_id) {
          prevByPlatformId.set(pm.platform_msg_id, pm);
        }
        const hList = prevQueuesByHash.get(pm.msg_hash) || [];
        hList.push(pm);
        prevQueuesByHash.set(pm.msg_hash, hList);

        const lKey = looseMatchKey(pm);
        const lList = prevQueuesByLoose.get(lKey) || [];
        lList.push(pm);
        prevQueuesByLoose.set(lKey, lList);
      }

      const matchedPrev = new Set<StoredMessage>();
      const matchedNextIndices = new Set<number>();
      const matchedPrevSeqByNextIdx = new Map<number, number>();
      let enrichedCount = 0;
      let editedCount = 0;
      let deletedCount = 0;
      let pendingDeletionStrikes = 0;

      const applyMatchedPrevious = (nm: StoredMessage, prev: StoredMessage) => {
        nm.first_seen_at = prev.first_seen_at || prev.created_at || now;
        nm.last_seen_at = now;
        nm.missing_strikes = 0;
        nm.partial_missing_strikes = 0;
        nm.pending_deletion = false;
        if (!nm.platform_msg_id && prev.platform_msg_id) {
          nm.platform_msg_id = prev.platform_msg_id;
        }
        if (!nm.model_name && prev.model_name) {
          nm.model_name = prev.model_name;
        }
        if ((!nm.citations || nm.citations.length === 0) && prev.citations && prev.citations.length > 0) {
          nm.citations = prev.citations;
        }
        if (prev.edited_at) nm.edited_at = prev.edited_at;
        if (prev.previous_versions && prev.previous_versions.length > 0) {
          nm.previous_versions = prev.previous_versions.slice(-MAX_PREVIOUS_VERSIONS);
        }
        // Upgrade "captured" -> "source" when official import or real platform API provides exact time;
        // NEVER downgrade an existing "source" timestamp to a "captured" one.
        if (prev.timestamp_source === "captured" && nm.timestamp_source === "source" && nm.created_at) {
          enrichedCount += 1;
          this.recordEvent({
            event_type: "timestamp_enriched",
            occurred_at: nm.created_at,
            conversation_id: convId,
            platform: platformKey,
            account_id: acctKey,
            conversation_title: cleanTitle,
            role: nm.role,
            speaker: nm.speaker,
            seq: nm.seq,
            content_preview: `以精確來源時間補齊：${prev.created_at} → ${nm.created_at}`,
          });
        } else if (prev.timestamp_source === "source" || nm.timestamp_source === "captured") {
          nm.created_at = prev.created_at;
          nm.timestamp_source = prev.timestamp_source;
        }
      };

      const recordEditOrStream = (nm: StoredMessage, prevSlot: StoredMessage) => {
        applyMatchedPrevious(nm, prevSlot);
        const elapsedMs = Math.abs(parseIsoMs(now) - parseIsoMs(prevSlot.last_seen_at || prevSlot.first_seen_at));
        const isStreamingGrowth =
          nm.role === "assistant" &&
          isPrefixContinuation(prevSlot.content_md, nm.content_md) &&
          (params.is_streaming || elapsedMs <= 120_000);

        if (isStreamingGrowth) {
          // Pure streaming continuation of the same assistant response: update text in-place without fake edit spam
          return;
        }

        nm.edited_at = now;
        const versions = [
          ...(prevSlot.previous_versions || []),
          {
            content_md: prevSlot.content_md,
            edited_at: now,
            msg_hash: prevSlot.msg_hash,
          },
        ];
        nm.previous_versions = versions.slice(-MAX_PREVIOUS_VERSIONS);
        editedCount += 1;
        this.recordEvent({
          event_type: "message_edited",
          occurred_at: now,
          last_seen_at: prevSlot.last_seen_at || prevSlot.first_seen_at,
          conversation_id: convId,
          platform: platformKey,
          account_id: acctKey,
          conversation_title: cleanTitle,
          role: nm.role,
          speaker: nm.speaker,
          seq: nm.seq,
          content_preview: nm.content_md.slice(0, 140),
          previous_content: prevSlot.content_md,
          new_content: nm.content_md,
        });
      };

      // Pass 0: stable platform_msg_id match (highest priority)
      normalizedMsgs.forEach((nm, idx) => {
        if (!nm.platform_msg_id) return;
        const prev = prevByPlatformId.get(nm.platform_msg_id);
        if (prev && !matchedPrev.has(prev)) {
          matchedPrev.add(prev);
          matchedNextIndices.add(idx);
          matchedPrevSeqByNextIdx.set(idx, prev.seq);
          if (prev.msg_hash !== nm.msg_hash) {
            recordEditOrStream(nm, prev);
          } else {
            applyMatchedPrevious(nm, prev);
          }
        }
      });

      // Pass 1a: exact msg_hash match
      normalizedMsgs.forEach((nm, idx) => {
        if (matchedNextIndices.has(idx)) return;
        const q = prevQueuesByHash.get(nm.msg_hash);
        if (q) {
          const prev = q.find((candidate) => !matchedPrev.has(candidate));
          if (prev) {
            matchedPrev.add(prev);
            matchedNextIndices.add(idx);
            matchedPrevSeqByNextIdx.set(idx, prev.seq);
            applyMatchedPrevious(nm, prev);
          }
        }
      });

      // Pass 1b: attachment-aware loose role+normalized-text+attachments match
      normalizedMsgs.forEach((nm, idx) => {
        if (matchedNextIndices.has(idx)) return;
        const q = prevQueuesByLoose.get(looseMatchKey(nm));
        if (q) {
          const prev = q.find((candidate) => !matchedPrev.has(candidate));
          if (prev) {
            matchedPrev.add(prev);
            matchedNextIndices.add(idx);
            matchedPrevSeqByNextIdx.set(idx, prev.seq);
            applyMatchedPrevious(nm, prev);
          }
        }
      });

      const mergeMode = params.merge_mode || "replace";
      const isAdditiveMerge = mergeMode === "merge_preserve" || mergeMode === "append_window";

      // Pass 2a: streaming prefix continuation match (even if seq shifted) — skip for additive imports
      if (!isAdditiveMerge) {
        normalizedMsgs.forEach((nm, idx) => {
          if (matchedNextIndices.has(idx)) return;
          if (nm.role !== "assistant") return;
          const candidate = prevMsgs.find(
            (pm) =>
              !matchedPrev.has(pm) &&
              pm.role === "assistant" &&
              (!pm.platform_msg_id || !nm.platform_msg_id || pm.platform_msg_id === nm.platform_msg_id) &&
              isPrefixContinuation(pm.content_md, nm.content_md)
          );
          if (candidate) {
            matchedPrev.add(candidate);
            matchedNextIndices.add(idx);
            matchedPrevSeqByNextIdx.set(idx, candidate.seq);
            recordEditOrStream(nm, candidate);
          }
        });
      }

      const unmatchedPrevBySeqRole = new Map<string, StoredMessage>();
      for (const pm of prevMsgs) {
        if (!matchedPrev.has(pm)) {
          unmatchedPrevBySeqRole.set(`${pm.seq}::${pm.role}`, pm);
        }
      }

      // Pass 2b: edits (same seq + role with shift/ID guard) and genuinely new additions
      const sameLength = normalizedMsgs.length === prevMsgs.length;
      normalizedMsgs.forEach((nm, idx) => {
        if (matchedNextIndices.has(idx)) return;
        const slotKey = `${nm.seq}::${nm.role}`;
        const prevSlot = isAdditiveMerge ? undefined : unmatchedPrevBySeqRole.get(slotKey);
        const idsConflict = Boolean(
          prevSlot &&
            prevSlot.platform_msg_id &&
            nm.platform_msg_id &&
            prevSlot.platform_msg_id !== nm.platform_msg_id
        );
        const prevNeighborAligned =
          idx === 0 || matchedPrevSeqByNextIdx.get(idx - 1) === (prevSlot ? prevSlot.seq - 1 : -99);
        const nextNeighborAligned =
          idx === normalizedMsgs.length - 1 ||
          matchedPrevSeqByNextIdx.get(idx + 1) === (prevSlot ? prevSlot.seq + 1 : -99);
        const hasRealNeighbor = normalizedMsgs.length > 1 && matchedPrevSeqByNextIdx.size > 0;
        const boundedSlot = sameLength || (hasRealNeighbor && prevNeighborAligned && nextNeighborAligned);

        if (prevSlot && !idsConflict && boundedSlot) {
          matchedPrev.add(prevSlot);
          unmatchedPrevBySeqRole.delete(slotKey);
          matchedNextIndices.add(idx);
          matchedPrevSeqByNextIdx.set(idx, prevSlot.seq);
          recordEditOrStream(nm, prevSlot);
        } else {
          this.recordEvent({
            event_type: "message_added",
            occurred_at: nm.created_at || now,
            conversation_id: convId,
            platform: platformKey,
            account_id: acctKey,
            conversation_title: cleanTitle,
            role: nm.role,
            speaker: nm.speaker,
            seq: nm.seq,
            content_preview: nm.content_md.slice(0, 140),
            new_content: nm.content_md,
          });
        }
      });

      // Detect partial / virtual-scrolled snapshots (Item B) & active streaming (Item A)
      const firstPrevUnmatchedWhileLaterMatched =
        prevMsgs.length >= 4 &&
        !matchedPrev.has(prevMsgs[0]) &&
        Array.from(matchedPrev).some((pm) => pm.seq >= 2);
      const sharpDropInCount =
        prevMsgs.length >= 4 && normalizedMsgs.length < Math.ceil(prevMsgs.length * 0.5);
      const isPartialSnapshot = Boolean(
        params.is_partial_snapshot ||
          params.is_streaming ||
          firstPrevUnmatchedWhileLaterMatched ||
          sharpDropInCount
      );

      // Pass 3: merge_mode protection (append_window / merge_preserve), partial-snapshot preservation, OR 2-strike deletion cooldown
      const cooldownStrikes = Math.max(
        1,
        params.deletion_cooldown_strikes ?? (sourceType === "import" ? 1 : 2)
      );

      let minIncomingMs = Number.POSITIVE_INFINITY;
      for (const nm of normalizedMsgs) {
        const tsMs = parseTimestampMs(nm.created_at);
        if (tsMs !== null && tsMs < minIncomingMs) minIncomingMs = tsMs;
      }

      const matchedPrevSeqs = Array.from(matchedPrev).map((pm) => pm.seq);
      const minMatchedPrevSeq = matchedPrevSeqs.length > 0 ? Math.min(...matchedPrevSeqs) : -1;
      const maxMatchedPrevSeq = matchedPrevSeqs.length > 0 ? Math.max(...matchedPrevSeqs) : -1;

      let finalActiveMsgs: StoredMessage[] = [...normalizedMsgs];
      const preservedPendingMsgs: StoredMessage[] = [];

      for (const pm of prevMsgs) {
        if (matchedPrev.has(pm)) continue;

        if (mergeMode === "merge_preserve") {
          // Discord official self-only package merge protection: never soft-delete unmatched existing messages
          preservedPendingMsgs.push(pm);
          continue;
        }

        if (mergeMode === "append_window") {
          // LINE incremental export protection: preserve older history (and any unmatched message) without false deletions
          const pmMs = parseTimestampMs(pm.created_at || pm.first_seen_at);
          if (pmMs === null || !Number.isFinite(minIncomingMs) || pmMs <= minIncomingMs) {
            preservedPendingMsgs.push(pm);
            continue;
          }
          // Even inside the window, LINE exports can omit messages or differ slightly — preserve without false deletion
          preservedPendingMsgs.push(pm);
          continue;
        }

        if (isPartialSnapshot) {
          // Only accumulate suspected-deletion strikes if the missing message sits strictly INSIDE
          // the currently visible viewport range (never for messages scrolled above or below the viewport).
          const insideVisibleSpan =
            !params.is_streaming &&
            matchedPrevSeqs.length >= 2 &&
            pm.seq > minMatchedPrevSeq &&
            pm.seq < maxMatchedPrevSeq;
          if (insideVisibleSpan) {
            preservedPendingMsgs.push({
              ...pm,
              partial_missing_strikes: (pm.partial_missing_strikes || 0) + 1,
              pending_deletion: true,
            });
            pendingDeletionStrikes += 1;
          } else {
            preservedPendingMsgs.push(pm);
          }
          continue;
        }

        // Full snapshot: if message already had suspected absence while scrolled, accelerate confirmation
        const partialBoost = (pm.partial_missing_strikes || 0) >= 1 ? 1 : 0;
        const nextStrikes = (pm.missing_strikes || 0) + 1 + partialBoost;
        if (nextStrikes < cooldownStrikes) {
          preservedPendingMsgs.push({
            ...pm,
            missing_strikes: nextStrikes,
            pending_deletion: true,
          });
          pendingDeletionStrikes += 1;
        } else {
          deletedMsgs.push({
            ...pm,
            missing_strikes: 0,
            partial_missing_strikes: 0,
            pending_deletion: false,
            deleted_at: now,
          });
          deletedCount += 1;
          this.recordEvent({
            event_type: "message_deleted",
            occurred_at: now,
            last_seen_at: pm.last_seen_at || pm.first_seen_at || pm.created_at,
            conversation_id: convId,
            platform: platformKey,
            account_id: acctKey,
            conversation_title: cleanTitle,
            role: pm.role,
            speaker: pm.speaker,
            seq: pm.seq,
            content_preview: pm.content_md.slice(0, 140),
            previous_content: pm.content_md,
          });
        }
      }

      if (preservedPendingMsgs.length > 0) {
        if (mergeMode === "merge_preserve" || mergeMode === "append_window") {
          const combined = [
            ...preservedPendingMsgs.map((msg, i) => ({
              tsMs: parseTimestampMs(msg.created_at || msg.first_seen_at) ?? Number.MAX_SAFE_INTEGER,
              tieGroup: 0,
              tieIdx: msg.seq ?? i,
              msg,
            })),
            ...normalizedMsgs.map((msg, i) => ({
              tsMs: parseTimestampMs(msg.created_at || msg.first_seen_at) ?? Number.MAX_SAFE_INTEGER,
              tieGroup: 1,
              tieIdx: i,
              msg,
            })),
          ];
          combined.sort((a, b) => a.tsMs - b.tsMs || a.tieGroup - b.tieGroup || a.tieIdx - b.tieIdx);
          finalActiveMsgs = combined.map((entry, idx) => ({
            ...entry.msg,
            seq: idx,
          }));
        } else {
          // Merge preserved messages back in sequence order so partial snapshots / cooldown holds never drop context
          const mergedWithOrder: Array<{ orderKey: number; subOrder: number; msg: StoredMessage }> = [];
          for (const pm of preservedPendingMsgs) {
            mergedWithOrder.push({ orderKey: pm.seq, subOrder: 0, msg: pm });
          }
          normalizedMsgs.forEach((nm, idx) => {
            const matchedPrevSeq = matchedPrevSeqByNextIdx.get(idx);
            const orderKey = matchedPrevSeq !== undefined ? matchedPrevSeq : prevMsgs.length + idx;
            mergedWithOrder.push({ orderKey, subOrder: 1, msg: nm });
          });
          mergedWithOrder.sort((a, b) => a.orderKey - b.orderKey || a.subOrder - b.subOrder);
          finalActiveMsgs = mergedWithOrder.map((entry, idx) => ({
            ...entry.msg,
            seq: idx,
          }));
        }
      }

      const finalContentHash = computeContentHash(finalActiveMsgs, metaBundle);
      const mergedSensitiveTypes = collectSensitiveTypes(
        finalActiveMsgs,
        deletedMsgs,
        mergedBranches,
        mergedSystemPrompt,
        mergedCustomInstructions
      );
      const hasSensitive = mergedSensitiveTypes.length > 0;

      const wasDeleted = Number(existingRow.is_deleted || 0) === 1;
      if (wasDeleted) {
        this.recordEvent({
          event_type: "conversation_restored",
          occurred_at: now,
          conversation_id: convId,
          platform: platformKey,
          account_id: acctKey,
          conversation_title: cleanTitle,
        });
      }

      // Preserve earliest created_at (e.g. if official import has earlier historical created_at)
      const existingCreated = String(existingRow.created_at || "");
      const mergedCreatedAt =
        sourceType === "import" && params.created_at && (!existingCreated || params.created_at < existingCreated)
          ? params.created_at
          : existingCreated || createdAt;
      const mergedUrl = url || String(existingRow.url || "");
      const mergedSourceType =
        String(existingRow.source_type) === "web" && sourceType === "import"
          ? "web+import"
          : String(existingRow.source_type) === "import" && sourceType === "web"
            ? "web+import"
            : sourceType;

      this.db.exec("BEGIN IMMEDIATE;");
      try {
        this.db
          .prepare(
            `UPDATE conversations
             SET title = ?, url = ?, source_type = ?,
                 model_name = ?, system_prompt = ?, custom_instructions = ?, project_name = ?,
                 model_params_json = ?, has_sensitive = ?, sensitive_types_json = ?, branches_json = ?,
                 created_at = ?, updated_at = ?, last_seen_at = ?,
                 sidebar_missing_strikes = 0, is_deleted = 0, deleted_at = '',
                 message_count = ?, deleted_message_count = ?, content_hash = ?
             WHERE id = ?`
          )
          .run(
            cleanTitle,
            mergedUrl,
            mergedSourceType,
            mergedModelName,
            mergedSystemPrompt,
            mergedCustomInstructions,
            mergedProjectName,
            JSON.stringify(mergedModelParams),
            hasSensitive ? 1 : 0,
            JSON.stringify(mergedSensitiveTypes),
            JSON.stringify(mergedBranches),
            mergedCreatedAt,
            updatedAt,
            now,
            finalActiveMsgs.length,
            deletedMsgs.length,
            finalContentHash,
            convId
          );

        this.replaceConversationMessages(convId, finalActiveMsgs, deletedMsgs);
        this.updateFts(
          convId,
          platformKey,
          acctKey,
          cleanTitle,
          finalActiveMsgs,
          deletedMsgs,
          mergedBranches,
          mergedSystemPrompt,
          {
            isNew: false,
            oldPlatform: String(existingRow.platform || platformKey),
            oldTitle: String(existingRow.title || ""),
          }
        );
        this.db.exec("COMMIT;");
      } catch (err) {
        this.db.exec("ROLLBACK;");
        throw err;
      }

      this.writeFiles({
        folder_relpath: targetFolderRelpath,
        platform: platformKey,
        account_id: acctKey,
        external_id: extId,
        title: cleanTitle,
        url: mergedUrl,
        source_type: mergedSourceType,
        model_name: mergedModelName,
        system_prompt: mergedSystemPrompt,
        custom_instructions: mergedCustomInstructions,
        project_name: mergedProjectName,
        model_params: mergedModelParams,
        has_sensitive: hasSensitive,
        sensitive_types: mergedSensitiveTypes,
        branches: mergedBranches,
        created_at: mergedCreatedAt,
        updated_at: updatedAt,
        last_seen_at: now,
        is_deleted: false,
        deleted_at: "",
        messages: finalActiveMsgs,
        deleted_messages: deletedMsgs,
      });

      return {
        status: "updated",
        conversation_id: convId,
        platform: platformKey,
        account_id: acctKey,
        folder_relpath: targetFolderRelpath,
        message_count: finalActiveMsgs.length,
        enriched_timestamps: enrichedCount,
        deleted_detected: deletedCount,
        pending_deletion_strikes: pendingDeletionStrikes,
        partial_snapshot_detected: isPartialSnapshot,
        edited_detected: editedCount,
        has_sensitive: hasSensitive,
        sensitive_types: mergedSensitiveTypes,
        branch_count: mergedBranches.length,
      };
    }

    // Create brand-new conversation
    const createdSensitiveTypes = collectSensitiveTypes(
      normalizedMsgs,
      [],
      mergedBranches,
      mergedSystemPrompt,
      mergedCustomInstructions
    );
    const createdHasSensitive = createdSensitiveTypes.length > 0;

    let convId = 0;
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const insertRes = this.db
        .prepare(
          `INSERT INTO conversations
           (platform, account_id, external_id, title, url, source_type, model_name, system_prompt, custom_instructions, project_name, model_params_json, has_sensitive, sensitive_types_json, branches_json, created_at, updated_at, last_seen_at, sidebar_missing_strikes, is_deleted, deleted_at, message_count, deleted_message_count, folder_relpath, content_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, '', ?, 0, ?, ?)`
        )
        .run(
          platformKey,
          acctKey,
          extId,
          cleanTitle,
          url,
          sourceType,
          mergedModelName,
          mergedSystemPrompt,
          mergedCustomInstructions,
          mergedProjectName,
          JSON.stringify(mergedModelParams),
          createdHasSensitive ? 1 : 0,
          JSON.stringify(createdSensitiveTypes),
          JSON.stringify(mergedBranches),
          createdAt,
          updatedAt,
          now,
          normalizedMsgs.length,
          targetFolderRelpath,
          incomingContentHash
        );
      convId = Number(insertRes.lastInsertRowid);
      this.replaceConversationMessages(convId, normalizedMsgs, []);
      this.updateFts(
        convId,
        platformKey,
        acctKey,
        cleanTitle,
        normalizedMsgs,
        [],
        mergedBranches,
        mergedSystemPrompt,
        { isNew: true }
      );
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }

    this.recordEvent({
      event_type: "conversation_created",
      occurred_at: createdAt,
      conversation_id: convId,
      platform: platformKey,
      account_id: acctKey,
      conversation_title: cleanTitle,
      content_preview: `${normalizedMsgs.length} 則訊息`,
    });

    for (const m of normalizedMsgs) {
      this.recordEvent({
        event_type: "message_added",
        occurred_at: m.created_at || createdAt,
        conversation_id: convId,
        platform: platformKey,
        account_id: acctKey,
        conversation_title: cleanTitle,
        role: m.role,
        speaker: m.speaker,
        seq: m.seq,
        content_preview: m.content_md.slice(0, 140),
        new_content: m.content_md,
      });
    }

    this.writeFiles({
      folder_relpath: targetFolderRelpath,
      platform: platformKey,
      account_id: acctKey,
      external_id: extId,
      title: cleanTitle,
      url,
      source_type: sourceType,
      model_name: mergedModelName,
      system_prompt: mergedSystemPrompt,
      custom_instructions: mergedCustomInstructions,
      project_name: mergedProjectName,
      model_params: mergedModelParams,
      has_sensitive: createdHasSensitive,
      sensitive_types: createdSensitiveTypes,
      branches: mergedBranches,
      created_at: createdAt,
      updated_at: updatedAt,
      last_seen_at: now,
      is_deleted: false,
      deleted_at: "",
      messages: normalizedMsgs,
      deleted_messages: [],
    });

    return {
      status: "created",
      conversation_id: convId,
      platform: platformKey,
      account_id: acctKey,
      folder_relpath: targetFolderRelpath,
      message_count: normalizedMsgs.length,
      has_sensitive: createdHasSensitive,
      sensitive_types: createdSensitiveTypes,
      branch_count: mergedBranches.length,
    };
  }

  private replaceConversationMessages(
    convId: number,
    activeMsgs: StoredMessage[],
    deletedMsgs: DeletedMessageRecord[]
  ): void {
    this.db.prepare("DELETE FROM messages WHERE conversation_id = ?").run(convId);
    const ins = this.db.prepare(
      `INSERT INTO messages
       (conversation_id, seq, role, speaker, content_md, created_at, taipei_date, first_seen_at, last_seen_at, timestamp_source, platform_msg_id, model_name, citations_json, sensitive_tags_json, missing_strikes, partial_missing_strikes, edited_at, previous_versions_json, is_deleted, deleted_at, attachments_json, msg_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const m of activeMsgs) {
      const tDate = toTaipeiDate(m.created_at || m.first_seen_at) || "";
      ins.run(
        convId,
        m.seq,
        m.role,
        m.speaker,
        m.content_md,
        m.created_at,
        tDate,
        m.first_seen_at,
        m.last_seen_at || m.first_seen_at,
        m.timestamp_source,
        m.platform_msg_id || "",
        m.model_name || "",
        JSON.stringify(m.citations || []),
        JSON.stringify(m.sensitive_tags || []),
        m.missing_strikes || 0,
        m.partial_missing_strikes || 0,
        m.edited_at || "",
        JSON.stringify((m.previous_versions || []).slice(-MAX_PREVIOUS_VERSIONS)),
        0,
        "",
        JSON.stringify(m.attachments || []),
        m.msg_hash
      );
    }

    for (const dm of deletedMsgs) {
      const tDate = toTaipeiDate(dm.created_at || dm.first_seen_at) || "";
      ins.run(
        convId,
        dm.seq,
        dm.role,
        dm.speaker,
        dm.content_md,
        dm.created_at,
        tDate,
        dm.first_seen_at,
        dm.last_seen_at || dm.first_seen_at,
        dm.timestamp_source,
        dm.platform_msg_id || "",
        dm.model_name || "",
        JSON.stringify(dm.citations || []),
        JSON.stringify(dm.sensitive_tags || []),
        0,
        0,
        dm.edited_at || "",
        JSON.stringify((dm.previous_versions || []).slice(-MAX_PREVIOUS_VERSIONS)),
        1,
        dm.deleted_at,
        JSON.stringify(dm.attachments || []),
        dm.msg_hash
      );
    }
  }

  private deleteFtsRow(
    table: "conversations_fts" | "conversations_fts_trigram",
    convId: number,
    mappedRowId: number,
    hint?: { platform?: string; title?: string }
  ): void {
    if (mappedRowId > 0) {
      this.db.prepare(`DELETE FROM ${table} WHERE rowid = ?`).run(mappedRowId);
      return;
    }

    // Fast path for unmapped legacy DBs where rowid == convId
    const direct = this.db
      .prepare(`SELECT rowid, conversation_id FROM ${table} WHERE rowid = ?`)
      .get(convId) as { rowid?: number; conversation_id?: number } | undefined;
    if (direct && Number(direct.conversation_id) === convId) {
      this.db.prepare(`DELETE FROM ${table} WHERE rowid = ?`).run(convId);
      return;
    }

    // Narrow FTS5 MATCH probe for unmapped rows whose rowid drifted after prior updates
    const safePlat = /^[a-z0-9_]+$/.test(hint?.platform || "") ? hint!.platform! : "";
    const cleanTitle = stripSnippetSentinels(String(hint?.title || "")).replace(/"/g, " ").trim();
    if (safePlat && cleanTitle) {
      let matchQuery = "";
      if (table === "conversations_fts") {
        const words = (cleanTitle.match(/[a-zA-Z0-9_]{2,}/g) || [])
          .sort((a, b) => b.length - a.length)
          .slice(0, 3);
        if (words.length > 0) {
          matchQuery = `platform : "${safePlat}" AND ${words.map((w) => `title : "${w}"`).join(" AND ")}`;
        }
      } else {
        const compact = cleanTitle.replace(/\s+/g, " ").trim();
        if (compact.length >= 3) {
          const chunk = compact.slice(0, Math.min(8, compact.length)).replace(/"/g, "");
          if (chunk.length >= 3) {
            matchQuery = `platform : "${safePlat}" AND title : "${chunk}"`;
          }
        }
      }
      if (matchQuery) {
        try {
          const candidates = this.db
            .prepare(`SELECT rowid, conversation_id FROM ${table} WHERE ${table} MATCH ?`)
            .all(matchQuery) as Array<{ rowid?: number; conversation_id?: number }>;
          const matchedRowIds = candidates
            .filter((r) => Number(r.conversation_id) === convId && Number(r.rowid) > 0)
            .map((r) => Number(r.rowid));
          if (matchedRowIds.length > 0) {
            const delStmt = this.db.prepare(`DELETE FROM ${table} WHERE rowid = ?`);
            for (const rid of matchedRowIds) delStmt.run(rid);
            return;
          }
        } catch {
          // Ignore FTS query syntax errors on unusual titles and fall back safely
        }
      }
    }

    // Guaranteed-correct fallback if unmapped and hint did not locate the row
    this.db.prepare(`DELETE FROM ${table} WHERE conversation_id = ?`).run(convId);
  }

  private updateFts(
    convId: number,
    platform: string,
    accountId: string,
    title: string,
    activeMsgs: StoredMessage[],
    deletedMsgs: DeletedMessageRecord[],
    branches: ConversationBranch[] = [],
    systemPrompt = "",
    options?: { isNew?: boolean; oldPlatform?: string; oldTitle?: string }
  ): void {
    const safeTitle = stripSnippetSentinels(title);
    const branchTexts = branches.flatMap((b) => b.messages.map((bm) => bm.content_md));
    const assetHashes = new Set<string>();
    for (const m of activeMsgs) {
      for (const a of m.attachments || []) {
        if (a?.sha256) assetHashes.add(a.sha256);
      }
    }
    for (const dm of deletedMsgs) {
      for (const a of dm.attachments || []) {
        if (a?.sha256) assetHashes.add(a.sha256);
      }
    }
    const ocrTexts: string[] = [];
    if (assetHashes.size > 0) {
      const hashList = Array.from(assetHashes).slice(0, 200);
      const placeholders = hashList.map(() => "?").join(",");
      const ocrRows = this.db
        .prepare(`SELECT ocr_text FROM assets WHERE sha256 IN (${placeholders}) AND ocr_text != ''`)
        .all(...hashList) as Array<{ ocr_text?: string }>;
      for (const r of ocrRows) {
        if (r.ocr_text) ocrTexts.push(String(r.ocr_text));
      }
    }
    const fullText = stripSnippetSentinels(
      [
        systemPrompt,
        ...activeMsgs.map((m) => m.content_md),
        ...deletedMsgs.map((m) => m.content_md),
        ...branchTexts,
        ...ocrTexts,
      ]
        .filter(Boolean)
        .join("\n\n")
    );

    if (!options?.isNew) {
      const mapRow = this.db
        .prepare("SELECT fts_rowid, trigram_rowid FROM fts_row_map WHERE conversation_id = ?")
        .get(convId) as { fts_rowid?: number; trigram_rowid?: number } | undefined;
      const hint = {
        platform: options?.oldPlatform || platform,
        title: options?.oldTitle || safeTitle,
      };
      this.deleteFtsRow("conversations_fts", convId, Number(mapRow?.fts_rowid || 0), hint);
      this.deleteFtsRow("conversations_fts_trigram", convId, Number(mapRow?.trigram_rowid || 0), hint);
    }

    const ftsRes = this.db
      .prepare(
        "INSERT INTO conversations_fts (conversation_id, platform, account_id, title, full_text) VALUES (?, ?, ?, ?, ?)"
      )
      .run(convId, platform, accountId, safeTitle, fullText);
    const triRes = this.db
      .prepare(
        "INSERT INTO conversations_fts_trigram (conversation_id, platform, account_id, title, full_text) VALUES (?, ?, ?, ?, ?)"
      )
      .run(convId, platform, accountId, safeTitle, fullText);

    this.db
      .prepare(
        `INSERT INTO fts_row_map (conversation_id, fts_rowid, trigram_rowid)
         VALUES (?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET
           fts_rowid = excluded.fts_rowid,
           trigram_rowid = excluded.trigram_rowid`
      )
      .run(convId, Number(ftsRes.lastInsertRowid), Number(triRes.lastInsertRowid));
  }

  private writeFiles(conv: {
    folder_relpath: string;
    platform: string;
    account_id: string;
    external_id: string;
    title: string;
    url: string;
    source_type: string;
    model_name?: string;
    system_prompt?: string;
    custom_instructions?: string;
    project_name?: string;
    model_params?: Record<string, string | number | boolean>;
    has_sensitive?: boolean;
    sensitive_types?: string[];
    branches?: ConversationBranch[];
    created_at: string;
    updated_at: string;
    last_seen_at?: string;
    is_deleted: boolean;
    deleted_at: string;
    messages: StoredMessage[];
    deleted_messages: DeletedMessageRecord[];
  }): void {
    const convDir = path.join(this.archive_dir, conv.folder_relpath);
    fs.mkdirSync(convDir, { recursive: true });
    const depth = conv.folder_relpath.split("/").filter(Boolean).length;
    const relPrefix = "../".repeat(depth);

    const yamlEscape = (val: string) => String(val || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const branches = conv.branches || [];
    const modelParams = conv.model_params || {};
    const sensitiveTypes = conv.sensitive_types || [];

    const lines: string[] = [
      "---",
      `schema_version: ${ARCHIVE_SCHEMA_VERSION}`,
      `platform: "${yamlEscape(conv.platform)}"`,
      `account_id: "${yamlEscape(conv.account_id)}"`,
      `external_id: "${yamlEscape(conv.external_id)}"`,
      `title: "${yamlEscape(conv.title)}"`,
      `url: "${yamlEscape(conv.url)}"`,
      `source_type: "${yamlEscape(conv.source_type)}"`,
      ...(conv.model_name ? [`model_name: "${yamlEscape(conv.model_name)}"`] : []),
      ...(conv.project_name ? [`project_name: "${yamlEscape(conv.project_name)}"`] : []),
      `has_sensitive: ${conv.has_sensitive ? "true" : "false"}`,
      ...(sensitiveTypes.length > 0
        ? [`sensitive_types: [${sensitiveTypes.map((t) => `"${yamlEscape(t)}"`).join(", ")}]`]
        : []),
      ...(branches.length > 0 ? [`branch_count: ${branches.length}`] : []),
      `created_at: "${yamlEscape(conv.created_at)}"`,
      `updated_at: "${yamlEscape(conv.updated_at)}"`,
      ...(conv.last_seen_at ? [`last_seen_at: "${yamlEscape(conv.last_seen_at)}"`] : []),
      `is_deleted: ${conv.is_deleted ? "true" : "false"}`,
      ...(conv.deleted_at ? [`deleted_at: "${yamlEscape(conv.deleted_at)}"`] : []),
      `message_count: ${conv.messages.length}`,
      `deleted_message_count: ${conv.deleted_messages.length}`,
      "---",
      "",
      `# ${conv.title}${conv.account_id !== "default" ? ` (${conv.account_id})` : ""}`,
      "",
    ];

    const paramEntries = Object.entries(modelParams);
    if (
      conv.model_name ||
      conv.project_name ||
      conv.system_prompt ||
      conv.custom_instructions ||
      paramEntries.length > 0
    ) {
      lines.push("## Model & Settings");
      lines.push("");
      if (conv.model_name) lines.push(`- **Model**: \`${conv.model_name}\``);
      if (conv.project_name) lines.push(`- **Project / GPT / Gem**: ${conv.project_name}`);
      if (paramEntries.length > 0) {
        lines.push(
          `- **Parameters**: ${paramEntries.map(([k, v]) => `\`${k}=${String(v)}\``).join(", ")}`
        );
      }
      lines.push("");
      if (conv.system_prompt) {
        lines.push("<details><summary>System Instructions</summary>");
        lines.push("");
        lines.push(conv.system_prompt);
        lines.push("");
        lines.push("</details>");
        lines.push("");
      }
      if (conv.custom_instructions) {
        lines.push("<details><summary>Custom Instructions</summary>");
        lines.push("");
        lines.push(conv.custom_instructions);
        lines.push("");
        lines.push("</details>");
        lines.push("");
      }
    }

    const roleDisplay: Record<string, string> = {
      user: "User",
      assistant: PLATFORM_LABELS[conv.platform] || conv.platform,
      system: "System",
      tool: "Tool",
      other: "Source",
      activity: "Activity",
    };

    for (const m of conv.messages) {
      const label = m.speaker || roleDisplay[m.role] || m.role;
      const modelTag = m.model_name ? ` · \`${m.model_name}\`` : "";
      const tsTag = m.timestamp_source === "captured" ? " (captured)" : "";
      const ts = m.created_at ? ` · \`${m.created_at}\`${tsTag}` : "";
      const edited = m.edited_at ? ` · *(edited ${m.edited_at})*` : "";
      const sensTag =
        m.sensitive_tags && m.sensitive_tags.length > 0
          ? ` · [SENSITIVE: ${m.sensitive_tags.join(", ")}]`
          : "";
      lines.push(`## ${label}${modelTag}${ts}${edited}${sensTag}`);
      lines.push("");
      if (m.content_md) {
        lines.push(m.content_md);
        lines.push("");
      }
      for (const att of m.attachments || []) {
        if (!att.relpath) continue;
        const mdPath = `${relPrefix}${att.relpath}`;
        if (m.content_md.includes(mdPath)) continue;
        const alt = att.alt || "attachment";
        if ((att.mime || "").startsWith("image/")) {
          lines.push(`![${alt}](${mdPath})`);
        } else {
          lines.push(`[${alt}](${mdPath})`);
        }
        lines.push("");
      }
      if (m.citations && m.citations.length > 0) {
        lines.push("<details><summary>Sources (" + m.citations.length + ")</summary>");
        lines.push("");
        m.citations.forEach((c, idx) => {
          const cTitle = c.title || c.domain || c.url;
          lines.push(`${idx + 1}. [${cTitle}](${c.url})`);
        });
        lines.push("");
        lines.push("</details>");
        lines.push("");
      }
      if (m.previous_versions && m.previous_versions.length > 0) {
        lines.push("<details><summary>Previous Versions</summary>");
        lines.push("");
        m.previous_versions.forEach((v, idx) => {
          lines.push(`- **Version ${idx + 1}** (edited \`${v.edited_at}\`):`);
          lines.push("");
          lines.push(v.content_md);
          lines.push("");
        });
        lines.push("</details>");
        lines.push("");
      }
    }

    if (branches.length > 0) {
      lines.push("---");
      lines.push("");
      lines.push(`## Alternate Branches (${branches.length})`);
      lines.push("");
      branches.forEach((branch, bIdx) => {
        const forkHint =
          branch.fork_after_seq !== undefined ? ` (forked after #${branch.fork_after_seq})` : "";
        lines.push(`### Branch ${bIdx + 1}: \`${branch.branch_id}\`${forkHint}`);
        lines.push("");
        for (const bm of branch.messages) {
          const bLabel = bm.speaker || roleDisplay[bm.role] || bm.role;
          const bModel = bm.model_name ? ` · \`${bm.model_name}\`` : "";
          const bTs = bm.created_at ? ` · \`${bm.created_at}\`` : "";
          lines.push(`#### ${bLabel}${bModel}${bTs}`);
          lines.push("");
          lines.push(bm.content_md);
          lines.push("");
        }
      });
    }

    if (conv.deleted_messages.length > 0) {
      lines.push("---");
      lines.push("");
      lines.push(`## Deleted Messages Archive (${conv.deleted_messages.length})`);
      lines.push("");
      for (const dm of conv.deleted_messages) {
        const label = dm.speaker || roleDisplay[dm.role] || dm.role;
        const seenWindow = dm.last_seen_at ? ` · last seen \`${dm.last_seen_at}\`` : "";
        lines.push(
          `### [DELETED ${dm.deleted_at}] ${label} · originally \`${dm.created_at || dm.first_seen_at}\`${seenWindow}`
        );
        lines.push("");
        lines.push(dm.content_md);
        lines.push("");
      }
    }

    fs.writeFileSync(path.join(convDir, "conversation.md"), `${lines.join("\n").trimEnd()}\n`, "utf8");

    if (this.save_raw_json) {
      let convEvents: PersistedAuditEvent[] = [];
      try {
        const crow = this.db
          .prepare("SELECT id FROM conversations WHERE platform = ? AND account_id = ? AND external_id = ?")
          .get(conv.platform, conv.account_id, conv.external_id) as Record<string, unknown> | undefined;
        if (crow?.id) {
          const erows = this.db
            .prepare(
              `SELECT event_type, occurred_at, recorded_at, last_seen_at, platform, account_id,
                      conversation_title, role, speaker, seq, content_preview, previous_content, new_content
               FROM audit_events
               WHERE conversation_id = ?
               ORDER BY id ASC`
            )
            .all(Number(crow.id)) as Array<Record<string, unknown>>;
          convEvents = erows.map((r) => ({
            event_type: String(r.event_type || ""),
            occurred_at: String(r.occurred_at || ""),
            recorded_at: String(r.recorded_at || ""),
            last_seen_at: String(r.last_seen_at || ""),
            platform: String(r.platform || conv.platform),
            account_id: String(r.account_id || conv.account_id),
            external_id: conv.external_id,
            conversation_title: String(r.conversation_title || conv.title),
            role: String(r.role || ""),
            speaker: String(r.speaker || ""),
            seq: Number(r.seq ?? -1),
            content_preview: String(r.content_preview || ""),
            previous_content: String(r.previous_content || ""),
            new_content: String(r.new_content || ""),
          }));
        }
      } catch {
        convEvents = [];
      }
      fs.writeFileSync(
        path.join(convDir, "raw.json"),
        `${JSON.stringify({ schema_version: ARCHIVE_SCHEMA_VERSION, ...conv, events: convEvents }, null, 2)}\n`,
        "utf8"
      );
    }
  }

  softDeleteConversation(
    convId: number,
    reason?: string
  ): (StoredConversation & { events: AuditEvent[] }) | null {
    if (this.is_read_only) throw new Error("ArchiveStorage is opened in read-only mode");
    const existing = this.getConversation(convId);
    if (!existing) return null;
    if (!existing.is_deleted) {
      const now = utcNowIso();
      this.db
        .prepare(
          "UPDATE conversations SET is_deleted = 1, deleted_at = ?, sidebar_missing_strikes = 0 WHERE id = ?"
        )
        .run(now, convId);
      const preview =
        reason === "sidebar_reconcile"
          ? `偵測到平台側邊欄已移除整篇對話，自動軟刪除（原含 ${existing.message_count} 則訊息）`
          : `軟刪除整篇對話（原含 ${existing.message_count} 則訊息）`;
      this.recordEvent({
        event_type: "conversation_deleted",
        occurred_at: now,
        last_seen_at: existing.last_seen_at || existing.updated_at,
        conversation_id: existing.id,
        platform: existing.platform,
        account_id: existing.account_id,
        conversation_title: existing.title,
        content_preview: preview,
      });
      this.writeFiles({ ...existing, is_deleted: true, deleted_at: now });
    }
    return this.getConversation(convId);
  }

  reconcilePlatformConversations(params: ReconcileSidebarParams): ReconcileSidebarResult {
    const platformKey = (params.platform || "").trim().toLowerCase();
    const acctKey = sanitizeAccountId(params.account_id);
    const threshold = Math.max(1, Math.round(params.threshold ?? 2));
    const sidebarComplete = params.sidebar_complete === true;
    const visibleSet = new Set(
      (params.visible_external_ids || []).map((id) => String(id || "").trim()).filter(Boolean)
    );

    if (params.is_filtered) {
      return {
        platform: platformKey,
        account_id: acctKey,
        checked: 0,
        present: 0,
        pending_missing: 0,
        auto_deleted: 0,
        protected_older: 0,
        window_bounded: !sidebarComplete,
        deleted_ids: [],
        skipped: true,
        reason: "sidebar_filtered",
      };
    }

    if (params.is_collapsed) {
      return {
        platform: platformKey,
        account_id: acctKey,
        checked: 0,
        present: 0,
        pending_missing: 0,
        auto_deleted: 0,
        protected_older: 0,
        window_bounded: !sidebarComplete,
        deleted_ids: [],
        skipped: true,
        reason: "sidebar_collapsed",
      };
    }

    if (!platformKey || visibleSet.size === 0) {
      return {
        platform: platformKey,
        account_id: acctKey,
        checked: 0,
        present: 0,
        pending_missing: 0,
        auto_deleted: 0,
        protected_older: 0,
        window_bounded: !sidebarComplete,
        deleted_ids: [],
        skipped: true,
        reason: visibleSet.size === 0 ? "empty_visible_list" : "missing_platform",
      };
    }

    const activeConvs = this.db
      .prepare(
        `SELECT id, external_id, updated_at, last_seen_at, sidebar_missing_strikes
         FROM conversations
         WHERE platform = ? AND account_id = ? AND is_deleted = 0
           AND source_type IN ('web', 'web+import')
         ORDER BY COALESCE(NULLIF(last_seen_at, ''), updated_at) DESC, id DESC`
      )
      .all(platformKey, acctKey) as Array<Record<string, unknown>>;

    const now = utcNowIso();
    let present = 0;
    let pendingMissing = 0;
    let autoDeleted = 0;
    let protectedOlder = 0;
    const deletedIds: number[] = [];

    const markSeenStmt = this.db.prepare(
      "UPDATE conversations SET last_seen_at = ?, sidebar_missing_strikes = 0 WHERE id = ?"
    );
    const bumpStrikeStmt = this.db.prepare(
      "UPDATE conversations SET sidebar_missing_strikes = ? WHERE id = ?"
    );

    // Pass 1: Identify matched visible conversations & compute the oldest visible anchor timestamp
    const matchedIndices = new Set<number>();
    let windowOldestTs = "";
    let windowOldestId = Number.MAX_SAFE_INTEGER;

    activeConvs.forEach((row, idx) => {
      const extId = String(row.external_id || "");
      if (visibleSet.has(extId)) {
        matchedIndices.add(idx);
        const effTs = String(row.last_seen_at || row.updated_at || "");
        const rowId = Number(row.id);
        if (
          !windowOldestTs ||
          effTs < windowOldestTs ||
          (effTs === windowOldestTs && rowId < windowOldestId)
        ) {
          windowOldestTs = effTs;
          windowOldestId = rowId;
        }
        markSeenStmt.run(now, rowId);
        present += 1;
      }
    });

    // Safety guard: when the sidebar is NOT completely loaded, never strike anything if zero visible IDs match our DB
    if (!sidebarComplete && present === 0) {
      return {
        platform: platformKey,
        account_id: acctKey,
        checked: 0,
        present: 0,
        pending_missing: 0,
        auto_deleted: 0,
        protected_older: activeConvs.length,
        window_bounded: true,
        deleted_ids: [],
        skipped: true,
        reason: "no_matched_anchor_in_window",
      };
    }

    // Pass 2: Evaluate absence ONLY within the safe visible window (or full list if sidebar_complete=true)
    const maxWindowRank = Math.max(visibleSet.size, 1);
    let evaluatedCount = present;

    activeConvs.forEach((row, idx) => {
      if (matchedIndices.has(idx)) return;
      const convId = Number(row.id);

      if (!sidebarComplete) {
        const effTs = String(row.last_seen_at || row.updated_at || "");
        const isOlderThanVisibleWindow =
          !windowOldestTs ||
          effTs < windowOldestTs ||
          (effTs === windowOldestTs && convId < windowOldestId);
        const outsideTopVisibleCount = idx >= maxWindowRank;

        if (isOlderThanVisibleWindow || outsideTopVisibleCount) {
          // Conversation is older than the lowest visible sidebar item (lazy-loaded below the fold) -> protect!
          protectedOlder += 1;
          return;
        }
      }

      evaluatedCount += 1;
      const nextStrikes = Number(row.sidebar_missing_strikes || 0) + 1;
      if (nextStrikes >= threshold) {
        this.softDeleteConversation(convId, "sidebar_reconcile");
        autoDeleted += 1;
        deletedIds.push(convId);
      } else {
        bumpStrikeStmt.run(nextStrikes, convId);
        pendingMissing += 1;
      }
    });

    return {
      platform: platformKey,
      account_id: acctKey,
      checked: evaluatedCount,
      present,
      pending_missing: pendingMissing,
      auto_deleted: autoDeleted,
      protected_older: protectedOlder,
      window_bounded: !sidebarComplete,
      deleted_ids: deletedIds,
    };
  }

  restoreConversation(convId: number): (StoredConversation & { events: AuditEvent[] }) | null {
    if (this.is_read_only) throw new Error("ArchiveStorage is opened in read-only mode");
    const existing = this.getConversation(convId);
    if (!existing) return null;
    if (existing.is_deleted) {
      const now = utcNowIso();
      this.db
        .prepare(
          "UPDATE conversations SET is_deleted = 0, deleted_at = '', sidebar_missing_strikes = 0, last_seen_at = ? WHERE id = ?"
        )
        .run(now, convId);
      this.recordEvent({
        event_type: "conversation_restored",
        occurred_at: now,
        conversation_id: existing.id,
        platform: existing.platform,
        account_id: existing.account_id,
        conversation_title: existing.title,
        content_preview: `已還原對話（含 ${existing.message_count} 則訊息）`,
      });
      this.writeFiles({ ...existing, is_deleted: false, deleted_at: "" });
    }
    return this.getConversation(convId);
  }

  listConversations(options: {
    platform?: string;
    channel_type?: ChannelType | "";
    query?: string;
    account_id?: string;
    start_date?: string;
    end_date?: string;
    life_stage_id?: number;
    include_deleted?: boolean;
    sensitive_only?: boolean;
    limit?: number;
    offset?: number;
  }): { items: ConversationSummary[]; total: number } {
    const platform = (options.platform || "").trim();
    const channelType = (options.channel_type || "").trim() as ChannelType | "";
    const accountId = (options.account_id || "").trim();
    const query = (options.query || "").trim();
    const includeDeleted = Boolean(options.include_deleted);
    const sensitiveOnly = Boolean(options.sensitive_only);
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    const offset = Math.max(0, options.offset ?? 0);

    let startDate = options.start_date && isValidDateString(options.start_date) ? options.start_date : "";
    let endDate = options.end_date && isValidDateString(options.end_date) ? options.end_date : "";
    if (options.life_stage_id) {
      const stage = this.getLifeStage(options.life_stage_id);
      if (stage) {
        startDate = startDate && startDate > stage.start_date ? startDate : stage.start_date;
        endDate = endDate && endDate < stage.end_date ? endDate : stage.end_date;
      }
    }

    const appendExtraFilters = (
      clauses: string[],
      params: Array<string | number>,
      prefix: string
    ) => {
      if (channelType === "social") {
        const list = Array.from(SOCIAL_PLATFORMS);
        clauses.push(`${prefix}platform IN (${list.map(() => "?").join(",")})`);
        params.push(...list);
      } else if (channelType === "activity") {
        const list = Array.from(ACTIVITY_PLATFORMS);
        clauses.push(`${prefix}platform IN (${list.map(() => "?").join(",")})`);
        params.push(...list);
      } else if (channelType === "notes") {
        const list = Array.from(NOTES_PLATFORMS);
        clauses.push(`${prefix}platform IN (${list.map(() => "?").join(",")})`);
        params.push(...list);
      } else if (channelType === "ai") {
        const excluded = [
          ...Array.from(SOCIAL_PLATFORMS),
          ...Array.from(ACTIVITY_PLATFORMS),
          ...Array.from(NOTES_PLATFORMS),
        ];
        clauses.push(`${prefix}platform NOT IN (${excluded.map(() => "?").join(",")})`);
        params.push(...excluded);
      }
      if (startDate || endDate) {
        const subClauses = [`mf.conversation_id = ${prefix}id`, "mf.is_deleted = 0"];
        if (startDate) {
          subClauses.push("mf.taipei_date >= ?");
          params.push(startDate);
        }
        if (endDate) {
          subClauses.push("mf.taipei_date <= ?");
          params.push(endDate);
        }
        clauses.push(`EXISTS (SELECT 1 FROM messages mf WHERE ${subClauses.join(" AND ")})`);
      }
    };

    let rows: Array<Record<string, unknown>> = [];
    let total = 0;

    if (query) {
      const hasCjk = /[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff]/.test(query);
      const hasLikeSpecial = /[%_\\]/.test(query);
      const rawTerms = query.split(/\s+/).filter(Boolean);

      if (!hasCjk && !hasLikeSpecial && rawTerms.length > 0) {
        const terms = rawTerms.map((t) => `"${t.replace(/"/g, "")}"`).filter((t) => t !== '""');
        if (terms.length > 0) {
          const ftsQuery = terms.join(" AND ");
          const clauses = ["conversations_fts MATCH ?"];
          const params: Array<string | number> = [ftsQuery];
          if (!includeDeleted) clauses.push("c.is_deleted = 0");
          if (sensitiveOnly) clauses.push("c.has_sensitive = 1");
          if (platform) {
            clauses.push("c.platform = ?");
            params.push(platform);
          }
          if (accountId) {
            clauses.push("c.account_id = ?");
            params.push(accountId);
          }
          appendExtraFilters(clauses, params, "c.");
          const where = `WHERE ${clauses.join(" AND ")}`;
          const cntRow = this.db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM conversations_fts JOIN conversations c ON c.id = conversations_fts.conversation_id ${where}`
            )
            .get(...params) as Record<string, unknown>;
          total = Number(cntRow?.cnt || 0);
          if (total > 0) {
            rows = this.db
              .prepare(
                `SELECT c.*, snippet(conversations_fts, 4, ?, ?, '…', 24) AS raw_snippet
                 FROM conversations_fts
                 JOIN conversations c ON c.id = conversations_fts.conversation_id
                 ${where}
                 ORDER BY bm25(conversations_fts) ASC, c.updated_at DESC, c.id DESC
                 LIMIT ? OFFSET ?`
              )
              .all(SNIPPET_MARK_START, SNIPPET_MARK_END, ...params, limit, offset) as Array<
              Record<string, unknown>
            >;
          }
        }
      } else if (hasCjk && !hasLikeSpecial && rawTerms.length > 0 && rawTerms.every((t) => t.length >= 3)) {
        // Fast FTS5 trigram index for CJK queries >= 3 characters with BM25 ranking & safe snippets
        const terms = rawTerms.map((t) => `"${t.replace(/"/g, "")}"`).filter((t) => t !== '""');
        if (terms.length > 0) {
          const ftsQuery = terms.join(" AND ");
          const clauses = ["conversations_fts_trigram MATCH ?"];
          const params: Array<string | number> = [ftsQuery];
          if (!includeDeleted) clauses.push("c.is_deleted = 0");
          if (sensitiveOnly) clauses.push("c.has_sensitive = 1");
          if (platform) {
            clauses.push("c.platform = ?");
            params.push(platform);
          }
          if (accountId) {
            clauses.push("c.account_id = ?");
            params.push(accountId);
          }
          appendExtraFilters(clauses, params, "c.");
          const where = `WHERE ${clauses.join(" AND ")}`;
          const cntRow = this.db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM conversations_fts_trigram JOIN conversations c ON c.id = conversations_fts_trigram.conversation_id ${where}`
            )
            .get(...params) as Record<string, unknown>;
          total = Number(cntRow?.cnt || 0);
          if (total > 0) {
            rows = this.db
              .prepare(
                `SELECT c.*, snippet(conversations_fts_trigram, 4, ?, ?, '…', 24) AS raw_snippet
                 FROM conversations_fts_trigram
                 JOIN conversations c ON c.id = conversations_fts_trigram.conversation_id
                 ${where}
                 ORDER BY bm25(conversations_fts_trigram) ASC, c.updated_at DESC, c.id DESC
                 LIMIT ? OFFSET ?`
              )
              .all(SNIPPET_MARK_START, SNIPPET_MARK_END, ...params, limit, offset) as Array<
              Record<string, unknown>
            >;
          }
        }
      }

      if (total === 0) {
        // Escaped LIKE fallback for 1-2 char CJK, literal wildcard chars (%, _), or punctuation queries
        const escapedQuery = escapeSqlLike(query);
        const likePat = `%${escapedQuery}%`;
        const clauses = [
          "(c.title LIKE ? ESCAPE '\\' OR c.account_id LIKE ? ESCAPE '\\' OR c.system_prompt LIKE ? ESCAPE '\\' OR c.branches_json LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.content_md LIKE ? ESCAPE '\\'))",
        ];
        const params: Array<string | number> = [likePat, likePat, likePat, likePat, likePat];
        if (!includeDeleted) clauses.push("c.is_deleted = 0");
        if (sensitiveOnly) clauses.push("c.has_sensitive = 1");
        if (platform) {
          clauses.push("c.platform = ?");
          params.push(platform);
        }
        if (accountId) {
          clauses.push("c.account_id = ?");
          params.push(accountId);
        }
        appendExtraFilters(clauses, params, "c.");
        const where = `WHERE ${clauses.join(" AND ")}`;
        const cntRow = this.db
          .prepare(`SELECT COUNT(*) AS cnt FROM conversations c ${where}`)
          .get(...params) as Record<string, unknown>;
        total = Number(cntRow?.cnt || 0);
        if (total > 0) {
          rows = this.db
            .prepare(
              `SELECT c.*,
                      (SELECT m.content_md FROM messages m
                       WHERE m.conversation_id = c.id AND m.content_md LIKE ? ESCAPE '\\'
                       ORDER BY m.is_deleted ASC, m.seq ASC LIMIT 1) AS like_match_text
               FROM conversations c
               ${where}
               ORDER BY (CASE WHEN c.title LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END) ASC, c.updated_at DESC, c.id DESC
               LIMIT ? OFFSET ?`
            )
            .all(likePat, ...params, likePat, limit, offset) as Array<Record<string, unknown>>;
        }
      }
    } else {
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (!includeDeleted) clauses.push("c.is_deleted = 0");
      if (sensitiveOnly) clauses.push("c.has_sensitive = 1");
      if (platform) {
        clauses.push("c.platform = ?");
        params.push(platform);
      }
      if (accountId) {
        clauses.push("c.account_id = ?");
        params.push(accountId);
      }
      appendExtraFilters(clauses, params, "c.");
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const cntRow = this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM conversations c ${where}`)
        .get(...params) as Record<string, unknown>;
      total = Number(cntRow?.cnt || 0);
      rows = this.db
        .prepare(
          `SELECT c.*, '' AS raw_snippet FROM conversations c ${where} ORDER BY c.updated_at DESC, c.id DESC LIMIT ? OFFSET ?`
        )
        .all(...params, limit, offset) as Array<Record<string, unknown>>;
    }

    const items: ConversationSummary[] = rows.map((r) => {
      let safeSnippet = "";
      if (typeof r.raw_snippet === "string" && r.raw_snippet) {
        safeSnippet = renderSafeSnippetHtml(r.raw_snippet);
      } else if (typeof r.like_match_text === "string" && r.like_match_text && query) {
        safeSnippet = buildSafeLikeSnippet(r.like_match_text, query);
      }
      const branches = parseJsonSafe<ConversationBranch[]>(r.branches_json, []);
      return {
        id: Number(r.id),
        platform: String(r.platform),
        account_id: String(r.account_id || "default"),
        external_id: String(r.external_id),
        title: String(r.title),
        url: sanitizeExternalUrl(String(r.url || "")),
        source_type: String(r.source_type || "web"),
        model_name: String(r.model_name || ""),
        project_name: String(r.project_name || ""),
        has_sensitive: Number(r.has_sensitive || 0) === 1,
        sensitive_types: parseJsonSafe<string[]>(r.sensitive_types_json, []),
        branch_count: Array.isArray(branches) ? branches.length : 0,
        created_at: String(r.created_at),
        updated_at: String(r.updated_at),
        last_seen_at: String(r.last_seen_at || r.updated_at || ""),
        is_deleted: Number(r.is_deleted || 0) === 1,
        deleted_at: String(r.deleted_at || ""),
        message_count: Number(r.message_count || 0),
        deleted_message_count: Number(r.deleted_message_count || 0),
        folder_relpath: String(r.folder_relpath),
        content_hash: String(r.content_hash),
        snippet: safeSnippet,
      };
    });

    return { items, total };
  }

  getConversation(
    convId: number,
    options?: { eventsLimit?: number; eventsOffset?: number }
  ): (StoredConversation & {
    events: AuditEvent[];
    events_total: number;
    events_has_more: boolean;
  }) | null {
    const conv = this.db
      .prepare("SELECT * FROM conversations WHERE id = ?")
      .get(convId) as Record<string, unknown> | undefined;
    if (!conv) return null;

    const eventsLimit = Math.max(1, Math.min(2000, options?.eventsLimit ?? 200));
    const eventsOffset = Math.max(0, options?.eventsOffset ?? 0);

    const activeRows = this.db
      .prepare("SELECT * FROM messages WHERE conversation_id = ? AND is_deleted = 0 ORDER BY seq ASC")
      .all(convId) as Array<Record<string, unknown>>;
    const deletedRows = this.db
      .prepare(
        "SELECT * FROM messages WHERE conversation_id = ? AND is_deleted = 1 ORDER BY deleted_at ASC, seq ASC"
      )
      .all(convId) as Array<Record<string, unknown>>;
    const eventCountRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM audit_events WHERE conversation_id = ?")
      .get(convId) as Record<string, unknown>;
    const eventsTotal = Number(eventCountRow?.cnt || 0);
    const eventRows = this.db
      .prepare("SELECT * FROM audit_events WHERE conversation_id = ? ORDER BY id DESC LIMIT ? OFFSET ?")
      .all(convId, eventsLimit, eventsOffset) as Array<Record<string, unknown>>;

    return {
      id: Number(conv.id),
      platform: String(conv.platform),
      account_id: String(conv.account_id || "default"),
      external_id: String(conv.external_id),
      title: String(conv.title),
      url: sanitizeExternalUrl(String(conv.url || "")),
      source_type: String(conv.source_type || "web"),
      model_name: String(conv.model_name || ""),
      system_prompt: String(conv.system_prompt || ""),
      custom_instructions: String(conv.custom_instructions || ""),
      project_name: String(conv.project_name || ""),
      model_params: sanitizeModelParams(parseJsonSafe<Record<string, unknown>>(conv.model_params_json, {})),
      has_sensitive: Number(conv.has_sensitive || 0) === 1,
      sensitive_types: parseJsonSafe<string[]>(conv.sensitive_types_json, []),
      branches: sanitizeBranches(parseJsonSafe<ConversationBranch[]>(conv.branches_json, [])),
      created_at: String(conv.created_at),
      updated_at: String(conv.updated_at),
      last_seen_at: String(conv.last_seen_at || conv.updated_at || ""),
      is_deleted: Number(conv.is_deleted || 0) === 1,
      deleted_at: String(conv.deleted_at || ""),
      message_count: activeRows.length,
      deleted_message_count: deletedRows.length,
      folder_relpath: String(conv.folder_relpath),
      content_hash: String(conv.content_hash),
      related_conversation_ids: parseJsonSafe<number[]>(conv.related_conversation_ids_json, []).filter(
        (n) => typeof n === "number" && Number.isFinite(n)
      ),
      messages: activeRows.map(toStoredMessage),
      deleted_messages: deletedRows.map(toDeletedMessage),
      events: eventRows.map((r) => this.rowToAuditEvent(r)),
      events_total: eventsTotal,
      events_has_more: eventsOffset + eventRows.length < eventsTotal,
    };
  }

  private rowToAuditEvent(r: Record<string, unknown>): AuditEvent {
    const ev: AuditEvent = {
      id: Number(r.id),
      event_type: String(r.event_type) as AuditEventType,
      occurred_at: String(r.occurred_at),
      recorded_at: String(r.recorded_at),
      conversation_id: Number(r.conversation_id),
      platform: String(r.platform),
      account_id: String(r.account_id || "default"),
      conversation_title: String(r.conversation_title),
    };
    if (r.last_seen_at) ev.last_seen_at = String(r.last_seen_at);
    if (r.role) ev.role = String(r.role);
    if (r.speaker) ev.speaker = String(r.speaker);
    if (Number(r.seq) >= 0) ev.seq = Number(r.seq);
    if (r.content_preview) ev.content_preview = String(r.content_preview);
    if (r.previous_content) ev.previous_content = String(r.previous_content);
    if (r.new_content) ev.new_content = String(r.new_content);
    return ev;
  }

  listEvents(options?: {
    conversation_id?: number;
    event_type?: string;
    platform?: string;
    account_id?: string;
    limit?: number;
    offset?: number;
  }): { items: AuditEvent[]; total: number; limit: number; offset: number; has_more: boolean } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (options?.conversation_id !== undefined) {
      clauses.push("conversation_id = ?");
      params.push(options.conversation_id);
    }
    if (options?.event_type) {
      clauses.push("event_type = ?");
      params.push(options.event_type);
    }
    if (options?.platform) {
      clauses.push("platform = ?");
      params.push(options.platform);
    }
    if (options?.account_id) {
      clauses.push("account_id = ?");
      params.push(options.account_id);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(500, options?.limit ?? 100));
    const offset = Math.max(0, options?.offset ?? 0);

    const cntRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM audit_events ${where}`)
      .get(...params) as Record<string, unknown>;
    const rows = this.db
      .prepare(`SELECT * FROM audit_events ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Array<Record<string, unknown>>;

    return {
      items: rows.map((r) => this.rowToAuditEvent(r)),
      total: Number(cntRow?.cnt || 0),
      limit,
      offset,
      has_more: offset + rows.length < Number(cntRow?.cnt || 0),
    };
  }

  exportEventsJsonl(options?: {
    conversation_id?: number;
    event_type?: string;
    platform?: string;
    account_id?: string;
  }): { filename: string; content: string; recordCount: number } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (options?.conversation_id !== undefined) {
      clauses.push("conversation_id = ?");
      params.push(options.conversation_id);
    }
    if (options?.event_type) {
      clauses.push("event_type = ?");
      params.push(options.event_type);
    }
    if (options?.platform) {
      clauses.push("platform = ?");
      params.push(options.platform);
    }
    if (options?.account_id) {
      clauses.push("account_id = ?");
      params.push(options.account_id);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const pageSize = 1000;
    const stmt = this.db.prepare(
      `SELECT * FROM audit_events ${where} ORDER BY id ASC LIMIT ? OFFSET ?`
    );

    const lines: string[] = [];
    let offset = 0;
    while (true) {
      const batch = stmt.all(...params, pageSize, offset) as Array<Record<string, unknown>>;
      if (batch.length === 0) break;
      for (const row of batch) {
        lines.push(JSON.stringify(this.rowToAuditEvent(row)));
      }
      if (batch.length < pageSize) break;
      offset += batch.length;
    }

    return {
      filename: "audit_events.jsonl",
      content: lines.length > 0 ? `${lines.join("\n")}\n` : "",
      recordCount: lines.length,
    };
  }

  getStats(): {
    schema_version: number;
    total_conversations: number;
    deleted_conversations: number;
    sensitive_conversations: number;
    total_messages: number;
    deleted_messages: number;
    total_events: number;
    total_self_messages: number;
    total_self_chars: number;
    total_assets: number;
    assets_size_bytes: number;
    db_size_bytes: number;
    integrity: IntegrityCheckResult;
    archive_dir: string;
    db_path: string;
    by_platform: Array<{ platform: string; cnt: number; msgs: number; last_collected_at: string }>;
    accounts: string[];
  } {
    const convCounts = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN is_deleted = 0 THEN 1 ELSE 0 END) AS active_cnt,
           SUM(CASE WHEN is_deleted = 1 THEN 1 ELSE 0 END) AS del_cnt,
           SUM(CASE WHEN is_deleted = 0 AND has_sensitive = 1 THEN 1 ELSE 0 END) AS sens_cnt
         FROM conversations`
      )
      .get() as Record<string, unknown>;
    const convRows = this.db
      .prepare("SELECT id, is_deleted, platform FROM conversations")
      .all() as Array<{ id: number; is_deleted: number; platform: string }>;
    const activeConvIds = new Set<number>();
    const selfEligibleConvIds = new Set<number>();
    for (const c of convRows) {
      if (Number(c.is_deleted || 0) === 0) {
        const cid = Number(c.id);
        activeConvIds.add(cid);
        const plat = String(c.platform || "");
        if (plat !== "youtube" && plat !== "chrome" && plat !== "google_activity") {
          selfEligibleConvIds.add(cid);
        }
      }
    }

    const msgGroupRows = this.db
      .prepare(
        "SELECT conversation_id, COUNT(*) AS cnt FROM messages WHERE is_deleted = 0 GROUP BY conversation_id"
      )
      .all() as Array<{ conversation_id: number; cnt: number }>;
    let activeMsgs = 0;
    for (const r of msgGroupRows) {
      if (activeConvIds.has(Number(r.conversation_id))) {
        activeMsgs += Number(r.cnt || 0);
      }
    }
    const delMsgRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM messages WHERE is_deleted = 1")
      .get() as Record<string, unknown>;
    const delMsgs = Number(delMsgRow?.cnt || 0);

    const selfGroupRows = this.db
      .prepare(
        `SELECT conversation_id, COUNT(*) AS cnt, COALESCE(SUM(LENGTH(content_md)), 0) AS chars
         FROM messages
         WHERE is_deleted = 0 AND role = 'user'
         GROUP BY conversation_id`
      )
      .all() as Array<{ conversation_id: number; cnt: number; chars: number }>;
    let selfMsgCount = 0;
    let selfCharCount = 0;
    for (const r of selfGroupRows) {
      if (selfEligibleConvIds.has(Number(r.conversation_id))) {
        selfMsgCount += Number(r.cnt || 0);
        selfCharCount += Number(r.chars || 0);
      }
    }
    const eventCount = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM audit_events")
      .get() as Record<string, unknown>;
    const assetRow = this.db
      .prepare("SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS total_bytes FROM assets")
      .get() as Record<string, unknown>;
    const byPlatformRows = this.db
      .prepare(
        `SELECT platform, COUNT(*) AS cnt, SUM(message_count) AS msgs,
                MAX(COALESCE(NULLIF(last_seen_at, ''), updated_at)) AS last_collected_at
         FROM conversations
         WHERE is_deleted = 0
         GROUP BY platform
         ORDER BY cnt DESC`
      )
      .all() as Array<Record<string, unknown>>;
    const accountRows = this.db
      .prepare("SELECT DISTINCT account_id FROM conversations ORDER BY account_id ASC")
      .all() as Array<Record<string, unknown>>;

    let dbSize = 0;
    try {
      dbSize = fs.statSync(this.db_path).size;
    } catch {
      dbSize = 0;
    }

    return {
      schema_version: ARCHIVE_SCHEMA_VERSION,
      total_conversations: Number(convCounts?.active_cnt || 0),
      deleted_conversations: Number(convCounts?.del_cnt || 0),
      sensitive_conversations: Number(convCounts?.sens_cnt || 0),
      total_messages: activeMsgs,
      deleted_messages: delMsgs,
      total_events: Number(eventCount?.cnt || 0),
      total_self_messages: selfMsgCount,
      total_self_chars: selfCharCount,
      total_assets: Number(assetRow?.cnt || 0),
      assets_size_bytes: Number(assetRow?.total_bytes || 0),
      db_size_bytes: dbSize,
      integrity: this.lastIntegrityCheck,
      archive_dir: this.archive_dir,
      db_path: this.db_path,
      by_platform: byPlatformRows.map((r) => ({
        platform: String(r.platform),
        cnt: Number(r.cnt || 0),
        msgs: Number(r.msgs || 0),
        last_collected_at: String(r.last_collected_at || ""),
      })),
      accounts: accountRows.map((r) => String(r.account_id || "default")),
    };
  }

  // ==================== A1: DB Rebuild Support ====================

  indexAssetRecord(rec: {
    sha256: string;
    relpath: string;
    thumb_relpath?: string;
    original_mime?: string;
    stored_mime?: string;
    width?: number;
    height?: number;
    size_bytes?: number;
    created_at?: string;
  }): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO assets
         (sha256, relpath, thumb_relpath, original_mime, stored_mime, width, height, size_bytes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.sha256,
        rec.relpath,
        rec.thumb_relpath || "",
        rec.original_mime || "",
        rec.stored_mime || "",
        rec.width || 0,
        rec.height || 0,
        rec.size_bytes || 0,
        rec.created_at || utcNowIso()
      );
  }

  importRebuiltConversation(conv: {
    folder_relpath: string;
    platform: string;
    account_id: string;
    external_id: string;
    title: string;
    url: string;
    source_type: string;
    model_name: string;
    system_prompt: string;
    custom_instructions: string;
    project_name: string;
    model_params: Record<string, string | number | boolean>;
    branches: ConversationBranch[];
    created_at: string;
    updated_at: string;
    last_seen_at: string;
    is_deleted: boolean;
    deleted_at: string;
    messages: StoredMessage[];
    deleted_messages: DeletedMessageRecord[];
  }): number {
    const cleanModelParams = sanitizeModelParams(conv.model_params);
    const cleanBranches = sanitizeBranches(conv.branches);
    const sensitiveSet = new Set<string>();
    for (const m of conv.messages) {
      for (const t of m.sensitive_tags || detectSensitivePatterns(m.content_md)) sensitiveSet.add(t);
    }
    for (const dm of conv.deleted_messages) {
      for (const t of dm.sensitive_tags || detectSensitivePatterns(dm.content_md)) sensitiveSet.add(t);
    }
    for (const b of cleanBranches) {
      for (const bm of b.messages) {
        for (const t of bm.sensitive_tags || detectSensitivePatterns(bm.content_md)) sensitiveSet.add(t);
      }
    }
    for (const t of detectSensitivePatterns(conv.system_prompt)) sensitiveSet.add(t);
    for (const t of detectSensitivePatterns(conv.custom_instructions)) sensitiveSet.add(t);
    const sensitiveTypes = Array.from(sensitiveSet).sort();

    const contentHash = shortHash(
      JSON.stringify({
        title: conv.title,
        account_id: conv.account_id,
        model_name: conv.model_name,
        system_prompt: conv.system_prompt,
        custom_instructions: conv.custom_instructions,
        project_name: conv.project_name,
        model_params: cleanModelParams,
        branches_count: cleanBranches.length,
        branches_ids: cleanBranches.map((b) => `${b.branch_id}:${b.messages.length}`),
        msgs: conv.messages.map(
          (m) =>
            `${m.msg_hash}:${m.missing_strikes || 0}:${m.partial_missing_strikes || 0}:${m.model_name || ""}:${(m.citations || []).length}`
        ),
      }),
      24
    );

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const res = this.db
        .prepare(
          `INSERT INTO conversations
           (platform, account_id, external_id, title, url, source_type, model_name, system_prompt, custom_instructions, project_name, model_params_json, has_sensitive, sensitive_types_json, branches_json, created_at, updated_at, last_seen_at, sidebar_missing_strikes, is_deleted, deleted_at, message_count, deleted_message_count, folder_relpath, content_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          conv.platform,
          conv.account_id,
          conv.external_id,
          conv.title,
          sanitizeExternalUrl(conv.url),
          conv.source_type,
          conv.model_name,
          conv.system_prompt,
          conv.custom_instructions,
          conv.project_name,
          JSON.stringify(cleanModelParams),
          sensitiveTypes.length > 0 ? 1 : 0,
          JSON.stringify(sensitiveTypes),
          JSON.stringify(cleanBranches),
          conv.created_at,
          conv.updated_at,
          conv.last_seen_at || conv.updated_at,
          conv.is_deleted ? 1 : 0,
          conv.deleted_at || "",
          conv.messages.length,
          conv.deleted_messages.length,
          conv.folder_relpath,
          contentHash
        );
      const convId = Number(res.lastInsertRowid);
      this.replaceConversationMessages(convId, conv.messages, conv.deleted_messages);
      this.updateFts(
        convId,
        conv.platform,
        conv.account_id,
        conv.title,
        conv.messages,
        conv.deleted_messages,
        cleanBranches,
        conv.system_prompt,
        { isNew: true }
      );
      this.db.exec("COMMIT;");
      return convId;
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  importRebuiltAuditEvents(events: PersistedAuditEvent[]): number {
    if (!Array.isArray(events) || events.length === 0) return 0;
    const findConv = this.db.prepare(
      "SELECT id FROM conversations WHERE platform = ? AND account_id = ? AND external_id = ?"
    );
    const ins = this.db.prepare(
      `INSERT INTO audit_events
       (event_type, occurred_at, recorded_at, last_seen_at, conversation_id, platform, account_id, conversation_title, role, speaker, seq, content_preview, previous_content, new_content)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const idCache = new Map<string, number>();
    let inserted = 0;

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      for (const evt of events) {
        if (!evt || !evt.event_type) continue;
        const platform = String(evt.platform || "");
        const accountId = sanitizeAccountId(String(evt.account_id || "default"));
        const externalId = String(evt.external_id || "");
        let convId = 0;
        if (platform && externalId) {
          const cacheKey = `${platform}\0${accountId}\0${externalId}`;
          if (idCache.has(cacheKey)) {
            convId = idCache.get(cacheKey)!;
          } else {
            const row = findConv.get(platform, accountId, externalId) as Record<string, unknown> | undefined;
            convId = row?.id ? Number(row.id) : 0;
            idCache.set(cacheKey, convId);
          }
        }
        ins.run(
          String(evt.event_type),
          String(evt.occurred_at || ""),
          String(evt.recorded_at || evt.occurred_at || utcNowIso()),
          String(evt.last_seen_at || ""),
          convId,
          platform,
          accountId,
          String(evt.conversation_title || ""),
          String(evt.role || ""),
          String(evt.speaker || ""),
          typeof evt.seq === "number" && Number.isFinite(evt.seq) ? evt.seq : -1,
          String(evt.content_preview || ""),
          String(evt.previous_content || ""),
          String(evt.new_content || "")
        );
        inserted += 1;
      }
      this.db.exec("COMMIT;");
      return inserted;
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  getRebuildComparisonSnapshot(): {
    active_conversations: number;
    deleted_conversations: number;
    active_messages: number;
    deleted_messages: number;
    total_events: number;
    events_hash: string;
    conversation_hashes: Record<string, string>;
  } {
    const convs = this.db
      .prepare(
        "SELECT id, platform, account_id, external_id, is_deleted FROM conversations ORDER BY platform, account_id, external_id"
      )
      .all() as Array<Record<string, unknown>>;
    const getMsgs = this.db.prepare(
      "SELECT role, speaker, content_md, is_deleted FROM messages WHERE conversation_id = ? ORDER BY is_deleted ASC, seq ASC"
    );

    let activeConversations = 0;
    let deletedConversations = 0;
    let activeMessages = 0;
    let deletedMessages = 0;
    const conversationHashes: Record<string, string> = {};

    for (const c of convs) {
      const isDel = Number(c.is_deleted || 0) === 1;
      if (isDel) deletedConversations += 1;
      else activeConversations += 1;

      const msgs = getMsgs.all(Number(c.id)) as Array<Record<string, unknown>>;
      const activeList: string[] = [];
      const deletedList: string[] = [];
      for (const m of msgs) {
        const sig = `${String(m.role)}:${String(m.speaker)}:${String(m.content_md).trim()}`;
        if (Number(m.is_deleted || 0) === 1) {
          deletedMessages += 1;
          deletedList.push(sig);
        } else {
          if (!isDel) activeMessages += 1;
          activeList.push(sig);
        }
      }
      const key = `${String(c.platform)}/${String(c.account_id)}/${String(c.external_id)}`;
      conversationHashes[key] = shortHash(
        JSON.stringify({ is_deleted: isDel, active: activeList, deleted: deletedList }),
        24
      );
    }

    const eventRows = this.db
      .prepare(
        `SELECT e.event_type, e.occurred_at, e.recorded_at, e.last_seen_at,
                e.platform, e.account_id, COALESCE(c.external_id, '') AS external_id,
                e.conversation_title, e.role, e.speaker, e.seq,
                e.content_preview, e.previous_content, e.new_content
         FROM audit_events e
         LEFT JOIN conversations c ON c.id = e.conversation_id
         ORDER BY e.id ASC`
      )
      .all() as Array<Record<string, unknown>>;
    const eventSignatures = eventRows.map((e) =>
      JSON.stringify([
        String(e.event_type || ""),
        String(e.occurred_at || ""),
        String(e.recorded_at || ""),
        String(e.last_seen_at || ""),
        String(e.platform || ""),
        String(e.account_id || ""),
        String(e.external_id || ""),
        String(e.conversation_title || ""),
        String(e.role || ""),
        String(e.speaker || ""),
        Number(e.seq ?? -1),
        String(e.content_preview || ""),
        String(e.previous_content || ""),
        String(e.new_content || ""),
      ])
    );
    const eventsHash = shortHash(JSON.stringify(eventSignatures), 24);

    return {
      active_conversations: activeConversations,
      deleted_conversations: deletedConversations,
      active_messages: activeMessages,
      deleted_messages: deletedMessages,
      total_events: eventRows.length,
      events_hash: eventsHash,
      conversation_hashes: conversationHashes,
    };
  }

  // ==================== A3 & B3: Raw Official Imports Vault ====================

  recordRawImport(rec: Omit<RawImportRecord, "id">): RawImportRecord {
    const res = this.db
      .prepare(
        `INSERT INTO raw_imports
         (platform, account_id, original_filename, vault_relpath, sha256, size_bytes, imported_at, created_count, updated_count, unchanged_count, skipped_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.platform,
        rec.account_id,
        rec.original_filename,
        rec.vault_relpath,
        rec.sha256,
        rec.size_bytes,
        rec.imported_at,
        rec.created_count,
        rec.updated_count,
        rec.unchanged_count,
        rec.skipped_count
      );
    return { id: Number(res.lastInsertRowid), ...rec };
  }

  listRawImports(limit = 50): RawImportRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM raw_imports ORDER BY id DESC LIMIT ?")
      .all(Math.max(1, Math.min(200, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToRawImport(r));
  }

  private rowToRawImport(r: Record<string, unknown>): RawImportRecord {
    return {
      id: Number(r.id),
      platform: String(r.platform),
      account_id: String(r.account_id || "default"),
      original_filename: String(r.original_filename),
      vault_relpath: String(r.vault_relpath),
      sha256: String(r.sha256),
      size_bytes: Number(r.size_bytes || 0),
      imported_at: String(r.imported_at),
      created_count: Number(r.created_count || 0),
      updated_count: Number(r.updated_count || 0),
      unchanged_count: Number(r.unchanged_count || 0),
      skipped_count: Number(r.skipped_count || 0),
    };
  }

  getRawImport(id: number): RawImportRecord | null {
    const r = this.db.prepare("SELECT * FROM raw_imports WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return r ? this.rowToRawImport(r) : null;
  }

  updateRawImportReparsed(
    id: number,
    summary: {
      platform?: string;
      created_count: number;
      updated_count: number;
      unchanged_count: number;
      skipped_count: number;
    }
  ): RawImportRecord | null {
    const existing = this.getRawImport(id);
    if (!existing) return null;
    this.db
      .prepare(
        `UPDATE raw_imports
         SET platform = ?, imported_at = ?, created_count = ?, updated_count = ?, unchanged_count = ?, skipped_count = ?
         WHERE id = ?`
      )
      .run(
        summary.platform || existing.platform,
        utcNowIso(),
        summary.created_count,
        summary.updated_count,
        summary.unchanged_count,
        summary.skipped_count,
        id
      );
    return this.getRawImport(id);
  }

  // ==================== A1 & A4: Maintenance Runs ====================

  recordMaintenanceRun(input: {
    task_type: string;
    status: "ok" | "warning" | "error";
    summary: string;
    details?: unknown;
    ran_at?: string;
  }): MaintenanceRunRecord {
    const ranAt = input.ran_at || utcNowIso();
    const res = this.db
      .prepare(
        `INSERT INTO maintenance_runs (task_type, status, summary, details_json, ran_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(
        input.task_type,
        input.status,
        input.summary,
        JSON.stringify(input.details ?? {}),
        ranAt
      );
    return {
      id: Number(res.lastInsertRowid),
      task_type: input.task_type,
      status: input.status,
      summary: input.summary,
      details: (input.details as Record<string, unknown>) || {},
      ran_at: ranAt,
    };
  }

  getLatestMaintenanceRuns(): Record<string, MaintenanceRunRecord> {
    const rows = this.db
      .prepare(
        `SELECT m.* FROM maintenance_runs m
         INNER JOIN (
           SELECT task_type, MAX(id) AS max_id FROM maintenance_runs GROUP BY task_type
         ) latest ON latest.max_id = m.id`
      )
      .all() as Array<Record<string, unknown>>;
    const out: Record<string, MaintenanceRunRecord> = {};
    for (const r of rows) {
      const taskType = String(r.task_type);
      out[taskType] = {
        id: Number(r.id),
        task_type: taskType,
        status: (String(r.status) as "ok" | "warning" | "error") || "ok",
        summary: String(r.summary || ""),
        details: parseJsonSafe<Record<string, unknown>>(r.details_json, {}),
        ran_at: String(r.ran_at || ""),
      };
    }
    return out;
  }

  listMaintenanceRuns(limit = 30): MaintenanceRunRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM maintenance_runs ORDER BY id DESC LIMIT ?")
      .all(Math.max(1, Math.min(200, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      task_type: String(r.task_type),
      status: (String(r.status) as "ok" | "warning" | "error") || "ok",
      summary: String(r.summary || ""),
      details: parseJsonSafe<Record<string, unknown>>(r.details_json, {}),
      ran_at: String(r.ran_at || ""),
    }));
  }

  // ==================== B2 & B3: Collection Health & Export Reminders ====================

  recordAdapterEvent(input: {
    platform: string;
    account_id?: string;
    event_type: string;
    message_count?: number;
    url?: string;
    detail?: string;
  }): void {
    const plat = (input.platform || "unknown").trim().toLowerCase().slice(0, 60);
    const acct = sanitizeAccountId(input.account_id);
    this.db
      .prepare(
        `INSERT INTO adapter_events (platform, account_id, event_type, message_count, url, detail, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        plat,
        acct,
        String(input.event_type || "zero_messages").slice(0, 60),
        Math.max(0, Math.round(input.message_count ?? 0)),
        sanitizeExternalUrl(input.url),
        String(input.detail || "").slice(0, 400),
        utcNowIso()
      );
  }

  getCollectionHealth(options?: {
    staleDays?: number;
    exportReminderDays?: number;
    nowMs?: number;
  }): {
    platforms: PlatformHealthItem[];
    stale_platforms: PlatformHealthItem[];
    export_reminders: ExportReminderItem[];
    overdue_exports: ExportReminderItem[];
  } {
    const staleDays = Math.max(1, options?.staleDays ?? 14);
    const exportReminderDays = Math.max(7, options?.exportReminderDays ?? 120);
    const nowMs = options?.nowMs ?? Date.now();
    const sevenDaysAgoIso = new Date(nowMs - 7 * 86400_000).toISOString().replace(/\.\d{3}Z$/, "Z");

    const convStats = this.db
      .prepare(
        `SELECT platform,
                COUNT(*) AS total_conversations,
                COALESCE(SUM(message_count), 0) AS total_messages,
                MAX(COALESCE(NULLIF(last_seen_at, ''), updated_at)) AS last_collected_at
         FROM conversations
         WHERE is_deleted = 0
         GROUP BY platform
         ORDER BY last_collected_at DESC`
      )
      .all() as Array<Record<string, unknown>>;

    const weeklyRows = this.db
      .prepare(
        `SELECT c.platform, COUNT(*) AS cnt
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE m.is_deleted = 0 AND c.is_deleted = 0
           AND COALESCE(NULLIF(m.first_seen_at, ''), m.created_at) >= ?
         GROUP BY c.platform`
      )
      .all(sevenDaysAgoIso) as Array<Record<string, unknown>>;
    const weeklyMap = new Map<string, number>();
    for (const r of weeklyRows) weeklyMap.set(String(r.platform), Number(r.cnt || 0));

    const zeroRows = this.db
      .prepare(
        `SELECT platform, COUNT(*) AS cnt
         FROM adapter_events
         WHERE event_type = 'zero_messages' AND recorded_at >= ?
         GROUP BY platform`
      )
      .all(sevenDaysAgoIso) as Array<Record<string, unknown>>;
    const zeroMap = new Map<string, number>();
    for (const r of zeroRows) zeroMap.set(String(r.platform), Number(r.cnt || 0));

    const rawPlatformItems: PlatformHealthItem[] = convStats.map((r) => {
      const plat = String(r.platform);
      const lastIso = String(r.last_collected_at || "");
      const lastMs = parseTimestampMs(lastIso);
      const daysSince = lastMs !== null ? Math.max(0, Math.floor((nowMs - lastMs) / 86400_000)) : null;
      return {
        platform: plat,
        label: PLATFORM_LABELS[plat] || plat,
        channel_type: inferChannelType(plat),
        total_conversations: Number(r.total_conversations || 0),
        total_messages: Number(r.total_messages || 0),
        last_collected_at: lastIso,
        days_since_last: daysSince,
        messages_last_7d: weeklyMap.get(plat) || 0,
        zero_capture_events_7d: zeroMap.get(plat) || 0,
        is_stale: false,
      };
    });

    const seenPlatforms = new Set(rawPlatformItems.map((p) => p.platform));
    for (const [plat, zeroCnt] of zeroMap.entries()) {
      if (seenPlatforms.has(plat)) continue;
      rawPlatformItems.push({
        platform: plat,
        label: PLATFORM_LABELS[plat] || plat,
        channel_type: inferChannelType(plat),
        total_conversations: 0,
        total_messages: 0,
        last_collected_at: "",
        days_since_last: null,
        messages_last_7d: 0,
        zero_capture_events_7d: zeroCnt,
        is_stale: false,
      });
    }

    // B2: Alert if platform X has no new data for > staleDays WHILE at least one other platform is active
    const anyOtherPlatformActive = rawPlatformItems.some(
      (p) => p.days_since_last !== null && p.days_since_last <= staleDays
    );
    for (const p of rawPlatformItems) {
      if (anyOtherPlatformActive && p.days_since_last !== null && p.days_since_last > staleDays) {
        p.is_stale = true;
      }
    }

    // B3: Official export reminders (track major official-export platforms)
    const rawImportDates = this.db
      .prepare(
        `SELECT platform, MAX(imported_at) AS last_imp FROM raw_imports GROUP BY platform`
      )
      .all() as Array<Record<string, unknown>>;
    const convImportDates = this.db
      .prepare(
        `SELECT platform, MAX(updated_at) AS last_imp
         FROM conversations
         WHERE source_type IN ('import', 'web+import')
         GROUP BY platform`
      )
      .all() as Array<Record<string, unknown>>;

    const lastImportMap = new Map<string, string>();
    const bumpLatest = (plat: string, iso: string) => {
      if (!iso) return;
      const cur = lastImportMap.get(plat);
      if (!cur || iso > cur) lastImportMap.set(plat, iso);
    };
    for (const r of rawImportDates) {
      const rawPlat = String(r.platform || "");
      for (const p of rawPlat.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
        bumpLatest(p, String(r.last_imp || ""));
      }
    }
    for (const r of convImportDates) {
      bumpLatest(String(r.platform || "").toLowerCase(), String(r.last_imp || ""));
    }

    const trackedExportPlatforms = [
      { key: "chatgpt", label: "ChatGPT", aliases: ["chatgpt"] },
      { key: "claude", label: "Claude", aliases: ["claude"] },
      { key: "google", label: "Google (Gemini / Takeout)", aliases: ["gemini", "google_ai", "youtube", "chrome", "google_activity"] },
      { key: "meta", label: "Meta (IG / FB / Messenger)", aliases: ["instagram", "facebook", "messenger", "meta"] },
      { key: "discord", label: "Discord", aliases: ["discord"] },
      { key: "line", label: "LINE", aliases: ["line"] },
    ];

    const activePlatformsSet = new Set(rawPlatformItems.map((p) => p.platform));
    const exportReminders: ExportReminderItem[] = trackedExportPlatforms.map((item) => {
      let latest = "";
      for (const a of item.aliases) {
        const candidate = lastImportMap.get(a) || "";
        if (candidate && (!latest || candidate > latest)) latest = candidate;
      }
      const lastMs = parseTimestampMs(latest);
      const daysSince = lastMs !== null ? Math.max(0, Math.floor((nowMs - lastMs) / 86400_000)) : null;
      const hasAnyData = item.aliases.some((a) => activePlatformsSet.has(a));
      const overdue =
        daysSince !== null ? daysSince >= exportReminderDays : hasAnyData;
      return {
        platform: item.key,
        label: item.label,
        last_official_import_at: latest,
        days_since_import: daysSince,
        overdue,
      };
    });

    return {
      platforms: rawPlatformItems,
      stale_platforms: rawPlatformItems.filter((p) => p.is_stale),
      export_reminders: exportReminders,
      overdue_exports: exportReminders.filter((e) => e.overdue),
    };
  }

  // ==================== C2: Life Stages ====================

  listLifeStages(): LifeStageRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM life_stages ORDER BY start_date ASC, id ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      name: String(r.name),
      start_date: String(r.start_date),
      end_date: String(r.end_date),
      color: String(r.color || "#3b82f6"),
      note: String(r.note || ""),
      created_at: String(r.created_at),
    }));
  }

  getLifeStage(id: number): LifeStageRecord | null {
    const r = this.db.prepare("SELECT * FROM life_stages WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    if (!r) return null;
    return {
      id: Number(r.id),
      name: String(r.name),
      start_date: String(r.start_date),
      end_date: String(r.end_date),
      color: String(r.color || "#3b82f6"),
      note: String(r.note || ""),
      created_at: String(r.created_at),
    };
  }

  createLifeStage(input: {
    name: string;
    start_date: string;
    end_date: string;
    color?: string;
    note?: string;
  }): LifeStageRecord {
    const name = String(input.name || "").trim().slice(0, 80);
    if (!name) throw new Error("請輸入人生階段名稱。");
    if (!isValidDateString(input.start_date) || !isValidDateString(input.end_date)) {
      throw new Error("日期格式須為 YYYY-MM-DD（Asia/Taipei）。");
    }
    if (input.start_date > input.end_date) {
      throw new Error("開始日期不可晚於結束日期。");
    }
    const color = /^#[0-9a-fA-F]{6}$/.test(String(input.color || ""))
      ? String(input.color)
      : "#3b82f6";
    const note = String(input.note || "").trim().slice(0, 400);
    const createdAt = utcNowIso();
    const res = this.db
      .prepare(
        "INSERT INTO life_stages (name, start_date, end_date, color, note, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(name, input.start_date, input.end_date, color, note, createdAt);
    return {
      id: Number(res.lastInsertRowid),
      name,
      start_date: input.start_date,
      end_date: input.end_date,
      color,
      note,
      created_at: createdAt,
    };
  }

  updateLifeStage(
    id: number,
    input: Partial<{ name: string; start_date: string; end_date: string; color: string; note: string }>
  ): LifeStageRecord | null {
    const existing = this.getLifeStage(id);
    if (!existing) return null;
    const name = input.name !== undefined ? String(input.name).trim().slice(0, 80) : existing.name;
    const startDate = input.start_date !== undefined ? String(input.start_date) : existing.start_date;
    const endDate = input.end_date !== undefined ? String(input.end_date) : existing.end_date;
    const color =
      input.color !== undefined && /^#[0-9a-fA-F]{6}$/.test(input.color)
        ? input.color
        : existing.color;
    const note = input.note !== undefined ? String(input.note).trim().slice(0, 400) : existing.note;
    if (!name) throw new Error("請輸入人生階段名稱。");
    if (!isValidDateString(startDate) || !isValidDateString(endDate)) {
      throw new Error("日期格式須為 YYYY-MM-DD。");
    }
    if (startDate > endDate) throw new Error("開始日期不可晚於結束日期。");

    this.db
      .prepare(
        "UPDATE life_stages SET name = ?, start_date = ?, end_date = ?, color = ?, note = ? WHERE id = ?"
      )
      .run(name, startDate, endDate, color, note, id);
    return this.getLifeStage(id);
  }

  deleteLifeStage(id: number): boolean {
    const res = this.db.prepare("DELETE FROM life_stages WHERE id = ?").run(id);
    return Number(res.changes || 0) > 0;
  }

  // ==================== C3: People Directory & Cross-Platform Identity ====================

  private getAliasStatsMap(): Map<string, { count: number; first: string; last: string }> {
    const rows = this.db
      .prepare(
        `SELECT c.platform, m.speaker,
                COUNT(*) AS cnt,
                MIN(COALESCE(NULLIF(m.created_at, ''), m.first_seen_at)) AS first_ts,
                MAX(COALESCE(NULLIF(m.created_at, ''), m.first_seen_at)) AS last_ts
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE m.is_deleted = 0 AND c.is_deleted = 0 AND m.speaker != ''
         GROUP BY c.platform, m.speaker`
      )
      .all() as Array<Record<string, unknown>>;
    const map = new Map<string, { count: number; first: string; last: string }>();
    for (const r of rows) {
      map.set(`${String(r.platform)}::${String(r.speaker)}`, {
        count: Number(r.cnt || 0),
        first: String(r.first_ts || ""),
        last: String(r.last_ts || ""),
      });
    }
    return map;
  }

  listPeople(): PersonRecord[] {
    const peopleRows = this.db
      .prepare("SELECT * FROM people ORDER BY updated_at DESC, id ASC")
      .all() as Array<Record<string, unknown>>;
    const aliasRows = this.db
      .prepare("SELECT * FROM person_aliases ORDER BY platform ASC, speaker_name ASC")
      .all() as Array<Record<string, unknown>>;
    const statsMap = this.getAliasStatsMap();

    const aliasesByPerson = new Map<number, PersonAliasRecord[]>();
    for (const a of aliasRows) {
      const pid = Number(a.person_id);
      const list = aliasesByPerson.get(pid) || [];
      list.push({
        id: Number(a.id),
        person_id: pid,
        platform: String(a.platform),
        speaker_name: String(a.speaker_name),
      });
      aliasesByPerson.set(pid, list);
    }

    return peopleRows
      .map((p) => {
        const pid = Number(p.id);
        const aliases = aliasesByPerson.get(pid) || [];
        let messageCount = 0;
        let firstSeen = "";
        let lastSeen = "";
        for (const al of aliases) {
          const st = statsMap.get(`${al.platform}::${al.speaker_name}`);
          if (!st) continue;
          messageCount += st.count;
          if (st.first && (!firstSeen || st.first < firstSeen)) firstSeen = st.first;
          if (st.last && (!lastSeen || st.last > lastSeen)) lastSeen = st.last;
        }
        return {
          id: pid,
          display_name: String(p.display_name),
          note: String(p.note || ""),
          is_self: Number(p.is_self || 0) === 1,
          created_at: String(p.created_at),
          updated_at: String(p.updated_at),
          aliases,
          message_count: messageCount,
          first_seen_at: firstSeen,
          last_seen_at: lastSeen,
        };
      })
      .sort((a, b) => b.message_count - a.message_count || a.display_name.localeCompare(b.display_name));
  }

  createPerson(input: {
    display_name: string;
    note?: string;
    is_self?: boolean;
    aliases?: Array<{ platform: string; speaker_name: string }>;
  }): PersonRecord {
    const displayName = String(input.display_name || "").trim().slice(0, 120);
    if (!displayName) throw new Error("請輸入人物顯示名稱。");
    const note = String(input.note || "").trim().slice(0, 400);
    const isSelf = input.is_self ? 1 : 0;
    const now = utcNowIso();

    this.db.exec("BEGIN IMMEDIATE;");
    let personId = 0;
    try {
      const res = this.db
        .prepare("INSERT INTO people (display_name, note, is_self, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
        .run(displayName, note, isSelf, now, now);
      personId = Number(res.lastInsertRowid);
      const insAlias = this.db.prepare(
        "INSERT OR REPLACE INTO person_aliases (person_id, platform, speaker_name) VALUES (?, ?, ?)"
      );
      for (const al of input.aliases || []) {
        const plat = String(al.platform || "").trim().toLowerCase();
        const spk = String(al.speaker_name || "").trim();
        if (plat && spk) {
          insAlias.run(personId, plat, spk);
        }
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }

    return this.listPeople().find((p) => p.id === personId)!;
  }

  updatePerson(
    id: number,
    input: {
      display_name?: string;
      note?: string;
      is_self?: boolean;
      aliases?: Array<{ platform: string; speaker_name: string }>;
    }
  ): PersonRecord | null {
    const existing = this.db.prepare("SELECT * FROM people WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    if (!existing) return null;

    const displayName =
      input.display_name !== undefined
        ? String(input.display_name).trim().slice(0, 120)
        : String(existing.display_name);
    if (!displayName) throw new Error("人物名稱不可為空。");
    const note =
      input.note !== undefined ? String(input.note).trim().slice(0, 400) : String(existing.note || "");
    const isSelf =
      input.is_self !== undefined ? (input.is_self ? 1 : 0) : Number(existing.is_self || 0);
    const now = utcNowIso();

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare("UPDATE people SET display_name = ?, note = ?, is_self = ?, updated_at = ? WHERE id = ?")
        .run(displayName, note, isSelf, now, id);
      if (Array.isArray(input.aliases)) {
        this.db.prepare("DELETE FROM person_aliases WHERE person_id = ?").run(id);
        const insAlias = this.db.prepare(
          "INSERT OR REPLACE INTO person_aliases (person_id, platform, speaker_name) VALUES (?, ?, ?)"
        );
        for (const al of input.aliases) {
          const plat = String(al.platform || "").trim().toLowerCase();
          const spk = String(al.speaker_name || "").trim();
          if (plat && spk) {
            insAlias.run(id, plat, spk);
          }
        }
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }

    return this.listPeople().find((p) => p.id === id) || null;
  }

  deletePerson(id: number): boolean {
    const res = this.db.prepare("DELETE FROM people WHERE id = ?").run(id);
    return Number(res.changes || 0) > 0;
  }

  /**
   * P0-6: Post-import reclassification of speaker names as Self (`role='user'`) or Other (`role='other'`).
   * Updates DB messages, recomputes msg_hash & content_hash, refreshes FTS5, and rewrites raw.json & conversation.md.
   */
  reclassifySelfSpeaker(input: {
    platform: string;
    speaker_names: string[];
    is_self: boolean;
  }): { updated_messages: number; updated_conversations: number } {
    if (this.is_read_only) throw new Error("ArchiveStorage is opened in read-only mode");
    const platform = String(input.platform || "").trim().toLowerCase();
    const names = Array.from(
      new Set(
        (input.speaker_names || [])
          .map((s) => String(s || "").trim())
          .filter(Boolean)
      )
    );
    if (!platform || names.length === 0) {
      return { updated_messages: 0, updated_conversations: 0 };
    }
    const targetRole = input.is_self ? "user" : "other";
    const placeholders = names.map(() => "?").join(",");

    const affectedRows = this.db
      .prepare(
        `SELECT DISTINCT m.conversation_id
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE c.platform = ? AND m.speaker IN (${placeholders}) AND m.role != ?`
      )
      .all(platform, ...names, targetRole) as Array<{ conversation_id: number }>;

    if (affectedRows.length === 0) {
      return { updated_messages: 0, updated_conversations: 0 };
    }

    let updatedMessages = 0;
    let updatedConversations = 0;
    const nameSet = new Set(names);

    for (const row of affectedRows) {
      const convId = Number(row.conversation_id);
      const conv = this.getConversation(convId);
      if (!conv) continue;

      let convChanged = false;
      const updateRole = (m: StoredMessage) => {
        if (nameSet.has(m.speaker) && m.role !== targetRole) {
          m.role = targetRole;
          m.msg_hash = shortHash(
            JSON.stringify({
              attachments: (m.attachments || []).map((a) => a.sha256 || a.relpath),
              content_md: m.content_md,
              role: m.role,
              speaker: m.speaker,
            }),
            16
          );
          updatedMessages += 1;
          convChanged = true;
        }
      };

      for (const m of conv.messages) updateRole(m);
      for (const dm of conv.deleted_messages) updateRole(dm);
      if (!convChanged) continue;

      const newContentHash = shortHash(
        JSON.stringify({
          title: conv.title,
          account_id: conv.account_id,
          model_name: conv.model_name,
          system_prompt: conv.system_prompt,
          custom_instructions: conv.custom_instructions,
          project_name: conv.project_name,
          model_params: conv.model_params,
          branches_count: conv.branches.length,
          branches_ids: conv.branches.map((b) => `${b.branch_id}:${b.messages.length}`),
          msgs: conv.messages.map(
            (m) =>
              `${m.msg_hash}:${m.missing_strikes || 0}:${m.partial_missing_strikes || 0}:${m.model_name || ""}:${(m.citations || []).length}`
          ),
        }),
        24
      );

      this.db.exec("BEGIN IMMEDIATE;");
      try {
        this.db
          .prepare("UPDATE conversations SET content_hash = ? WHERE id = ?")
          .run(newContentHash, convId);
        this.replaceConversationMessages(convId, conv.messages, conv.deleted_messages);
        this.updateFts(
          convId,
          conv.platform,
          conv.account_id,
          conv.title,
          conv.messages,
          conv.deleted_messages,
          conv.branches,
          conv.system_prompt,
          { isNew: false, oldPlatform: conv.platform, oldTitle: conv.title }
        );
        this.db.exec("COMMIT;");
      } catch (err) {
        this.db.exec("ROLLBACK;");
        throw err;
      }

      this.writeFiles({
        folder_relpath: conv.folder_relpath,
        platform: conv.platform,
        account_id: conv.account_id,
        external_id: conv.external_id,
        title: conv.title,
        url: conv.url,
        source_type: conv.source_type,
        model_name: conv.model_name,
        system_prompt: conv.system_prompt,
        custom_instructions: conv.custom_instructions,
        project_name: conv.project_name,
        model_params: conv.model_params,
        has_sensitive: conv.has_sensitive,
        sensitive_types: conv.sensitive_types,
        branches: conv.branches,
        created_at: conv.created_at,
        updated_at: conv.updated_at,
        last_seen_at: conv.last_seen_at,
        is_deleted: conv.is_deleted,
        deleted_at: conv.deleted_at,
        messages: conv.messages,
        deleted_messages: conv.deleted_messages,
      });
      updatedConversations += 1;
    }

    return { updated_messages: updatedMessages, updated_conversations: updatedConversations };
  }

  /**
   * Lists the Top N (default 20) unmapped speakers across all platforms to assist human tagging (C3).
   */
  getPeopleSuggestions(limit = 20): SpeakerSuggestion[] {
    const rows = this.db
      .prepare(
        `SELECT c.platform, m.speaker AS speaker_name,
                COUNT(*) AS message_count,
                MIN(COALESCE(NULLIF(m.created_at, ''), m.first_seen_at)) AS first_seen_at,
                MAX(COALESCE(NULLIF(m.created_at, ''), m.first_seen_at)) AS last_seen_at
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         LEFT JOIN person_aliases pa ON pa.platform = c.platform AND pa.speaker_name = m.speaker
         WHERE m.is_deleted = 0 AND c.is_deleted = 0
           AND m.speaker != ''
           AND LOWER(m.speaker) NOT IN ('me', 'user', 'assistant', 'system', 'chrome')
           AND pa.id IS NULL
         GROUP BY c.platform, m.speaker
         ORDER BY message_count DESC, last_seen_at DESC
         LIMIT ?`
      )
      .all(Math.max(1, Math.min(100, limit))) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      platform: String(r.platform),
      speaker_name: String(r.speaker_name),
      message_count: Number(r.message_count || 0),
      first_seen_at: String(r.first_seen_at || ""),
      last_seen_at: String(r.last_seen_at || ""),
    }));
  }

  getThirdPartyPrivacyNames(): string[] {
    const names = new Set<string>();
    const peopleRows = this.db
      .prepare("SELECT display_name FROM people WHERE is_self = 0")
      .all() as Array<Record<string, unknown>>;
    for (const r of peopleRows) {
      const n = String(r.display_name || "").trim();
      if (n.length >= 2) names.add(n);
    }
    const aliasRows = this.db
      .prepare(
        `SELECT pa.speaker_name
         FROM person_aliases pa
         JOIN people p ON p.id = pa.person_id
         WHERE p.is_self = 0`
      )
      .all() as Array<Record<string, unknown>>;
    for (const r of aliasRows) {
      const n = String(r.speaker_name || "").trim();
      if (n.length >= 2) names.add(n);
    }
    const otherSpeakers = this.db
      .prepare(
        `SELECT DISTINCT m.speaker
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE m.is_deleted = 0 AND c.is_deleted = 0
           AND m.role != 'user' AND m.speaker != ''
           AND c.platform IN ('instagram', 'facebook', 'messenger', 'discord', 'line')`
      )
      .all() as Array<Record<string, unknown>>;
    for (const r of otherSpeakers) {
      const n = String(r.speaker || "").trim();
      if (n.length >= 2) names.add(n);
    }
    return Array.from(names);
  }

  // ==================== C1 & P1-1: Indexed Browse by Date (Asia/Taipei) ====================

  countTimelineDays(options?: {
    start_date?: string;
    end_date?: string;
    platform?: string;
    account_id?: string;
  }): number {
    const clauses = ["m.is_deleted = 0", "c.is_deleted = 0", "m.taipei_date != ''", "m.taipei_date != '0000-00-00'"];
    const params: Array<string | number> = [];
    if (options?.platform) {
      clauses.push("c.platform = ?");
      params.push(options.platform);
    }
    if (options?.account_id) {
      clauses.push("c.account_id = ?");
      params.push(options.account_id);
    }
    if (options?.start_date && isValidDateString(options.start_date)) {
      clauses.push("m.taipei_date >= ?");
      params.push(options.start_date);
    }
    if (options?.end_date && isValidDateString(options.end_date)) {
      clauses.push("m.taipei_date <= ?");
      params.push(options.end_date);
    }
    const row = this.db
      .prepare(
        `SELECT COUNT(DISTINCT m.taipei_date) AS cnt
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE ${clauses.join(" AND ")}`
      )
      .get(...params) as Record<string, unknown>;
    return Number(row?.cnt || 0);
  }

  listTimelineDays(options?: {
    start_date?: string;
    end_date?: string;
    platform?: string;
    account_id?: string;
    limit?: number;
    offset?: number;
  }): TimelineDaySummary[] {
    const clauses = ["m.is_deleted = 0", "c.is_deleted = 0", "m.taipei_date != ''", "m.taipei_date != '0000-00-00'"];
    const params: Array<string | number> = [];
    if (options?.platform) {
      clauses.push("c.platform = ?");
      params.push(options.platform);
    }
    if (options?.account_id) {
      clauses.push("c.account_id = ?");
      params.push(options.account_id);
    }
    if (options?.start_date && isValidDateString(options.start_date)) {
      clauses.push("m.taipei_date >= ?");
      params.push(options.start_date);
    }
    if (options?.end_date && isValidDateString(options.end_date)) {
      clauses.push("m.taipei_date <= ?");
      params.push(options.end_date);
    }

    const stages = this.listLifeStages();
    const limit = Math.max(1, Math.min(1000, options?.limit ?? 365));
    const offset = Math.max(0, options?.offset ?? 0);

    const rows = this.db
      .prepare(
        `SELECT m.taipei_date AS day_date,
                COUNT(*) AS message_count,
                SUM(CASE WHEN m.timestamp_source = 'captured' THEN 1 ELSE 0 END) AS captured_count,
                GROUP_CONCAT(DISTINCT c.platform) AS platforms_csv
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE ${clauses.join(" AND ")}
         GROUP BY m.taipei_date
         ORDER BY m.taipei_date DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as Array<Record<string, unknown>>;

    return rows.map((r) => {
      const date = String(r.day_date || "");
      const platforms = String(r.platforms_csv || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .sort();
      return {
        date,
        message_count: Number(r.message_count || 0),
        captured_count: Number(r.captured_count || 0),
        platforms,
        life_stages: stages
          .filter((s) => date >= s.start_date && date <= s.end_date)
          .map((s) => ({ id: s.id, name: s.name, color: s.color })),
      };
    });
  }

  getTimelineMessages(options: {
    date?: string;
    start_date?: string;
    end_date?: string;
    platform?: string;
    account_id?: string;
    limit?: number;
    offset?: number;
  }): {
    start_date: string;
    end_date: string;
    total: number;
    captured_count: number;
    life_stages: LifeStageRecord[];
    items: TimelineMessageItem[];
  } {
    const startDate =
      options.date && isValidDateString(options.date)
        ? options.date
        : options.start_date && isValidDateString(options.start_date)
          ? options.start_date
          : "";
    const endDate =
      options.date && isValidDateString(options.date)
        ? options.date
        : options.end_date && isValidDateString(options.end_date)
          ? options.end_date
          : startDate;

    const clauses = ["m.is_deleted = 0", "c.is_deleted = 0", "m.taipei_date != ''", "m.taipei_date != '0000-00-00'"];
    const params: Array<string | number> = [];
    if (options.platform) {
      clauses.push("c.platform = ?");
      params.push(options.platform);
    }
    if (options.account_id) {
      clauses.push("c.account_id = ?");
      params.push(options.account_id);
    }
    if (startDate) {
      clauses.push("m.taipei_date >= ?");
      params.push(startDate);
    }
    if (endDate) {
      clauses.push("m.taipei_date <= ?");
      params.push(endDate);
    }

    const whereSql = clauses.join(" AND ");
    const totalsRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt,
                SUM(CASE WHEN m.timestamp_source = 'captured' THEN 1 ELSE 0 END) AS cap_cnt
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE ${whereSql}`
      )
      .get(...params) as Record<string, unknown>;
    const total = Number(totalsRow?.cnt || 0);
    const capturedCount = Number(totalsRow?.cap_cnt || 0);

    // Build person alias lookup map
    const personLookup = new Map<string, { id: number; name: string; note: string }>();
    for (const person of this.listPeople()) {
      for (const al of person.aliases) {
        personLookup.set(`${al.platform}::${al.speaker_name}`, {
          id: person.id,
          name: person.display_name,
          note: person.note,
        });
      }
    }

    const limit = Math.max(1, Math.min(2000, options.limit ?? 500));
    const offset = Math.max(0, options.offset ?? 0);

    const rows =
      total > 0
        ? (this.db
            .prepare(
              `SELECT m.*, c.platform, c.account_id, c.title AS conversation_title, c.created_at AS conv_created_at
               FROM messages m
               JOIN conversations c ON c.id = m.conversation_id
               WHERE ${whereSql}
               ORDER BY COALESCE(unixepoch(COALESCE(NULLIF(m.created_at, ''), m.first_seen_at), 'subsec'), 0) ASC, COALESCE(NULLIF(m.created_at, ''), m.first_seen_at) ASC, m.conversation_id ASC, m.seq ASC
               LIMIT ? OFFSET ?`
            )
            .all(...params, limit, offset) as Array<Record<string, unknown>>)
        : [];

    const items: TimelineMessageItem[] = rows.map((r) => {
      const effTs = String(r.created_at || r.first_seen_at || r.conv_created_at || "");
      const tDate = String(r.taipei_date || "") || toTaipeiDate(effTs);
      const plat = String(r.platform);
      const speaker = String(r.speaker || "");
      const person = speaker ? personLookup.get(`${plat}::${speaker}`) : undefined;
      const tsSource: "source" | "captured" = r.timestamp_source === "captured" ? "captured" : "source";
      const sensitiveTags = parseJsonSafe<string[]>(r.sensitive_tags_json, []).filter(Boolean);
      return {
        id: Number(r.id),
        conversation_id: Number(r.conversation_id),
        conversation_title: String(r.conversation_title),
        platform: plat,
        account_id: String(r.account_id || "default"),
        channel_type: inferChannelType(plat),
        seq: Number(r.seq || 0),
        role: String(r.role || "assistant"),
        speaker,
        ...(person ? { person_id: person.id, person_name: person.name, person_note: person.note } : {}),
        content_md: String(r.content_md || ""),
        created_at: effTs,
        first_seen_at: String(r.first_seen_at || effTs),
        taipei_date: tDate,
        taipei_time: toTaipeiTime(effTs),
        timestamp_source: tsSource,
        ...(r.model_name ? { model_name: String(r.model_name) } : {}),
        ...(sensitiveTags.length > 0 ? { sensitive_tags: sensitiveTags } : {}),
        attachments: parseJsonSafe<StoredAttachmentMeta[]>(r.attachments_json, []),
      };
    });

    items.sort((a, b) => {
      const am = parseTimestampMs(a.created_at) ?? 0;
      const bm = parseTimestampMs(b.created_at) ?? 0;
      return am - bm || a.conversation_id - b.conversation_id || a.seq - b.seq;
    });

    const stages = this.listLifeStages().filter((s) => {
      if (!startDate && !endDate) return true;
      const effStart = startDate || "0000-01-01";
      const effEnd = endDate || "9999-12-31";
      return s.start_date <= effEnd && s.end_date >= effStart;
    });

    return {
      start_date: startDate,
      end_date: endDate,
      total,
      captured_count: capturedCount,
      life_stages: stages,
      items,
    };
  }

  // ==================== B4 + C2 + C5: Streaming Corpus ETL ====================

  private buildCorpusRecordsForConversation(
    conv: Record<string, unknown>,
    msgs: StoredMessage[],
    options: {
      mode: "self_only" | "all";
      start_date?: string;
      end_date?: string;
      exclude_sensitive: boolean;
      redact_privacy: boolean;
      thirdPartyNames: string[];
      personPlaceholders: Map<string, string>;
      stages: LifeStageRecord[];
    }
  ): { lines: string[]; excludedSensitiveCount: number } {
    const platform = String(conv.platform);
    const accountId = String(conv.account_id || "default");
    const externalId = String(conv.external_id);
    const title = String(conv.title);
    const convCreated = String(conv.created_at);
    const convModelName = String(conv.model_name || "");
    const convProjectName = String(conv.project_name || "");
    const channelType = inferChannelType(platform);

    const lines: string[] = [];
    let excludedSensitiveCount = 0;
    let lastNonSelfText = "";

    const maybeRedact = (txt: string) =>
      options.redact_privacy
        ? redactPrivacyText(txt, {
            thirdPartyNames: options.thirdPartyNames,
            personPlaceholders: options.personPlaceholders,
          })
        : txt;

    for (const m of msgs) {
      const hasMsgSensitive = Boolean(m.sensitive_tags && m.sensitive_tags.length > 0);
      if (options.exclude_sensitive && hasMsgSensitive) {
        excludedSensitiveCount += 1;
        if (m.role !== "user") lastNonSelfText = "";
        continue;
      }

      const effTs = m.created_at || convCreated;
      if (
        (options.start_date || options.end_date) &&
        !isTimestampInTaipeiRange(effTs, options.start_date, options.end_date)
      ) {
        if (m.role !== "user" && m.content_md.trim()) {
          lastNonSelfText = m.content_md.slice(0, 1000);
        }
        continue;
      }

      const speakerRole =
        m.role === "other" || m.role === "system"
          ? m.role
          : m.role === "activity"
            ? "activity"
            : channelType === "notes" || m.role === "user"
              ? "self"
              : channelType === "activity"
                ? "activity"
                : channelType === "social"
                  ? "other"
                  : "ai";
      let speakerName =
        m.speaker || (speakerRole === "self" ? "Me" : PLATFORM_LABELS[platform] || platform);
      if (options.redact_privacy && speakerRole === "other") {
        const key = speakerName.toLowerCase();
        let ph = options.personPlaceholders.get(key);
        if (!ph) {
          ph = `[PERSON_${options.personPlaceholders.size + 1}]`;
          options.personPlaceholders.set(key, ph);
        }
        speakerName = ph;
      }

      const uid = shortHash(
        `${platform}|${accountId}|${externalId}|${m.seq}|${m.msg_hash}`,
        24
      );
      const effModel = m.model_name || convModelName;
      const taipeiDate = toTaipeiDate(effTs);
      const matchingStages = taipeiDate
        ? options.stages
            .filter((s) => taipeiDate >= s.start_date && taipeiDate <= s.end_date)
            .map((s) => s.name)
        : [];

      if (options.mode === "self_only") {
        if (speakerRole === "self" && m.content_md.trim()) {
          lines.push(
            JSON.stringify({
              uid,
              ts: effTs,
              taipei_date: taipeiDate,
              first_seen_at: m.first_seen_at,
              timestamp_source: m.timestamp_source,
              platform,
              account_id: accountId,
              channel_type: channelType,
              room_name: maybeRedact(title),
              ...(matchingStages.length > 0 ? { life_stages: matchingStages } : {}),
              ...(effModel ? { model_name: effModel } : {}),
              ...(convProjectName ? { project_name: convProjectName } : {}),
              ...(hasMsgSensitive ? { sensitive_tags: m.sensitive_tags } : {}),
              prompt_context: maybeRedact(lastNonSelfText),
              self_text: maybeRedact(m.content_md),
            })
          );
        } else if (m.content_md.trim()) {
          lastNonSelfText = m.content_md.slice(0, 1000);
        }
      } else {
        lines.push(
          JSON.stringify({
            uid,
            ts: effTs,
            taipei_date: taipeiDate,
            first_seen_at: m.first_seen_at,
            timestamp_source: m.timestamp_source,
            platform,
            account_id: accountId,
            channel_type: channelType,
            room_id: externalId,
            room_name: maybeRedact(title),
            ...(matchingStages.length > 0 ? { life_stages: matchingStages } : {}),
            ...(effModel ? { model_name: effModel } : {}),
            ...(convProjectName ? { project_name: convProjectName } : {}),
            ...(hasMsgSensitive ? { sensitive_tags: m.sensitive_tags } : {}),
            ...(m.citations && m.citations.length > 0 ? { citations: m.citations } : {}),
            speaker_role: speakerRole,
            speaker_name: speakerName,
            text: maybeRedact(m.content_md),
            media: m.attachments.map((a) => a.relpath).filter(Boolean),
          })
        );
      }
    }

    return { lines, excludedSensitiveCount };
  }

  /**
   * B4: True streaming JSONL corpus exporter — fetches conversations in bounded batches (50/page)
   * and writes directly to any Writable stream with backpressure so memory stays flat.
   */
  async streamCorpusJsonl(
    writable: Writable,
    options?: {
      mode?: "self_only" | "all";
      platform?: string;
      account_id?: string;
      start_date?: string;
      end_date?: string;
      life_stage_id?: number;
      exclude_sensitive?: boolean;
      redact_privacy?: boolean;
    }
  ): Promise<{ filename: string; recordCount: number; excludedSensitiveCount: number }> {
    const mode = options?.mode === "self_only" ? "self_only" : "all";
    const platformFilter = (options?.platform || "").trim();
    const accountFilter = (options?.account_id || "").trim();
    const excludeSensitive = Boolean(options?.exclude_sensitive);
    const redactPrivacy = Boolean(options?.redact_privacy);

    let startDate = options?.start_date && isValidDateString(options.start_date) ? options.start_date : undefined;
    let endDate = options?.end_date && isValidDateString(options.end_date) ? options.end_date : undefined;

    if (options?.life_stage_id) {
      const stage = this.getLifeStage(options.life_stage_id);
      if (stage) {
        startDate = startDate && startDate > stage.start_date ? startDate : stage.start_date;
        endDate = endDate && endDate < stage.end_date ? endDate : stage.end_date;
      }
    }

    const clauses = ["is_deleted = 0"];
    const params: Array<string | number> = [];
    if (platformFilter) {
      clauses.push("platform = ?");
      params.push(platformFilter);
    }
    if (accountFilter) {
      clauses.push("account_id = ?");
      params.push(accountFilter);
    }

    const pageSize = 50;
    const convPageStmt = this.db.prepare(
      `SELECT * FROM conversations WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC, id ASC LIMIT ? OFFSET ?`
    );
    const getMsgsStmt = this.db.prepare(
      "SELECT * FROM messages WHERE conversation_id = ? AND is_deleted = 0 ORDER BY seq ASC"
    );

    const thirdPartyNames = redactPrivacy ? this.getThirdPartyPrivacyNames() : [];
    const personPlaceholders = new Map<string, string>();
    const stages = this.listLifeStages();

    let offset = 0;
    let recordCount = 0;
    let excludedSensitiveCount = 0;

    while (true) {
      const convBatch = convPageStmt.all(...params, pageSize, offset) as Array<Record<string, unknown>>;
      if (convBatch.length === 0) break;

      for (const conv of convBatch) {
        const msgs = (getMsgsStmt.all(Number(conv.id)) as Array<Record<string, unknown>>).map(
          toStoredMessage
        );
        const built = this.buildCorpusRecordsForConversation(conv, msgs, {
          mode,
          start_date: startDate,
          end_date: endDate,
          exclude_sensitive: excludeSensitive,
          redact_privacy: redactPrivacy,
          thirdPartyNames,
          personPlaceholders,
          stages,
        });
        excludedSensitiveCount += built.excludedSensitiveCount;
        for (const line of built.lines) {
          recordCount += 1;
          if (!writable.write(`${line}\n`, "utf8")) {
            await once(writable, "drain");
          }
        }
      }

      if (convBatch.length < pageSize) break;
      offset += convBatch.length;
      // Yield to event loop between batches so /api/health stays responsive
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    return {
      filename: mode === "self_only" ? "corpus_self_only.jsonl" : "corpus_all.jsonl",
      recordCount,
      excludedSensitiveCount,
    };
  }

  exportCorpusJsonl(options?: {
    mode?: "self_only" | "all";
    platform?: string;
    account_id?: string;
    start_date?: string;
    end_date?: string;
    life_stage_id?: number;
    exclude_sensitive?: boolean;
    redact_privacy?: boolean;
  }): { filename: string; content: string; recordCount: number; excludedSensitiveCount: number } {
    const mode = options?.mode === "self_only" ? "self_only" : "all";
    const platformFilter = (options?.platform || "").trim();
    const accountFilter = (options?.account_id || "").trim();
    const excludeSensitive = Boolean(options?.exclude_sensitive);
    const redactPrivacy = Boolean(options?.redact_privacy);

    let startDate = options?.start_date && isValidDateString(options.start_date) ? options.start_date : undefined;
    let endDate = options?.end_date && isValidDateString(options.end_date) ? options.end_date : undefined;

    if (options?.life_stage_id) {
      const stage = this.getLifeStage(options.life_stage_id);
      if (stage) {
        startDate = startDate && startDate > stage.start_date ? startDate : stage.start_date;
        endDate = endDate && endDate < stage.end_date ? endDate : stage.end_date;
      }
    }

    const clauses = ["is_deleted = 0"];
    const params: string[] = [];
    if (platformFilter) {
      clauses.push("platform = ?");
      params.push(platformFilter);
    }
    if (accountFilter) {
      clauses.push("account_id = ?");
      params.push(accountFilter);
    }

    const convs = this.db
      .prepare(`SELECT * FROM conversations WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC, id ASC`)
      .all(...params) as Array<Record<string, unknown>>;
    const getMsgs = this.db.prepare(
      "SELECT * FROM messages WHERE conversation_id = ? AND is_deleted = 0 ORDER BY seq ASC"
    );

    const thirdPartyNames = redactPrivacy ? this.getThirdPartyPrivacyNames() : [];
    const personPlaceholders = new Map<string, string>();
    const stages = this.listLifeStages();

    const lines: string[] = [];
    let excludedSensitiveCount = 0;

    for (const conv of convs) {
      const msgs = (getMsgs.all(Number(conv.id)) as Array<Record<string, unknown>>).map(toStoredMessage);
      const built = this.buildCorpusRecordsForConversation(conv, msgs, {
        mode,
        start_date: startDate,
        end_date: endDate,
        exclude_sensitive: excludeSensitive,
        redact_privacy: redactPrivacy,
        thirdPartyNames,
        personPlaceholders,
        stages,
      });
      excludedSensitiveCount += built.excludedSensitiveCount;
      lines.push(...built.lines);
    }

    return {
      filename: mode === "self_only" ? "corpus_self_only.jsonl" : "corpus_all.jsonl",
      content: lines.length > 0 ? `${lines.join("\n")}\n` : "",
      recordCount: lines.length,
      excludedSensitiveCount,
    };
  }

  // ==================== P0-3: Incremental Sidebar External IDs ====================

  listExternalIds(platform: string, accountId?: string): string[] {
    const platKey = (platform || "").trim().toLowerCase();
    if (!platKey) return [];
    const clauses = ["platform = ?", "is_deleted = 0"];
    const params: string[] = [platKey];
    if (accountId && accountId.trim()) {
      clauses.push("account_id = ?");
      params.push(sanitizeAccountId(accountId));
    }
    const rows = this.db
      .prepare(`SELECT external_id FROM conversations WHERE ${clauses.join(" AND ")}`)
      .all(...params) as Array<{ external_id?: string }>;
    return rows.map((r) => String(r.external_id || "")).filter(Boolean);
  }

  // ==================== P0-6: Manual Conversation Merge ====================

  mergeConversations(
    sourceId: number,
    targetId: number
  ): {
    target_id: number;
    source_id: number;
    merged_message_count: number;
    added_messages: number;
  } {
    if (this.is_read_only) throw new Error("ArchiveStorage is opened in read-only mode");
    if (sourceId === targetId) {
      throw new Error("來源與目標對話不可相同。");
    }
    const source = this.getConversation(sourceId);
    const target = this.getConversation(targetId);
    if (!source) throw new Error(`找不到來源對話 #${sourceId}`);
    if (!target) throw new Error(`找不到目標對話 #${targetId}`);

    const seenPlatformIds = new Set<string>();
    const seenHashes = new Set<string>();
    const combined: StoredMessage[] = [];

    for (const m of target.messages) {
      if (m.platform_msg_id) seenPlatformIds.add(m.platform_msg_id);
      seenHashes.add(m.msg_hash);
      combined.push({ ...m });
    }

    let addedMessages = 0;
    for (const m of source.messages) {
      if (m.platform_msg_id && seenPlatformIds.has(m.platform_msg_id)) continue;
      if (seenHashes.has(m.msg_hash)) continue;
      if (m.platform_msg_id) seenPlatformIds.add(m.platform_msg_id);
      seenHashes.add(m.msg_hash);
      combined.push({ ...m });
      addedMessages += 1;
    }

    combined.sort((a, b) => {
      const am = parseTimestampMs(a.created_at || a.first_seen_at) ?? Number.MAX_SAFE_INTEGER;
      const bm = parseTimestampMs(b.created_at || b.first_seen_at) ?? Number.MAX_SAFE_INTEGER;
      return am - bm || a.seq - b.seq;
    });

    const finalActive = combined.map((m, idx) => ({ ...m, seq: idx }));
    const deletedMap = new Map<string, DeletedMessageRecord>();
    for (const dm of [...target.deleted_messages, ...source.deleted_messages]) {
      const k = `${dm.msg_hash}:${dm.deleted_at}`;
      if (!deletedMap.has(k)) deletedMap.set(k, dm);
    }
    const finalDeleted = Array.from(deletedMap.values());

    const branchMap = new Map<string, ConversationBranch>();
    for (const b of [...target.branches, ...source.branches]) {
      if (!branchMap.has(b.branch_id)) branchMap.set(b.branch_id, b);
    }
    const finalBranches = Array.from(branchMap.values());

    const sensitiveSet = new Set<string>([...target.sensitive_types, ...source.sensitive_types]);
    const finalSensitiveTypes = Array.from(sensitiveSet).sort();
    const now = utcNowIso();
    const mergedCreatedAt =
      source.created_at && (!target.created_at || source.created_at < target.created_at)
        ? source.created_at
        : target.created_at;
    const mergedUpdatedAt =
      source.updated_at && (!target.updated_at || source.updated_at > target.updated_at)
        ? source.updated_at
        : target.updated_at || now;
    const mergedModel = target.model_name || source.model_name;
    const mergedSystemPrompt = target.system_prompt || source.system_prompt;
    const mergedCustom = target.custom_instructions || source.custom_instructions;
    const mergedProject = target.project_name || source.project_name;
    const mergedParams = { ...source.model_params, ...target.model_params };
    const finalHash = shortHash(
      JSON.stringify({
        title: target.title,
        account_id: target.account_id,
        model_name: mergedModel,
        system_prompt: mergedSystemPrompt,
        custom_instructions: mergedCustom,
        project_name: mergedProject,
        model_params: mergedParams,
        branches_count: finalBranches.length,
        branches_ids: finalBranches.map((b) => `${b.branch_id}:${b.messages.length}`),
        msgs: finalActive.map(
          (m) =>
            `${m.msg_hash}:${m.missing_strikes || 0}:${m.partial_missing_strikes || 0}:${m.model_name || ""}:${(m.citations || []).length}`
        ),
      }),
      24
    );

    const relatedSet = new Set<number>([
      ...(target.related_conversation_ids || []),
      ...(source.related_conversation_ids || []),
      sourceId,
    ]);
    relatedSet.delete(targetId);

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(
          `UPDATE conversations
           SET model_name = ?, system_prompt = ?, custom_instructions = ?, project_name = ?,
               model_params_json = ?, has_sensitive = ?, sensitive_types_json = ?, branches_json = ?,
               related_conversation_ids_json = ?, created_at = ?, updated_at = ?, last_seen_at = ?,
               message_count = ?, deleted_message_count = ?, content_hash = ?
           WHERE id = ?`
        )
        .run(
          mergedModel,
          mergedSystemPrompt,
          mergedCustom,
          mergedProject,
          JSON.stringify(mergedParams),
          finalSensitiveTypes.length > 0 ? 1 : 0,
          JSON.stringify(finalSensitiveTypes),
          JSON.stringify(finalBranches),
          JSON.stringify(Array.from(relatedSet)),
          mergedCreatedAt,
          mergedUpdatedAt,
          now,
          finalActive.length,
          finalDeleted.length,
          finalHash,
          targetId
        );
      this.replaceConversationMessages(targetId, finalActive, finalDeleted);
      this.updateFts(
        targetId,
        target.platform,
        target.account_id,
        target.title,
        finalActive,
        finalDeleted,
        finalBranches,
        mergedSystemPrompt,
        { isNew: false, oldPlatform: target.platform, oldTitle: target.title }
      );
      this.db
        .prepare("UPDATE conversations SET is_deleted = 1, deleted_at = ? WHERE id = ?")
        .run(now, sourceId);
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }

    this.recordEvent({
      event_type: "conversation_merged",
      occurred_at: now,
      conversation_id: targetId,
      platform: target.platform,
      account_id: target.account_id,
      conversation_title: target.title,
      content_preview: `已合併來源對話 #${sourceId}（${source.title}），新增 ${addedMessages} 則訊息`,
    });
    this.recordEvent({
      event_type: "conversation_deleted",
      occurred_at: now,
      conversation_id: sourceId,
      platform: source.platform,
      account_id: source.account_id,
      conversation_title: source.title,
      content_preview: `已合併至目標對話 #${targetId}（${target.title}）並軟刪除`,
    });

    this.writeFiles({
      folder_relpath: target.folder_relpath,
      platform: target.platform,
      account_id: target.account_id,
      external_id: target.external_id,
      title: target.title,
      url: target.url,
      source_type: target.source_type,
      model_name: mergedModel,
      system_prompt: mergedSystemPrompt,
      custom_instructions: mergedCustom,
      project_name: mergedProject,
      model_params: mergedParams,
      has_sensitive: finalSensitiveTypes.length > 0,
      sensitive_types: finalSensitiveTypes,
      branches: finalBranches,
      created_at: mergedCreatedAt,
      updated_at: mergedUpdatedAt,
      last_seen_at: now,
      is_deleted: false,
      deleted_at: "",
      messages: finalActive,
      deleted_messages: finalDeleted,
    });
    this.writeFiles({ ...source, is_deleted: true, deleted_at: now });

    return {
      target_id: targetId,
      source_id: sourceId,
      merged_message_count: finalActive.length,
      added_messages: addedMessages,
    };
  }

  // ==================== P3-5: Duplicate / Similar Conversation Detection & Linking ====================

  linkRelatedConversations(idA: number, idB: number): { id_a: number; id_b: number; related_a: number[]; related_b: number[] } {
    if (this.is_read_only) throw new Error("ArchiveStorage is opened in read-only mode");
    if (idA === idB) throw new Error("無法將對話與自身關聯。");
    const rowA = this.db
      .prepare("SELECT id, related_conversation_ids_json FROM conversations WHERE id = ?")
      .get(idA) as Record<string, unknown> | undefined;
    const rowB = this.db
      .prepare("SELECT id, related_conversation_ids_json FROM conversations WHERE id = ?")
      .get(idB) as Record<string, unknown> | undefined;
    if (!rowA || !rowB) throw new Error("找不到指定的對話。");

    const setA = new Set<number>(parseJsonSafe<number[]>(rowA.related_conversation_ids_json, []));
    const setB = new Set<number>(parseJsonSafe<number[]>(rowB.related_conversation_ids_json, []));
    setA.add(idB);
    setB.add(idA);
    const listA = Array.from(setA).sort((x, y) => x - y);
    const listB = Array.from(setB).sort((x, y) => x - y);

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare("UPDATE conversations SET related_conversation_ids_json = ? WHERE id = ?")
        .run(JSON.stringify(listA), idA);
      this.db
        .prepare("UPDATE conversations SET related_conversation_ids_json = ? WHERE id = ?")
        .run(JSON.stringify(listB), idB);
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }

    return { id_a: idA, id_b: idB, related_a: listA, related_b: listB };
  }

  findDuplicateOrSimilarConversations(limit = 40): Array<{
    reason: string;
    similarity: number;
    conversations: Array<{
      id: number;
      platform: string;
      account_id: string;
      title: string;
      message_count: number;
      created_at: string;
      updated_at: string;
    }>;
  }> {
    const convs = this.db
      .prepare(
        `SELECT c.id, c.platform, c.account_id, c.title, c.message_count, c.created_at, c.updated_at,
                (SELECT m.content_md FROM messages m WHERE m.conversation_id = c.id AND m.is_deleted = 0 AND m.role = 'user' ORDER BY m.seq ASC LIMIT 1) AS first_user_msg
         FROM conversations c
         WHERE c.is_deleted = 0
         ORDER BY c.updated_at DESC
         LIMIT 600`
      )
      .all() as Array<Record<string, unknown>>;

    const normalize = (s: string) =>
      String(s || "")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();

    const makeTrigrams = (s: string): Set<string> => {
      const compact = normalize(s).replace(/\s+/g, "");
      const out = new Set<string>();
      if (compact.length < 3) {
        if (compact) out.add(compact);
        return out;
      }
      for (let i = 0; i <= compact.length - 3; i += 1) {
        out.add(compact.slice(i, i + 3));
      }
      return out;
    };

    const jaccard = (a: Set<string>, b: Set<string>): number => {
      if (a.size === 0 || b.size === 0) return 0;
      let inter = 0;
      for (const x of a) if (b.has(x)) inter += 1;
      const union = a.size + b.size - inter;
      return union > 0 ? inter / union : 0;
    };

    const items = convs.map((c) => {
      const title = String(c.title || "");
      const firstMsg = String(c.first_user_msg || "").slice(0, 240);
      return {
        id: Number(c.id),
        platform: String(c.platform),
        account_id: String(c.account_id || "default"),
        title,
        message_count: Number(c.message_count || 0),
        created_at: String(c.created_at || ""),
        updated_at: String(c.updated_at || ""),
        normTitle: normalize(title),
        normPrompt: normalize(firstMsg),
        promptGrams: makeTrigrams(firstMsg),
      };
    });

    const results: Array<{
      reason: string;
      similarity: number;
      conversations: Array<{
        id: number;
        platform: string;
        account_id: string;
        title: string;
        message_count: number;
        created_at: string;
        updated_at: string;
      }>;
    }> = [];
    const seenPairs = new Set<string>();

    for (let i = 0; i < items.length && results.length < limit; i += 1) {
      const a = items[i];
      for (let j = i + 1; j < items.length && results.length < limit; j += 1) {
        const b = items[j];
        const pairKey = `${Math.min(a.id, b.id)}:${Math.max(a.id, b.id)}`;
        if (seenPairs.has(pairKey)) continue;

        let reason = "";
        let sim = 0;
        if (a.normTitle && a.normTitle.length >= 6 && a.normTitle === b.normTitle) {
          reason = a.platform === b.platform ? "同平台標題完全相同" : "跨平台標題完全相同";
          sim = 1.0;
        } else if (a.normPrompt.length >= 20 && b.normPrompt.length >= 20) {
          const jSim = jaccard(a.promptGrams, b.promptGrams);
          if (jSim >= 0.72) {
            reason = a.platform === b.platform ? "首則提問高度相似" : "跨平台重複提問";
            sim = Number(jSim.toFixed(2));
          }
        }
        if (reason) {
          seenPairs.add(pairKey);
          results.push({
            reason,
            similarity: sim,
            conversations: [
              {
                id: a.id,
                platform: a.platform,
                account_id: a.account_id,
                title: a.title,
                message_count: a.message_count,
                created_at: a.created_at,
                updated_at: a.updated_at,
              },
              {
                id: b.id,
                platform: b.platform,
                account_id: b.account_id,
                title: b.title,
                message_count: b.message_count,
                created_at: b.created_at,
                updated_at: b.updated_at,
              },
            ],
          });
        }
      }
    }

    return results.sort((x, y) => y.similarity - x.similarity);
  }

  // ==================== P3-2: Asset Text / OCR Indexing ====================

  listPendingOcrAssets(limit = 50): Array<{
    sha256: string;
    relpath: string;
    stored_mime: string;
    size_bytes: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT sha256, relpath, stored_mime, size_bytes
         FROM assets
         WHERE ocr_status = ''
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(Math.max(1, Math.min(500, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      sha256: String(r.sha256),
      relpath: String(r.relpath),
      stored_mime: String(r.stored_mime || ""),
      size_bytes: Number(r.size_bytes || 0),
    }));
  }

  updateAssetOcr(sha256: string, ocrText: string, status: string): number {
    const cleanText = String(ocrText || "").trim().slice(0, 120_000);
    this.db
      .prepare("UPDATE assets SET ocr_text = ?, ocr_status = ? WHERE sha256 = ?")
      .run(cleanText, status, sha256);

    if (!cleanText) return 0;

    // Refresh FTS5 for any conversations referencing this asset
    const likePat = `%${escapeSqlLike(sha256)}%`;
    const convRows = this.db
      .prepare(
        `SELECT DISTINCT conversation_id
         FROM messages
         WHERE attachments_json LIKE ? ESCAPE '\\'`
      )
      .all(likePat) as Array<{ conversation_id: number }>;

    let refreshed = 0;
    for (const row of convRows) {
      const conv = this.getConversation(Number(row.conversation_id));
      if (!conv) continue;
      this.updateFts(
        conv.id,
        conv.platform,
        conv.account_id,
        conv.title,
        conv.messages,
        conv.deleted_messages,
        conv.branches,
        conv.system_prompt,
        { isNew: false, oldPlatform: conv.platform, oldTitle: conv.title }
      );
      refreshed += 1;
    }
    return refreshed;
  }

  // ==================== P3-4: Local Semantic Search Embeddings ====================

  saveConversationEmbedding(input: {
    conversation_id: number;
    model: string;
    vector: number[];
    content_hash: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO conversation_embeddings (conversation_id, model, vector_json, content_hash, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET
           model = excluded.model,
           vector_json = excluded.vector_json,
           content_hash = excluded.content_hash,
           updated_at = excluded.updated_at`
      )
      .run(
        input.conversation_id,
        input.model,
        JSON.stringify(input.vector),
        input.content_hash,
        utcNowIso()
      );
  }

  listConversationEmbeddings(model?: string): Array<{
    conversation_id: number;
    model: string;
    vector: number[];
    content_hash: string;
  }> {
    const rows = model
      ? (this.db
          .prepare(
            `SELECT e.conversation_id, e.model, e.vector_json, e.content_hash
             FROM conversation_embeddings e
             JOIN conversations c ON c.id = e.conversation_id
             WHERE c.is_deleted = 0 AND e.model = ?`
          )
          .all(model) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(
            `SELECT e.conversation_id, e.model, e.vector_json, e.content_hash
             FROM conversation_embeddings e
             JOIN conversations c ON c.id = e.conversation_id
             WHERE c.is_deleted = 0`
          )
          .all() as Array<Record<string, unknown>>);

    return rows
      .map((r) => ({
        conversation_id: Number(r.conversation_id),
        model: String(r.model || ""),
        vector: parseJsonSafe<number[]>(r.vector_json, []),
        content_hash: String(r.content_hash || ""),
      }))
      .filter((r) => Array.isArray(r.vector) && r.vector.length > 0);
  }

  listConversationsForEmbedding(
    model: string,
    limit = 200
  ): Array<{ id: number; title: string; content_hash: string; text: string }> {
    const rows = this.db
      .prepare(
        `SELECT c.id, c.title, c.content_hash, c.system_prompt
         FROM conversations c
         LEFT JOIN conversation_embeddings e ON e.conversation_id = c.id
         WHERE c.is_deleted = 0
           AND (e.conversation_id IS NULL OR e.model != ? OR e.content_hash != c.content_hash)
         ORDER BY c.updated_at DESC
         LIMIT ?`
      )
      .all(model, Math.max(1, Math.min(1000, limit))) as Array<Record<string, unknown>>;

    const getMsgs = this.db.prepare(
      "SELECT role, speaker, content_md FROM messages WHERE conversation_id = ? AND is_deleted = 0 ORDER BY seq ASC LIMIT 40"
    );
    return rows.map((r) => {
      const id = Number(r.id);
      const msgs = getMsgs.all(id) as Array<{ role?: string; speaker?: string; content_md?: string }>;
      const snippet = [
        String(r.title || ""),
        String(r.system_prompt || "").slice(0, 400),
        ...msgs.map((m) => String(m.content_md || "").slice(0, 500)),
      ]
        .filter(Boolean)
        .join("\n")
        .slice(0, 6000);
      return {
        id,
        title: String(r.title || ""),
        content_hash: String(r.content_hash || ""),
        text: snippet,
      };
    });
  }

  // ==================== P3-1: Offline Viewer Index ====================

  listAllConversationIndexEntries(): Array<{
    id: number;
    platform: string;
    account_id: string;
    channel_type: ChannelType;
    title: string;
    created_at: string;
    updated_at: string;
    message_count: number;
    folder_relpath: string;
    model_name: string;
    has_sensitive: boolean;
    preview: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT c.id, c.platform, c.account_id, c.title, c.created_at, c.updated_at,
                c.message_count, c.folder_relpath, c.model_name, c.has_sensitive,
                (SELECT m.content_md FROM messages m WHERE m.conversation_id = c.id AND m.is_deleted = 0 ORDER BY m.seq ASC LIMIT 1) AS first_msg
         FROM conversations c
         WHERE c.is_deleted = 0
         ORDER BY c.updated_at DESC, c.id DESC`
      )
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => {
      const plat = String(r.platform || "");
      return {
        id: Number(r.id),
        platform: plat,
        account_id: String(r.account_id || "default"),
        channel_type: inferChannelType(plat),
        title: String(r.title || ""),
        created_at: String(r.created_at || ""),
        updated_at: String(r.updated_at || ""),
        message_count: Number(r.message_count || 0),
        folder_relpath: String(r.folder_relpath || ""),
        model_name: String(r.model_name || ""),
        has_sensitive: Number(r.has_sensitive || 0) === 1,
        preview: String(r.first_msg || "").replace(/\s+/g, " ").trim().slice(0, 180),
      };
    });
  }

  // ==================== P3-6: Analytics & Activity Heatmap ====================

  getAnalytics(options?: { start_date?: string; end_date?: string }): {
    total_messages: number;
    total_self_messages: number;
    total_chars: number;
    total_self_chars: number;
    daily_heatmap: Array<{ date: string; messages: number; self_messages: number; self_chars: number }>;
    by_channel: Array<{ channel_type: ChannelType; conversations: number; messages: number }>;
    by_platform: Array<{ platform: string; label: string; conversations: number; messages: number }>;
    by_model: Array<{ model_name: string; conversations: number; messages: number }>;
    by_hour_taipei: Array<{ hour: number; messages: number }>;
    total_days_active: number;
  } {
    const clauses = ["m.is_deleted = 0", "c.is_deleted = 0", "m.taipei_date != ''", "m.taipei_date != '0000-00-00'"];
    const params: string[] = [];
    if (options?.start_date && isValidDateString(options.start_date)) {
      clauses.push("m.taipei_date >= ?");
      params.push(options.start_date);
    }
    if (options?.end_date && isValidDateString(options.end_date)) {
      clauses.push("m.taipei_date <= ?");
      params.push(options.end_date);
    }
    const whereSql = clauses.join(" AND ");

    const totalsRow = this.db
      .prepare(
        `SELECT COUNT(*) AS total_messages,
                COALESCE(SUM(CASE WHEN m.role = 'user' THEN 1 ELSE 0 END), 0) AS total_self_messages,
                COALESCE(SUM(LENGTH(m.content_md)), 0) AS total_chars,
                COALESCE(SUM(CASE WHEN m.role = 'user' THEN LENGTH(m.content_md) ELSE 0 END), 0) AS total_self_chars
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE ${whereSql}`
      )
      .get(...params) as Record<string, unknown> | undefined;

    const dayRows = this.db
      .prepare(
        `SELECT m.taipei_date AS day_date,
                COUNT(*) AS messages,
                SUM(CASE WHEN m.role = 'user' THEN 1 ELSE 0 END) AS self_messages,
                SUM(CASE WHEN m.role = 'user' THEN LENGTH(m.content_md) ELSE 0 END) AS self_chars
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE ${whereSql}
         GROUP BY m.taipei_date
         ORDER BY m.taipei_date ASC`
      )
      .all(...params) as Array<Record<string, unknown>>;

    const platRows = this.db
      .prepare(
        `SELECT c.platform, COUNT(DISTINCT c.id) AS conversations, COUNT(m.id) AS messages
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE ${whereSql}
         GROUP BY c.platform
         ORDER BY messages DESC`
      )
      .all(...params) as Array<Record<string, unknown>>;

    const channelAgg = new Map<ChannelType, { conversations: number; messages: number }>();
    const byPlatform = platRows.map((r) => {
      const p = String(r.platform || "");
      const ct = inferChannelType(p);
      const convs = Number(r.conversations || 0);
      const msgs = Number(r.messages || 0);
      const cur = channelAgg.get(ct) || { conversations: 0, messages: 0 };
      cur.conversations += convs;
      cur.messages += msgs;
      channelAgg.set(ct, cur);
      return {
        platform: p,
        label: PLATFORM_LABELS[p] || p,
        conversations: convs,
        messages: msgs,
      };
    });

    const modelRows = this.db
      .prepare(
        `SELECT COALESCE(NULLIF(m.model_name, ''), NULLIF(c.model_name, '')) AS eff_model,
                COUNT(DISTINCT c.id) AS conversations,
                COUNT(m.id) AS messages
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE ${whereSql} AND COALESCE(NULLIF(m.model_name, ''), NULLIF(c.model_name, '')) IS NOT NULL
         GROUP BY eff_model
         ORDER BY messages DESC
         LIMIT 20`
      )
      .all(...params) as Array<Record<string, unknown>>;

    const hourBuckets = new Array<number>(24).fill(0);
    const tsRows = this.db
      .prepare(
        `SELECT COALESCE(NULLIF(m.created_at, ''), m.first_seen_at) AS eff_ts
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE ${whereSql}
         LIMIT 50000`
      )
      .all(...params) as Array<{ eff_ts?: string }>;
    for (const r of tsRows) {
      const t = toTaipeiTime(String(r.eff_ts || ""));
      if (t && t.length >= 2) {
        const h = Number(t.slice(0, 2));
        if (Number.isInteger(h) && h >= 0 && h <= 23) hourBuckets[h] += 1;
      }
    }

    return {
      total_messages: Number(totalsRow?.total_messages || 0),
      total_self_messages: Number(totalsRow?.total_self_messages || 0),
      total_chars: Number(totalsRow?.total_chars || 0),
      total_self_chars: Number(totalsRow?.total_self_chars || 0),
      daily_heatmap: dayRows.map((r) => ({
        date: String(r.day_date || ""),
        messages: Number(r.messages || 0),
        self_messages: Number(r.self_messages || 0),
        self_chars: Number(r.self_chars || 0),
      })),
      by_channel: Array.from(channelAgg.entries()).map(([channel_type, v]) => ({
        channel_type,
        ...v,
      })),
      by_platform: byPlatform,
      by_model: modelRows.map((r) => ({
        model_name: String(r.eff_model || ""),
        conversations: Number(r.conversations || 0),
        messages: Number(r.messages || 0),
      })),
      by_hour_taipei: hourBuckets.map((messages, hour) => ({ hour, messages })),
      total_days_active: dayRows.length,
    };
  }
}

