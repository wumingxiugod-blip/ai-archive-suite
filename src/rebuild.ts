import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectSensitivePatterns, sanitizeBranches, sanitizeCitations, sanitizeModelParams } from "./detectors.ts";
import {
  ArchiveStorage,
  guessMimeFromFilename,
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
  from_raw_json: number;
  from_markdown_fallback: number;
  errors: string[];
  ran_at: string;
}

export interface RebuildVerifyResult {
  ok: boolean;
  checked_at: string;
  live: {
    active_conversations: number;
    deleted_conversations: number;
    active_messages: number;
    deleted_messages: number;
    total_events: number;
  };
  rebuilt: {
    active_conversations: number;
    deleted_conversations: number;
    active_messages: number;
    deleted_messages: number;
    total_events: number;
    from_raw_json: number;
    from_markdown_fallback: number;
  };
  mismatches: string[];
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
    let tsSource: "source" | "captured" = "source";
    let modelName = "";
    for (const part of parts.slice(1)) {
      const tsMatch = /^`(\d{4}-\d{2}-\d{2}[^`]*)`(?:\s*\((captured)\))?/.exec(part);
      if (tsMatch) {
        ts = tsMatch[1];
        if (tsMatch[2] === "captured") tsSource = "captured";
      } else {
        const modMatch = /^`([^`]+)`$/.exec(part);
        if (modMatch && !modelName) modelName = modMatch[1];
      }
    }

    // Strip appended trailing horizontal rule if present
    const cleanedContent = content.replace(/\n---\s*$/, "").trim();
    if (!cleanedContent) continue;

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
  };
}

function discoverConversationDirs(archiveDir: string): Array<{ absDir: string; relPath: string }> {
  const skipTop = new Set(["_assets", "_imports_raw"]);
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
      if (!relPrefix && skipTop.has(entry.name)) continue;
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

function auditEventKey(evt: PersistedAuditEvent): string {
  return JSON.stringify([
    evt.event_type,
    evt.occurred_at,
    evt.recorded_at,
    evt.last_seen_at,
    evt.platform,
    evt.account_id,
    evt.external_id,
    evt.conversation_title,
    evt.role,
    evt.speaker,
    evt.seq,
    evt.content_preview,
    evt.previous_content,
    evt.new_content,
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
  }
): RebuildResult {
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
  });

  let conversationsRebuilt = 0;
  let deletedConversationsRebuilt = 0;
  let messagesRebuilt = 0;
  let deletedMessagesRebuilt = 0;
  let eventsRebuilt = 0;
  let fromRawJson = 0;
  let fromMarkdownFallback = 0;
  let assetsIndexed = 0;

  try {
    // 1. Re-index _assets
    const assets = scanAssetsForRebuild(path.join(resolvedArchive, "_assets"));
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
    }

    // 2. Discover & import all conversation folders
    const convDirs = discoverConversationDirs(resolvedArchive);
    const embeddedEvents: PersistedAuditEvent[] = [];
    for (const dir of convDirs) {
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
        continue;
      }

      if (!parsed) continue;
      rebuiltStorage.importRebuiltConversation(parsed);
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
    eventsRebuilt = rebuiltStorage.importRebuiltAuditEvents(mergedEvents);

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
      from_raw_json: fromRawJson,
      from_markdown_fallback: fromMarkdownFallback,
      errors,
      ran_at: ranAt,
    };
  } finally {
    rebuiltStorage.close();
  }
}

