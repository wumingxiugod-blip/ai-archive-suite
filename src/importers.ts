import type { JobProgressReport } from "./job_progress.ts";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { StreamingZipReader } from "./zip_stream.ts";
import type { ZipStreamEntry } from "./zip_stream.ts";
import { hashFileStream } from "./backup.ts";
import {
  ArchiveStorage,
  guessMimeFromFilename,
  sanitizeAccountId,
  shortHash,
  sniffMimeFromBytes,
  utcNowIso,
} from "./storage.ts";
import type { AttachmentInput, CitationItem, ConversationBranch, MessageInput } from "./storage.ts";
import { sanitizeCitations } from "./detectors.ts";
import type { BranchMessage } from "./detectors.ts";
import {
  decodeHtmlEntities,
  decodeYouTubeCommentText,
  htmlFragmentToMarkdown,
  importGeminiWorkspaceTxt,
  importGoogleTakeoutZip,
  importSingleTakeoutHtml,
  parseTakeoutTs,
  tryParseGeminiWorkspaceTxt,
} from "./takeout.ts";
import { parseTimestampMs, todayTaipei, toTaipeiDate } from "./time.ts";

const yieldEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export { decodeYouTubeCommentText, htmlFragmentToMarkdown, parseTakeoutTs };

const LINE_DATE_RE =
  /^(?:(?<y>\d{4})[./-](?<m>\d{1,2})[./-](?<d>\d{1,2})\s*(?:[\(（][^\)）]+[\)）]|Sun|Mon|Tue|Wed|Thu|Fri|Sat)?|(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat),\s*(?<m2>\d{1,2})\/(?<d2>\d{1,2})\/(?<y2>\d{4}))\s*$/;

const LINE_MSG_RE =
  /^(?<ampm_zh>上午|下午)?\s*(?<hh>\d{1,2}):(?<mm>\d{2})(?:\s*(?<ampm_en>AM|PM|am|pm))?\t(?<sender>[^\t]+)\t(?<body>.*)$/;

export interface ImportSummary {
  platform: string;
  account_id: string;
  platforms_detected: string[];
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  raw_vault?: {
    relpath: string;
    sha256: string;
    size_bytes: number;
    readonly: boolean;
  };
}

function tsIso(val: unknown): string {
  if (val === null || val === undefined || val === "") return "";
  if (typeof val === "object" && !Array.isArray(val)) {
    const obj = val as Record<string, unknown>;
    if ("$numberLong" in obj) return tsIso(obj.$numberLong);
    if ("$date" in obj) return tsIso(obj.$date);
    return "";
  }
  if (typeof val === "number") {
    if (!Number.isFinite(val) || val <= 0) return "";
    const ms = val > 1e12 ? val : val * 1000;
    return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  const s = String(val).trim();
  if (/^\d+$/.test(s)) {
    return tsIso(Number(s));
  }
  return s;
}

export function fixMetaMojibake<T>(value: T): T {
  if (typeof value === "string") {
    // Only decode strings whose characters are strictly in 0x00..0xFF and contain high bytes (>= 0x80)
    let hasHighByte = false;
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code > 0xff) return value;
      if (code >= 0x80) hasHighByte = true;
    }
    if (!hasHighByte) return value;
    try {
      const bytes = Buffer.from(value, "latin1");
      const decoded = bytes.toString("utf8");
      if (!decoded.includes("\ufffd")) {
        return decoded as unknown as T;
      }
      return value;
    } catch {
      return value;
    }
  }
  if (Array.isArray(value)) {
    return value.map((v) => fixMetaMojibake(v)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = fixMetaMojibake(v);
    }
    return out as T;
  }
  return value;
}

function parseSelfNames(raw: string): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(/[,，;\n]+/)
      .map((p) => p.trim().toLowerCase())
      .filter(Boolean)
  );
}

function isSelf(name: string, selfNames: Set<string>): boolean {
  return Boolean(name && selfNames.has(name.trim().toLowerCase()));
}

function isLineTxt(head: string, filename: string): boolean {
  if (filename.toLowerCase().includes("[line]")) return true;
  return ["的聊天紀錄", "Chat history with", "儲存日期：", "Saved on:"].some((m) =>
    head.includes(m)
  );
}

function isMetaJson(data: unknown): data is Record<string, unknown> {
  return (
    typeof data === "object" &&
    data !== null &&
    !Array.isArray(data) &&
    Array.isArray((data as Record<string, unknown>).messages) &&
    "participants" in (data as Record<string, unknown>)
  );
}

function isDiscordExporterJson(data: unknown): data is Record<string, unknown> {
  return (
    typeof data === "object" &&
    data !== null &&
    !Array.isArray(data) &&
    "channel" in (data as Record<string, unknown>) &&
    Array.isArray((data as Record<string, unknown>).messages)
  );
}

function isChromeHistoryJson(data: unknown): data is { "Browser History": Array<Record<string, unknown>> } {
  return (
    typeof data === "object" &&
    data !== null &&
    !Array.isArray(data) &&
    Array.isArray((data as Record<string, unknown>)["Browser History"])
  );
}

// Muse "Download your agent data" export (EYI Package zip):
// manifest.json holds structured turns; a "Conversation with ..." .txt holds
// the plain-text transcript as fallback. Workspace files bundled in the same
// zip are NOT conversations and must never be imported as such.
const MUSE_WIDGET_RE = /\[\[hatch_widget:[^\]]+\]\]/g;
const MUSE_TRANSCRIPT_SUFFIX_RE = /_\d{2}-\d{2}-\d{4}_\d+$/;
const MUSE_TRANSCRIPT_LINE_RE = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\] (Muse AI|You): ?(.*)$/;

function isMuseExportManifest(data: unknown): data is { turns: Array<Record<string, unknown>> } {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const turns = (data as Record<string, unknown>).turns;
  if (!Array.isArray(turns) || turns.length === 0) return false;
  const first = turns[0];
  return (
    Boolean(first) &&
    typeof first === "object" &&
    typeof (first as Record<string, unknown>).role === "string" &&
    typeof (first as Record<string, unknown>).content === "string" &&
    typeof (first as Record<string, unknown>).turn_id === "string" &&
    typeof (first as Record<string, unknown>).created_at === "string"
  );
}

function cleanMuseContent(raw: string): string {
  return String(raw || "")
    .replace(MUSE_WIDGET_RE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function museTranscriptTitle(filename: string): string {
  const base = path.posix
    .basename(String(filename || ""))
    .replace(/\.(txt|md)$/i, "");
  return base.replace(MUSE_TRANSCRIPT_SUFFIX_RE, "").trim() || "Muse Conversation";
}

function museExternalId(title: string): string {
  const slug = String(title || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  return `muse_${slug || shortHash(String(title || "muse"), 16)}`;
}

function museTurnToMessage(turn: Record<string, unknown>): MessageInput | null {
  const role = String(turn.role || "").toLowerCase();
  if (role !== "user" && role !== "assistant") return null;
  let content = cleanMuseContent(String(turn.content || ""));
  const rawCitations: Array<Record<string, unknown>> = [];
  const attachments: AttachmentInput[] = [];
  const resources = Array.isArray(turn.resources) ? turn.resources : [];
  for (const rawRes of resources) {
    if (!rawRes || typeof rawRes !== "object") continue;
    const res = rawRes as Record<string, unknown>;
    const kind = String(res.kind || "");
    const uri = String(res.uri || "").trim();
    const label = String(res.label || "").trim();
    if (kind === "citation" && uri) {
      rawCitations.push({ url: uri, title: label });
    } else if (kind === "file") {
      attachments.push({
        filename: label || path.posix.basename(uri) || "file",
        mime: typeof res.mime_type === "string" ? res.mime_type : undefined,
        alt: label || undefined,
        original_url: uri || undefined,
      });
    }
  }
  const citations = sanitizeCitations(rawCitations);
  // Storage only persists attachments backed by bytes (data_url / raw_bytes /
  // local_path / relpath), so a reference-only file attachment would be
  // dropped there. Keep the filename in the text (same "[附件: ...]"
  // convention as the other importers) so the reference is not lost; the
  // raw export file itself is preserved by vaultRawImportFile.
  const fileNames = attachments
    .map((a) => String(a.filename || "").trim())
    .filter(Boolean);
  if (fileNames.length > 0) {
    const tags = fileNames.map((n) => `[附件: ${n}]`).join("\n");
    content = `${content}\n${tags}`.trim();
  }
  if (!content && citations.length === 0) return null;
  const msg: MessageInput = {
    role,
    content,
    created_at: tsIso(turn.created_at),
    timestamp_source: "source",
    platform_msg_id: typeof turn.turn_id === "string" ? turn.turn_id : undefined,
  };
  if (citations.length > 0) msg.citations = citations;
  if (attachments.length > 0) msg.attachments = attachments;
  return msg;
}

async function importMuseManifest(
  storage: ArchiveStorage,
  data: { turns: Array<Record<string, unknown>> },
  accountId: string,
  summary: ImportSummary,
  transcriptTitles?: Map<string, string>
): Promise<void> {
  const groups = new Map<string, Array<Record<string, unknown>>>();
  for (const turn of data.turns) {
    if (!turn || typeof turn !== "object") continue;
    const key = String((turn as Record<string, unknown>).transcript_file || "");
    const list = groups.get(key) || [];
    list.push(turn as Record<string, unknown>);
    groups.set(key, list);
  }
  for (const [transcriptFile, turns] of groups) {
    const title =
      (transcriptTitles && (transcriptTitles.get(transcriptFile) || (transcriptFile ? transcriptTitles.get(path.posix.basename(transcriptFile)) : undefined))) ||
      (transcriptFile ? museTranscriptTitle(transcriptFile) : "Muse Conversation");
    const messages: MessageInput[] = [];
    for (let i = 0; i < turns.length; i++) {
      if (i > 0 && i % 25 === 0) await yieldEventLoop();
      const msg = museTurnToMessage(turns[i]);
      if (msg) messages.push(msg);
    }
    if (messages.length === 0) {
      summary.skipped += 1;
      continue;
    }
    const firstTs = tsIso(messages[0].created_at);
    const lastTs = tsIso(messages[messages.length - 1].created_at);
    const res = await storage.upsertConversation({
      platform: "muse",
      account_id: accountId,
      external_id: museExternalId(title),
      title,
      messages,
      source_type: "import",
      created_at: firstTs,
      updated_at: lastTs || firstTs,
    });
    bumpSummary(summary, res.status);
  }
}

function parseMuseTranscript(text: string): { title: string; messages: MessageInput[] } | null {
  const lines = String(text || "").split(/\r?\n/);
  let idx = 0;
  while (idx < lines.length && !lines[idx].trim()) idx += 1;
  if (idx >= lines.length) return null;
  let title = "";
  if (!MUSE_TRANSCRIPT_LINE_RE.test(lines[idx])) {
    title = lines[idx].trim();
    idx += 1;
  }
  const messages: MessageInput[] = [];
  let current: { ts: string; role: string; parts: string[] } | null = null;
  const flush = () => {
    if (!current) return;
    const content = cleanMuseContent(current.parts.join("\n"));
    if (content) {
      messages.push({
        role: current.role,
        content,
        created_at: current.ts,
        timestamp_source: "source",
      });
    }
    current = null;
  };
  for (; idx < lines.length; idx++) {
    const m = lines[idx].match(MUSE_TRANSCRIPT_LINE_RE);
    if (m) {
      flush();
      current = {
        ts: `${m[1].replace(" ", "T")}Z`,
        role: m[2] === "You" ? "user" : "assistant",
        parts: [m[3] || ""],
      };
    } else if (current) {
      current.parts.push(lines[idx]);
    }
  }
  flush();
  if (messages.length === 0) return null;
  return { title, messages };
}

async function importMuseTranscript(
  storage: ArchiveStorage,
  text: string,
  filename: string,
  accountId: string,
  summary: ImportSummary
): Promise<boolean> {
  const parsed = parseMuseTranscript(text);
  if (!parsed) return false;
  const title = parsed.title || museTranscriptTitle(filename);
  const firstTs = tsIso(parsed.messages[0].created_at);
  const lastTs = tsIso(parsed.messages[parsed.messages.length - 1].created_at);
  const res = await storage.upsertConversation({
    platform: "muse",
    account_id: accountId,
    external_id: museExternalId(title),
    title,
    messages: parsed.messages,
    source_type: "import",
    created_at: firstTs,
    updated_at: lastTs || firstTs,
  });
  bumpSummary(summary, res.status);
  return true;
}

function isZipBuffer(rawBytes: Buffer): boolean {
  return (
    rawBytes.length >= 4 &&
    rawBytes[0] === 0x50 &&
    rawBytes[1] === 0x4b &&
    (rawBytes[2] === 0x03 || rawBytes[2] === 0x05 || rawBytes[2] === 0x07)
  );
}

function bumpSummary(summary: ImportSummary, status: string): void {
  if (status === "created") summary.created += 1;
  else if (status === "updated") summary.updated += 1;
  else if (status === "unchanged") summary.unchanged += 1;
  else summary.skipped += 1;
}

function walkActiveBranch<T extends Record<string, unknown>>(
  nodesById: Map<string, T>,
  leafId: unknown,
  parentKey: string
): T[] {
  if (leafId === null || leafId === undefined || leafId === "") return [];
  const chain: T[] = [];
  const seen = new Set<string>();
  let cur: string | null = String(leafId);
  while (cur && !seen.has(cur)) {
    const node: T | undefined = nodesById.get(cur);
    if (!node) break;
    seen.add(cur);
    chain.push(node);
    const parentVal: unknown = node[parentKey];
    cur =
      parentVal !== null && parentVal !== undefined && parentVal !== ""
        ? String(parentVal)
        : null;
  }
  chain.reverse();
  return chain;
}

function parseCsvRows(text: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((c) => c.length > 0)) rows.push(row);
  }
  if (rows.length < 2) return [];

  const headers = rows[0].map((h) => h.replace(/^\uFEFF/, "").trim());
  return rows.slice(1).map((cols) => {
    const obj: Record<string, string> = {};
    headers.forEach((h, idx) => {
      obj[h] = cols[idx] ?? "";
    });
    return obj;
  });
}

// decodeHtmlEntities & htmlFragmentToMarkdown are imported from ./takeout.ts

function detectAiFormat(data: unknown): string {
  if (typeof data === "object" && data !== null && !Array.isArray(data)) {
    const obj = data as Record<string, unknown>;
    if (
      Array.isArray(obj.conversations) &&
      obj.conversations.length > 0 &&
      typeof obj.conversations[0] === "object" &&
      obj.conversations[0] !== null &&
      "conversation" in (obj.conversations[0] as Record<string, unknown>) &&
      "responses" in (obj.conversations[0] as Record<string, unknown>)
    ) {
      return "grok";
    }
    if (
      Array.isArray(obj.data) &&
      "success" in obj &&
      obj.data.length > 0 &&
      typeof obj.data[0] === "object" &&
      obj.data[0] !== null &&
      "chat" in (obj.data[0] as Record<string, unknown>) &&
      typeof ((obj.data[0] as Record<string, unknown>).chat as Record<string, unknown> | undefined)
        ?.history === "object"
    ) {
      return "qwen";
    }
    if (
      "id" in obj &&
      Array.isArray(obj.messages) &&
      ("current_message_id" in obj || "inserted_at" in obj)
    ) {
      const msgs = obj.messages;
      if (
        msgs.length === 0 ||
        (typeof msgs[0] === "object" &&
          msgs[0] !== null &&
          "fragments" in (msgs[0] as Record<string, unknown>))
      ) {
        return "deepseek_v3";
      }
    }
    if (
      "platform" in obj &&
      "external_id" in obj &&
      "source_type" in obj &&
      Array.isArray(obj.messages)
    ) {
      return "ai_archive";
    }
    if (
      Array.isArray(obj.messages) &&
      ("chat_id" in obj || "kimi_id" in obj || String(obj.source || "").toLowerCase().includes("kimi"))
    ) {
      return "kimi";
    }
    if (
      Array.isArray(obj.items) &&
      obj.items.length > 0 &&
      typeof obj.items[0] === "object" &&
      obj.items[0] !== null &&
      "messages" in (obj.items[0] as Record<string, unknown>) &&
      ("name" in (obj.items[0] as Record<string, unknown>) || "id" in (obj.items[0] as Record<string, unknown>))
    ) {
      return "kimi";
    }
    return "unknown";
  }

  if (Array.isArray(data) && data.length > 0 && typeof data[0] === "object" && data[0] !== null) {
    const first = data[0] as Record<string, unknown>;
    if ("mapping" in first && ("current_node" in first || "title" in first)) {
      if ("gizmo_id" in first || "conversation_id" in first || "create_time" in first) {
        return "chatgpt";
      }
      return "deepseek";
    }
    if ("chat_messages" in first && "uuid" in first) {
      return "claude";
    }
    if ("header" in first && String(first.header || "").includes("Gemini")) {
      return "gemini";
    }
    if (
      "products" in first &&
      Array.isArray(first.products) &&
      first.products.some((p) => String(p).includes("Gemini"))
    ) {
      return "gemini";
    }
    if (
      "chat" in first &&
      typeof (first.chat as Record<string, unknown> | undefined)?.history === "object"
    ) {
      return "qwen";
    }
    if (
      Array.isArray(first.messages) &&
      ("name" in first || "title" in first) &&
      ("id" in first || "chat_id" in first) &&
      !("participants" in first)
    ) {
      const m0 = first.messages[0] as Record<string, unknown> | undefined;
      if (!m0 || "role" in m0 || "content" in m0) {
        return "kimi";
      }
    }
  }
  return "unknown";
}

async function readZipMedia(
  uri: string,
  entryMap?: Map<string, ZipStreamEntry>
): Promise<AttachmentInput | null> {
  if (!entryMap) return null;
  let target = entryMap.get(uri);
  if (!target) {
    for (const [name, entry] of entryMap.entries()) {
      if (name.endsWith(uri)) {
        target = entry;
        break;
      }
    }
  }
  if (!target) return null;
  const raw = await target.readBuffer(100 * 1024 * 1024);
  const fname = path.posix.basename(target.entryName);
  const guessed = guessMimeFromFilename(fname);
  const sniffed = guessed === "application/octet-stream" ? sniffMimeFromBytes(raw) : null;
  return {
    raw_bytes: raw,
    mime: sniffed ? sniffed.mime : guessed,
    filename: sniffed && !fname.includes(".") ? `${fname}${sniffed.ext}` : fname,
    alt: fname,
  };
}

async function extractDeepSeekFragments(
  fragments: unknown[],
  fallbackContent: unknown,
  entryMap?: Map<string, ZipStreamEntry>
): Promise<{ text: string; roleOverride: string | null; attachments: AttachmentInput[] }> {
  let roleOverride: string | null = null;
  const parts: string[] = [];
  const attachments: AttachmentInput[] = [];

  for (const rawFrag of fragments || []) {
    if (!rawFrag || typeof rawFrag !== "object") continue;
    const f = rawFrag as Record<string, unknown>;
    const ftype = String(f.type || "").toUpperCase();
    const content = String(f.content || "").trim();

    if (ftype === "REQUEST") {
      roleOverride = "user";
      if (content) parts.push(content);
    } else if (ftype === "THINK") {
      if (content) {
        parts.push(`<details><summary>Thinking</summary>\n\n${content}\n\n</details>`);
      }
    } else if (ftype === "FILE") {
      const files = Array.isArray(f.files) ? f.files : [];
      for (const rawFi of files) {
        if (!rawFi || typeof rawFi !== "object") continue;
        const fi = rawFi as Record<string, unknown>;
        const fname = String(fi.file_name || "").trim();
        const expPath = String(fi.export_path || "").trim();
        let stored = false;
        if (expPath && entryMap) {
          const loaded = await readZipMedia(expPath, entryMap);
          if (loaded) {
            if (fname) {
              loaded.filename = fname;
              loaded.alt = fname;
            }
            attachments.push(loaded);
            stored = true;
          }
        }
        if (fname && !stored) {
          parts.push(`[附件: ${fname}]`);
        }
      }
    } else if (content) {
      parts.push(content);
    }
  }

  if (parts.length === 0 && fallbackContent) {
    parts.push(String(fallbackContent).trim());
  }

  return { text: parts.join("\n\n").trim(), roleOverride, attachments };
}

function formatCallDurationZh(secondsRaw: unknown): string {
  const sec = Number(secondsRaw || 0);
  if (!Number.isFinite(sec) || sec <= 0) return "[通話]";
  const mins = Math.floor(sec / 60);
  const rem = Math.floor(sec % 60);
  if (mins > 0 && rem > 0) return `[通話: ${mins} 分 ${rem} 秒]`;
  if (mins > 0) return `[通話: ${mins} 分]`;
  return `[通話: ${rem} 秒]`;
}

function detectMetaPlatform(sourcePath: string, platformOverride = "auto"): string {
  if (["instagram", "facebook", "messenger"].includes(platformOverride)) {
    return platformOverride;
  }
  const pathLower = sourcePath.toLowerCase().replace(/\\/g, "/");
  if (
    pathLower.includes("instagram") ||
    pathLower.includes("your_instagram_activity") ||
    pathLower.includes("/ig_")
  ) {
    return "instagram";
  }
  if (
    pathLower.includes("messenger") ||
    pathLower.includes("your_facebook_activity/messages") ||
    pathLower.includes("/messages/inbox/") ||
    pathLower.includes("/messages/archived_threads/") ||
    pathLower.includes("/messages/e2ee_cutover/")
  ) {
    return "messenger";
  }
  if (pathLower.includes("facebook") || pathLower.includes("your_facebook_activity")) {
    return "facebook";
  }
  return "messenger";
}

function isMetaActivityJson(data: unknown, sourcePath: string): boolean {
  const low = sourcePath.toLowerCase().replace(/\\/g, "/");
  const base = path.posix.basename(low);
  if (
    /^(?:your_posts|posts_\d+|reels|stories|comments|post_comments|your_comments).*\.json$/i.test(base)
  ) {
    return true;
  }
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const obj = data as Record<string, unknown>;
    if (
      Array.isArray(obj.comments_v2) ||
      Array.isArray(obj.comments_media_comments) ||
      Array.isArray(obj.ig_reels_media) ||
      Array.isArray(obj.ig_stories) ||
      Array.isArray(obj.ig_posts)
    ) {
      return true;
    }
  }
  if (Array.isArray(data) && data.length > 0 && typeof data[0] === "object" && data[0] !== null) {
    const first = data[0] as Record<string, unknown>;
    if (
      ("timestamp" in first && (Array.isArray(first.data) || Array.isArray(first.attachments))) ||
      (Array.isArray(first.media) && "title" in first) ||
      "string_map_data" in first ||
      "string_list_data" in first
    ) {
      if (
        low.includes("instagram") ||
        low.includes("facebook") ||
        low.includes("post") ||
        low.includes("comment") ||
        low.includes("reel") ||
        low.includes("stor")
      ) {
        return true;
      }
    }
  }
  return false;
}

