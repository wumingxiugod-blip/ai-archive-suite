import type { CitationItem, ConversationBranch } from "../detectors.ts";

export type { CitationItem, ConversationBranch };

export type ChannelType = "ai" | "social" | "activity" | "notes";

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
