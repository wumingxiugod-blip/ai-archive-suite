import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { detectSensitivePatterns, sanitizeBranches, sanitizeCitations, sanitizeModelParams } from "./detectors.ts";
import {
  ArchiveStorage,
  guessMimeFromFilename,
  normalizeLoneSurrogates,
  PLATFORM_LABELS,
  sanitizeAccountId,
  shortHash,
  sniffMimeFromBytes,
  utcNowIso,
} from "./storage.ts";
import type {
  ConversationBranch,
  DeletedMessageRecord,
  PersistedAuditEvent,
  StoredAttachmentMeta,
  StoredMessage,
} from "./storage.ts";
import { readLifeStagesMetadataFile, readPeopleMetadataFile } from "./user_metadata.ts";
import { makeTempDirNearSync } from "./backup.ts";
import { describeStorageError } from "./storage/utils.ts";

export interface RebuildResult {
  ok: boolean;
  archive_dir: string;
  db_path: string;
  conversations_rebuilt: number;
  deleted_conversations_rebuilt: number;
  messages_rebuilt: number;
  deleted_messages_rebuilt: number;
  events_rebuilt: number;
  assets_indexed: number;
  life_stages_rebuilt: number;
  people_rebuilt: number;
  person_aliases_rebuilt: number;
  from_raw_json: number;
  from_markdown_fallback: number;
  errors: string[];
  parse_warnings?: Array<{ folder_relpath: string; warnings: string[] }>;
  ran_at: string;
}

export interface RebuildProgress {
  phase:
    | "live-snapshot"
    | "assets"
    | "conversations"
    | "events"
    | "metadata"
    | "snapshot"
    | "current-snapshot"
    | "compare"
    | "done";
  done: number;
  total: number;
}

export type RebuildProgressCallback = (progress: RebuildProgress) => void;

export interface RebuildVerifyResult {
  ok: boolean;
  checked_at: string;
  live: {
    active_conversations: number;
    deleted_conversations: number;
    active_messages: number;
    deleted_messages: number;
    total_events: number;
    life_stages: number;
    people: number;
    person_aliases: number;
  };
  rebuilt: {
    active_conversations: number;
    deleted_conversations: number;
    active_messages: number;
    deleted_messages: number;
    total_events: number;
    life_stages: number;
    people: number;
    person_aliases: number;
    from_raw_json: number;
    from_markdown_fallback: number;
  };
  mismatches: string[];
  /** Differences fully explained by live data changing during verification. */
  period_changes?: string[];
  parse_warnings?: Array<{ folder_relpath: string; warnings: string[] }>;
}

export interface ParsedDiskConversation {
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
  events: PersistedAuditEvent[];
  source_file: "raw.json" | "conversation.md";
  parse_warnings?: string[];
}

function normalizeStoredMsg(raw: Record<string, unknown>, fallbackSeq: number): StoredMessage | null {
  const contentMd = String(raw.content_md ?? raw.content ?? "").trim();
  const attachments: StoredAttachmentMeta[] = Array.isArray(raw.attachments)
    ? (raw.attachments as StoredAttachmentMeta[])
    : [];
  if (!contentMd && attachments.length === 0) return null;

  const role = String(raw.role || "assistant").trim().toLowerCase();
  const speaker = String(raw.speaker || "").trim();
  const createdAt = String(raw.created_at || raw.first_seen_at || utcNowIso());
  const firstSeenAt = String(raw.first_seen_at || createdAt);
  const lastSeenAt = String(raw.last_seen_at || firstSeenAt);
  const msgHash =
    String(raw.msg_hash || "").trim() ||
    shortHash(
      JSON.stringify({
        attachments: attachments.map((a) => a.sha256 || a.relpath),
        content_md: contentMd,
        role,
        speaker,
      }),
      16
    );
  const citations = sanitizeCitations(raw.citations);
  const sensitiveTags = Array.isArray(raw.sensitive_tags)
    ? raw.sensitive_tags.map((t) => String(t)).filter(Boolean)
    : detectSensitivePatterns(contentMd);

  const msg: StoredMessage = {
    seq: typeof raw.seq === "number" && Number.isFinite(raw.seq) ? raw.seq : fallbackSeq,
    role,
    speaker,
    content_md: contentMd,
    created_at: createdAt,
    first_seen_at: firstSeenAt,
    last_seen_at: lastSeenAt,
    timestamp_source: raw.timestamp_source === "captured" ? "captured" : "source",
    attachments,
    msg_hash: msgHash,
  };
  if (raw.platform_msg_id) msg.platform_msg_id = String(raw.platform_msg_id);
  if (raw.model_name) msg.model_name = String(raw.model_name);
  if (citations.length > 0) msg.citations = citations;
  if (sensitiveTags.length > 0) msg.sensitive_tags = sensitiveTags;
  if (raw.edited_at) msg.edited_at = String(raw.edited_at);
  if (Array.isArray(raw.previous_versions) && raw.previous_versions.length > 0) {
    msg.previous_versions = raw.previous_versions as StoredMessage["previous_versions"];
  }
  return msg;
}