async function importMetaActivityJson(
  storage: ArchiveStorage,
  rawData: unknown,
  sourcePath: string,
  accountId: string,
  summary: ImportSummary,
  entryMap?: Map<string, ZipStreamEntry>,
  platformOverride = "auto"
): Promise<string | null> {
  const data = fixMetaMojibake(rawData);
  const low = sourcePath.toLowerCase().replace(/\\/g, "/");
  const base = path.posix.basename(low);
  let platform = detectMetaPlatform(sourcePath, platformOverride);
  if (platform === "messenger") {
    // Non-DM posts/comments/reels/stories belong to Instagram or Facebook
    const objKeys =
      data && typeof data === "object" && !Array.isArray(data)
        ? Object.keys(data as Record<string, unknown>).join(" ").toLowerCase()
        : "";
    platform =
      low.includes("ig_") ||
      low.includes("reel") ||
      low.includes("stor") ||
      objKeys.includes("ig_") ||
      objKeys.includes("comments_media_comments")
        ? "instagram"
        : "facebook";
  }

  let kindLabel = "貼文與活動";
  let kindKey = "posts";
  if (low.includes("comment") || (data && typeof data === "object" && !Array.isArray(data) && ("comments_v2" in (data as Record<string, unknown>) || "comments_media_comments" in (data as Record<string, unknown>)))) {
    kindLabel = "留言紀錄";
    kindKey = "comments";
  } else if (low.includes("reel") || (data && typeof data === "object" && !Array.isArray(data) && "ig_reels_media" in (data as Record<string, unknown>))) {
    kindLabel = "Reels 短片";
    kindKey = "reels";
  } else if (low.includes("stor") || (data && typeof data === "object" && !Array.isArray(data) && "ig_stories" in (data as Record<string, unknown>))) {
    kindLabel = "限時動態";
    kindKey = "stories";
  }

  let records: unknown[] = [];
  if (Array.isArray(data)) {
    records = data;
  } else if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    for (const key of [
      "comments_v2",
      "comments_media_comments",
      "ig_reels_media",
      "ig_stories",
      "ig_posts",
      "posts",
      "data",
    ]) {
      if (Array.isArray(obj[key])) {
        records = obj[key] as unknown[];
        break;
      }
    }
  }
  if (records.length === 0) return null;

  const byMonth = new Map<string, MessageInput[]>();
  for (const item of records) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const parts: string[] = [];
    const attachments: AttachmentInput[] = [];
    let ts = tsIso(rec.timestamp ?? rec.creation_timestamp);

    if (rec.title && typeof rec.title === "string") {
      parts.push(rec.title.trim());
    }

    // FB posts/comments format: data: [{ post, comment: { comment, author, timestamp } }]
    if (Array.isArray(rec.data)) {
      for (const d of rec.data) {
        if (!d || typeof d !== "object") continue;
        const dobj = d as Record<string, unknown>;
        if (typeof dobj.post === "string" && dobj.post.trim()) parts.push(dobj.post.trim());
        if (dobj.comment && typeof dobj.comment === "object") {
          const cobj = dobj.comment as Record<string, unknown>;
          if (typeof cobj.comment === "string" && cobj.comment.trim()) parts.push(cobj.comment.trim());
          if (!ts && cobj.timestamp) ts = tsIso(cobj.timestamp);
        }
      }
    }

    // IG comments format: string_map_data: { Comment: { value }, "Media Owner": { value }, Time: { timestamp } }
    if (rec.string_map_data && typeof rec.string_map_data === "object") {
      const smd = rec.string_map_data as Record<string, Record<string, unknown>>;
      const commentVal = smd.Comment?.value || smd["留言"]?.value || smd.Value?.value;
      const ownerVal = smd["Media Owner"]?.value || smd["媒體擁有者"]?.value;
      const timeVal = smd.Time?.timestamp || smd["時間"]?.timestamp;
      if (!ts && timeVal) ts = tsIso(timeVal);
      if (ownerVal) parts.push(`[對象: ${String(ownerVal)}]`);
      if (commentVal) parts.push(String(commentVal).trim());
    }

    if (Array.isArray(rec.string_list_data)) {
      for (const sld of rec.string_list_data) {
        if (!sld || typeof sld !== "object") continue;
        const sobj = sld as Record<string, unknown>;
        if (!ts && sobj.timestamp) ts = tsIso(sobj.timestamp);
        if (typeof sobj.value === "string" && sobj.value.trim()) parts.push(sobj.value.trim());
      }
    }

    // IG media array (posts / reels / stories)
    if (Array.isArray(rec.media)) {
      for (const mItem of rec.media) {
        if (!mItem || typeof mItem !== "object") continue;
        const mo = mItem as Record<string, unknown>;
        if (!ts && mo.creation_timestamp) ts = tsIso(mo.creation_timestamp);
        if (typeof mo.title === "string" && mo.title.trim()) parts.push(mo.title.trim());
        const uri = String(mo.uri || "").replace(/^\/+/, "");
        if (uri) {
          const loaded = await readZipMedia(uri, entryMap);
          if (loaded) attachments.push(loaded);
          else parts.push(`[媒體: ${path.posix.basename(uri)}]`);
        }
      }
    }

    // Single-object media uri (ig_stories items)
    if (typeof rec.uri === "string" && rec.uri.trim()) {
      const uri = rec.uri.replace(/^\/+/, "");
      const loaded = await readZipMedia(uri, entryMap);
      if (loaded) attachments.push(loaded);
      else parts.push(`[媒體: ${path.posix.basename(uri)}]`);
    }

    // FB attachments array: attachments: [{ data: [{ media: { uri, description }, external_context: { url, name } }] }]
    if (Array.isArray(rec.attachments)) {
      for (const attGroup of rec.attachments) {
        if (!attGroup || typeof attGroup !== "object") continue;
        const ag = attGroup as Record<string, unknown>;
        const dataList = Array.isArray(ag.data) ? ag.data : [];
        for (const ad of dataList) {
          if (!ad || typeof ad !== "object") continue;
          const ado = ad as Record<string, unknown>;
          if (ado.media && typeof ado.media === "object") {
            const mo = ado.media as Record<string, unknown>;
            if (typeof mo.description === "string" && mo.description.trim()) parts.push(mo.description.trim());
            const uri = String(mo.uri || "").replace(/^\/+/, "");
            if (uri) {
              const loaded = await readZipMedia(uri, entryMap);
              if (loaded) attachments.push(loaded);
              else parts.push(`[媒體: ${path.posix.basename(uri)}]`);
            }
          }
          if (ado.external_context && typeof ado.external_context === "object") {
            const ec = ado.external_context as Record<string, unknown>;
            const link = String(ec.url || "");
            const name = String(ec.name || "");
            if (link) parts.push(name ? `[連結: ${name}](${link})` : `[連結] ${link}`);
          }
        }
      }
    }

    const body = Array.from(new Set(parts.filter(Boolean))).join("\n").trim();
    if (!body && attachments.length === 0) continue;
    const month = ts ? (toTaipeiDate(ts) || ts.slice(0, 10)).slice(0, 7) : "undated";
    const list = byMonth.get(month) || [];
    list.push({
      role: "user",
      speaker: "Me",
      content: body,
      created_at: ts,
      attachments,
    });
    byMonth.set(month, list);
  }

  if (byMonth.size === 0) return null;

  const platTitle = platform === "instagram" ? "Instagram" : "Facebook";
  const fileTag = path.posix.parse(base).name.replace(/[^a-z0-9_]+/gi, "_");
  for (const [month, msgs] of byMonth.entries()) {
    msgs.sort((a, b) => (a.created_at || "").localeCompare(b.created_at || ""));
    const res = await storage.upsertConversation({
      platform,
      account_id: accountId,
      external_id: `${platform}_activity_${kindKey}_${fileTag}_${month}`,
      title: `${platTitle} ${kindLabel} (${month})`,
      messages: msgs,
      source_type: "import",
      created_at: msgs[0]?.created_at || "",
      updated_at: msgs[msgs.length - 1]?.created_at || msgs[0]?.created_at || "",
      merge_mode: "merge_preserve",
    });
    bumpSummary(summary, res.status);
  }
  return platform;
}

