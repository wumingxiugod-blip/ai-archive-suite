import type { DatabaseSync } from "node:sqlite";
import type { PersistedLifeStage, PersistedPerson } from "../user_metadata.ts";
import type { WriteFilesInput } from "./markdown.ts";
import type {
  AuditEvent,
  ConversationBranch,
  DeletedMessageRecord,
  IntegrityCheckResult,
  LifeStageRecord,
  MaintenanceRunRecord,
  PersonRecord,
  RawImportRecord,
  StoredConversation,
  StoredMessage,
} from "./types.ts";

export interface StorageContext {
  db: DatabaseSync;
  archive_dir: string;
  assets_dir: string;
  imports_raw_dir: string;
  audit_log_path: string;
  db_path: string;
  save_raw_json: boolean;
  is_read_only: boolean;
  skip_fts_index?: boolean;
  lastIntegrityCheck: IntegrityCheckResult;
  recordEvent: (event: Omit<AuditEvent, "id" | "recorded_at">) => void;
  replaceConversationMessages: (
    convId: number,
    activeMsgs: StoredMessage[],
    deletedMsgs: DeletedMessageRecord[]
  ) => void;
  updateFts: (
    convId: number,
    platform: string,
    accountId: string,
    title: string,
    activeMsgs: StoredMessage[],
    deletedMsgs: DeletedMessageRecord[],
    branches?: ConversationBranch[],
    systemPrompt?: string,
    options?: { isNew?: boolean; oldPlatform?: string; oldTitle?: string }
  ) => void;
  writeFiles: (conv: WriteFilesInput) => void;
  getConversation: (
    convId: number,
    options?: { eventsLimit?: number; eventsOffset?: number }
  ) => (StoredConversation & {
    events: AuditEvent[];
    events_total: number;
    events_has_more: boolean;
  }) | null;
  getLifeStage: (id: number) => LifeStageRecord | null;
  listLifeStages: () => LifeStageRecord[];
  listPeople: () => PersonRecord[];
  getThirdPartyPrivacyNames: () => string[];
  persistLifeStagesMetadata: () => void;
  persistPeopleMetadata: () => void;
  exportLifeStagesForMetadata: () => PersistedLifeStage[];
  exportPeopleForMetadata: () => PersistedPerson[];
  importRebuiltUserMetadata: (input: {
    life_stages: PersistedLifeStage[];
    people: PersistedPerson[];
  }) => { life_stages: number; people: number; person_aliases: number };
  recordMaintenanceRun: (input: {
    task_type: string;
    status: "ok" | "warning" | "error";
    summary: string;
    details?: unknown;
    ran_at?: string;
  }) => MaintenanceRunRecord;
  getLatestExtensionVersion: () => { version: string; recorded_at: string } | null;
  getRawImport: (id: number) => RawImportRecord | null;
  recordAdapterEvent: (input: {
    platform: string;
    account_id?: string;
    event_type: string;
    message_count?: number;
    url?: string;
    detail?: string;
  }) => void;
}
