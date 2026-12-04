import crypto from "node:crypto";
import path from "node:path";

export const PLATFORM_LABELS: Record<string, string> = {
  google_ai: "Google AI Mode",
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
  google_activity: "Google Activity",
};

const SOCIAL_PLATFORMS = new Set(["instagram", "facebook", "messenger", "discord", "line"]);
const ACTIVITY_PLATFORMS = new Set(["youtube", "chrome", "google_activity"]);

export function inferChannelType(platform: string): "ai" | "social" | "activity" {
  const key = (platform || "").toLowerCase();
  if (SOCIAL_PLATFORMS.has(key)) return "social";
  if (ACTIVITY_PLATFORMS.has(key)) return "activity";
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
  if (
    rawBytes.length >= 12 &&
    rawBytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    rawBytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { mime: "image/webp", ext: ".webp" };
  }
  if (rawBytes[0] === 0x50 && rawBytes[1] === 0x4b && rawBytes[2] === 0x03 && rawBytes[3] === 0x04) {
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
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".json": "application/json",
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
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "application/json": ".json",
};

export interface AttachmentInput {
  data_url?: string | null;
  raw_bytes?: Buffer;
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
  mime: string;
  width?: number;
  height?: number;
  size_bytes?: number;
  alt: string;
  deduplicated?: boolean;
}

export interface MessageInput {
  role?: string;
  speaker?: string;
  content?: string;
  content_md?: string;
  created_at?: string;
  attachments?: AttachmentInput[];
}

export interface StoredMessage {
  seq: number;
  role: string;
  speaker: string;
  content_md: string;
  created_at: string;
  attachments: StoredAttachmentMeta[];
  msg_hash: string;
}

export interface StoredConversation {
  id: number;
  platform: string;
  account_id: string;
  external_id: string;
  title: string;
  url: string;
  source_type: string;
  created_at: string;
  updated_at: string;
  message_count: number;
  folder_relpath: string;
  content_hash: string;
  messages: StoredMessage[];
}

export interface ConversationSummary {
  id: number;
  platform: string;
  account_id: string;
  external_id: string;
  title: string;
  url: string;
  source_type: string;
  created_at: string;
  updated_at: string;
  message_count: number;
  folder_relpath: string;
  content_hash: string;
  snippet: string;
}

export interface StoredAssetRecord {
  sha256: string;
  relpath: string;
  original_mime: string;
  stored_mime: string;
  size_bytes: number;
  created_at: string;
  buffer: Buffer;
}

export interface UpsertConversationParams {
  platform: string;
  external_id?: string;
  title?: string;
  messages: MessageInput[];
  url?: string;
  source_type?: string;
  created_at?: string;
  updated_at?: string;
  account_id?: string;
}

export interface UpsertResult {
  status: "created" | "updated" | "unchanged" | "skipped";
  reason?: string;
  conversation_id?: number;
  platform?: string;
  account_id?: string;
  folder_relpath?: string;
  message_count?: number;
}

export function utcNowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function sanitizeFilename(name: string, maxLen = 48): string {
  let cleaned = (name || "untitled").trim().replace(/[\\/:*?"<>|\r\n\t]+/g, "_");
  cleaned = cleaned.replace(/\s+/g, "_").replace(/^[._ ]+|[._ ]+$/g, "");
  if (!cleaned) cleaned = "untitled";
  return cleaned.slice(0, maxLen);
}

export function sanitizeAccountId(accountId?: string | null): string {
  const raw = (accountId || "").trim();
  if (!raw) return "default";
  const cleaned = raw
    .replace(/[\\/:*?"<>|\r\n\t]+/g, "_")
    .replace(/\s+/g, "_")
    .replace(/^[._ ]+|[._ ]+$/g, "");
  return (cleaned || "default").slice(0, 40);
}

export function shortHash(value: string, length = 8): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex").slice(0, length);
}

export function guessMimeFromFilename(filename: string): string {
  const ext = path.extname(filename || "").toLowerCase();
  return EXT_TO_MIME[ext] || "application/octet-stream";
}

function guessExtension(mime: string, filename = ""): string {
  if (filename && filename.includes(".")) {
    const ext = filename.split(".").pop()?.toLowerCase() || "";
    if (ext.length >= 1 && ext.length <= 5 && /^[a-z0-9]+$/.test(ext)) {
      return `.${ext}`;
    }
  }
  const normalizedMime = (mime || "").split(";")[0].trim().toLowerCase();
  return MIME_TO_EXT[normalizedMime] || ".bin";
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => {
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

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildSearchSnippet(conv: StoredConversation, query: string): string {
  const q = query.trim();
  if (!q) return "";
  const fullText = conv.messages.map((m) => m.content_md).join("\n\n");
  if (!fullText) return "";

  const lowerFull = fullText.toLowerCase();
  const terms = q.split(/\s+/).filter(Boolean);
  let matchIdx = lowerFull.indexOf(q.toLowerCase());
  if (matchIdx === -1 && terms.length > 0) {
    matchIdx = lowerFull.indexOf(terms[0].toLowerCase());
  }
  if (matchIdx === -1) return "";

  const start = Math.max(0, matchIdx - 40);
  const end = Math.min(fullText.length, matchIdx + 120);
  const slice = fullText.slice(start, end).replace(/\s+/g, " ");
  const prefix = start > 0 ? "…" : "";
  const suffix = end < fullText.length ? "…" : "";

  let escaped = escapeHtml(`${prefix}${slice}${suffix}`);
  const highlightTargets = terms.length > 1 ? terms : [q];
  for (const term of highlightTargets) {
    if (!term) continue;
    const re = new RegExp(`(${escapeRegex(escapeHtml(term))})`, "gi");
    escaped = escaped.replace(re, "<mark>$1</mark>");
  }
  return escaped;
}

export class ArchiveStorage {
  archive_dir: string;
  convert_images_to_webp: boolean;
  webp_quality: number;
  save_raw_json: boolean;

  private nextConvId = 1;
  private conversations = new Map<number, StoredConversation>();
  private convKeyIndex = new Map<string, number>();
  private assetsByHash = new Map<string, StoredAssetRecord>();
  private assetsByRelpath = new Map<string, StoredAssetRecord>();

  constructor(options?: {
    archive_dir?: string;
    convert_images_to_webp?: boolean;
    webp_quality?: number;
    save_raw_json?: boolean;
  }) {
    this.archive_dir = options?.archive_dir || path.resolve(process.cwd(), "AI_Archive");
    this.convert_images_to_webp = options?.convert_images_to_webp ?? true;
    this.webp_quality = options?.webp_quality ?? 88;
    this.save_raw_json = options?.save_raw_json ?? true;
  }

  storeAssetBytes(
    rawBytes: Buffer,
    mime = "image/png",
    filename = "",
    alt = ""
  ): StoredAttachmentMeta | null {
    if (!rawBytes || rawBytes.length === 0) return null;

    const digest = crypto.createHash("sha256").update(rawBytes).digest("hex");
    const existing = this.assetsByHash.get(digest);
    if (existing) {
      return {
        sha256: existing.sha256,
        relpath: existing.relpath,
        mime: existing.stored_mime,
        width: 0,
        height: 0,
        size_bytes: existing.size_bytes,
        alt: alt || filename || "image",
        deduplicated: true,
      };
    }

    const storedMime = mime || guessMimeFromFilename(filename);
    const ext = guessExtension(storedMime, filename);
    const relpath = `_assets/${digest.slice(0, 2)}/${digest}${ext}`;
    const record: StoredAssetRecord = {
      sha256: digest,
      relpath,
      original_mime: mime || storedMime,
      stored_mime: storedMime,
      size_bytes: rawBytes.length,
      created_at: utcNowIso(),
      buffer: rawBytes,
    };

    this.assetsByHash.set(digest, record);
    this.assetsByRelpath.set(relpath, record);

    return {
      sha256: digest,
      relpath,
      mime: storedMime,
      width: 0,
      height: 0,
      size_bytes: rawBytes.length,
      alt: alt || filename || "image",
      deduplicated: false,
    };
  }

  storeAssetDataUrl(
    dataUrl: string,
    filename = "",
    alt = ""
  ): StoredAttachmentMeta | null {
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
      return this.storeAssetBytes(raw, mime, filename, alt);
    } catch {
      return null;
    }
  }

  getAsset(assetPath: string): StoredAssetRecord | null {
    const clean = assetPath.replace(/^\/+/, "");
    if (!clean || clean.includes("..")) return null;
    const normalized = clean.startsWith("_assets/") ? clean : `_assets/${clean}`;
    return this.assetsByRelpath.get(normalized) || null;
  }

  upsertConversation(params: UpsertConversationParams): UpsertResult {
    const platformKey =
      (params.platform || "").toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") ||
      "unknown";
    const acctKey = sanitizeAccountId(params.account_id);
    const cleanTitle = (params.title || "Untitled Conversation").trim() || "Untitled Conversation";
    const url = params.url || "";
    const sourceType = params.source_type || "web";
    const extId =
      (params.external_id || "").trim() ||
      shortHash(`${platformKey}:${acctKey}:${cleanTitle}:${url}`, 16);

    const now = utcNowIso();
    const createdAt = params.created_at || now;
    const updatedAt = params.updated_at || now;

    const indexKey = `${platformKey}::${acctKey}::${extId}`;
    const existingId = this.convKeyIndex.get(indexKey);
    const existing = existingId !== undefined ? this.conversations.get(existingId) : undefined;

    let targetFolderRelpath: string;
    if (existing) {
      targetFolderRelpath = existing.folder_relpath;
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
      const msgCreated = String(msg.created_at || "");
      const storedAttachments: StoredAttachmentMeta[] = [];

      for (const att of msg.attachments || []) {
        if (!att || typeof att !== "object") continue;
        let meta: StoredAttachmentMeta | null = null;
        if (att.data_url) {
          meta = this.storeAssetDataUrl(att.data_url, att.filename || "", att.alt || "");
        } else if (att.raw_bytes) {
          meta = this.storeAssetBytes(
            att.raw_bytes,
            att.mime || "",
            att.filename || "",
            att.alt || ""
          );
        } else if (att.relpath) {
          meta = {
            sha256: att.sha256 || "",
            relpath: att.relpath,
            mime: att.mime || "image/png",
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

      normalizedMsgs.push({
        seq: normalizedMsgs.length,
        role,
        speaker,
        content_md: contentMd,
        created_at: msgCreated,
        attachments: storedAttachments,
        msg_hash: msgHash,
      });
    }

    if (normalizedMsgs.length === 0) {
      return { status: "skipped", reason: "no_messages" };
    }

    const contentHash = shortHash(
      JSON.stringify({
        title: cleanTitle,
        account_id: acctKey,
        msgs: normalizedMsgs.map((m) => m.msg_hash),
      }),
      24
    );

    if (existing && existing.content_hash === contentHash) {
      return {
        status: "unchanged",
        conversation_id: existing.id,
        platform: platformKey,
        account_id: acctKey,
        folder_relpath: existing.folder_relpath,
        message_count: normalizedMsgs.length,
      };
    }

    if (existing) {
      existing.title = cleanTitle;
      existing.url = url;
      existing.source_type = sourceType;
      existing.updated_at = updatedAt;
      existing.message_count = normalizedMsgs.length;
      existing.content_hash = contentHash;
      existing.messages = normalizedMsgs;
      return {
        status: "updated",
        conversation_id: existing.id,
        platform: platformKey,
        account_id: acctKey,
        folder_relpath: existing.folder_relpath,
        message_count: normalizedMsgs.length,
      };
    }

    const convId = this.nextConvId++;
    const conv: StoredConversation = {
      id: convId,
      platform: platformKey,
      account_id: acctKey,
      external_id: extId,
      title: cleanTitle,
      url,
      source_type: sourceType,
      created_at: createdAt,
      updated_at: updatedAt,
      message_count: normalizedMsgs.length,
      folder_relpath: targetFolderRelpath,
      content_hash: contentHash,
      messages: normalizedMsgs,
    };

    this.conversations.set(convId, conv);
    this.convKeyIndex.set(indexKey, convId);

    return {
      status: "created",
      conversation_id: convId,
      platform: platformKey,
      account_id: acctKey,
      folder_relpath: targetFolderRelpath,
      message_count: normalizedMsgs.length,
    };
  }

  listConversations(options: {
    platform?: string;
    query?: string;
    account_id?: string;
    limit?: number;
    offset?: number;
  }): { items: ConversationSummary[]; total: number } {
    const platform = (options.platform || "").trim();
    const accountId = (options.account_id || "").trim();
    const query = (options.query || "").trim();
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    const offset = Math.max(0, options.offset ?? 0);

    const lowerQuery = query.toLowerCase();
    const queryTerms = lowerQuery.split(/\s+/).filter(Boolean);

    const matched: StoredConversation[] = [];
    for (const conv of this.conversations.values()) {
      if (platform && conv.platform !== platform) continue;
      if (accountId && conv.account_id !== accountId) continue;

      if (query) {
        const haystack = [
          conv.title,
          conv.account_id,
          ...conv.messages.map((m) => m.content_md),
        ]
          .join("\n")
          .toLowerCase();

        const isSubstringMatch = haystack.includes(lowerQuery);
        const isAllTermsMatch =
          queryTerms.length > 0 && queryTerms.every((term) => haystack.includes(term));

        if (!isSubstringMatch && !isAllTermsMatch) continue;
      }

      matched.push(conv);
    }

    matched.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id - a.id);

    const total = matched.length;
    const paged = matched.slice(offset, offset + limit).map((c) => ({
      id: c.id,
      platform: c.platform,
      account_id: c.account_id,
      external_id: c.external_id,
      title: c.title,
      url: c.url,
      source_type: c.source_type,
      created_at: c.created_at,
      updated_at: c.updated_at,
      message_count: c.message_count,
      folder_relpath: c.folder_relpath,
      content_hash: c.content_hash,
      snippet: query ? buildSearchSnippet(c, query) : "",
    }));

    return { items: paged, total };
  }

  getConversation(convId: number): StoredConversation | null {
    const conv = this.conversations.get(convId);
    if (!conv) return null;
    return {
      ...conv,
      messages: conv.messages.map((m) => ({
        ...m,
        attachments: [...m.attachments],
      })),
    };
  }

  getStats(): {
    total_conversations: number;
    total_messages: number;
    total_self_messages: number;
    total_self_chars: number;
    total_assets: number;
    assets_size_bytes: number;
    archive_dir: string;
    by_platform: Array<{ platform: string; cnt: number; msgs: number }>;
    accounts: string[];
  } {
    let totalMessages = 0;
    let totalSelfMessages = 0;
    let totalSelfChars = 0;
    const byPlatformMap = new Map<string, { cnt: number; msgs: number }>();
    const accountSet = new Set<string>();

    for (const conv of this.conversations.values()) {
      totalMessages += conv.messages.length;
      const channelType = inferChannelType(conv.platform);
      if (channelType !== "activity") {
        for (const m of conv.messages) {
          if (m.role === "user") {
            totalSelfMessages += 1;
            totalSelfChars += m.content_md.length;
          }
        }
      }
      accountSet.add(conv.account_id);
      const entry = byPlatformMap.get(conv.platform) || { cnt: 0, msgs: 0 };
      entry.cnt += 1;
      entry.msgs += conv.message_count;
      byPlatformMap.set(conv.platform, entry);
    }

    let assetsSizeBytes = 0;
    for (const asset of this.assetsByHash.values()) {
      assetsSizeBytes += asset.size_bytes;
    }

    const byPlatform = Array.from(byPlatformMap.entries())
      .map(([platform, v]) => ({ platform, cnt: v.cnt, msgs: v.msgs }))
      .sort((a, b) => b.cnt - a.cnt);

    return {
      total_conversations: this.conversations.size,
      total_messages: totalMessages,
      total_self_messages: totalSelfMessages,
      total_self_chars: totalSelfChars,
      total_assets: this.assetsByHash.size,
      assets_size_bytes: assetsSizeBytes,
      archive_dir: this.archive_dir,
      by_platform: byPlatform,
      accounts: Array.from(accountSet).sort(),
    };
  }

  exportCorpusJsonl(options?: {
    mode?: "self_only" | "all";
    platform?: string;
    account_id?: string;
  }): { filename: string; content: string; recordCount: number } {
    const mode = options?.mode === "self_only" ? "self_only" : "all";
    const platformFilter = (options?.platform || "").trim();
    const accountFilter = (options?.account_id || "").trim();

    const lines: string[] = [];
    const convs = Array.from(this.conversations.values()).sort(
      (a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id
    );

    for (const conv of convs) {
      if (platformFilter && conv.platform !== platformFilter) continue;
      if (accountFilter && conv.account_id !== accountFilter) continue;

      const channelType = inferChannelType(conv.platform);
      let lastNonSelfText = "";

      for (const m of conv.messages) {
        const speakerRole =
          channelType === "activity"
            ? "activity"
            : m.role === "user"
              ? "self"
              : channelType === "social"
                ? "other"
                : "ai";
        const speakerName =
          m.speaker ||
          (speakerRole === "self" ? "Me" : PLATFORM_LABELS[conv.platform] || conv.platform);
        const uid = shortHash(
          `${conv.platform}|${conv.account_id}|${conv.external_id}|${m.seq}|${m.msg_hash}`,
          24
        );

        if (mode === "self_only") {
          if (speakerRole === "self" && m.content_md.trim()) {
            lines.push(
              JSON.stringify({
                uid,
                ts: m.created_at || conv.created_at,
                platform: conv.platform,
                account_id: conv.account_id,
                channel_type: channelType,
                room_name: conv.title,
                prompt_context: lastNonSelfText,
                self_text: m.content_md,
              })
            );
          } else if (m.content_md.trim()) {
            lastNonSelfText = m.content_md.slice(0, 1000);
          }
        } else {
          lines.push(
            JSON.stringify({
              uid,
              ts: m.created_at || conv.created_at,
              platform: conv.platform,
              account_id: conv.account_id,
              channel_type: channelType,
              room_id: conv.external_id,
              room_name: conv.title,
              speaker_role: speakerRole,
              speaker_name: speakerName,
              text: m.content_md,
              media: m.attachments.map((a) => a.relpath).filter(Boolean),
            })
          );
        }
      }
    }

    return {
      filename: mode === "self_only" ? "corpus_self_only.jsonl" : "corpus_all.jsonl",
      content: lines.length > 0 ? `${lines.join("\n")}\n` : "",
      recordCount: lines.length,
    };
  }
}