async function importMetaJson(
  storage: ArchiveStorage,
  rawData: Record<string, unknown>,
  sourcePath: string,
  accountId: string,
  selfNames: Set<string>,
  summary: ImportSummary,
  entryMap?: Map<string, ZipStreamEntry>,
  platformOverride = "auto"
): Promise<string | null> {
  if (!Array.isArray(rawData.messages)) return null;
  const data = fixMetaMojibake(rawData);
  const platform = detectMetaPlatform(sourcePath, platformOverride);

  const parentDir = path.posix.basename(path.posix.dirname(sourcePath.replace(/\\/g, "/")));
  const roomName = String(
    data.title || (parentDir !== "." ? parentDir : "") || `${platform} Chat`
  ).trim();
  const threadPath = String(data.thread_path || (parentDir !== "." ? parentDir : "") || roomName);
  const rawMsgs = [...(data.messages as unknown[])]
    .reverse()
    .map((item, idx) => ({
      item,
      idx,
      tsMs:
        item && typeof item === "object" && Number.isFinite(Number((item as Record<string, unknown>).timestamp_ms))
          ? Number((item as Record<string, unknown>).timestamp_ms)
          : Number.MAX_SAFE_INTEGER,
    }))
    .sort((a, b) => a.tsMs - b.tsMs || a.idx - b.idx)
    .map((entry) => entry.item);

  const messages: MessageInput[] = [];
  let firstTs = "";
  let lastTs = "";

  for (const item of rawMsgs) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    const sender = String(m.sender_name || "Unknown").trim();
    const role = isSelf(sender, selfNames) ? "user" : "assistant";
    const ts = tsIso(m.timestamp_ms);
    if (ts && !firstTs) firstTs = ts;
    if (ts) lastTs = ts;

    const parts: string[] = [];
    if (m.content) parts.push(String(m.content).trim());
    if (m.call_duration !== undefined || String(m.type || "").toLowerCase() === "call") {
      parts.push(formatCallDurationZh(m.call_duration));
    }
    if (m.share && typeof m.share === "object") {
      const share = m.share as Record<string, unknown>;
      const slink = String(share.link || share.share_text || "");
      if (slink) parts.push(`[分享] ${slink}`);
    }
    if (m.is_unsent) parts.push("[已收回訊息]");

    const attachments: AttachmentInput[] = [];
    for (const field of ["photos", "videos", "audio_files", "gifs", "files"]) {
      const list = m[field];
      if (!Array.isArray(list)) continue;
      for (const media of list) {
        if (!media || typeof media !== "object") continue;
        const uri = String((media as Record<string, unknown>).uri || "").replace(/^\/+/, "");
        if (!uri) continue;
        const loaded = await readZipMedia(uri, entryMap);
        if (loaded) {
          attachments.push(loaded);
        } else {
          parts.push(`[${field === "files" ? "檔案" : "媒體"}: ${path.posix.basename(uri)}]`);
        }
      }
    }

    if (Array.isArray(m.reactions) && m.reactions.length > 0) {
      const reactLabels: string[] = [];
      for (const r of m.reactions) {
        if (!r || typeof r !== "object") continue;
        const ro = r as Record<string, unknown>;
        const emoji = String(ro.reaction || "").trim();
        const actor = String(ro.actor || "").trim();
        if (emoji || actor) {
          reactLabels.push(`${emoji}${actor ? ` ${actor}` : ""}`.trim());
        }
      }
      if (reactLabels.length > 0) {
        parts.push(`> [反應: ${reactLabels.join("、")}]`);
      }
    }

    const text = parts.filter(Boolean).join("\n").trim();
    if (text || attachments.length > 0) {
      messages.push({
        role,
        speaker: sender,
        content: text,
        created_at: ts,
        attachments,
      });
    }
  }

  if (messages.length === 0) {
    summary.skipped += 1;
    return platform;
  }

  const res = await storage.upsertConversation({
    platform,
    account_id: accountId,
    external_id: threadPath,
    title: roomName,
    messages,
    source_type: "import",
    created_at: firstTs,
    updated_at: lastTs || firstTs,
    merge_mode: "merge_preserve",
  });
  bumpSummary(summary, res.status);
  return platform;
}

function compareDiscordRowIds(aId: unknown, bId: unknown): number {
  const sa = String(aId ?? "").trim();
  const sb = String(bId ?? "").trim();
  if (/^\d+$/.test(sa) && /^\d+$/.test(sb)) {
    try {
      const ba = BigInt(sa);
      const bb = BigInt(sb);
      return ba < bb ? -1 : ba > bb ? 1 : 0;
    } catch {
      // fall through
    }
  }
  return sa.localeCompare(sb);
}

async function importDiscordPackageZip(
  storage: ArchiveStorage,
  entries: ZipStreamEntry[],
  accountId: string,
  summary: ImportSummary
): Promise<void> {
  let indexMap: Record<string, string> = {};
  const idxEntry = entries.find((e) => e.entryName.toLowerCase().endsWith("messages/index.json"));
  if (idxEntry) {
    try {
      indexMap = JSON.parse(await idxEntry.readText());
    } catch {
      indexMap = {};
    }
  }

  // Index sibling channel.json files by parent directory for fallback room names
  const channelJsonByDir = new Map<string, ZipStreamEntry>();
  for (const e of entries) {
    if (e.entryName.toLowerCase().endsWith("/channel.json")) {
      channelJsonByDir.set(path.posix.dirname(e.entryName), e);
    }
  }

  for (const entry of entries) {
    const low = entry.entryName.toLowerCase();
    if (!(low.endsWith("/messages.csv") || low.endsWith("/messages.json"))) continue;

    const dirName = path.posix.dirname(entry.entryName);
    const chFolder = path.posix.basename(dirName);
    const chId = chFolder.replace(/^c+/, "");
    let roomName = String(indexMap[chId] || "").trim();

    if (!roomName) {
      const chJsonEntry = channelJsonByDir.get(dirName);
      if (chJsonEntry) {
        try {
          const chMeta = JSON.parse(await chJsonEntry.readText()) as Record<string, unknown>;
          const guildObj = (chMeta.guild as Record<string, unknown>) || {};
          const chMetaName = String(chMeta.name || "").trim();
          const guildMetaName = String(guildObj.name || "").trim();
          if (guildMetaName && chMetaName) {
            roomName = `${guildMetaName} / #${chMetaName}`;
          } else if (chMetaName) {
            roomName = chMetaName;
          } else if (Array.isArray(chMeta.recipients) && chMeta.recipients.length > 0) {
            roomName = `DM (${chMeta.recipients.map((r) => String(r)).join(", ")})`;
          }
        } catch {
          // ignore malformed channel.json
        }
      }
    }
    if (!roomName) roomName = chFolder;

    let rows: Array<Record<string, unknown>> = [];
    if (low.endsWith(".csv")) {
      const text = (await entry.readText()).replace(/^\uFEFF/, "");
      rows = parseCsvRows(text);
    } else {
      try {
        const parsed = JSON.parse(await entry.readText());
        if (Array.isArray(parsed)) {
          rows = parsed.filter((r): r is Record<string, unknown> =>
            Boolean(r && typeof r === "object")
          );
        }
      } catch {
        continue;
      }
    }

    // P0-5: Sort ascending by Timestamp, tie-breaking by Snowflake ID (do NOT rely on rows.reverse())
    rows.sort((a, b) => {
      const ta = parseTimestampMs(tsIso(a.Timestamp)) ?? Number.MAX_SAFE_INTEGER;
      const tb = parseTimestampMs(tsIso(b.Timestamp)) ?? Number.MAX_SAFE_INTEGER;
      if (ta !== tb) return ta - tb;
      return compareDiscordRowIds(a.ID, b.ID);
    });

    const messages: MessageInput[] = [];
    let firstTs = "";
    let lastTs = "";
    for (const row of rows) {
      let content = String(row.Contents || "").trim();
      const atts = String(row.Attachments || "").trim();
      if (atts) content = `${content}\n[附件: ${atts}]`.trim();
      if (!content) continue;
      const ts = tsIso(row.Timestamp);
      if (ts && !firstTs) firstTs = ts;
      if (ts) lastTs = ts;
      const rowId = String(row.ID ?? "").trim();
      messages.push({
        role: "user",
        speaker: "Me",
        content,
        created_at: ts,
        ...(rowId ? { platform_msg_id: `discord_${rowId}` } : {}),
      });
    }

    if (messages.length === 0) {
      summary.skipped += 1;
      continue;
    }

    const res = await storage.upsertConversation({
      platform: "discord",
      account_id: accountId,
      external_id: `ch_${chId}`,
      title: roomName,
      messages,
      source_type: "import",
      created_at: firstTs,
      updated_at: lastTs || firstTs,
      merge_mode: "merge_preserve",
    });
    bumpSummary(summary, res.status);
  }
}

async function importDiscordExporterJson(
  storage: ArchiveStorage,
  data: Record<string, unknown>,
  accountId: string,
  selfNames: Set<string>,
  summary: ImportSummary
): Promise<void> {
  if (!isDiscordExporterJson(data)) {
    throw new Error("不是有效的 DiscordChatExporter JSON 檔案。");
  }
  const ch = (data.channel as Record<string, unknown>) || {};
  const guild = (data.guild as Record<string, unknown>) || {};
  const chId = String(ch.id || "unknown");
  const chName = String(ch.name || chId);
  const guildName = String(guild.name || "");
  const title =
    guildName && guildName !== "Direct Messages" ? `${guildName} / #${chName}` : chName;

  const messages: MessageInput[] = [];
  let firstTs = "";
  let lastTs = "";
  const rawItems = ((data.messages as unknown[]) || [])
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((m, idx) => ({
      m,
      idx,
      tsIso: tsIso(m.timestamp),
    }))
    .sort((a, b) => {
      if (a.tsIso && b.tsIso && a.tsIso !== b.tsIso) return a.tsIso.localeCompare(b.tsIso);
      const idCmp = compareDiscordRowIds(a.m.id, b.m.id);
      if (idCmp !== 0) return idCmp;
      return a.idx - b.idx;
    });

  for (const entry of rawItems) {
    const m = entry.m;
    const author = (m.author as Record<string, unknown>) || {};
    const name = String(author.nickname || author.name || "Unknown");
    const role =
      isSelf(name, selfNames) || isSelf(String(author.name || ""), selfNames)
        ? "user"
        : "assistant";
    let content = String(m.content || "").trim();
    const atts = Array.isArray(m.attachments) ? m.attachments : [];
    if (atts.length > 0) {
      const notes = atts
        .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === "object"))
        .map((a) => `[附件: ${String(a.fileName || a.url || "")}]`);
      content = `${content}\n${notes.join("\n")}`.trim();
    }
    if (!content) continue;
    const ts = entry.tsIso;
    if (ts && !firstTs) firstTs = ts;
    if (ts) lastTs = ts;
    const msgId = String(m.id ?? "").trim();
    messages.push({
      role,
      speaker: name,
      content,
      created_at: ts,
      ...(msgId ? { platform_msg_id: `discord_${msgId}` } : {}),
    });
  }

  if (messages.length === 0) {
    summary.skipped += 1;
    return;
  }

  const res = await storage.upsertConversation({
    platform: "discord",
    account_id: accountId,
    external_id: `ch_${chId}`,
    title,
    messages,
    source_type: "import",
    created_at: firstTs,
    updated_at: lastTs || firstTs,
    merge_mode: "merge_preserve",
  });
  bumpSummary(summary, res.status);
}

function lineTo24h(hh: number, ampmZh?: string, ampmEn?: string): number {
  if (ampmZh === "下午" || (ampmEn && ampmEn.toUpperCase() === "PM")) {
    return hh === 12 ? 12 : hh + 12;
  }
  if (ampmZh === "上午" || (ampmEn && ampmEn.toUpperCase() === "AM")) {
    return hh === 12 ? 0 : hh;
  }
  return hh;
}

const LINE_SYSTEM_EVENT_RE =
  /^(?<ampm_zh>上午|下午)?\s*(?<hh>\d{1,2}):(?<mm>\d{2})(?:\s*(?<ampm_en>AM|PM|am|pm))?\t(?<body>(?:☎.*|未接來電|取消通話|通話已結束|已收回訊息|Missed call|Call time.*|.*已加入聊天|.*已離開聊天).*)$/;

async function importLineText(
  storage: ArchiveStorage,
  text: string,
  filename: string,
  accountId: string,
  selfNames: Set<string>,
  summary: ImportSummary
): Promise<void> {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines.length === 0) {
    summary.skipped += 1;
    return;
  }

  const stem = path.parse(filename).name;
  let roomName = stem;
  const mZh = /\[LINE\]\s*與(.+?)的聊天/.exec(`${lines[0]} ${stem}`);
  if (mZh) {
    roomName = mZh[1].trim();
  } else {
    const mEn = /Chat history with (.+)/.exec(lines[0]);
    if (mEn) roomName = mEn[1].trim();
  }

  let currentDate = "";
  const messages: MessageInput[] = [];
  let firstTs = "";
  let lastTs = "";

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    if (lineIdx > 0 && lineIdx % 500 === 0) await yieldEventLoop();
    const rawLine = lines[lineIdx];
    const line = rawLine.replace(/\r?\n$/, "");
    const dm = LINE_DATE_RE.exec(line.trim());
    if (dm?.groups) {
      const y = Number(dm.groups.y || dm.groups.y2);
      const mo = Number(dm.groups.m || dm.groups.m2);
      const d = Number(dm.groups.d || dm.groups.d2);
      currentDate = `${String(y).padStart(4, "0")}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      continue;
    }

    const mm = LINE_MSG_RE.exec(line);
    if (mm?.groups) {
      const hh = lineTo24h(Number(mm.groups.hh), mm.groups.ampm_zh, mm.groups.ampm_en);
      const mi = Number(mm.groups.mm);
      const ts = currentDate
        ? `${currentDate}T${String(hh).padStart(2, "0")}:${String(mi).padStart(2, "0")}:00+08:00`
        : "";
      if (ts && !firstTs) firstTs = ts;
      if (ts) lastTs = ts;
      const sender = mm.groups.sender.trim();
      let body = mm.groups.body || "";
      if (body.startsWith('"') && body.endsWith('"') && body.length >= 2) {
        body = body.slice(1, -1);
      } else if (body.startsWith('"')) {
        body = body.slice(1);
      }
      const trimmedBody = body.trim();
      const role = isSelf(sender, selfNames) ? "user" : "assistant";
      messages.push({ role, speaker: sender, content: trimmedBody, created_at: ts });
    } else if (LINE_SYSTEM_EVENT_RE.test(line)) {
      const sm = LINE_SYSTEM_EVENT_RE.exec(line)!;
      const hh = lineTo24h(Number(sm.groups!.hh), sm.groups!.ampm_zh, sm.groups!.ampm_en);
      const mi = Number(sm.groups!.mm);
      const ts = currentDate
        ? `${currentDate}T${String(hh).padStart(2, "0")}:${String(mi).padStart(2, "0")}:00+08:00`
        : "";
      if (ts && !firstTs) firstTs = ts;
      if (ts) lastTs = ts;
      messages.push({
        role: "system",
        speaker: "LINE",
        content: sm.groups!.body.trim(),
        created_at: ts,
      });
    } else if (
      messages.length > 0 &&
      line.trim() &&
      !line.startsWith("儲存日期") &&
      !line.startsWith("Saved on")
    ) {
      const cont = line.endsWith('"') ? line.slice(0, -1) : line;
      const last = messages[messages.length - 1];
      last.content = `${last.content || ""}\n${cont}`.trim();
    }
  }

  if (messages.length === 0) {
    summary.skipped += 1;
    return;
  }

  const res = await storage.upsertConversation({
    platform: "line",
    account_id: accountId,
    external_id: `line_${roomName}`,
    title: roomName,
    messages,
    source_type: "import",
    created_at: firstTs,
    updated_at: lastTs || firstTs,
    merge_mode: "append_window",
  });
  bumpSummary(summary, res.status);
}

// ==================== P0-3: Kimi JSON Importer ====================

async function importKimi(
  storage: ArchiveStorage,
  data: unknown,
  accountId: string,
  summary: ImportSummary
): Promise<void> {
  let rawConvs: unknown[] = [];
  if (Array.isArray(data)) {
    rawConvs = data;
  } else if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    if (Array.isArray(obj.items)) rawConvs = obj.items;
    else if (Array.isArray(obj.conversations)) rawConvs = obj.conversations;
    else if (Array.isArray(obj.data)) rawConvs = obj.data;
    else if (Array.isArray(obj.messages)) rawConvs = [obj];
  }

  for (const item of rawConvs) {
    if (!item || typeof item !== "object") continue;
    const conv = item as Record<string, unknown>;
    const cid = String(conv.id || conv.chat_id || conv.kimi_id || "").trim();
    const title = String(conv.name || conv.title || "Kimi Conversation").trim();
    const modelName = String(conv.model || conv.model_name || "").trim();
    const rawMsgs = Array.isArray(conv.messages) ? conv.messages : [];
    const messages: MessageInput[] = [];

    for (const rawM of rawMsgs) {
      if (!rawM || typeof rawM !== "object") continue;
      const m = rawM as Record<string, unknown>;
      const rLow = String(m.role || m.sender || "assistant").toLowerCase();
      const role = rLow === "user" || rLow === "human" ? "user" : rLow === "system" ? "system" : "assistant";
      let content = "";
      if (typeof m.content === "string") {
        content = m.content.trim();
      } else if (Array.isArray(m.content)) {
        content = m.content
          .map((p) => (typeof p === "string" ? p : String((p as Record<string, unknown>)?.text || (p as Record<string, unknown>)?.content || "")))
          .filter(Boolean)
          .join("\n\n")
          .trim();
      } else if (typeof m.text === "string") {
        content = m.text.trim();
      }
      if (!content) continue;
      const ts = tsIso(m.created_at ?? m.create_time ?? m.timestamp);
      const mid = String(m.id || m.message_id || "").trim();
      messages.push({
        role,
        content,
        created_at: ts,
        ...(mid ? { platform_msg_id: mid } : {}),
        ...(m.model ? { model_name: String(m.model) } : {}),
      });
    }

    if (messages.length === 0) {
      summary.skipped += 1;
      continue;
    }

    const extId = cid || shortHash(`kimi:${title}:${messages[0]?.content || ""}`, 16);
    const createdAt = tsIso(conv.created_at ?? conv.create_time) || messages[0]?.created_at || "";
    const updatedAt =
      tsIso(conv.updated_at ?? conv.update_time) || messages[messages.length - 1]?.created_at || createdAt;

    const res = await storage.upsertConversation({
      platform: "kimi",
      account_id: accountId,
      external_id: extId,
      title,
      messages,
      url: cid ? `https://kimi.moonshot.cn/chat/${cid}` : "",
      source_type: "import",
      model_name: modelName,
      created_at: createdAt,
      updated_at: updatedAt,
    });
    bumpSummary(summary, res.status);
  }
}