function parseRawJsonConversation(filePath: string, folderRelpath: string): ParsedDiskConversation | null {
  const data = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
  const platform = String(data.platform || folderRelpath.split("/")[0] || "unknown").toLowerCase();
  const accountId = sanitizeAccountId(String(data.account_id || "default"));
  const title = String(data.title || path.basename(folderRelpath));
  const externalId =
    String(data.external_id || "").trim() || shortHash(`${platform}:${accountId}:${folderRelpath}`, 16);

  const rawMsgs = Array.isArray(data.messages) ? data.messages : [];
  const messages: StoredMessage[] = [];
  for (const rm of rawMsgs) {
    if (!rm || typeof rm !== "object") continue;
    const norm = normalizeStoredMsg(rm as Record<string, unknown>, messages.length);
    if (norm) messages.push(norm);
  }

  const rawDeleted = Array.isArray(data.deleted_messages) ? data.deleted_messages : [];
  const deletedMessages: DeletedMessageRecord[] = [];
  for (const dm of rawDeleted) {
    if (!dm || typeof dm !== "object") continue;
    const obj = dm as Record<string, unknown>;
    const norm = normalizeStoredMsg(obj, deletedMessages.length);
    if (norm) {
      deletedMessages.push({
        ...norm,
        deleted_at: String(obj.deleted_at || data.updated_at || utcNowIso()),
      });
    }
  }

  if (messages.length === 0 && deletedMessages.length === 0) return null;

  const createdAt = String(data.created_at || messages[0]?.created_at || utcNowIso());
  const updatedAt = String(data.updated_at || createdAt);

  const rawEvents = Array.isArray(data.events) ? data.events : [];
  const events: PersistedAuditEvent[] = [];
  for (const re of rawEvents) {
    if (!re || typeof re !== "object") continue;
    const obj = re as Record<string, unknown>;
    const evtType = String(obj.event_type || "").trim();
    if (!evtType) continue;
    events.push({
      event_type: evtType,
      occurred_at: String(obj.occurred_at || createdAt),
      recorded_at: String(obj.recorded_at || obj.occurred_at || createdAt),
      last_seen_at: String(obj.last_seen_at || ""),
      platform: String(obj.platform || platform).toLowerCase(),
      account_id: sanitizeAccountId(String(obj.account_id || accountId)),
      external_id: String(obj.external_id || externalId),
      conversation_title: String(obj.conversation_title || title),
      role: String(obj.role || ""),
      speaker: String(obj.speaker || ""),
      seq: typeof obj.seq === "number" && Number.isFinite(obj.seq) ? obj.seq : -1,
      content_preview: String(obj.content_preview || ""),
      previous_content: String(obj.previous_content || ""),
      new_content: String(obj.new_content || ""),
    });
  }

  return {
    folder_relpath: folderRelpath,
    platform,
    account_id: accountId,
    external_id: externalId,
    title,
    url: String(data.url || ""),
    source_type: String(data.source_type || "import"),
    model_name: String(data.model_name || ""),
    system_prompt: String(data.system_prompt || ""),
    custom_instructions: String(data.custom_instructions || ""),
    project_name: String(data.project_name || ""),
    model_params: sanitizeModelParams(data.model_params),
    branches: sanitizeBranches(data.branches),
    created_at: createdAt,
    updated_at: updatedAt,
    last_seen_at: String(data.last_seen_at || updatedAt),
    is_deleted: Boolean(data.is_deleted),
    deleted_at: String(data.deleted_at || ""),
    messages,
    deleted_messages: deletedMessages,
    events,
    source_file: "raw.json",
  };
}

function unquoteYaml(val: string): string {
  const s = val.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return s;
}

/**
 * Fallback parser when only conversation.md exists (e.g. save_raw_json=false or manual Markdown archive).
 */
export function parseMarkdownConversation(
  filePath: string,
  folderRelpath: string
): ParsedDiskConversation | null {
  const text = fs.readFileSync(filePath, "utf8");
  const frontmatter: Record<string, string> = {};
  let body = text;

  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (fmMatch) {
    for (const line of fmMatch[1].split(/\r?\n/)) {
      const idx = line.indexOf(":");
      if (idx <= 0) continue;
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim();
      if (k) frontmatter[k] = unquoteYaml(v);
    }
    body = fmMatch[2] || "";
  }

  const platform = String(frontmatter.platform || folderRelpath.split("/")[0] || "unknown").toLowerCase();
  const accountId = sanitizeAccountId(frontmatter.account_id || "default");
  const title = frontmatter.title || path.basename(folderRelpath);
  const externalId =
    frontmatter.external_id || shortHash(`${platform}:${accountId}:${folderRelpath}`, 16);
  const createdAt = frontmatter.created_at || utcNowIso();
  const updatedAt = frontmatter.updated_at || createdAt;

  // Split by level-2 headings (`## ...`) while ignoring `## Model & Settings`, `## Alternate Branches`, `## Deleted Messages Archive`
  const sections = body.split(/^## /m).slice(1);
  const messages: StoredMessage[] = [];
  const parseWarnings: string[] = [];
  let prevExplicitTsMs: number | null = null;
  let prevExplicitTs = "";

  for (const sec of sections) {
    const newlineIdx = sec.indexOf("\n");
    const heading = (newlineIdx >= 0 ? sec.slice(0, newlineIdx) : sec).trim();
    const content = (newlineIdx >= 0 ? sec.slice(newlineIdx + 1) : "").trim();

    if (
      heading === "Model & Settings" ||
      heading.startsWith("Alternate Branches") ||
      heading.startsWith("Deleted Messages Archive")
    ) {
      continue;
    }

    const parts = heading.split(" · ").map((p) => p.trim());
    const label = parts[0] || "assistant";
    const lowerLabel = label.toLowerCase();
    const role = lowerLabel === "user" || lowerLabel === "me" ? "user" : lowerLabel === "system" ? "system" : "assistant";
    const defaultPlatformLabel = (PLATFORM_LABELS[platform] || platform).toLowerCase();
    const isDefaultRoleLabel =
      lowerLabel === "user" ||
      lowerLabel === "assistant" ||
      lowerLabel === "system" ||
      lowerLabel === "tool" ||
      lowerLabel === platform ||
      lowerLabel === defaultPlatformLabel;
    const speaker = isDefaultRoleLabel ? "" : label;

    let ts = createdAt;
    let hasExplicitTs = false;
    let tsSource: "source" | "captured" = "source";
    let modelName = "";
    for (const part of parts.slice(1)) {
      const tsMatch = /^`(\d{4}-\d{2}-\d{2}[^`]*)`(?:\s*\((captured)\))?/.exec(part);
      if (tsMatch) {
        ts = tsMatch[1];
        hasExplicitTs = true;
        if (tsMatch[2] === "captured") tsSource = "captured";
      } else {
        const modMatch = /^`([^`]+)`$/.exec(part);
        if (modMatch && !modelName) modelName = modMatch[1];
      }
    }

    // R8: Detect backwards heading timestamp (likely an embedded heading-like line inside message content)
    if (hasExplicitTs) {
      const parsedMs = Date.parse(ts);
      if (Number.isFinite(parsedMs)) {
        if (prevExplicitTsMs !== null && parsedMs < prevExplicitTsMs) {
          parseWarnings.push(
            `訊息時間倒退（${ts} < ${prevExplicitTs}，疑似內文含 ## 標題樣式行遭降級解析誤切）`
          );
        }
        prevExplicitTsMs = parsedMs;
        prevExplicitTs = ts;
      }
    }

    // Strip appended trailing horizontal rule if present
    const cleanedContent = content.replace(/\r?\n---\s*$/, "").trim();
    if (!cleanedContent) {
      // R8: Two headings with no content between them indicates a likely false split
      parseWarnings.push(
        `空白訊息區段（標題「${heading.slice(0, 60)}」後無內文，疑似內文含 ## 標題樣式行遭降級解析誤切）`
      );
      continue;
    }

    const norm = normalizeStoredMsg(
      {
        seq: messages.length,
        role,
        speaker,
        content_md: cleanedContent,
        created_at: ts,
        first_seen_at: ts,
        last_seen_at: ts,
        timestamp_source: tsSource,
        model_name: modelName,
      },
      messages.length
    );
    if (norm) messages.push(norm);
  }

  if (messages.length === 0) return null;

  return {
    folder_relpath: folderRelpath,
    platform,
    account_id: accountId,
    external_id: externalId,
    title,
    url: frontmatter.url || "",
    source_type: frontmatter.source_type || "import",
    model_name: frontmatter.model_name || "",
    system_prompt: "",
    custom_instructions: "",
    project_name: frontmatter.project_name || "",
    model_params: {},
    branches: [],
    created_at: createdAt,
    updated_at: updatedAt,
    last_seen_at: frontmatter.last_seen_at || updatedAt,
    is_deleted: frontmatter.is_deleted === "true",
    deleted_at: frontmatter.deleted_at || "",
    messages,
    deleted_messages: [],
    events: [],
    source_file: "conversation.md",
    parse_warnings: parseWarnings,
  };
}