function compareRebuildSnapshots(
  liveStorage: ArchiveStorage,
  rebuildSummary: RebuildResult,
  liveSnap: ReturnType<ArchiveStorage["getRebuildComparisonSnapshot"]>,
  rebuiltSnap: ReturnType<ArchiveStorage["getRebuildComparisonSnapshot"]>,
  checkedAt: string
): RebuildVerifyResult {
  const mismatches: string[] = [];
  if (rebuildSummary.errors.length > 0) {
    mismatches.push(...rebuildSummary.errors.map((e: string) => `解析錯誤: ${e}`));
  }
  if (liveSnap.active_conversations !== rebuiltSnap.active_conversations) {
    mismatches.push(
      `有效對話數不一致：live=${liveSnap.active_conversations}, rebuilt=${rebuiltSnap.active_conversations}`
    );
  }
  if (liveSnap.deleted_conversations !== rebuiltSnap.deleted_conversations) {
    mismatches.push(
      `已軟刪除對話數不一致：live=${liveSnap.deleted_conversations}, rebuilt=${rebuiltSnap.deleted_conversations}`
    );
  }
  if (liveSnap.active_messages !== rebuiltSnap.active_messages) {
    mismatches.push(
      `有效訊息數不一致：live=${liveSnap.active_messages}, rebuilt=${rebuiltSnap.active_messages}`
    );
  }
  if (liveSnap.deleted_messages !== rebuiltSnap.deleted_messages) {
    mismatches.push(
      `已刪除訊息數不一致：live=${liveSnap.deleted_messages}, rebuilt=${rebuiltSnap.deleted_messages}`
    );
  }
  if (liveSnap.total_events !== rebuiltSnap.total_events) {
    mismatches.push(
      `事件日誌數不一致：live=${liveSnap.total_events}, rebuilt=${rebuiltSnap.total_events}`
    );
  } else if (liveSnap.events_hash !== rebuiltSnap.events_hash) {
    mismatches.push("事件日誌內容雜湊不一致");
  }

  for (const [key, liveHash] of Object.entries(liveSnap.conversation_hashes)) {
    const rebuiltHash = rebuiltSnap.conversation_hashes[key];
    if (!rebuiltHash) {
      mismatches.push(`重建資料庫缺少對話：${key}`);
    } else if (rebuiltHash !== liveHash) {
      mismatches.push(`對話內容雜湊不一致：${key}`);
    }
  }
  for (const key of Object.keys(rebuiltSnap.conversation_hashes)) {
    if (!(key in liveSnap.conversation_hashes)) {
      mismatches.push(`磁碟多出未索引對話：${key}`);
    }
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
    },
    rebuilt: {
      active_conversations: rebuiltSnap.active_conversations,
      deleted_conversations: rebuiltSnap.deleted_conversations,
      active_messages: rebuiltSnap.active_messages,
      deleted_messages: rebuiltSnap.deleted_messages,
      total_events: rebuiltSnap.total_events,
      from_raw_json: rebuildSummary.from_raw_json,
      from_markdown_fallback: rebuildSummary.from_markdown_fallback,
    },
    mismatches,
  };

  liveStorage.recordMaintenanceRun({
    task_type: "rebuild_verify",
    status: result.ok ? "ok" : "error",
    summary: result.ok
      ? `重建驗證通過（${result.rebuilt.active_conversations} 篇對話 / ${result.rebuilt.active_messages} 則訊息 / ${result.rebuilt.total_events} 筆事件一致）`
      : `重建驗證發現 ${mismatches.length} 項不一致`,
    details: result,
    ran_at: checkedAt,
  });

  return result;
}

/**
 * A1: Scheduled / on-demand verification that rebuilds AI_Archive/ into a temporary DB
 * and compares conversation counts, message counts, audit events, and per-conversation message hashes against live DB.
 */
export function verifyArchiveRebuild(liveStorage: ArchiveStorage): RebuildVerifyResult {
  const checkedAt = utcNowIso();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-archive-rebuild-verify-"));
  const tmpDbPath = path.join(tmpDir, "rebuilt.db");

  try {
    const rebuildSummary = rebuildDatabaseFromArchiveDir(liveStorage.archive_dir, {
      targetDbPath: tmpDbPath,
      replaceExisting: true,
    });
    const liveSnap = liveStorage.getRebuildComparisonSnapshot();
    const rebuiltStorage = new ArchiveStorage({
      archive_dir: liveStorage.archive_dir,
      db_path: tmpDbPath,
      skip_readme_write: true,
      skip_audit_log_write: true,
    });

    try {
      const rebuiltSnap = rebuiltStorage.getRebuildComparisonSnapshot();
      return compareRebuildSnapshots(liveStorage, rebuildSummary, liveSnap, rebuiltSnap, checkedAt);
    } finally {
      rebuiltStorage.close();
    }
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
  liveStorage: ArchiveStorage
): Promise<RebuildVerifyResult> {
  const checkedAt = utcNowIso();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-archive-rebuild-verify-"));
  const tmpDbPath = path.join(tmpDir, "rebuilt.db");

  try {
    const { runWorkerTask } = await import("./workers/task_worker.ts");
    const workerOut = await runWorkerTask<{
      rebuildSummary: RebuildResult;
      rebuiltSnap: ReturnType<ArchiveStorage["getRebuildComparisonSnapshot"]>;
    }>({
      task: "rebuild_to_temp",
      archiveDir: liveStorage.archive_dir,
      targetDbPath: tmpDbPath,
    });
    const liveSnap = liveStorage.getRebuildComparisonSnapshot();
    return compareRebuildSnapshots(
      liveStorage,
      workerOut.rebuildSummary,
      liveSnap,
      workerOut.rebuiltSnap,
      checkedAt
    );
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