// ==================== P3-6: Google Calendar (.ics) Importer ====================

function unescapeIcsText(raw: string): string {
  return String(raw || "")
    .replace(/\\n/gi, "\n")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\")
    .trim();
}

function parseIcsDateTime(rawValue: string, paramsStr = ""): string {
  const val = String(rawValue || "").trim();
  const tzMatch = /TZID=([^;:]+)/i.exec(paramsStr);
  const tz = tzMatch ? tzMatch[1].replace(/^"|"$/g, "") : "";
  // Full UTC datetime: 20250410T063000Z
  const mUtc = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/i.exec(val);
  if (mUtc) {
    return `${mUtc[1]}-${mUtc[2]}-${mUtc[3]}T${mUtc[4]}:${mUtc[5]}:${mUtc[6]}Z`;
  }
  // Local / TZID datetime: 20250410T143000
  const mLoc = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(val);
  if (mLoc) {
    const offset = /utc|gmt/i.test(tz) ? "Z" : "+08:00";
    return `${mLoc[1]}-${mLoc[2]}-${mLoc[3]}T${mLoc[4]}:${mLoc[5]}:${mLoc[6]}${offset}`;
  }
  // All-day DATE: 20250410
  const mDate = /^(\d{4})(\d{2})(\d{2})$/.exec(val);
  if (mDate) {
    return `${mDate[1]}-${mDate[2]}-${mDate[3]}T00:00:00+08:00`;
  }
  return "";
}

export async function importCalendarIcs(
  storage: ArchiveStorage,
  icsText: string,
  filename: string,
  accountId: string,
  summary: ImportSummary
): Promise<boolean> {
  // RFC 5545 line unfolding (CRLF/LF followed by space or tab)
  const unfolded = icsText.replace(/^\uFEFF/, "").replace(/\r?\n[ \t]/g, "");
  const lines = unfolded.split(/\r?\n/);

  let calName = path.parse(filename).name || "Calendar";
  for (const line of lines) {
    if (line.startsWith("X-WR-CALNAME:")) {
      const v = unescapeIcsText(line.slice("X-WR-CALNAME:".length));
      if (v) calName = v;
      break;
    }
    if (line === "BEGIN:VEVENT") break;
  }

  interface IcsEvent {
    uid: string;
    summary: string;
    dtstart: string;
    dtend: string;
    location: string;
    description: string;
    rrule: string;
    attendees: string[];
  }

  const events: IcsEvent[] = [];
  let current: IcsEvent | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === "BEGIN:VEVENT") {
      current = {
        uid: "",
        summary: "",
        dtstart: "",
        dtend: "",
        location: "",
        description: "",
        rrule: "",
        attendees: [],
      };
      continue;
    }
    if (line === "END:VEVENT") {
      if (current && (current.summary || current.description)) {
        events.push(current);
      }
      current = null;
      continue;
    }
    if (!current) continue;

    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const left = line.slice(0, colonIdx);
    const val = line.slice(colonIdx + 1);
    const semiIdx = left.indexOf(";");
    const propName = (semiIdx >= 0 ? left.slice(0, semiIdx) : left).toUpperCase();
    const paramsStr = semiIdx >= 0 ? left.slice(semiIdx + 1) : "";

    if (propName === "UID") current.uid = val.trim();
    else if (propName === "SUMMARY") current.summary = unescapeIcsText(val);
    else if (propName === "DTSTART") current.dtstart = parseIcsDateTime(val, paramsStr);
    else if (propName === "DTEND") current.dtend = parseIcsDateTime(val, paramsStr);
    else if (propName === "LOCATION") current.location = unescapeIcsText(val);
    else if (propName === "DESCRIPTION") current.description = unescapeIcsText(val);
    else if (propName === "RRULE") current.rrule = val.trim();
    else if (propName === "ATTENDEE") {
      const cnMatch = /CN=([^;:]+)/i.exec(paramsStr);
      const email = val.replace(/^mailto:/i, "").trim();
      const label = cnMatch ? cnMatch[1].replace(/^"|"$/g, "").trim() : email;
      if (label) current.attendees.push(label);
    }
  }

  if (events.length === 0) {
    summary.skipped += 1;
    return false;
  }

  const byMonth = new Map<string, MessageInput[]>();
  for (const ev of events) {
    const month = ev.dtstart ? (toTaipeiDate(ev.dtstart) || ev.dtstart.slice(0, 10)).slice(0, 7) : "undated";
    const bodyLines: string[] = [];
    bodyLines.push(`**${ev.summary || "(無標題行程)"}**`);
    if (ev.dtstart && ev.dtend) bodyLines.push(`時間：${ev.dtstart} ～ ${ev.dtend}`);
    else if (ev.dtstart) bodyLines.push(`時間：${ev.dtstart}`);
    if (ev.location) bodyLines.push(`地點：${ev.location}`);
    if (ev.attendees.length > 0) bodyLines.push(`參與者：${ev.attendees.slice(0, 20).join("、")}`);
    if (ev.rrule) bodyLines.push(`重複規則：${ev.rrule}`);
    if (ev.description) bodyLines.push("", ev.description);

    const list = byMonth.get(month) || [];
    list.push({
      role: "activity",
      speaker: calName,
      content: bodyLines.join("\n").trim(),
      created_at: ev.dtstart,
      ...(ev.uid ? { platform_msg_id: `ics_${ev.uid}` } : {}),
    });
    byMonth.set(month, list);
  }

  const calSlug = calName
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40) || "cal";

  for (const [month, msgs] of byMonth.entries()) {
    msgs.sort((a, b) => (a.created_at || "").localeCompare(b.created_at || ""));
    const res = await storage.upsertConversation({
      platform: "calendar",
      account_id: accountId,
      external_id: `cal_${calSlug}_${month}`,
      title: `行事曆：${calName} (${month})`,
      messages: msgs,
      source_type: "import",
      created_at: msgs[0]?.created_at || "",
      updated_at: msgs[msgs.length - 1]?.created_at || msgs[0]?.created_at || "",
      merge_mode: "merge_preserve",
    });
    bumpSummary(summary, res.status);
  }
  return true;
}

function extractCitationsFromObjects(rawList: unknown): CitationItem[] {
  if (!Array.isArray(rawList)) return [];
  const collected: Array<{ url?: string; title?: string; snippet?: string }> = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const meta = (obj.metadata as Record<string, unknown>) || {};
    const url = String(obj.url || obj.href || obj.link || meta.url || "").trim();
    const title = String(obj.title || obj.name || meta.title || obj.attribution || "").trim();
    const snippet = String(obj.snippet || obj.preview || obj.text || meta.text || "").trim();
    if (url) collected.push({ url, title, snippet });
    for (const key of ["items", "entries"]) {
      if (Array.isArray(obj[key])) {
        for (const sub of obj[key] as unknown[]) {
          if (!sub || typeof sub !== "object") continue;
          const so = sub as Record<string, unknown>;
          const sUrl = String(so.url || so.href || "").trim();
          if (sUrl) {
            collected.push({
              url: sUrl,
              title: String(so.title || so.attribution || "").trim(),
              snippet: String(so.snippet || "").trim(),
            });
          }
        }
      }
    }
  }
  return sanitizeCitations(collected);
}

interface ChatGptLibraryItem {
  file_id: string;
  file_name: string;
  mime_type: string;
  origination_thread_id: string;
  origination_message_id: string;
  created_at: string;
}

interface ChatGptZipContext {
  assetFileNames: Map<string, string>;
  entryByFileId: Map<string, ZipStreamEntry>;
  libraryByFileId: Map<string, ChatGptLibraryItem>;
  libraryByThreadId: Map<string, ChatGptLibraryItem[]>;
}

const CHATGPT_METADATA_JSON_NAMES = new Set([
  "ads.json",
  "conversation_asset_file_names.json",
  "conversation_summaries.json",
  "export_manifest.json",
  "library_files.json",
  "message_feedback.json",
  "sectioned_conversations.json",
  "shared_conversations.json",
  "user.json",
  "user_settings.json",
]);

function indexChatGptEntryKey(map: Map<string, ZipStreamEntry>, key: string, entry: ZipStreamEntry): void {
  if (key && !map.has(key)) {
    map.set(key, entry);
  }
}

async function buildChatGptZipContext(
  entries: ZipStreamEntry[],
  zipFilesByBase?: Map<string, ZipStreamEntry>
): Promise<ChatGptZipContext> {
  const assetFileNames = new Map<string, string>();
  const entryByFileId = new Map<string, ZipStreamEntry>();
  const libraryByFileId = new Map<string, ChatGptLibraryItem>();
  const libraryByThreadId = new Map<string, ChatGptLibraryItem[]>();

  for (const e of entries) {
    const base = path.posix.basename(e.entryName);
    if (!base || base.startsWith(".")) continue;
    indexChatGptEntryKey(entryByFileId, e.entryName, e);
    indexChatGptEntryKey(entryByFileId, base, e);
    const stem = path.posix.parse(base).name;
    if (stem) indexChatGptEntryKey(entryByFileId, stem, e);
    const idToken = /^(file[-_][A-Za-z0-9]+)/i.exec(base)?.[1];
    if (idToken) indexChatGptEntryKey(entryByFileId, idToken, e);
  }

  const assetNamesEntry = zipFilesByBase?.get("conversation_asset_file_names.json");
  if (assetNamesEntry) {
    try {
      const parsed = JSON.parse(await assetNamesEntry.readText()) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [rawKey, rawVal] of Object.entries(parsed as Record<string, unknown>)) {
          const val = String(rawVal || "").trim();
          if (!rawKey || !val) continue;
          assetFileNames.set(rawKey, val);
          const keyBase = path.posix.basename(rawKey.replace(/\\/g, "/"));
          if (keyBase) assetFileNames.set(keyBase, val);
        }
      }
    } catch {
      // ignore malformed conversation_asset_file_names.json
    }
  }

  const libEntry = zipFilesByBase?.get("library_files.json");
  if (libEntry) {
    try {
      const parsed = JSON.parse(await libEntry.readText()) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!item || typeof item !== "object") continue;
          const obj = item as Record<string, unknown>;
          const fileId = String(obj.file_id || "").trim();
          if (!fileId) continue;
          const rec: ChatGptLibraryItem = {
            file_id: fileId,
            file_name: String(obj.file_name || "").trim(),
            mime_type: String(obj.mime_type || "").trim(),
            origination_thread_id: String(obj.origination_thread_id || "").trim(),
            origination_message_id: String(obj.origination_message_id || "").trim(),
            created_at: String(obj.created_at || "").trim(),
          };
          if (!libraryByFileId.has(fileId)) {
            libraryByFileId.set(fileId, rec);
          }
          if (rec.origination_thread_id) {
            const list = libraryByThreadId.get(rec.origination_thread_id) || [];
            list.push(rec);
            libraryByThreadId.set(rec.origination_thread_id, list);
          }
        }
      }
    } catch {
      // ignore malformed library_files.json
    }
  }

  return { assetFileNames, entryByFileId, libraryByFileId, libraryByThreadId };
}

function findChatGptZipEntry(
  fileId: string,
  zipCtx?: ChatGptZipContext,
  zipFilesByBase?: Map<string, ZipStreamEntry>
): ZipStreamEntry | undefined {
  if (!fileId) return undefined;
  const direct =
    zipCtx?.entryByFileId.get(fileId) ||
    zipCtx?.entryByFileId.get(`${fileId}.dat`) ||
    zipFilesByBase?.get(fileId) ||
    zipFilesByBase?.get(`${fileId}.dat`);
  if (direct) return direct;
  if (fileId.length >= 6 && zipFilesByBase) {
    for (const [fname, zentry] of zipFilesByBase.entries()) {
      if (fname.includes(fileId)) return zentry;
    }
  }
  return undefined;
}

async function resolveChatGptZipAttachment(
  fileId: string,
  opts: { preferredName?: string; preferredMime?: string },
  zipCtx?: ChatGptZipContext,
  zipFilesByBase?: Map<string, ZipStreamEntry>
): Promise<{ attachment: AttachmentInput; entryName: string } | null> {
  const zentry = findChatGptZipEntry(fileId, zipCtx, zipFilesByBase);
  if (!zentry) return null;

  const entryBase = path.posix.basename(zentry.entryName);
  const libMeta = zipCtx?.libraryByFileId.get(fileId);
  const mappedName =
    zipCtx?.assetFileNames.get(zentry.entryName) ||
    zipCtx?.assetFileNames.get(entryBase) ||
    "";
  const rawDisplayName = mappedName || opts.preferredName || libMeta?.file_name || entryBase;
  const displayName = path.posix.basename(rawDisplayName.replace(/\\/g, "/")) || entryBase;

  const rawBytes = await zentry.readBuffer(100 * 1024 * 1024);
  const sniffed = sniffMimeFromBytes(rawBytes);
  const guessed =
    opts.preferredMime ||
    libMeta?.mime_type ||
    guessMimeFromFilename(displayName) ||
    guessMimeFromFilename(entryBase);

  let finalMime = guessed || "application/octet-stream";
  if (finalMime === "application/octet-stream") {
    finalMime = sniffed?.mime || "application/octet-stream";
  } else if (
    sniffed &&
    sniffed.mime !== "application/zip" &&
    finalMime !== sniffed.mime &&
    (finalMime.startsWith("image/") || finalMime.startsWith("audio/"))
  ) {
    finalMime = sniffed.mime;
  }

  return {
    entryName: zentry.entryName,
    attachment: {
      raw_bytes: rawBytes,
      mime: finalMime,
      filename: displayName,
      alt: displayName,
    },
  };
}

function extractPointerIdFromValue(val: unknown): string {
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return "";
    return trimmed.includes("://") ? trimmed.split("://").pop() || "" : trimmed;
  }
  if (val && typeof val === "object" && !Array.isArray(val)) {
    const ptr = (val as Record<string, unknown>).asset_pointer;
    return extractPointerIdFromValue(ptr);
  }
  return "";
}