export function discoverConversationDirs(archiveDir: string): Array<{ absDir: string; relPath: string }> {
  const found: Array<{ absDir: string; relPath: string }> = [];

  const walk = (dirPath: string, relPrefix: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    const hasRaw = entries.some((e) => e.isFile() && e.name === "raw.json");
    const hasMd = entries.some((e) => e.isFile() && e.name === "conversation.md");
    if (relPrefix && (hasRaw || hasMd)) {
      found.push({ absDir: dirPath, relPath: relPrefix });
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      // Unified rule: skip ALL top-level underscore-prefixed system/backup directories
      // (_assets, _imports_raw, _user_metadata, _software, _tools, _viewer_index,
      //  _reviews, _inbox, _pre_change_snapshots, _versions, _archived_removed, etc.)
      if (!relPrefix && entry.name.startsWith("_")) continue;
      const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      walk(path.join(dirPath, entry.name), nextRel);
    }
  };

  walk(archiveDir, "");
  return found;
}

function scanAssetsForRebuild(assetsDir: string): Array<{
  sha256: string;
  relpath: string;
  thumb_relpath: string;
  mime: string;
  size_bytes: number;
  created_at: string;
}> {
  if (!fs.existsSync(assetsDir)) return [];
  const results: Array<{
    sha256: string;
    relpath: string;
    thumb_relpath: string;
    mime: string;
    size_bytes: number;
    created_at: string;
  }> = [];

  const walk = (dirPath: string, relPrefix: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "thumbs" && !relPrefix) continue;
      const full = path.join(dirPath, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        try {
          const stat = fs.statSync(full);
          const stem = path.parse(entry.name).name;
          const sha256 =
            /^[a-f0-9]{64}$/i.test(stem)
              ? stem.toLowerCase()
              : crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
          const thumbCandidate = path.join(assetsDir, "thumbs", `${sha256}.webp`);
          let mime = guessMimeFromFilename(entry.name);
          if (mime === "application/octet-stream") {
            try {
              const fd = fs.openSync(full, "r");
              try {
                const head = Buffer.alloc(Math.min(8192, stat.size));
                const bytesRead = fs.readSync(fd, head, 0, head.length, 0);
                const sniffed = sniffMimeFromBytes(head.subarray(0, bytesRead));
                if (sniffed) mime = sniffed.mime;
              } finally {
                fs.closeSync(fd);
              }
            } catch {
              // keep fallback mime
            }
          }
          results.push({
            sha256,
            relpath: `_assets/${rel.replace(/\\/g, "/")}`,
            thumb_relpath: fs.existsSync(thumbCandidate) ? `_assets/thumbs/${sha256}.webp` : "",
            mime,
            size_bytes: stat.size,
            created_at: stat.mtime.toISOString().replace(/\.\d{3}Z$/, "Z"),
          });
        } catch {
          // skip unreadable file
        }
      }
    }
  };

  walk(assetsDir, "");
  return results;
}

export function auditEventKey(evt: PersistedAuditEvent): string {
  // Normalize lone surrogates: _audit_events.jsonl may carry \uXXXX lone
  // surrogate escapes while SQLite/raw.json hold U+FFFD for the same event.
  const n = (v: string) => normalizeLoneSurrogates(String(v ?? ""));
  return JSON.stringify([
    n(evt.event_type),
    n(evt.occurred_at),
    n(evt.recorded_at),
    n(evt.last_seen_at),
    n(evt.platform),
    n(evt.account_id),
    n(evt.external_id),
    n(evt.conversation_title),
    n(evt.role),
    n(evt.speaker),
    evt.seq,
    n(evt.content_preview),
    n(evt.previous_content),
    n(evt.new_content),
  ]);
}

