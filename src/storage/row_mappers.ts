import { sanitizeCitations } from "../detectors.ts";
import type { CitationItem } from "../detectors.ts";
import type {
  AuditEvent,
  AuditEventType,
  DeletedMessageRecord,
  MessageVersion,
  RawImportRecord,
  StoredAttachmentMeta,
  StoredMessage,
} from "./types.ts";
import { parseJsonSafe } from "./utils.ts";

export function toStoredMessage(row: Record<string, unknown>): StoredMessage {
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

export function toDeletedMessage(row: Record<string, unknown>): DeletedMessageRecord {
  return {
    ...toStoredMessage(row),
    deleted_at: String(row.deleted_at ?? ""),
  };
}

export function rowToAuditEvent(r: Record<string, unknown>): AuditEvent {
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

export function rowToRawImport(r: Record<string, unknown>): RawImportRecord {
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