function extractChatGptPointerIdsFromPart(partObj: Record<string, unknown>): string[] {
  const ids: string[] = [];
  for (const key of ["asset_pointer", "audio_asset_pointer", "video_container_asset_pointer"]) {
    const id = extractPointerIdFromValue(partObj[key]);
    if (id) ids.push(id);
  }
  if (Array.isArray(partObj.frames_asset_pointers)) {
    for (const frame of partObj.frames_asset_pointers) {
      const id = extractPointerIdFromValue(frame);
      if (id) ids.push(id);
    }
  }
  return ids;
}

function formatChatGptThoughts(rawThoughts: unknown): string {
  if (!Array.isArray(rawThoughts)) return "";
  const blocks: string[] = [];
  for (const item of rawThoughts) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const summary = String(obj.summary || "").trim();
    let body = String(obj.content || "").trim();
    if (!body && Array.isArray(obj.chunks)) {
      body = obj.chunks.map((c) => String(c || "")).join("").trim();
    }
    if (summary && body) {
      blocks.push(`**${summary}**\n\n${body}`);
    } else if (body) {
      blocks.push(body);
    } else if (summary) {
      blocks.push(`**${summary}**`);
    }
  }
  return blocks.join("\n\n").trim();
}

async function extractChatGptNodeMessage(
  nodeId: string,
  node: Record<string, unknown>,
  zipFilesByBase?: Map<string, ZipStreamEntry>,
  zipCtx?: ChatGptZipContext,
  attachedFileIds?: Set<string>
): Promise<{
  kind: "message" | "empty_assistant_slot" | "thought" | "reasoning_recap" | "system" | "custom_instructions" | "skip";
  message?: MessageInput;
  text?: string;
  created_at?: string;
  model_name?: string;
  citations?: CitationItem[];
}> {
  const msg = node.message as Record<string, unknown> | undefined;
  if (!msg || typeof msg !== "object") return { kind: "skip" };
  const author = (msg.author as Record<string, unknown>) || {};
  const role = String(author.role || "assistant").toLowerCase();
  const contentObj = (msg.content as Record<string, unknown>) || {};
  const contentType = String(contentObj.content_type || "").toLowerCase();
  const metadata = (msg.metadata as Record<string, unknown>) || {};
  const citations = sanitizeCitations([
    ...extractCitationsFromObjects(metadata.citations),
    ...extractCitationsFromObjects(metadata.content_references),
    ...extractCitationsFromObjects(metadata.search_result_groups),
  ]);
  const modelSlug = String(metadata.model_slug || metadata.default_model_slug || "").trim();
  const createdAt = tsIso(msg.create_time);

  if (contentType === "user_editable_context") {
    const profile = String(contentObj.user_profile || "").trim();
    const instructions = String(contentObj.user_instructions || "").trim();
    const combined = [profile, instructions].filter(Boolean).join("\n\n").trim();
    return combined ? { kind: "custom_instructions", text: combined } : { kind: "skip" };
  }

  if (contentType === "thoughts") {
    const thoughtText = formatChatGptThoughts(contentObj.thoughts);
    return thoughtText
      ? {
          kind: "thought",
          text: thoughtText,
          created_at: createdAt,
          model_name: modelSlug || undefined,
          citations: citations.length > 0 ? citations : undefined,
        }
      : { kind: "skip" };
  }

  if (contentType === "reasoning_recap") {
    const recapText = String(contentObj.content || "").trim();
    return {
      kind: "reasoning_recap",
      text: recapText,
      created_at: createdAt,
      model_name: modelSlug || undefined,
    };
  }

  const metaAttById = new Map<string, { name: string; mime_type: string }>();
  const metaAttOrder: string[] = [];
  if (Array.isArray(metadata.attachments)) {
    for (const rawAtt of metadata.attachments) {
      if (!rawAtt || typeof rawAtt !== "object") continue;
      const attObj = rawAtt as Record<string, unknown>;
      const fid = String(attObj.id || "").trim();
      if (!fid) continue;
      if (!metaAttById.has(fid)) {
        metaAttOrder.push(fid);
        metaAttById.set(fid, {
          name: String(attObj.name || "").trim(),
          mime_type: String(attObj.mime_type || "").trim(),
        });
      }
    }
  }

  const parts = Array.isArray(contentObj.parts) ? contentObj.parts : [];
  const textChunks: string[] = [];
  const attachments: AttachmentInput[] = [];
  const seenFileIds = new Set<string>();
  const seenZipEntries = new Set<string>();

  const tryAttachFileId = async (fileId: string): Promise<void> => {
    if (!fileId || seenFileIds.has(fileId)) return;
    seenFileIds.add(fileId);
    if (!zipFilesByBase && !zipCtx) return;
    const metaHint = metaAttById.get(fileId);
    const resolved = await resolveChatGptZipAttachment(
      fileId,
      { preferredName: metaHint?.name, preferredMime: metaHint?.mime_type },
      zipCtx,
      zipFilesByBase
    );
    if (!resolved) return;
    if (seenZipEntries.has(resolved.entryName)) return;
    seenZipEntries.add(resolved.entryName);
    attachments.push(resolved.attachment);
    attachedFileIds?.add(fileId);
    attachedFileIds?.add(path.posix.parse(path.posix.basename(resolved.entryName)).name);
  };

  for (const part of parts) {
    if (typeof part === "string" && part.trim()) {
      textChunks.push(part);
    } else if (part && typeof part === "object") {
      const p = part as Record<string, unknown>;
      if (p.text) textChunks.push(String(p.text));
      for (const fid of extractChatGptPointerIdsFromPart(p)) {
        await tryAttachFileId(fid);
      }
    }
  }

  for (const fid of metaAttOrder) {
    await tryAttachFileId(fid);
  }

  const text = textChunks.join("\n\n").trim();

  if (role === "system") {
    const ctxData =
      metadata.user_context_message_data && typeof metadata.user_context_message_data === "object"
        ? (metadata.user_context_message_data as Record<string, unknown>)
        : null;
    if (ctxData) {
      const ctxText = [
        String(ctxData.about_user_message || "").trim(),
        String(ctxData.about_model_message || "").trim(),
      ]
        .filter(Boolean)
        .join("\n\n")
        .trim();
      if (ctxText) return { kind: "custom_instructions", text: ctxText };
    }
    return text ? { kind: "system", text } : { kind: "skip" };
  }

  const normalizedRole = role === "user" ? "user" : "assistant";
  const builtMsg: MessageInput = {
    role: normalizedRole,
    content: text,
    created_at: createdAt,
    platform_msg_id: String(msg.id || nodeId || "").trim() || undefined,
    model_name: modelSlug || undefined,
    citations: citations.length > 0 ? citations : undefined,
    attachments,
  };

  if (!text && attachments.length === 0) {
    return normalizedRole === "assistant" && createdAt
      ? { kind: "empty_assistant_slot", message: builtMsg }
      : { kind: "skip" };
  }

  return {
    kind: "message",
    message: builtMsg,
  };
}

interface ChatGptMessageSlot {
  nodeIds: string[];
  msg: MessageInput;
  thoughts: string[];
  recap: string;
  thoughtCitations: CitationItem[];
  isPlaceholder: boolean;
}

async function importChatGpt(
  storage: ArchiveStorage,
  items: unknown[],
  accountId: string,
  summary: ImportSummary,
  zipFilesByBase?: Map<string, ZipStreamEntry>,
  zipCtx?: ChatGptZipContext
): Promise<void> {
  for (let itemIdx = 0; itemIdx < items.length; itemIdx += 1) {
    if (itemIdx > 0 && itemIdx % 25 === 0) await yieldEventLoop();
    const item = items[itemIdx];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const conv = item as Record<string, unknown>;
    if (!("mapping" in conv)) continue;
    const mapping = (conv.mapping as Record<string, Record<string, unknown>>) || {};
    const convId = String(conv.id || conv.conversation_id || "");
    const title = String(conv.title || "ChatGPT Conversation");
    const createdAt = tsIso(conv.create_time);
    const updatedAt = tsIso(conv.update_time || conv.create_time);
    const defaultModel = String(conv.default_model_slug || "").trim();
    const gizmoId = String(conv.gizmo_id || conv.conversation_template_id || "").trim();
    const gizmoName = String(conv.gizmo_name || "").trim();
    const projectName = gizmoName || (gizmoId ? `GPT/Project (${gizmoId})` : "");

    const nodesById = new Map<string, Record<string, unknown>>(Object.entries(mapping));

    // Walk active branch keeping node IDs aligned
    const activeChainIds: string[] = [];
    if (conv.current_node !== null && conv.current_node !== undefined && conv.current_node !== "") {
      const seen = new Set<string>();
      let cur: string | null = String(conv.current_node);
      while (cur && !seen.has(cur)) {
        const node = nodesById.get(cur);
        if (!node) break;
        seen.add(cur);
        activeChainIds.push(cur);
        const parentVal = node.parent;
        cur = parentVal !== null && parentVal !== undefined && parentVal !== "" ? String(parentVal) : null;
      }
      activeChainIds.reverse();
    }

    const activeNodeIdSet = new Set<string>(activeChainIds);
    const orderedIds = activeChainIds.length > 0 ? activeChainIds : Array.from(nodesById.keys());

    const slots: ChatGptMessageSlot[] = [];
    const systemPromptParts: string[] = [];
    const customInstrParts: string[] = [];
    const attachedFileIdsInConv = new Set<string>();
    let inferredModel = defaultModel;

    let pendingThoughts: string[] = [];
    let pendingRecap = "";
    let pendingThoughtCitations: CitationItem[] = [];
    let pendingThoughtCreatedAt = "";
    let pendingThoughtModel = "";

    const flushPendingThoughts = () => {
      if (pendingThoughts.length === 0) {
        pendingRecap = "";
        pendingThoughtCitations = [];
        pendingThoughtCreatedAt = "";
        pendingThoughtModel = "";
        return;
      }
      slots.push({
        nodeIds: [],
        msg: {
          role: "assistant",
          content: "",
          created_at: pendingThoughtCreatedAt,
          model_name: pendingThoughtModel || undefined,
          attachments: [],
        },
        thoughts: pendingThoughts,
        recap: pendingRecap,
        thoughtCitations: pendingThoughtCitations,
        isPlaceholder: false,
      });
      pendingThoughts = [];
      pendingRecap = "";
      pendingThoughtCitations = [];
      pendingThoughtCreatedAt = "";
      pendingThoughtModel = "";
    };

    for (const nid of orderedIds) {
      const node = nodesById.get(nid);
      if (!node) continue;
      const extracted = await extractChatGptNodeMessage(
        nid,
        node,
        zipFilesByBase,
        zipCtx,
        attachedFileIdsInConv
      );
      if (extracted.kind === "system" && extracted.text) {
        systemPromptParts.push(extracted.text);
      } else if (extracted.kind === "custom_instructions" && extracted.text) {
        customInstrParts.push(extracted.text);
      } else if (extracted.kind === "thought" && extracted.text) {
        pendingThoughts.push(extracted.text);
        if (!pendingThoughtCreatedAt && extracted.created_at) {
          pendingThoughtCreatedAt = extracted.created_at;
        }
        if (!pendingThoughtModel && extracted.model_name) {
          pendingThoughtModel = extracted.model_name;
        }
        if (extracted.citations?.length) {
          pendingThoughtCitations.push(...extracted.citations);
        }
      } else if (extracted.kind === "reasoning_recap") {
        if (extracted.text) pendingRecap = extracted.text;
        if (!pendingThoughtCreatedAt && extracted.created_at) {
          pendingThoughtCreatedAt = extracted.created_at;
        }
        if (!pendingThoughtModel && extracted.model_name) {
          pendingThoughtModel = extracted.model_name;
        }
      } else if (
        (extracted.kind === "message" || extracted.kind === "empty_assistant_slot") &&
        extracted.message
      ) {
        const msg = extracted.message;
        if (msg.role === "user") {
          flushPendingThoughts();
          if (extracted.kind === "message") {
            slots.push({
              nodeIds: [nid],
              msg,
              thoughts: [],
              recap: "",
              thoughtCitations: [],
              isPlaceholder: false,
            });
          }
        } else {
          slots.push({
            nodeIds: [nid],
            msg,
            thoughts: pendingThoughts,
            recap: pendingRecap,
            thoughtCitations: pendingThoughtCitations,
            isPlaceholder: extracted.kind === "empty_assistant_slot" && pendingThoughts.length === 0,
          });
          pendingThoughts = [];
          pendingRecap = "";
          pendingThoughtCitations = [];
          pendingThoughtCreatedAt = "";
          pendingThoughtModel = "";
        }
      }
    }
    flushPendingThoughts();

    // Recover orphaned ChatGPT Library generated images (e.g., GPT-5/6 image_gen outputs stripped from mapping)
    const threadLibItems = convId ? zipCtx?.libraryByThreadId.get(convId) || [] : [];
    for (const libItem of threadLibItems) {
      if (!libItem.file_id || attachedFileIdsInConv.has(libItem.file_id)) continue;
      const resolved = await resolveChatGptZipAttachment(
        libItem.file_id,
        { preferredName: libItem.file_name, preferredMime: libItem.mime_type },
        zipCtx,
        zipFilesByBase
      );
      if (!resolved) continue;
      attachedFileIdsInConv.add(libItem.file_id);
      attachedFileIdsInConv.add(path.posix.parse(path.posix.basename(resolved.entryName)).name);

      let targetSlot: ChatGptMessageSlot | undefined;
      if (libItem.origination_message_id) {
        targetSlot = slots.find(
          (s) => s.msg.platform_msg_id === libItem.origination_message_id
        );
      }
      if (!targetSlot && libItem.created_at) {
        const libMs = Date.parse(libItem.created_at);
        if (Number.isFinite(libMs)) {
          let bestDiff = 180 * 1000;
          for (const s of slots) {
            if (s.msg.role !== "assistant" || !s.msg.created_at) continue;
            const sMs = Date.parse(s.msg.created_at);
            if (!Number.isFinite(sMs)) continue;
            const diff = Math.abs(sMs - libMs);
            if (diff <= bestDiff) {
              bestDiff = diff;
              targetSlot = s;
            }
          }
        }
      }
      if (targetSlot) {
        targetSlot.msg.attachments = targetSlot.msg.attachments || [];
        targetSlot.msg.attachments.push(resolved.attachment);
        targetSlot.isPlaceholder = false;
      } else {
        const libMs = Date.parse(libItem.created_at || "");
        const newSlot: ChatGptMessageSlot = {
          nodeIds: [],
          msg: {
            role: "assistant",
            content: "",
            created_at: tsIso(libItem.created_at) || updatedAt || createdAt,
            model_name: inferredModel || defaultModel || undefined,
            attachments: [resolved.attachment],
          },
          thoughts: [],
          recap: "",
          thoughtCitations: [],
          isPlaceholder: false,
        };
        let insertIdx = slots.length;
        if (Number.isFinite(libMs)) {
          insertIdx = slots.findIndex((s) => {
            const sMs = Date.parse(String(s.msg.created_at || ""));
            return Number.isFinite(sMs) && sMs > libMs;
          });
          if (insertIdx < 0) insertIdx = slots.length;
        }
        slots.splice(insertIdx, 0, newSlot);
      }
    }

    const messages: MessageInput[] = [];
    const nodeIdToActiveSeq = new Map<string, number>();
    for (const slot of slots) {
      if (slot.thoughts.length > 0) {
        const recapSuffix = slot.recap ? ` (${slot.recap})` : "";
        const thoughtBlock = `<details><summary>Thinking${recapSuffix}</summary>\n\n${slot.thoughts.join("\n\n")}\n\n</details>`;
        const body = String(slot.msg.content || "").trim();
        slot.msg.content = body ? `${thoughtBlock}\n\n${body}` : thoughtBlock;
      }
      if (slot.thoughtCitations.length > 0) {
        slot.msg.citations = sanitizeCitations([
          ...(slot.msg.citations || []),
          ...slot.thoughtCitations,
        ]);
      }
      const hasBody = Boolean(String(slot.msg.content || "").trim());
      const hasAtt = Boolean(slot.msg.attachments && slot.msg.attachments.length > 0);
      if (!hasBody && !hasAtt) continue;
      const seqIdx = messages.length;
      for (const nid of slot.nodeIds) {
        nodeIdToActiveSeq.set(nid, seqIdx);
      }
      if (!inferredModel && slot.msg.model_name) {
        inferredModel = slot.msg.model_name;
      }
      messages.push(slot.msg);
    }

    // Preserve ALL non-active branches (regenerated answers, edited prompts, sibling subtrees)
    const branches: ConversationBranch[] = [];
    if (activeChainIds.length > 0 && nodesById.size > activeNodeIdSet.size) {
      const hasValidChild = new Set<string>();
      for (const [nid, node] of nodesById.entries()) {
        const p = node.parent;
        if (p !== null && p !== undefined && p !== "" && nodesById.has(String(p))) {
          hasValidChild.add(String(p));
        }
        if (Array.isArray(node.children)) {
          for (const ch of node.children) {
            if (ch && nodesById.has(String(ch))) hasValidChild.add(nid);
          }
        }
      }

      const nonActiveLeaves = Array.from(nodesById.keys()).filter(
        (nid) => !activeNodeIdSet.has(nid) && !hasValidChild.has(nid)
      );
      const seenBranchKeys = new Set<string>();

      for (const leafId of nonActiveLeaves) {
        const branchIds: string[] = [];
        const visited = new Set<string>();
        let cur: string | null = leafId;
        let forkAfterNodeId = "";

        while (cur && !visited.has(cur)) {
          if (activeNodeIdSet.has(cur)) {
            forkAfterNodeId = cur;
            break;
          }
          const node = nodesById.get(cur);
          if (!node) break;
          visited.add(cur);
          branchIds.push(cur);
          const p = node.parent;
          cur = p !== null && p !== undefined && p !== "" ? String(p) : null;
        }
        branchIds.reverse();

        const branchMsgs: BranchMessage[] = [];
        let branchThoughts: string[] = [];
        let branchRecap = "";
        let branchThoughtCitations: CitationItem[] = [];
        for (const bid of branchIds) {
          const bNode = nodesById.get(bid);
          if (!bNode) continue;
          const ex = await extractChatGptNodeMessage(bid, bNode);
          if (ex.kind === "thought" && ex.text) {
            branchThoughts.push(ex.text);
            if (ex.citations?.length) branchThoughtCitations.push(...ex.citations);
          } else if (ex.kind === "reasoning_recap" && ex.text) {
            branchRecap = ex.text;
          } else if (ex.kind === "message" && ex.message) {
            let contentMd = ex.message.content;
            if (ex.message.role !== "user" && branchThoughts.length > 0) {
              const suffix = branchRecap ? ` (${branchRecap})` : "";
              const block = `<details><summary>Thinking${suffix}</summary>\n\n${branchThoughts.join("\n\n")}\n\n</details>`;
              contentMd = contentMd ? `${block}\n\n${contentMd}` : block;
              branchThoughts = [];
              branchRecap = "";
            }
            const mergedCits = sanitizeCitations([
              ...(ex.message.citations || []),
              ...(ex.message.role !== "user" ? branchThoughtCitations : []),
            ]);
            if (ex.message.role !== "user") branchThoughtCitations = [];
            if (contentMd) {
              branchMsgs.push({
                node_id: bid,
                parent_node_id: bNode.parent ? String(bNode.parent) : undefined,
                role: ex.message.role || "assistant",
                content_md: contentMd,
                created_at: ex.message.created_at || undefined,
                model_name: ex.message.model_name,
                citations: mergedCits.length > 0 ? mergedCits : undefined,
              });
            }
          }
        }

        if (branchMsgs.length === 0) continue;
        const key = branchIds.join(">");
        if (seenBranchKeys.has(key)) continue;
        seenBranchKeys.add(key);

        let forkAfterSeq = -1;
        let walkFork: string | null = forkAfterNodeId || null;
        const forkVisited = new Set<string>();
        while (walkFork && !forkVisited.has(walkFork)) {
          forkVisited.add(walkFork);
          if (nodeIdToActiveSeq.has(walkFork)) {
            forkAfterSeq = nodeIdToActiveSeq.get(walkFork)!;
            break;
          }
          const fNode = nodesById.get(walkFork);
          const fp = fNode?.parent;
          walkFork = fp !== null && fp !== undefined && fp !== "" ? String(fp) : null;
        }

        branches.push({
          branch_id: `branch_${branches.length + 1}_${leafId.slice(0, 8)}`,
          fork_after_node_id: forkAfterNodeId || undefined,
          fork_after_seq: forkAfterSeq >= 0 ? forkAfterSeq : undefined,
          leaf_node_id: leafId,
          messages: branchMsgs,
        });
      }
    }

    if (messages.length === 0) {
      summary.skipped += 1;
      continue;
    }

    const res = await storage.upsertConversation({
      platform: "chatgpt",
      account_id: accountId,
      external_id: convId,
      title,
      messages,
      url: convId ? `https://chatgpt.com/c/${convId}` : "",
      source_type: "import",
      model_name: inferredModel,
      system_prompt: systemPromptParts.join("\n\n").trim(),
      custom_instructions: customInstrParts.join("\n\n").trim(),
      project_name: projectName,
      branches,
      created_at: createdAt,
      updated_at: updatedAt,
    });
    bumpSummary(summary, res.status);
  }
}