function readAuditEventsJsonl(archiveDir: string, errors: string[]): PersistedAuditEvent[] {
  const logPath = path.join(archiveDir, "_audit_events.jsonl");
  if (!fs.existsSync(logPath)) return [];
  const results: PersistedAuditEvent[] = [];
  try {
    const raw = fs.readFileSync(logPath, "utf8");
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        const evtType = String(obj.event_type || "").trim();
        if (!evtType) continue;
        results.push({
          event_type: evtType,
          occurred_at: String(obj.occurred_at || ""),
          recorded_at: String(obj.recorded_at || obj.occurred_at || ""),
          last_seen_at: String(obj.last_seen_at || ""),
          platform: String(obj.platform || "").toLowerCase(),
          account_id: sanitizeAccountId(String(obj.account_id || "default")),
          external_id: String(obj.external_id || ""),
          conversation_title: String(obj.conversation_title || ""),
          role: String(obj.role || ""),
          speaker: String(obj.speaker || ""),
          seq: typeof obj.seq === "number" && Number.isFinite(obj.seq) ? obj.seq : -1,
          content_preview: String(obj.content_preview || ""),
          previous_content: String(obj.previous_content || ""),
          new_content: String(obj.new_content || ""),
        });
      } catch (err) {
        errors.push(`_audit_events.jsonl:${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } catch (err) {
    errors.push(`_audit_events.jsonl: ${err instanceof Error ? err.message : String(err)}`);
  }
  return results;
}

/**
 * A1: Rebuilds a fresh SQLite archive database purely from AI_Archive/ on-disk files
 * (raw.json preferred, conversation.md fallback, _assets/ index, and _audit_events.jsonl).
 * Can rebuild in-place (replacing archive.db) or into a separate temporary DB for verification.
 */
export function rebuildDatabaseFromArchiveDir(
  archiveDir: string,
  options?: {
    targetDbPath?: string;
    replaceExisting?: boolean;
    onProgress?: RebuildProgressCallback;
    /** Temp verify DBs only: skip FTS index build/update (search never runs there). */
    skipFtsIndex?: boolean;
  }
): RebuildResult {
  const onProgress = options?.onProgress;
  const ranAt = utcNowIso();
  const resolvedArchive = path.resolve(archiveDir);
  const targetDbPath = path.resolve(options?.targetDbPath || path.join(resolvedArchive, "archive.db"));
  const errors: string[] = [];

  if (options?.replaceExisting !== false) {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const p = `${targetDbPath}${suffix}`;
      if (fs.existsSync(p)) {
        fs.rmSync(p, { force: true });
      }
    }
  }

  const rebuiltStorage = new ArchiveStorage({
    archive_dir: resolvedArchive,
    db_path: targetDbPath,
    skip_readme_write: true,
    skip_audit_log_write: true,
    skip_user_metadata_sync: true,
    skip_fts_index: Boolean(options?.skipFtsIndex),
    skip_startup_integrity_check: true,
  });

  let conversationsRebuilt = 0;
  let deletedConversationsRebuilt = 0;
  let messagesRebuilt = 0;
  let deletedMessagesRebuilt = 0;
  let eventsRebuilt = 0;
  let fromRawJson = 0;
  let fromMarkdownFallback = 0;
  let assetsIndexed = 0;
  let lifeStagesRebuilt = 0;
  let peopleRebuilt = 0;
  let personAliasesRebuilt = 0;

  try {
    // 1. Re-index _assets
    const assets = scanAssetsForRebuild(path.join(resolvedArchive, "_assets"));
    onProgress?.({ phase: "assets", done: 0, total: assets.length });
    rebuiltStorage.beginRebuildBatch();
    try {
    for (const a of assets) {
      rebuiltStorage.indexAssetRecord({
        sha256: a.sha256,
        relpath: a.relpath,
        thumb_relpath: a.thumb_relpath,
        original_mime: a.mime,
        stored_mime: a.mime,
        width: 0,
        height: 0,
        size_bytes: a.size_bytes,
        created_at: a.created_at,
      });
      assetsIndexed += 1;
      if (assetsIndexed % 500 === 0 || assetsIndexed === assets.length) {
        onProgress?.({ phase: "assets", done: assetsIndexed, total: assets.length });
      }
    }
    } finally {
      rebuiltStorage.endRebuildBatch();
    }

    // 2. Discover & import all conversation folders
    const convDirs = discoverConversationDirs(resolvedArchive);
    const embeddedEvents: PersistedAuditEvent[] = [];
    const parseWarnings: Array<{ folder_relpath: string; warnings: string[] }> = [];
    onProgress?.({ phase: "conversations", done: 0, total: convDirs.length });
    let processedDirs = 0;
    // Batch transactions: one commit per 100 conversations instead of one
    // fsync per conversation. A SAVEPOINT per conversation keeps a single
    // bad folder from rolling back the whole batch (temp DB only anyway).
    const BATCH_SIZE = 100;
    let inBatch = 0;
    rebuiltStorage.beginRebuildBatch();
    try {
    for (const dir of convDirs) {
      processedDirs += 1;
      const rawPath = path.join(dir.absDir, "raw.json");
      const mdPath = path.join(dir.absDir, "conversation.md");
      let parsed: ParsedDiskConversation | null = null;
      try {
        if (fs.existsSync(rawPath)) {
          parsed = parseRawJsonConversation(rawPath, dir.relPath);
        } else if (fs.existsSync(mdPath)) {
          parsed = parseMarkdownConversation(mdPath, dir.relPath);
        }
      } catch (err) {
        errors.push(`${dir.relPath}: ${err instanceof Error ? err.message : String(err)}`);
        parsed = null;
      }

      if (parsed) {
        if (parsed.parse_warnings && parsed.parse_warnings.length > 0) {
          parseWarnings.push({ folder_relpath: dir.relPath, warnings: parsed.parse_warnings });
        }
        rebuiltStorage.importRebuiltConversationInBatch(parsed);
        if (parsed.events.length > 0) {
          embeddedEvents.push(...parsed.events);
        }
        if (parsed.source_file === "raw.json") fromRawJson += 1;
        else fromMarkdownFallback += 1;

        if (parsed.is_deleted) {
          deletedConversationsRebuilt += 1;
        } else {
          conversationsRebuilt += 1;
          messagesRebuilt += parsed.messages.length;
        }
        deletedMessagesRebuilt += parsed.deleted_messages.length;
      }
      inBatch += 1;
      if (inBatch >= BATCH_SIZE) {
        rebuiltStorage.endRebuildBatch();
        rebuiltStorage.beginRebuildBatch();
        inBatch = 0;
      }
      if (processedDirs % 25 === 0 || processedDirs === convDirs.length) {
        onProgress?.({
          phase: "conversations",
          done: processedDirs,
          total: convDirs.length,
        });
      }
    }
    } finally {
      rebuiltStorage.endRebuildBatch();
    }

    onProgress?.({ phase: "events", done: 0, total: 0 });
    // 3. Restore audit_events from _audit_events.jsonl (preserving exact chronological order)
    //    and backfill any additional events embedded inside raw.json files if the JSONL was missing/partial.
    const jsonlEvents = readAuditEventsJsonl(resolvedArchive, errors);
    const mergedEvents: PersistedAuditEvent[] = [...jsonlEvents];
    const seenKeys = new Set<string>(jsonlEvents.map(auditEventKey));
    const extras: PersistedAuditEvent[] = [];
    for (const evt of embeddedEvents) {
      const key = auditEventKey(evt);
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        extras.push(evt);
      }
    }
    if (extras.length > 0) {
      extras.sort((a, b) =>
        `${a.recorded_at}|${a.occurred_at}`.localeCompare(`${b.recorded_at}|${b.occurred_at}`)
      );
      mergedEvents.push(...extras);
    }
    onProgress?.({ phase: "events", done: 0, total: mergedEvents.length });
    eventsRebuilt = rebuiltStorage.importRebuiltAuditEvents(mergedEvents, (done, total) =>
      onProgress?.({ phase: "events", done, total })
    );

    onProgress?.({ phase: "metadata", done: 0, total: 2 });
    // 4. M1: Restore user manual metadata (_user_metadata/life_stages.json & people.json) preserving exact IDs
    const stagesMeta = readLifeStagesMetadataFile(resolvedArchive);
    if (stagesMeta.error) errors.push(stagesMeta.error);
    const peopleMeta = readPeopleMetadataFile(resolvedArchive);
    if (peopleMeta.error) errors.push(peopleMeta.error);
    if (!stagesMeta.error || !peopleMeta.error) {
      const restoredMeta = rebuiltStorage.importRebuiltUserMetadata({
        life_stages: stagesMeta.error ? [] : stagesMeta.items,
        people: peopleMeta.error ? [] : peopleMeta.items,
      });
      lifeStagesRebuilt = restoredMeta.life_stages;
      peopleRebuilt = restoredMeta.people;
      personAliasesRebuilt = restoredMeta.person_aliases;
    }
    onProgress?.({ phase: "metadata", done: 2, total: 2 });

    return {
      ok: errors.length === 0,
      archive_dir: resolvedArchive,
      db_path: targetDbPath,
      conversations_rebuilt: conversationsRebuilt,
      deleted_conversations_rebuilt: deletedConversationsRebuilt,
      messages_rebuilt: messagesRebuilt,
      deleted_messages_rebuilt: deletedMessagesRebuilt,
      events_rebuilt: eventsRebuilt,
      assets_indexed: assetsIndexed,
      life_stages_rebuilt: lifeStagesRebuilt,
      people_rebuilt: peopleRebuilt,
      person_aliases_rebuilt: personAliasesRebuilt,
      from_raw_json: fromRawJson,
      from_markdown_fallback: fromMarkdownFallback,
      errors,
      parse_warnings: parseWarnings,
      ran_at: ranAt,
    };
  } finally {
    rebuiltStorage.close();
  }
}

type RebuildSnapshot = ReturnType<ArchiveStorage["getRebuildComparisonSnapshot"]>;

/**
 * Three-way comparison. `liveSnap` is the frozen as-of baseline taken when
 * verification started; `currentSnap` (optional) is live state at the end.
 * A difference between baseline and rebuilt that is fully explained by the
 * current live state matching rebuilt (conversation captured/merged/edited
 * while verification ran, so its raw.json on disk is newer than the frozen
 * baseline) is reported as a period change, not a mismatch. Residual race:
 * a change landing after currentSnap is taken can still surface as a
 * mismatch; that window is seconds, not the whole verification.
 */
function compareRebuildSnapshots(
  liveStorage: ArchiveStorage,
  rebuildSummary: RebuildResult,
  liveSnap: RebuildSnapshot,
  rebuiltSnap: RebuildSnapshot,
  checkedAt: string,
  currentSnap?: RebuildSnapshot,
  onProgress?: RebuildProgressCallback,
  eventDiffDiagnostic?: () => string | null
): RebuildVerifyResult {
  const mismatches: string[] = [];
  const periodChanges: string[] = [];
  if (rebuildSummary.errors.length > 0) {
    mismatches.push(...rebuildSummary.errors.map((e: string) => `解析錯誤: ${e}`));
  }

  const countField = (
    label: string,
    live: number,
    rebuilt: number,
    current: number | undefined
  ) => {
    if (live === rebuilt) return;
    const text = `${label}不一致：live=${live}, rebuilt=${rebuilt}`;
    if (current !== undefined && current === rebuilt) {
      periodChanges.push(`${text}（驗證期間變動，目前 live=${current}）`);
    } else {
      mismatches.push(text);
    }
  };
  countField("有效對話數", liveSnap.active_conversations, rebuiltSnap.active_conversations, currentSnap?.active_conversations);
  countField("已軟刪除對話數", liveSnap.deleted_conversations, rebuiltSnap.deleted_conversations, currentSnap?.deleted_conversations);
  countField("有效訊息數", liveSnap.active_messages, rebuiltSnap.active_messages, currentSnap?.active_messages);
  countField("已刪除訊息數", liveSnap.deleted_messages, rebuiltSnap.deleted_messages, currentSnap?.deleted_messages);
  // Events: downgrade only when BOTH count and content hash now match
  // rebuilt; a coincidentally equal count must not mask different content.
  if (
    liveSnap.total_events !== rebuiltSnap.total_events ||
    liveSnap.events_hash !== rebuiltSnap.events_hash
  ) {
    const explained =
      currentSnap !== undefined &&
      currentSnap.total_events === rebuiltSnap.total_events &&
      currentSnap.events_hash === rebuiltSnap.events_hash;
    const text =
      liveSnap.total_events !== rebuiltSnap.total_events
        ? `事件日誌數不一致：live=${liveSnap.total_events}, rebuilt=${rebuiltSnap.total_events}`
        : "事件日誌內容雜湊不一致";
    if (explained) periodChanges.push(`${text}（驗證期間變動，目前 live 已與重建一致）`);
    else {
      let diagnostic = "";
      try {
        const d = eventDiffDiagnostic?.();
        // Diagnostic re-queries live at compare time; a write landing
        // after the frozen baseline can shift it, so label it as such.
        if (d) diagnostic = `（第一處差異，以目前 live 診斷：${d}）`;
      } catch {
        // Diagnostic is best-effort; never mask the mismatch itself.
      }
      mismatches.push(`${text}${diagnostic}`);
    }
  }

  const allKeys = new Set([
    ...Object.keys(liveSnap.conversation_hashes),
    ...Object.keys(rebuiltSnap.conversation_hashes),
  ]);
  onProgress?.({ phase: "compare", done: 0, total: allKeys.size });
  let compared = 0;
  for (const key of allKeys) {
    compared += 1;
    const liveHash = liveSnap.conversation_hashes[key];
    const rebuiltHash = rebuiltSnap.conversation_hashes[key];
    if (liveHash !== rebuiltHash) {
      const currentHash = currentSnap?.conversation_hashes[key];
      const explainedByPeriodChange =
        currentSnap !== undefined && currentHash === rebuiltHash;
      let text: string;
      if (!rebuiltHash) text = `重建資料庫缺少對話：${key}`;
      else if (!liveHash) text = `磁碟多出未索引對話：${key}`;
      else text = `對話內容雜湊不一致：${key}`;
      if (explainedByPeriodChange) periodChanges.push(`${text}（驗證期間變動）`);
      else mismatches.push(text);
    }
    if (compared % 500 === 0 || compared === allKeys.size) {
      onProgress?.({ phase: "compare", done: compared, total: allKeys.size });
    }
  }

  const metaField = (
    label: string,
    liveCount: number,
    rebuiltCount: number,
    currentCount: number | undefined,
    liveHash: string,
    rebuiltHash: string,
    currentHash: string | undefined,
    hashText: string
  ) => {
    if (liveCount !== rebuiltCount || liveHash !== rebuiltHash) {
      const explained =
        currentCount !== undefined &&
        currentCount === rebuiltCount &&
        currentHash !== undefined &&
        currentHash === rebuiltHash;
      const text =
        liveCount !== rebuiltCount
          ? `${label}不一致：live=${liveCount}, rebuilt=${rebuiltCount}`
          : hashText;
      if (explained) periodChanges.push(`${text}（驗證期間變動）`);
      else mismatches.push(text);
    }
  };
  metaField(
    "人生階段數量",
    liveSnap.life_stages_count, rebuiltSnap.life_stages_count, currentSnap?.life_stages_count,
    liveSnap.life_stages_hash, rebuiltSnap.life_stages_hash, currentSnap?.life_stages_hash,
    "人生階段（_user_metadata/life_stages.json）內容或 ID 與資料庫不一致"
  );
  if (
    liveSnap.people_count !== rebuiltSnap.people_count ||
    liveSnap.person_aliases_count !== rebuiltSnap.person_aliases_count ||
    liveSnap.people_hash !== rebuiltSnap.people_hash
  ) {
    const explained =
      currentSnap !== undefined &&
      currentSnap.people_count === rebuiltSnap.people_count &&
      currentSnap.person_aliases_count === rebuiltSnap.person_aliases_count &&
      currentSnap.people_hash === rebuiltSnap.people_hash;
    const text =
      liveSnap.people_count !== rebuiltSnap.people_count
        ? `人物對照數量不一致：live=${liveSnap.people_count}, rebuilt=${rebuiltSnap.people_count}`
        : liveSnap.person_aliases_count !== rebuiltSnap.person_aliases_count
          ? `人物別名數量不一致：live=${liveSnap.person_aliases_count}, rebuilt=${rebuiltSnap.person_aliases_count}`
          : "人物對照（_user_metadata/people.json）內容、ID、is_self 或別名與資料庫不一致";
    if (explained) periodChanges.push(`${text}（驗證期間變動）`);
    else mismatches.push(text);
  }

  const result: RebuildVerifyResult = {
    ok: mismatches.length === 0,
    checked_at: checkedAt,
    live: {
      active_conversations: liveSnap.active_conversations,
      deleted_conversations: liveSnap.deleted_conversations,
      active_messages: liveSnap.active_messages,
      deleted_messages: liveSnap.deleted_messages,
      total_events: liveSnap.total_events,
      life_stages: liveSnap.life_stages_count,
      people: liveSnap.people_count,
      person_aliases: liveSnap.person_aliases_count,
    },
    rebuilt: {
      active_conversations: rebuiltSnap.active_conversations,
      deleted_conversations: rebuiltSnap.deleted_conversations,
      active_messages: rebuiltSnap.active_messages,
      deleted_messages: rebuiltSnap.deleted_messages,
      total_events: rebuiltSnap.total_events,
      life_stages: rebuiltSnap.life_stages_count,
      people: rebuiltSnap.people_count,
      person_aliases: rebuiltSnap.person_aliases_count,
      from_raw_json: rebuildSummary.from_raw_json,
      from_markdown_fallback: rebuildSummary.from_markdown_fallback,
    },
    mismatches,
    period_changes: periodChanges,
    parse_warnings: rebuildSummary.parse_warnings || [],
  };

  const warnSuffix =
    result.parse_warnings && result.parse_warnings.length > 0
      ? `（含 ${result.parse_warnings.length} 項 Markdown 降級解析警告）`
      : "";
  const periodSuffix =
    periodChanges.length > 0 ? `（另有 ${periodChanges.length} 項驗證期間變動，不計不一致）` : "";

  liveStorage.recordMaintenanceRun({
    task_type: "rebuild_verify",
    status: result.ok ? "ok" : "error",
    summary: result.ok
      ? `重建驗證通過（${result.rebuilt.active_conversations} 篇對話 / ${result.rebuilt.active_messages} 則訊息 / ${result.rebuilt.total_events} 筆事件 / ${result.rebuilt.life_stages} 階段 / ${result.rebuilt.people} 人物一致）${periodSuffix}${warnSuffix}`
      : `重建驗證發現 ${mismatches.length} 項不一致${periodSuffix}${warnSuffix}`,
    details: result,
    ran_at: checkedAt,
  });

  return result;
}

/**
 * A1: Scheduled / on-demand verification that rebuilds AI_Archive/ into a temporary DB
 * and compares conversation counts, message counts, audit events, user metadata, and per-conversation message hashes against live DB.
 */
export function verifyArchiveRebuild(
  liveStorage: ArchiveStorage,
  onProgress?: RebuildProgressCallback
): RebuildVerifyResult {
  const checkedAt = utcNowIso();
  const tmpDir = makeTempDirNearSync(liveStorage.archive_dir, ".ai-archive-rebuild-verify-");
  const tmpDbPath = path.join(tmpDir, "rebuilt.db");

  try {
    // Freeze the as-of baseline BEFORE rebuilding so captures/merges that
    // land during verification are not counted as mismatches.
    const liveSnap = liveStorage.getRebuildComparisonSnapshot((done, total) =>
      onProgress?.({ phase: "live-snapshot", done, total })
    );
    const rebuildSummary = rebuildDatabaseFromArchiveDir(liveStorage.archive_dir, {
      targetDbPath: tmpDbPath,
      replaceExisting: true,
      onProgress,
      skipFtsIndex: true,
    });
    const rebuiltStorage = new ArchiveStorage({
      archive_dir: liveStorage.archive_dir,
      db_path: tmpDbPath,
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
      const currentSnap = liveStorage.getRebuildComparisonSnapshot((done, total) =>
        onProgress?.({ phase: "current-snapshot", done, total })
      );
      const result = compareRebuildSnapshots(
        liveStorage, rebuildSummary, liveSnap, rebuiltSnap, checkedAt, currentSnap, onProgress,
        () => liveStorage.firstAuditEventDifference(rebuiltStorage)
      );
      onProgress?.({ phase: "done", done: 1, total: 1 });
      return result;
    } finally {
      rebuiltStorage.close();
    }
  } catch (err) {
    throw new Error(describeStorageError(err, `rebuild-verify 失敗（暫存位於 ${path.dirname(tmpDir)} 同磁碟）`), { cause: err });
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

/**
 * P1-2: Non-blocking worker_threads version of verifyArchiveRebuild so large archives
 * do not freeze the main Express HTTP server during scheduled or manual verification.
 */
export async function verifyArchiveRebuildAsync(
  liveStorage: ArchiveStorage,
  onProgress?: RebuildProgressCallback
): Promise<RebuildVerifyResult> {
  const checkedAt = utcNowIso();
  const tmpDir = makeTempDirNearSync(liveStorage.archive_dir, ".ai-archive-rebuild-verify-");
  const tmpDbPath = path.join(tmpDir, "rebuilt.db");

  try {
    const { runWorkerTask } = await import("./workers/task_worker.ts");
    const workerOut = await runWorkerTask<{
      rebuildSummary: RebuildResult;
      liveSnap: RebuildSnapshot;
      rebuiltSnap: RebuildSnapshot;
      currentSnap: RebuildSnapshot;
    }>(
      {
        task: "rebuild_to_temp",
        archiveDir: liveStorage.archive_dir,
        targetDbPath: tmpDbPath,
        liveDbPath: liveStorage.db_path,
      },
      onProgress
    );
    const result = compareRebuildSnapshots(
      liveStorage,
      workerOut.rebuildSummary,
      workerOut.liveSnap,
      workerOut.rebuiltSnap,
      checkedAt,
      workerOut.currentSnap,
      onProgress,
      () => {
        // Only invoked on a real event mismatch: open the temp rebuilt DB
        // (still on disk here) to name the first differing event.
        const rebuiltStorage = new ArchiveStorage({
          archive_dir: liveStorage.archive_dir,
          db_path: tmpDbPath,
          skip_readme_write: true,
          skip_audit_log_write: true,
          skip_user_metadata_sync: true,
          skip_fts_index: true,
          skip_startup_integrity_check: true,
        });
        try {
          return liveStorage.firstAuditEventDifference(rebuiltStorage);
        } finally {
          rebuiltStorage.close();
        }
      }
    );
    onProgress?.({ phase: "done", done: 1, total: 1 });
    return result;
  } catch (err) {
    throw new Error(describeStorageError(err, `rebuild-verify 失敗（暫存位於 ${path.dirname(tmpDir)} 同磁碟）`), { cause: err });
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export interface ReplicaRebuildVerifyResult {
  ok: boolean;
  destination: string;
  checked_at: string;
  expected_conversation_folders: number;
  rebuilt_conversations: number;
  rebuilt_messages: number;
  parse_errors: number;
  user_metadata_ok: boolean;
  errors: string[];
}

/**
 * S2: Verifies that a backup replica directory can actually be rebuilt (read-only) into a
 * temporary SQLite DB with 0 parse errors, matching manifest conversation folder count,
 * and valid M1 `_user_metadata/` restoration.
 */
export function verifyReplicaRebuild(replicaDir: string): ReplicaRebuildVerifyResult {
  const checkedAt = utcNowIso();
  const resolvedReplica = path.resolve(String(replicaDir || "").trim());
  const manifestPath = path.join(resolvedReplica, "backup_manifest.json");
  const errors: string[] = [];

  if (!fs.existsSync(manifestPath)) {
    return {
      ok: false,
      destination: resolvedReplica,
      checked_at: checkedAt,
      expected_conversation_folders: 0,
      rebuilt_conversations: 0,
      rebuilt_messages: 0,
      parse_errors: 0,
      user_metadata_ok: false,
      errors: ["找不到 backup_manifest.json"],
    };
  }

  let expectedFolders = new Set<string>();
  try {
    const parsedManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      files?: Array<{ path?: string }>;
    };
    for (const f of parsedManifest.files || []) {
      const rel = String(f?.path || "").replace(/\\/g, "/");
      if (!rel || rel.startsWith("_")) continue;
      const base = path.posix.basename(rel);
      if (base === "raw.json" || base === "conversation.md") {
        const folder = path.posix.dirname(rel);
        if (folder && folder !== "." && !folder.startsWith("_")) {
          expectedFolders.add(folder);
        }
      }
    }
  } catch (err) {
    errors.push(`manifest 解析失敗：${err instanceof Error ? err.message : String(err)}`);
  }

  // Validate M1 _user_metadata files if present in replica
  let userMetadataOk = true;
  const metaDir = path.join(resolvedReplica, "_user_metadata");
  const peopleFile = path.join(metaDir, "people.json");
  const stagesFile = path.join(metaDir, "life_stages.json");
  let expectedPeopleCount: number | null = null;
  let expectedStagesCount: number | null = null;

  if (fs.existsSync(peopleFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(peopleFile, "utf8")) as { people?: unknown };
      if (!parsed || !Array.isArray(parsed.people)) {
        userMetadataOk = false;
        errors.push("_user_metadata/people.json 格式無效");
      } else {
        expectedPeopleCount = parsed.people.length;
      }
    } catch (err) {
      userMetadataOk = false;
      errors.push(
        `_user_metadata/people.json 解析失敗：${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  if (fs.existsSync(stagesFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(stagesFile, "utf8")) as { life_stages?: unknown };
      if (!parsed || !Array.isArray(parsed.life_stages)) {
        userMetadataOk = false;
        errors.push("_user_metadata/life_stages.json 格式無效");
      } else {
        expectedStagesCount = parsed.life_stages.length;
      }
    } catch (err) {
      userMetadataOk = false;
      errors.push(
        `_user_metadata/life_stages.json 解析失敗：${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  const tmpDir = makeTempDirNearSync(resolvedReplica, ".ai-archive-replica-rebuild-");
  const tmpDbPath = path.join(tmpDir, "replica_rebuilt.db");
  try {
    const summary = rebuildDatabaseFromArchiveDir(resolvedReplica, {
      targetDbPath: tmpDbPath,
      replaceExisting: true,
      skipFtsIndex: true,
    });
    if (summary.errors.length > 0) {
      errors.push(...summary.errors);
    }
    const rebuiltTotalConvs =
      summary.conversations_rebuilt + summary.deleted_conversations_rebuilt;
    if (rebuiltTotalConvs !== expectedFolders.size) {
      errors.push(
        `副本重建對話數（${rebuiltTotalConvs}）與 manifest 對話資料夾數（${expectedFolders.size}）不符`
      );
    }
    if (expectedPeopleCount !== null && summary.people_rebuilt !== expectedPeopleCount) {
      userMetadataOk = false;
      errors.push(
        `副本還原人物數（${summary.people_rebuilt}）與 _user_metadata/people.json（${expectedPeopleCount}）不符`
      );
    }
    if (expectedStagesCount !== null && summary.life_stages_rebuilt !== expectedStagesCount) {
      userMetadataOk = false;
      errors.push(
        `副本還原人生階段數（${summary.life_stages_rebuilt}）與 _user_metadata/life_stages.json（${expectedStagesCount}）不符`
      );
    }

    return {
      ok: errors.length === 0 && userMetadataOk,
      destination: resolvedReplica,
      checked_at: checkedAt,
      expected_conversation_folders: expectedFolders.size,
      rebuilt_conversations: rebuiltTotalConvs,
      rebuilt_messages: summary.messages_rebuilt,
      parse_errors: summary.errors.length,
      user_metadata_ok: userMetadataOk,
      errors,
    };
  } catch (err) {
    errors.push(describeStorageError(err, `副本重建失敗（暫存位於 ${path.dirname(tmpDir)} 同磁碟）`));
    return {
      ok: false,
      destination: resolvedReplica,
      checked_at: checkedAt,
      expected_conversation_folders: expectedFolders.size,
      rebuilt_conversations: 0,
      rebuilt_messages: 0,
      parse_errors: errors.length,
      user_metadata_ok: false,
      errors,
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}