async function importClaude(
  storage: ArchiveStorage,
  items: unknown[],
  accountId: string,
  summary: ImportSummary
): Promise<void> {
  for (let itemIdx = 0; itemIdx < items.length; itemIdx += 1) {
    if (itemIdx > 0 && itemIdx % 25 === 0) await yieldEventLoop();
    const item = items[itemIdx];
    if (!item || typeof item !== "object") continue;
    const conv = item as Record<string, unknown>;
    const cid = String(conv.uuid || "");
    const title = String(conv.name || "Claude Conversation");
    const convModel = String(conv.model || "").trim();
    const projObj = (conv.project as Record<string, unknown>) || {};
    const projectName = String(
      projObj.name ||
        conv.project_name ||
        (conv.project_uuid ? `Project (${String(conv.project_uuid)})` : "")
    ).trim();
    const systemPrompt = String(conv.system_prompt || "").trim();
    const messages: MessageInput[] = [];

    for (const rawMsg of (conv.chat_messages as unknown[]) || []) {
      if (!rawMsg || typeof rawMsg !== "object") continue;
      const m = rawMsg as Record<string, unknown>;
      const sender = String(m.sender || "assistant").toLowerCase();
      const role = sender === "human" || sender === "user" ? "user" : "assistant";
      let text = String(m.text || "");
      const contentCitations: CitationItem[] = [];
      if (Array.isArray(m.content)) {
        const textBlocks: string[] = [];
        for (const c of m.content) {
          if (!c || typeof c !== "object") continue;
          const co = c as Record<string, unknown>;
          if (co.text) textBlocks.push(String(co.text));
          if (Array.isArray(co.citations)) {
            contentCitations.push(...extractCitationsFromObjects(co.citations));
          }
        }
        if (!text) text = textBlocks.join("\n\n");
      }
      const citations = sanitizeCitations([
        ...contentCitations,
        ...extractCitationsFromObjects(m.citations),
      ]);
      const msgModel = String(m.model || convModel || "").trim();
      if (text.trim()) {
        messages.push({
          role,
          content: text.trim(),
          created_at: String(m.created_at || ""),
          platform_msg_id: m.uuid ? String(m.uuid) : undefined,
          model_name: role === "assistant" && msgModel ? msgModel : undefined,
          citations: citations.length > 0 ? citations : undefined,
        });
      }
    }

    if (messages.length === 0) {
      summary.skipped += 1;
      continue;
    }

    const res = await storage.upsertConversation({
      platform: "claude",
      account_id: accountId,
      external_id: cid,
      title,
      messages,
      url: cid ? `https://claude.ai/chat/${cid}` : "",
      source_type: "import",
      model_name: convModel,
      system_prompt: systemPrompt,
      project_name: projectName,
      created_at: String(conv.created_at || ""),
      updated_at: String(conv.updated_at || conv.created_at || ""),
    });
    bumpSummary(summary, res.status);
  }
}

async function importDeepSeek(
  storage: ArchiveStorage,
  items: unknown[],
  accountId: string,
  summary: ImportSummary
): Promise<void> {
  for (let itemIdx = 0; itemIdx < items.length; itemIdx += 1) {
    if (itemIdx > 0 && itemIdx % 25 === 0) await yieldEventLoop();
    const item = items[itemIdx];
    if (!item || typeof item !== "object") continue;
    const conv = item as Record<string, unknown>;
    const cid = String(conv.id || "");
    const title = String(conv.title || "DeepSeek Conversation");
    const convModel = String(conv.model || "").trim();
    const mapping = (conv.mapping as Record<string, Record<string, unknown>>) || {};
    const messages: MessageInput[] = [];
    const visited = new Set<string>();

    const walk = async (nid: string): Promise<void> => {
      if (!nid || visited.has(nid) || !mapping[nid]) return;
      visited.add(nid);
      const node = mapping[nid];
      const msg = node.message as Record<string, unknown> | undefined;
      if (msg && typeof msg === "object") {
        const frags = Array.isArray(msg.fragments) ? msg.fragments : [];
        const { text, roleOverride } = await extractDeepSeekFragments(frags, msg.content);
        const searchCitations: CitationItem[] = [];
        for (const f of frags) {
          if (f && typeof f === "object" && Array.isArray((f as Record<string, unknown>).results)) {
            searchCitations.push(...extractCitationsFromObjects((f as Record<string, unknown>).results));
          }
        }
        const msgModel = String(msg.model || convModel || "").trim();
        if (text) {
          messages.push({
            role: roleOverride || "assistant",
            content: text,
            created_at: String(msg.inserted_at || ""),
            model_name: msgModel || undefined,
            citations: searchCitations.length > 0 ? sanitizeCitations(searchCitations) : undefined,
          });
        }
      }
      for (const child of (node.children as string[]) || []) {
        await walk(child);
      }
    };

    if ("root" in mapping) {
      await walk("root");
    } else {
      for (const k of Object.keys(mapping)) await walk(k);
    }

    if (messages.length === 0) {
      summary.skipped += 1;
      continue;
    }

    const res = await storage.upsertConversation({
      platform: "deepseek",
      account_id: accountId,
      external_id: cid,
      title,
      messages,
      url: cid ? `https://chat.deepseek.com/a/chat/s/${cid}` : "",
      source_type: "import",
      model_name: convModel,
      created_at: String(conv.inserted_at || ""),
      updated_at: String(conv.updated_at || conv.inserted_at || ""),
    });
    bumpSummary(summary, res.status);
  }
}

async function importDeepSeekV3(
  storage: ArchiveStorage,
  conv: Record<string, unknown>,
  accountId: string,
  summary: ImportSummary,
  entryMap?: Map<string, ZipStreamEntry>
): Promise<void> {
  const cid = String(conv.id || "");
  const title = String(conv.title || "DeepSeek Conversation");
  const convModel = String(conv.model || "").trim();
  const rawMsgs = Array.isArray(conv.messages)
    ? conv.messages.filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"))
    : [];
  if (rawMsgs.length === 0) {
    summary.skipped += 1;
    return;
  }

  const byId = new Map<string, Record<string, unknown>>();
  for (const m of rawMsgs) {
    if (m.id !== null && m.id !== undefined) byId.set(String(m.id), m);
  }
  const chain = walkActiveBranch(byId, conv.current_message_id, "parent_id");
  const ordered = chain.length > 0 ? chain : rawMsgs;

  const messages: MessageInput[] = [];
  for (const m of ordered) {
    const rawRole = String(m.role || "ASSISTANT").toUpperCase();
    const frags = Array.isArray(m.fragments) ? m.fragments : [];
    const { text, roleOverride, attachments } = await extractDeepSeekFragments(frags, m.content, entryMap);
    const searchCitations: CitationItem[] = [];
    for (const f of frags) {
      if (f && typeof f === "object" && Array.isArray((f as Record<string, unknown>).results)) {
        searchCitations.push(...extractCitationsFromObjects((f as Record<string, unknown>).results));
      }
    }
    const role = rawRole === "USER" ? "user" : roleOverride || "assistant";
    const msgModel = String(m.model || convModel || "").trim();
    if (text || attachments.length > 0) {
      messages.push({
        role,
        content: text,
        created_at: tsIso(m.inserted_at || conv.inserted_at),
        platform_msg_id: m.id !== undefined ? String(m.id) : undefined,
        model_name: role === "assistant" && msgModel ? msgModel : undefined,
        citations: searchCitations.length > 0 ? sanitizeCitations(searchCitations) : undefined,
        attachments,
      });
    }
  }

  if (messages.length === 0) {
    summary.skipped += 1;
    return;
  }

  const res = await storage.upsertConversation({
    platform: "deepseek",
    account_id: accountId,
    external_id: cid,
    title,
    messages,
    url: cid ? `https://chat.deepseek.com/a/chat/s/${cid}` : "",
    source_type: "import",
    model_name: convModel,
    created_at: tsIso(conv.inserted_at),
    updated_at: tsIso(conv.updated_at || conv.inserted_at),
  });
  bumpSummary(summary, res.status);
}

async function importGrok(
  storage: ArchiveStorage,
  data: Record<string, unknown>,
  accountId: string,
  summary: ImportSummary,
  entryMap?: Map<string, ZipStreamEntry>
): Promise<void> {
  const assetMap = new Map<string, ZipStreamEntry>();
  if (entryMap) {
    for (const [zp, entry] of entryMap.entries()) {
      if (zp.includes("prod-mc-asset-server")) {
        const assetId = path.posix.basename(path.posix.dirname(zp));
        if (assetId) assetMap.set(assetId, entry);
      }
    }
  }

  const conversations = Array.isArray(data.conversations) ? data.conversations : [];
  for (const rawEntry of conversations) {
    if (!rawEntry || typeof rawEntry !== "object") continue;
    const entry = rawEntry as Record<string, unknown>;
    const conv = (entry.conversation as Record<string, unknown>) || {};
    const cid = String(conv.id || "");
    const title = String(conv.title || "Grok Conversation");
    let convModel = String(conv.model || "").trim();
    const systemPrompt = String(conv.system_prompt_name || conv.system_prompt || "").trim();

    const rawResps = Array.isArray(entry.responses) ? entry.responses : [];
    const resps = rawResps
      .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"))
      .map((r) =>
        r.response && typeof r.response === "object" ? (r.response as Record<string, unknown>) : r
      );

    if (resps.length === 0) {
      summary.skipped += 1;
      continue;
    }

    const byId = new Map<string, Record<string, unknown>>();
    for (const r of resps) {
      if (r._id !== null && r._id !== undefined) byId.set(String(r._id), r);
    }
    let chain = walkActiveBranch(byId, conv.leaf_response_id, "parent_response_id");
    if (chain.length === 0) {
      chain = [...resps].sort((a, b) => tsIso(a.create_time).localeCompare(tsIso(b.create_time)));
    }

    const messages: MessageInput[] = [];
    let firstTs = tsIso(conv.create_time);
    let lastTs = tsIso(conv.modify_time || conv.create_time);

    for (const resp of chain) {
      const sender = String(resp.sender || "assistant").toLowerCase();
      const role = sender === "human" || sender === "user" ? "user" : "assistant";
      const text = String(resp.message || "").trim();
      const ts = tsIso(resp.create_time || conv.create_time);
      if (ts && !firstTs) firstTs = ts;
      if (ts) lastTs = ts;

      const respModel = String(resp.model || "").trim();
      if (!convModel && respModel) convModel = respModel;

      const citations = sanitizeCitations([
        ...extractCitationsFromObjects(resp.cited_web_search_results),
        ...extractCitationsFromObjects(resp.web_search_results),
        ...extractCitationsFromObjects(resp.citations),
      ]);

      const attachments: AttachmentInput[] = [];
      const fileAtts = Array.isArray(resp.file_attachments) ? resp.file_attachments : [];
      for (const attId of fileAtts) {
        const zentry = assetMap.get(String(attId));
        if (zentry) {
          const raw = await zentry.readBuffer(100 * 1024 * 1024);
          const sniffed = sniffMimeFromBytes(raw);
          attachments.push({
            raw_bytes: raw,
            mime: sniffed?.mime || guessMimeFromFilename(String(attId)),
            filename: sniffed ? `${String(attId)}${sniffed.ext}` : String(attId),
            alt: String(attId),
          });
        }
      }

      if (text || attachments.length > 0) {
        messages.push({
          role,
          content: text,
          created_at: ts,
          platform_msg_id: resp._id !== undefined ? String(resp._id) : undefined,
          model_name: role === "assistant" && respModel ? respModel : undefined,
          citations: citations.length > 0 ? citations : undefined,
          attachments,
        });
      }
    }

    if (messages.length === 0) {
      summary.skipped += 1;
      continue;
    }

    const res = await storage.upsertConversation({
      platform: "grok",
      account_id: accountId,
      external_id: cid,
      title,
      messages,
      url: cid ? `https://grok.com/chat/${cid}` : "",
      source_type: "import",
      model_name: convModel,
      system_prompt: systemPrompt,
      created_at: firstTs,
      updated_at: lastTs || firstTs,
    });
    bumpSummary(summary, res.status);
  }
}

function extractQwenContent(msg: Record<string, unknown>, role: string): { text: string; citations: CitationItem[] } {
  if (role === "user") {
    let text = String(msg.content || "").trim();
    const attTags: string[] = [];
    const files = Array.isArray(msg.files) ? msg.files : [];
    for (const rawFi of files) {
      if (!rawFi || typeof rawFi !== "object") continue;
      const fi = rawFi as Record<string, unknown>;
      const nestedFile = (fi.file as Record<string, unknown>) || {};
      const fname = String(fi.name || nestedFile.filename || "").trim();
      if (fname && !text.includes(fname)) {
        attTags.push(`[附件: ${fname}]`);
      }
    }
    if (attTags.length > 0) {
      text = `${text}\n\n${attTags.join("\n")}`.trim();
    }
    return { text, citations: [] };
  }

  const thinkChunks: string[] = [];
  const answerChunks: string[] = [];
  const citationCandidates: CitationItem[] = [...extractCitationsFromObjects(msg.citations)];
  const rawReasoning = String(msg.reasoning_content || "").trim();
  if (rawReasoning) thinkChunks.push(rawReasoning);

  const contentList = Array.isArray(msg.content_list) ? msg.content_list : [];
  for (const rawItem of contentList) {
    if (!rawItem || typeof rawItem !== "object") continue;
    const item = rawItem as Record<string, unknown>;
    const phase = String(item.phase || "");
    const content = String(item.content || "").trim();
    const extra = (item.extra as Record<string, unknown>) || {};

    if (Array.isArray(extra.web_search_info)) {
      citationCandidates.push(...extractCitationsFromObjects(extra.web_search_info));
    }
    if (Array.isArray(extra.citations)) {
      citationCandidates.push(...extractCitationsFromObjects(extra.citations));
    }

    if (phase === "thinking_summary") {
      const st = (extra.summary_thought as Record<string, unknown>) || {};
      const thoughts = st.content;
      if (Array.isArray(thoughts)) {
        for (const th of thoughts) {
          const s = String(th || "").trim();
          if (s) thinkChunks.push(s);
        }
      } else if (content) {
        thinkChunks.push(content);
      }
    } else if (phase === "think") {
      if (content) thinkChunks.push(content);
    } else if (phase === "answer" || phase === "ResearchPlanning" || phase === "ResearchNotice") {
      if (content) answerChunks.push(content);
    } else if (phase === "image_gen") {
      if (content) answerChunks.push(`[生成圖片](${content})`);
    }
  }

  if (answerChunks.length === 0) {
    const fallback = String(msg.content || "").trim();
    if (fallback) answerChunks.push(fallback);
  }

  const parts: string[] = [];
  if (thinkChunks.length > 0) {
    parts.push(`<details><summary>Thinking</summary>\n\n${thinkChunks.join("\n\n").trim()}\n\n</details>`);
  }
  if (answerChunks.length > 0) {
    parts.push(answerChunks.join("\n\n").trim());
  }
  return {
    text: parts.join("\n\n").trim(),
    citations: sanitizeCitations(citationCandidates),
  };
}

async function importQwen(
  storage: ArchiveStorage,
  data: unknown,
  accountId: string,
  summary: ImportSummary
): Promise<void> {
  const convs =
    typeof data === "object" && data !== null && !Array.isArray(data)
      ? (data as Record<string, unknown>).data
      : data;
  if (!Array.isArray(convs)) return;

  for (const rawConv of convs) {
    if (!rawConv || typeof rawConv !== "object") continue;
    const conv = rawConv as Record<string, unknown>;
    const cid = String(conv.id || "");
    const title = String(conv.title || "Qwen Conversation");
    const chat = (conv.chat as Record<string, unknown>) || {};
    const hist = (chat.history as Record<string, unknown>) || {};
    const msgsObj = hist.messages as Record<string, Record<string, unknown>> | undefined;
    if (!msgsObj || typeof msgsObj !== "object") continue;

    let convModel = String(
      (Array.isArray(chat.models) && chat.models[0]) || conv.model || ""
    ).trim();
    const systemPromptParts: string[] = [];
    if (typeof chat.system === "string" && chat.system.trim()) {
      systemPromptParts.push(chat.system.trim());
    }

    const byId = new Map<string, Record<string, unknown>>(Object.entries(msgsObj));
    const curId = hist.currentId ?? conv.currentId;
    let chain = walkActiveBranch(byId, curId, "parentId");
    if (chain.length === 0) {
      chain = Object.values(msgsObj)
        .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"))
        .sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0));
    }

    const messages: MessageInput[] = [];
    let firstTs = tsIso(conv.created_at);
    let lastTs = tsIso(conv.updated_at || conv.created_at);

    for (const m of chain) {
      const rawRole = String(m.role || "assistant").toLowerCase();
      if (rawRole === "system") {
        const sysTxt = String(m.content || "").trim();
        if (sysTxt) systemPromptParts.push(sysTxt);
        continue;
      }
      const role = rawRole === "user" || rawRole === "human" ? "user" : "assistant";
      const { text, citations } = extractQwenContent(m, role);
      if (!text) continue;
      const ts = tsIso(m.timestamp || conv.created_at);
      if (ts && !firstTs) firstTs = ts;
      if (ts) lastTs = ts;
      const msgModel = String(m.model || m.modelName || "").trim();
      if (!convModel && msgModel) convModel = msgModel;
      messages.push({
        role,
        content: text,
        created_at: ts,
        platform_msg_id: m.id ? String(m.id) : undefined,
        model_name: role === "assistant" && msgModel ? msgModel : undefined,
        citations: citations.length > 0 ? citations : undefined,
      });
    }

    if (messages.length === 0) {
      summary.skipped += 1;
      continue;
    }

    const res = await storage.upsertConversation({
      platform: "qwen",
      account_id: accountId,
      external_id: cid,
      title,
      messages,
      url: cid ? `https://chat.qwen.ai/c/${cid}` : "",
      source_type: "import",
      model_name: convModel,
      system_prompt: systemPromptParts.join("\n\n").trim(),
      created_at: firstTs,
      updated_at: lastTs || firstTs,
    });
    bumpSummary(summary, res.status);
  }
}

async function importAiArchiveRaw(
  storage: ArchiveStorage,
  data: Record<string, unknown>,
  accountId: string,
  summary: ImportSummary
): Promise<string> {
  const platform = String(data.platform || "unknown").toLowerCase();
  const extId = String(data.external_id || "");
  const title = String(data.title || `${platform} Conversation`);
  const rawMsgs = Array.isArray(data.messages) ? data.messages : [];
  const messages: MessageInput[] = rawMsgs
    .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"))
    .map((m) => ({
      role: String(m.role || "assistant").toLowerCase(),
      speaker: String(m.speaker || ""),
      content: String(m.content_md || m.content || "").trim(),
      created_at: tsIso(m.created_at),
      platform_msg_id: typeof m.platform_msg_id === "string" ? m.platform_msg_id : undefined,
      model_name: typeof m.model_name === "string" ? m.model_name : undefined,
      citations: sanitizeCitations(m.citations),
      attachments: Array.isArray(m.attachments) ? (m.attachments as AttachmentInput[]) : [],
    }))
    .filter((m) => Boolean(m.content) || (m.attachments && m.attachments.length > 0));

  if (messages.length === 0) {
    summary.skipped += 1;
    return platform;
  }

  const res = await storage.upsertConversation({
    platform,
    account_id: String(data.account_id || accountId || "default"),
    external_id: extId,
    title,
    messages,
    url: String(data.url || ""),
    source_type: String(data.source_type || "import"),
    model_name: typeof data.model_name === "string" ? data.model_name : "",
    system_prompt: typeof data.system_prompt === "string" ? data.system_prompt : "",
    custom_instructions: typeof data.custom_instructions === "string" ? data.custom_instructions : "",
    project_name: typeof data.project_name === "string" ? data.project_name : "",
    model_params:
      data.model_params && typeof data.model_params === "object"
        ? (data.model_params as Record<string, unknown>)
        : undefined,
    branches: Array.isArray(data.branches) ? (data.branches as ConversationBranch[]) : undefined,
    created_at: tsIso(data.created_at),
    updated_at: tsIso(data.updated_at || data.created_at),
  });
  bumpSummary(summary, res.status);
  return platform;
}

async function importGeminiTakeout(
  storage: ArchiveStorage,
  items: unknown[],
  accountId: string,
  summary: ImportSummary
): Promise<void> {
  for (let idx = 0; idx < items.length; idx++) {
    if (idx > 0 && idx % 25 === 0) await yieldEventLoop();
    const rawEntry = items[idx];
    if (!rawEntry || typeof rawEntry !== "object") continue;
    const entry = rawEntry as Record<string, unknown>;
    let prompt = String(entry.title || "").trim();
    if (prompt.startsWith("Prompted ")) {
      prompt = prompt.slice("Prompted ".length).trim();
    }
    const ts = String(entry.time || "");
    const safeHtml = Array.isArray(entry.safeHtmlItem) ? entry.safeHtmlItem : [];
    const respParts = safeHtml
      .filter((x): x is Record<string, unknown> =>
        Boolean(x && typeof x === "object" && (x as Record<string, unknown>).html)
      )
      .map((x) => htmlFragmentToMarkdown(String(x.html)));
    const resp = respParts.join("\n\n").trim();

    const messages: MessageInput[] = [];
    if (prompt) messages.push({ role: "user", content: prompt, created_at: ts });
    if (resp) messages.push({ role: "assistant", content: resp, created_at: ts });
    if (messages.length === 0) {
      summary.skipped += 1;
      continue;
    }

    const res = await storage.upsertConversation({
      platform: "gemini",
      account_id: accountId,
      external_id: `takeout_${ts}_${idx}`,
      title: prompt ? prompt.split(/\r?\n/)[0].slice(0, 60) : `Gemini Activity ${idx}`,
      messages,
      source_type: "import",
      created_at: ts,
      updated_at: ts,
    });
    bumpSummary(summary, res.status);
  }
}

async function importTakeoutHtml(
  storage: ArchiveStorage,
  htmlText: string,
  sourcePath: string,
  accountId: string,
  summary: ImportSummary
): Promise<string | null> {
  return await importSingleTakeoutHtml(storage, htmlText, sourcePath, accountId, summary);
}

async function importChromeHistoryJson(
  storage: ArchiveStorage,
  data: { "Browser History": Array<Record<string, unknown>> },
  accountId: string,
  summary: ImportSummary
): Promise<void> {
  const entries = data["Browser History"] || [];
  if (entries.length === 0) {
    summary.skipped += 1;
    return;
  }

  const byDay = new Map<string, MessageInput[]>();
  const seenTsUrl = new Set<string>();
  const seenRedirectSec = new Set<string>();

  for (const item of entries) {
    if (!item || typeof item !== "object") continue;
    const title = String(item.title || "").trim();
    const url = String(item.url || "").trim();
    if (!title && !url) continue;
    const usec = Number(item.time_usec || 0);
    const ts = usec > 0 ? tsIso(Math.floor(usec / 1000)) : "";
    const transition = String(item.page_transition_qualifier || item.page_transition || "").toUpperCase();

    // Deduplicate identical (timestamp, url) and collapse same-second CLIENT_REDIRECT hops
    const dedupKey = `${ts}|${url}`;
    if (seenTsUrl.has(dedupKey)) continue;
    seenTsUrl.add(dedupKey);
    if (transition === "CLIENT_REDIRECT" && ts && seenRedirectSec.has(ts)) continue;
    if (ts) seenRedirectSec.add(ts);

    const day = ts ? toTaipeiDate(ts) || ts.slice(0, 10) : "undated";
    const list = byDay.get(day) || [];
    list.push({
      role: "activity",
      speaker: "Chrome",
      content: title ? `[${title}](${url})` : url,
      created_at: ts,
    });
    byDay.set(day, list);
  }

  for (const [day, messages] of byDay.entries()) {
    messages.sort((a, b) => (a.created_at || "").localeCompare(b.created_at || ""));
    const res = await storage.upsertConversation({
      platform: "chrome",
      account_id: accountId,
      external_id: `chrome_history_${day}`,
      title: `Chrome 瀏覽紀錄 (${day})`,
      messages,
      source_type: "import",
      created_at: messages[0]?.created_at || "",
      updated_at: messages[messages.length - 1]?.created_at || "",
    });
    bumpSummary(summary, res.status);
  }
}

async function dispatchAiJson(
  storage: ArchiveStorage,
  data: unknown,
  platformHint: string,
  accountId: string,
  summary: ImportSummary,
  zipFilesByBase?: Map<string, ZipStreamEntry>,
  entryMap?: Map<string, ZipStreamEntry>,
  chatGptZipCtx?: ChatGptZipContext
): Promise<string | null> {
  const autoDetected = detectAiFormat(data);
  const detected =
    ["chatgpt", "claude", "deepseek", "grok", "qwen", "kimi", "gemini", "ai_archive"].includes(platformHint)
      ? platformHint === "deepseek" && autoDetected === "deepseek_v3"
        ? "deepseek_v3"
        : platformHint
      : autoDetected;

  if (detected === "grok" && data && typeof data === "object" && !Array.isArray(data)) {
    await importGrok(storage, data as Record<string, unknown>, accountId, summary, entryMap);
    return "grok";
  }
  if (detected === "qwen") {
    await importQwen(storage, data, accountId, summary);
    return "qwen";
  }
  if (detected === "kimi") {
    await importKimi(storage, data, accountId, summary);
    return "kimi";
  }
  if (detected === "deepseek_v3" && data && typeof data === "object" && !Array.isArray(data)) {
    await importDeepSeekV3(storage, data as Record<string, unknown>, accountId, summary, entryMap);
    return "deepseek";
  }
  if (detected === "ai_archive" && data && typeof data === "object" && !Array.isArray(data)) {
    return await importAiArchiveRaw(storage, data as Record<string, unknown>, accountId, summary);
  }

  if (!Array.isArray(data)) return null;
  if (detected === "chatgpt") {
    await importChatGpt(storage, data, accountId, summary, zipFilesByBase, chatGptZipCtx);
    return "chatgpt";
  }
  if (detected === "claude") {
    await importClaude(storage, data, accountId, summary);
    return "claude";
  }
  if (detected === "deepseek") {
    await importDeepSeek(storage, data, accountId, summary);
    return "deepseek";
  }
  if (detected === "gemini") {
    await importGeminiTakeout(storage, data, accountId, summary);
    return "gemini";
  }
  return null;
}

async function isZipFile(filePath: string): Promise<boolean> {
  const fh = await fsp.open(filePath, "r");
  try {
    const header = Buffer.alloc(4);
    const { bytesRead } = await fh.read(header, 0, 4, 0);
    return bytesRead >= 4 && isZipBuffer(header);
  } finally {
    await fh.close();
  }
}

async function vaultRawImportFile(
  storage: ArchiveStorage,
  sourceFilePath: string,
  originalFilename: string,
  summary: ImportSummary,
  accountId: string
): Promise<{ relpath: string; sha256: string; size_bytes: number; readonly: boolean }> {
  const { sha256, size_bytes } = await hashFileStream(sourceFilePath);
  const primaryPlatform =
    (summary.platforms_detected[0] || summary.platform || "unknown")
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "_")
      .replace(/^_+|_+$/g, "") || "unknown";
  const rawExt = path.extname(originalFilename || "").toLowerCase();
  const safeExt = /^\.[a-z0-9]{1,8}$/.test(rawExt) ? rawExt : ".bin";
  const dateTag = todayTaipei();
  const vaultFileName = `${dateTag}_${sha256}${safeExt}`;
  const platDir = path.join(storage.imports_raw_dir, primaryPlatform);
  await fsp.mkdir(platDir, { recursive: true });
  const targetAbs = path.join(platDir, vaultFileName);
  const vaultRelpath = `_imports_raw/${primaryPlatform}/${vaultFileName}`;

  let isReadOnly = false;
  if (!fs.existsSync(targetAbs)) {
    const tmpTarget = `${targetAbs}.tmp_${process.pid}`;
    await pipeline(
      fs.createReadStream(sourceFilePath, { highWaterMark: 64 * 1024 }),
      fs.createWriteStream(tmpTarget)
    );
    await fsp.rename(tmpTarget, targetAbs);
    try {
      await fsp.chmod(targetAbs, 0o444);
      isReadOnly = true;
    } catch {
      isReadOnly = false;
    }
  } else {
    try {
      const mode = (await fsp.stat(targetAbs)).mode & 0o777;
      isReadOnly = (mode & 0o222) === 0;
    } catch {
      isReadOnly = false;
    }
  }

  storage.recordRawImport({
    platform: summary.platforms_detected.join(", ") || primaryPlatform,
    account_id: accountId,
    original_filename: path.basename(originalFilename || "upload" + safeExt),
    vault_relpath: vaultRelpath,
    sha256,
    size_bytes,
    imported_at: utcNowIso(),
    created_count: summary.created,
    updated_count: summary.updated,
    unchanged_count: summary.unchanged,
    skipped_count: summary.skipped,
  });

  return { relpath: vaultRelpath, sha256, size_bytes, readonly: isReadOnly };
}

/**
 * A3: Disk-backed large-file importer (supports archives > 100 MB without double-buffering).
 * After a successful import, vaults the bit-exact original file under AI_Archive/_imports_raw/<platform>/ (read-only)
 * and logs its SHA-256 & metadata in the raw_imports table.
 */
export async function importArchiveFile(
  storage: ArchiveStorage,
  filePath: string,
  originalFilename?: string,
  platformHint = "auto",
  accountId = "default",
  selfNamesRaw = "",
  options?: { vaultRaw?: boolean; onProgress?: JobProgressReport }
): Promise<ImportSummary> {
  options?.onProgress?.({ phase: "解析並匯入檔案", done: 0, total: 0 });
  const filename = originalFilename || path.basename(filePath);
  const nameLower = filename.toLowerCase();
  const acct = sanitizeAccountId(accountId);
  const selfNames = parseSelfNames(selfNamesRaw);
  const summary: ImportSummary = {
    platform: platformHint,
    account_id: acct,
    platforms_detected: [],
    created: 0,
    updated: 0,
    unchanged: 0,
    skipped: 0,
  };
  const detectedSet = new Set<string>();

  const zipDetected = nameLower.endsWith(".zip") || (await isZipFile(filePath));

  if (zipDetected) {
    // True fd-based streaming ZIP/ZIP64 reader: only parses the central directory on open
    // and streams individual entries on demand, supporting >2 GiB archives with low RSS.
    const zip = await StreamingZipReader.open(filePath);
    try {
      const entries = zip.entries;
      const entryMap = zip.entryMap;
      const zipFilesByBase = zip.byBaseName;

      // 2.8: Fast-path for Google Takeout archives (avoids re-reading huge Chrome JSON & unrelated files)
      const isGoogleTakeoutZip = entries.some((e) => /^takeout\//i.test(e.entryName));
      if (isGoogleTakeoutZip) {
        await importGoogleTakeoutZip(
          storage,
          entries,
          entryMap,
          acct,
          summary,
          detectedSet,
          {
            importChromeHistoryJson: async (s, d, a, sum) =>
              importChromeHistoryJson(s, d, a, sum as ImportSummary),
            importGeminiTakeoutJson: async (s, items, a, sum) =>
              importGeminiTakeout(s, items, a, sum as ImportSummary),
            importCalendarIcs: async (s, icsText, fname, a, sum) =>
              importCalendarIcs(s, icsText, fname, a, sum as ImportSummary),
          }
        );
      } else {
        // Muse "Download your agent data" export: manifest.json holds the
        // structured turns; the .txt transcript is only a fallback. When the
        // manifest is used, the .txt entries are skipped below so the same
        // conversation is not imported twice with different timestamps.
        let museManifestImported = false;
        const museManifestEntry = zipFilesByBase.get("manifest.json");
        if (museManifestEntry) {
          try {
            const manifestData: unknown = JSON.parse(await museManifestEntry.readText());
            if (isMuseExportManifest(manifestData)) {
              const transcriptTitles = new Map<string, string>();
              for (const entry of entries) {
                if (!entry.entryName.toLowerCase().endsWith(".txt")) continue;
                const parsed = parseMuseTranscript(await entry.readText());
                if (parsed && parsed.title) {
                  transcriptTitles.set(entry.entryName, parsed.title);
                  transcriptTitles.set(path.posix.basename(entry.entryName), parsed.title);
                }
              }
              await importMuseManifest(storage, manifestData, acct, summary, transcriptTitles);
              detectedSet.add("muse");
              museManifestImported = true;
            }
          } catch {
            // Not a Muse manifest; fall through to the other detectors.
          }
        }

        const isDiscordPkg =
          platformHint === "discord" ||
          entries.some(
            (e) =>
              e.entryName.toLowerCase().endsWith("messages/index.json") ||
              e.entryName.toLowerCase().includes("/messages.csv")
          );
        if (isDiscordPkg) {
          const before = summary.created + summary.updated + summary.unchanged;
          await importDiscordPackageZip(storage, entries, acct, summary);
          if (summary.created + summary.updated + summary.unchanged > before) {
            detectedSet.add("discord");
          }
        }

        const hasChatGptMeta =
          zipFilesByBase.has("conversation_asset_file_names.json") ||
          zipFilesByBase.has("library_files.json") ||
          entries.some((e) => /^conversations(?:-\d+)?\.json$/i.test(path.posix.basename(e.entryName)));
        const chatGptZipCtx = hasChatGptMeta
          ? await buildChatGptZipContext(entries, zipFilesByBase)
          : undefined;

        let jsonEntryIdx = 0;
        let processedEntries = 0;
        for (const entry of entries) {
          processedEntries += 1;
          if (processedEntries % 10 === 0 || processedEntries === entries.length) {
            options?.onProgress?.({
              phase: "解析 ZIP 內的檔案",
              done: processedEntries,
              total: entries.length,
            });
          }
          const base = path.posix.basename(entry.entryName);
          const low = entry.entryName.toLowerCase();
          if (!low.endsWith(".json") || base.startsWith(".")) continue;
          if (low.endsWith("messages/index.json") || low.endsWith("/messages.json") || low.endsWith("/channel.json")) continue;
          if (CHATGPT_METADATA_JSON_NAMES.has(base.toLowerCase())) continue;

          jsonEntryIdx += 1;
          if (jsonEntryIdx % 10 === 0) await yieldEventLoop();

          let data: unknown;
          try {
            data = JSON.parse(await entry.readText());
          } catch {
            continue;
          }

          if (isMetaJson(data)) {
            const plat = await importMetaJson(
              storage,
              data,
              entry.entryName,
              acct,
              selfNames,
              summary,
              entryMap,
              platformHint
            );
            if (plat) detectedSet.add(plat);
          } else if (isMetaActivityJson(data, entry.entryName)) {
            const plat = await importMetaActivityJson(
              storage,
              data,
              entry.entryName,
              acct,
              summary,
              entryMap,
              platformHint
            );
            if (plat) detectedSet.add(plat);
          } else if (isDiscordExporterJson(data)) {
            await importDiscordExporterJson(storage, data, acct, selfNames, summary);
            detectedSet.add("discord");
          } else if (isChromeHistoryJson(data)) {
            await importChromeHistoryJson(storage, data, acct, summary);
            detectedSet.add("chrome");
          } else {
            const det = detectAiFormat(data);
            if (
              det !== "unknown" ||
              ["chatgpt", "claude", "deepseek", "grok", "qwen", "kimi", "gemini", "ai_archive"].includes(
                platformHint
              )
            ) {
              const used = await dispatchAiJson(
                storage,
                data,
                platformHint,
                acct,
                summary,
                zipFilesByBase,
                entryMap,
                chatGptZipCtx
              );
              if (used) detectedSet.add(used);
            }
          }
        }

        for (const entry of entries) {
          const base = path.posix.basename(entry.entryName);
          const low = entry.entryName.toLowerCase();
          if (base.startsWith(".")) continue;

          if (low.endsWith(".ics")) {
            const icsText = await entry.readText();
            const ok = await importCalendarIcs(storage, icsText, base, acct, summary);
            if (ok) detectedSet.add("calendar");
          } else if (low.endsWith(".txt")) {
            const text = await entry.readText();
            const wsParsed = tryParseGeminiWorkspaceTxt(text);
            if (wsParsed) {
              const ok = await importGeminiWorkspaceTxt(
                storage,
                wsParsed,
                entry.entryName,
                acct,
                summary,
                entryMap
              );
              if (ok) detectedSet.add("gemini");
            } else if (platformHint === "line" || isLineTxt(text.slice(0, 500), base)) {
              await importLineText(storage, text, base, acct, selfNames, summary);
              detectedSet.add("line");
            } else if (!museManifestImported) {
              const ok = await importMuseTranscript(storage, text, base, acct, summary);
              if (ok) detectedSet.add("muse");
            }
          } else if (low.endsWith(".html") || low.endsWith(".htm")) {
            const htmlText = await entry.readText();
            if (
              htmlText.includes("outer-cell") ||
              /<!DOCTYPE NETSCAPE-Bookmark-file-1>/i.test(htmlText.slice(0, 500))
            ) {
              const plat = await importSingleTakeoutHtml(
                storage,
                htmlText,
                entry.entryName,
                acct,
                summary,
                entryMap
              );
              if (plat) detectedSet.add(plat);
            }
          }
        }
      }

      if (detectedSet.size === 0 && summary.created + summary.updated + summary.unchanged === 0) {
        throw new Error(
          "ZIP 內未偵測到支援的官方匯出格式（支援 ChatGPT、Claude、DeepSeek、Grok、Qwen、Kimi、Muse 匯出、Gemini/Takeout、NotebookLM、Google Calendar (.ics)、Meta IG/FB/Messenger、Discord、LINE、YouTube、Chrome）。"
        );
      }
    } finally {
      zip.close();
    }
  } else if (nameLower.endsWith(".ics")) {
    const icsText = await fsp.readFile(filePath, "utf8");
    const ok = await importCalendarIcs(storage, icsText, filename, acct, summary);
    if (!ok) {
      throw new Error("ICS 行事曆檔案未包含有效 VEVENT 行程。");
    }
    detectedSet.add("calendar");
  } else if (nameLower.endsWith(".html") || nameLower.endsWith(".htm")) {
    const htmlText = await fsp.readFile(filePath, "utf8");
    const plat = await importTakeoutHtml(storage, htmlText, filename, acct, summary);
    if (!plat) {
      throw new Error("無法辨識的 HTML 格式。目前 HTML 支援 Google Takeout (Gemini / AI Mode / 我的活動 / Chrome 書籤) 匯出檔。");
    }
    detectedSet.add(plat);
  } else if (nameLower.endsWith(".txt")) {
    const text = await fsp.readFile(filePath, "utf8");
    const wsParsed = tryParseGeminiWorkspaceTxt(text);
    if (wsParsed) {
      const ok = await importGeminiWorkspaceTxt(storage, wsParsed, filename, acct, summary);
      if (!ok) {
        throw new Error("Gemini in Workspace 檔案未包含有效對話輪次。");
      }
      detectedSet.add("gemini");
    } else if (platformHint === "line" || isLineTxt(text.slice(0, 500), filename)) {
      await importLineText(storage, text, filename, acct, selfNames, summary);
      detectedSet.add("line");
    } else if (await importMuseTranscript(storage, text, filename, acct, summary)) {
      detectedSet.add("muse");
    } else {
      throw new Error("無法辨識的 TXT 格式。目前 TXT 支援 LINE 官方匯出聊天紀錄、Gemini in Workspace 對話紀錄與 Muse 對話逐字稿。");
    }
  } else {
    let data: unknown;
    try {
      const rawText = await fsp.readFile(filePath, "utf8");
      data = JSON.parse(rawText);
    } catch (err) {
      throw new Error(`JSON 解析失敗：${err instanceof Error ? err.message : String(err)}`);
    }

    if (isMetaJson(data)) {
      const plat = await importMetaJson(
        storage,
        data,
        filename,
        acct,
        selfNames,
        summary,
        undefined,
        platformHint
      );
      if (plat) detectedSet.add(plat);
    } else if (
      isMetaActivityJson(data, filename) ||
      (["meta", "instagram", "facebook"].includes(platformHint) && !isMetaJson(data))
    ) {
      const plat = await importMetaActivityJson(
        storage,
        data,
        filename,
        acct,
        summary,
        undefined,
        platformHint
      );
      if (plat) detectedSet.add(plat);
    } else if (platformHint === "discord" || isDiscordExporterJson(data)) {
      await importDiscordExporterJson(storage, data as Record<string, unknown>, acct, selfNames, summary);
      detectedSet.add("discord");
    } else if (isChromeHistoryJson(data)) {
      await importChromeHistoryJson(storage, data, acct, summary);
      detectedSet.add("chrome");
    } else if (isMuseExportManifest(data)) {
      await importMuseManifest(storage, data, acct, summary);
      detectedSet.add("muse");
    } else {
      const used = await dispatchAiJson(storage, data, platformHint, acct, summary);
      if (!used) {
        throw new Error(
          "無法辨識的 JSON 格式。支援 ChatGPT、Claude、DeepSeek (v2/v3)、Grok、Qwen、Kimi、Muse 匯出（manifest.json）、Gemini Takeout、Life Archive raw.json、Meta (IG/FB/Messenger 對話與貼文/留言)、DiscordChatExporter、Chrome History。"
        );
      }
      detectedSet.add(used);
    }
  }

  summary.platforms_detected = Array.from(detectedSet).sort();
  if (detectedSet.size > 0) {
    summary.platform = summary.platforms_detected.join(", ");
  }

  if (options?.vaultRaw !== false) {
    summary.raw_vault = await vaultRawImportFile(storage, filePath, filename, summary, acct);
  }

  return summary;
}

export async function importArchiveBytes(
  storage: ArchiveStorage,
  filename: string,
  rawBytes: Buffer,
  platformHint = "auto",
  accountId = "default",
  selfNamesRaw = "",
  options?: { vaultRaw?: boolean }
): Promise<ImportSummary> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ai-archive-import-"));
  const safeBase = path.basename(filename || "import.bin").replace(/[^a-zA-Z0-9._-]+/g, "_") || "import.bin";
  const tmpFile = path.join(tmpDir, safeBase);
  try {
    await fsp.writeFile(tmpFile, rawBytes);
    return await importArchiveFile(
      storage,
      tmpFile,
      filename,
      platformHint,
      accountId,
      selfNamesRaw,
      options
    );
  } finally {
    try {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
}
