import crypto from "node:crypto";
import {
  detectSensitivePatterns,
  sanitizeBranches,
  sanitizeCitations,
  sanitizeModelParams,
} from "../detectors.ts";
import { parseTimestampMs, toTaipeiDate, todayTaipei } from "../time.ts";
import {
  hashLifeStagesCanonical,
  hashPeopleCanonical,
  readLifeStagesMetadataFile,
  readPeopleMetadataFile,
  writeLifeStagesMetadataFile,
  writePeopleMetadataFile,
} from "../user_metadata.ts";
import type { PersistedLifeStage, PersistedPerson } from "../user_metadata.ts";
import type { StorageContext } from "./context.ts";
import { rowToRawImport } from "./row_mappers.ts";
import type {
  ConversationBranch,
  DeletedMessageRecord,
  ExportReminderItem,
  MaintenanceRunRecord,
  PersistedAuditEvent,
  PlatformHealthItem,
  RawImportRecord,
  StoredMessage,
} from "./types.ts";
import {
  inferChannelType,
  normalizeLoneSurrogates,
  parseJsonSafe,
  PLATFORM_LABELS,
  sanitizeAccountId,
  sanitizeExternalUrl,
  shortHash,
  utcNowIso,
  rollbackQuietly,
} from "./utils.ts";

export function indexAssetRecord(
ctx: StorageContext,rec: {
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
  ctx.db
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

export function importRebuiltConversation(
ctx: StorageContext,conv: {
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
}, options?: { manageTransaction?: boolean }): number {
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

  // Batch rebuild wraps many conversations in one outer transaction (with a
  // SAVEPOINT per conversation); manageTransaction=false joins that batch
  // instead of fsync-ing a commit per conversation.
  const manageTransaction = options?.manageTransaction !== false;
  if (manageTransaction) ctx.db.exec("BEGIN IMMEDIATE;");
  try {
    const res = ctx.db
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
    ctx.replaceConversationMessages(convId, conv.messages, conv.deleted_messages);
    ctx.updateFts(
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
    if (manageTransaction) ctx.db.exec("COMMIT;");
    return convId;
  } catch (err) {
    if (manageTransaction) rollbackQuietly(ctx.db);
    throw err;
  }
}

export function importRebuiltAuditEvents(
  ctx: StorageContext,
  events: PersistedAuditEvent[],
  onProgress?: (done: number, total: number) => void
): number {
  if (!Array.isArray(events) || events.length === 0) return 0;
  const findConv = ctx.db.prepare(
    "SELECT id FROM conversations WHERE platform = ? AND account_id = ? AND external_id = ?"
  );
  // Account-id drift: events recorded before an account upgrade carry the
  // old account_id (e.g. "default") while the conversation row now has the
  // real one. Fall back to platform+external_id so rebuilt events still
  // link to their conversation (keeps rebuild_verify hashes consistent).
  const findConvByExternal = ctx.db.prepare(
    "SELECT id FROM conversations WHERE platform = ? AND external_id = ? LIMIT 2"
  );
  const ins = ctx.db.prepare(
    `INSERT INTO audit_events
     (event_type, occurred_at, recorded_at, last_seen_at, conversation_id, platform, account_id, conversation_title, role, speaker, seq, content_preview, previous_content, new_content)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const idCache = new Map<string, number>();
  let inserted = 0;

  onProgress?.(0, events.length);
  ctx.db.exec("BEGIN IMMEDIATE;");
  try {
    let processed = 0;
    for (const evt of events) {
      processed += 1;
      if (processed % 5000 === 0 || processed === events.length) {
        onProgress?.(processed, events.length);
      }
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
          let row = findConv.get(platform, accountId, externalId) as
            | Record<string, unknown>
            | undefined;
          if (!row) {
            // Only link when the external_id is unambiguous (one row).
            const byExternal = findConvByExternal.all(platform, externalId) as Array<
              Record<string, unknown>
            >;
            if (byExternal.length === 1) row = byExternal[0];
          }
          convId = row?.id ? Number(row.id) : 0;
          idCache.set(cacheKey, convId);
        }
      }
      ins.run(
        normalizeLoneSurrogates(String(evt.event_type)),
        normalizeLoneSurrogates(String(evt.occurred_at || "")),
        normalizeLoneSurrogates(String(evt.recorded_at || evt.occurred_at || utcNowIso())),
        normalizeLoneSurrogates(String(evt.last_seen_at || "")),
        convId,
        normalizeLoneSurrogates(platform),
        normalizeLoneSurrogates(accountId),
        normalizeLoneSurrogates(String(evt.conversation_title || "")),
        normalizeLoneSurrogates(String(evt.role || "")),
        normalizeLoneSurrogates(String(evt.speaker || "")),
        typeof evt.seq === "number" && Number.isFinite(evt.seq) ? evt.seq : -1,
        normalizeLoneSurrogates(String(evt.content_preview || "")),
        normalizeLoneSurrogates(String(evt.previous_content || "")),
        normalizeLoneSurrogates(String(evt.new_content || ""))
      );
      inserted += 1;
    }
    ctx.db.exec("COMMIT;");
    return inserted;
  } catch (err) {
    rollbackQuietly(ctx.db);
    throw err;
  }
}

export function importRebuiltUserMetadata(
ctx: StorageContext,input: {
  life_stages: PersistedLifeStage[];
  people: PersistedPerson[];
}): { life_stages: number; people: number; person_aliases: number } {
  if (ctx.is_read_only) throw new Error("ArchiveStorage is opened in read-only mode");
  let stagesCount = 0;
  let peopleCount = 0;
  let aliasesCount = 0;

  ctx.db.exec("BEGIN IMMEDIATE;");
  try {
    const insStage = ctx.db.prepare(
      `INSERT OR REPLACE INTO life_stages (id, name, start_date, end_date, color, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    for (const s of input.life_stages || []) {
      insStage.run(s.id, s.name, s.start_date, s.end_date, s.color || "#3b82f6", s.note || "", s.created_at || utcNowIso());
      stagesCount += 1;
    }

    const insPerson = ctx.db.prepare(
      `INSERT OR REPLACE INTO people (id, display_name, note, is_self, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    const insAliasWithId = ctx.db.prepare(
      `INSERT OR REPLACE INTO person_aliases (id, person_id, platform, speaker_name)
       VALUES (?, ?, ?, ?)`
    );
    const insAliasAuto = ctx.db.prepare(
      `INSERT OR REPLACE INTO person_aliases (person_id, platform, speaker_name)
       VALUES (?, ?, ?)`
    );
    for (const p of input.people || []) {
      const createdAt = p.created_at || utcNowIso();
      const updatedAt = p.updated_at || createdAt;
      insPerson.run(p.id, p.display_name, p.note || "", p.is_self ? 1 : 0, createdAt, updatedAt);
      peopleCount += 1;
      for (const al of p.aliases || []) {
        if (al.id !== undefined && Number.isInteger(al.id) && al.id > 0) {
          insAliasWithId.run(al.id, p.id, al.platform, al.speaker_name);
        } else {
          insAliasAuto.run(p.id, al.platform, al.speaker_name);
        }
        aliasesCount += 1;
      }
    }

    syncAutoincrementSequence(ctx, "life_stages");
    syncAutoincrementSequence(ctx, "people");
    syncAutoincrementSequence(ctx, "person_aliases");
    ctx.db.exec("COMMIT;");
  } catch (err) {
    rollbackQuietly(ctx.db);
    throw err;
  }

  return { life_stages: stagesCount, people: peopleCount, person_aliases: aliasesCount };
}

function syncAutoincrementSequence(ctx: StorageContext, tableName: "life_stages" | "people" | "person_aliases"): void {
  const maxRow = ctx.db.prepare(`SELECT COALESCE(MAX(id), 0) AS max_id FROM ${tableName}`).get() as
    | { max_id?: number }
    | undefined;
  const maxId = Number(maxRow?.max_id || 0);
  if (maxId <= 0) return;
  const seqRow = ctx.db
    .prepare("SELECT seq FROM sqlite_sequence WHERE name = ?")
    .get(tableName) as { seq?: number } | undefined;
  if (!seqRow) {
    ctx.db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)").run(tableName, maxId);
  } else if (Number(seqRow.seq || 0) < maxId) {
    ctx.db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = ?").run(maxId, tableName);
  }
}

export function exportLifeStagesForMetadata(ctx: StorageContext): PersistedLifeStage[] {
  const rows = ctx.db
    .prepare("SELECT id, name, start_date, end_date, color, note, created_at FROM life_stages ORDER BY id ASC")
    .all() as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: Number(r.id),
    name: String(r.name),
    start_date: String(r.start_date),
    end_date: String(r.end_date),
    color: String(r.color || "#3b82f6"),
    note: String(r.note || ""),
    created_at: String(r.created_at || ""),
  }));
}

export function exportPeopleForMetadata(ctx: StorageContext): PersistedPerson[] {
  const peopleRows = ctx.db
    .prepare("SELECT id, display_name, note, is_self, created_at, updated_at FROM people ORDER BY id ASC")
    .all() as Array<Record<string, unknown>>;
  const aliasRows = ctx.db
    .prepare("SELECT id, person_id, platform, speaker_name FROM person_aliases ORDER BY id ASC, platform ASC, speaker_name ASC")
    .all() as Array<Record<string, unknown>>;
  const aliasesByPerson = new Map<number, Array<{ id: number; platform: string; speaker_name: string }>>();
  for (const a of aliasRows) {
    const pid = Number(a.person_id);
    const list = aliasesByPerson.get(pid) || [];
    list.push({
      id: Number(a.id),
      platform: String(a.platform),
      speaker_name: String(a.speaker_name),
    });
    aliasesByPerson.set(pid, list);
  }
  return peopleRows.map((p) => {
    const pid = Number(p.id);
    return {
      id: pid,
      display_name: String(p.display_name),
      note: String(p.note || ""),
      is_self: Number(p.is_self || 0) === 1,
      created_at: String(p.created_at || ""),
      updated_at: String(p.updated_at || ""),
      aliases: aliasesByPerson.get(pid) || [],
    };
  });
}

export function persistLifeStagesMetadata(ctx: StorageContext): void {
  if (ctx.is_read_only) return;
  writeLifeStagesMetadataFile(ctx.archive_dir, exportLifeStagesForMetadata(ctx), utcNowIso());
}

export function persistPeopleMetadata(ctx: StorageContext): void {
  if (ctx.is_read_only) return;
  writePeopleMetadataFile(ctx.archive_dir, exportPeopleForMetadata(ctx), utcNowIso());
}

export function syncUserMetadataOnStartup(ctx: StorageContext): void {
  try {
    const dbStages = exportLifeStagesForMetadata(ctx);
    const dbPeople = exportPeopleForMetadata(ctx);
    const dbAliasCountRow = ctx.db.prepare("SELECT COUNT(*) AS cnt FROM person_aliases").get() as
      | { cnt?: number }
      | undefined;
    const dbAliasCount = Number(dbAliasCountRow?.cnt || 0);
    const dbIsEmpty = dbStages.length === 0 && dbPeople.length === 0 && dbAliasCount === 0;

    const diskStages = readLifeStagesMetadataFile(ctx.archive_dir);
    const diskPeople = readPeopleMetadataFile(ctx.archive_dir);

    if (dbIsEmpty) {
      const hasRestorableStages = diskStages.exists && !diskStages.error && diskStages.items.length > 0;
      const hasRestorablePeople = diskPeople.exists && !diskPeople.error && diskPeople.items.length > 0;
      if (hasRestorableStages || hasRestorablePeople) {
        const restored = importRebuiltUserMetadata(ctx, {
          life_stages: hasRestorableStages ? diskStages.items : [],
          people: hasRestorablePeople ? diskPeople.items : [],
        });
        ctx.recordMaintenanceRun({
          task_type: "user_metadata_sync",
          status: "ok",
          summary: `啟動時從 _user_metadata 自動還原 ${restored.life_stages} 個階段與 ${restored.people} 位人物（${restored.person_aliases} 個別名）`,
          details: { action: "restored_from_json", ...restored },
        });
      }
      return;
    }

    const reconciledParts: string[] = [];
    if (!diskStages.exists) {
      if (dbStages.length > 0) persistLifeStagesMetadata(ctx);
    } else if (
      diskStages.error ||
      hashLifeStagesCanonical(dbStages) !== hashLifeStagesCanonical(diskStages.items)
    ) {
      persistLifeStagesMetadata(ctx);
      reconciledParts.push(
        diskStages.error ? `life_stages.json 損毀已覆寫（${diskStages.error}）` : "life_stages.json 不一致已以資料庫為準重寫"
      );
    }

    if (!diskPeople.exists) {
      if (dbPeople.length > 0) persistPeopleMetadata(ctx);
    } else if (
      diskPeople.error ||
      hashPeopleCanonical(dbPeople) !== hashPeopleCanonical(diskPeople.items)
    ) {
      persistPeopleMetadata(ctx);
      reconciledParts.push(
        diskPeople.error ? `people.json 損毀已覆寫（${diskPeople.error}）` : "people.json 不一致已以資料庫為準重寫"
      );
    }

    if (reconciledParts.length > 0) {
      ctx.recordMaintenanceRun({
        task_type: "user_metadata_sync",
        status: "warning",
        summary: `啟動時發現 _user_metadata 與資料庫不一致，已以資料庫為準重寫：${reconciledParts.join("；")}`,
        details: {
          action: "reconciled_from_db",
          reasons: reconciledParts,
          life_stages_count: dbStages.length,
          people_count: dbPeople.length,
        },
      });
    }
  } catch {
    // Non-fatal if archive_dir is temporarily read-only
  }
}

/**
 * Audit-event signature fields in hash order. The events hash is computed
 * over a CANONICAL ordering of these fields, not DB id / JSONL append
 * order: same-second batch writes can land in different relative order in
 * the DB vs _audit_events.jsonl (verified on the 2026-12-19 backup: the
 * event multiset was identical, 15 rows differed only by position), and
 * that ordering noise must not read as content inconsistency. Chronology
 * is still compared via recorded_at/occurred_at inside each signature.
 */
export const AUDIT_EVENT_SIGNATURE_FIELDS = [
  "event_type",
  "occurred_at",
  "recorded_at",
  "last_seen_at",
  "platform",
  "account_id",
  "external_id",
  "conversation_title",
  "role",
  "speaker",
  "seq",
  "content_preview",
  "previous_content",
  "new_content",
] as const;

const AUDIT_EVENT_CANONICAL_ORDER = `
  ORDER BY e.recorded_at ASC, e.occurred_at ASC, e.event_type ASC,
           e.platform ASC, e.account_id ASC, external_id ASC,
           e.conversation_title ASC, e.role ASC, e.speaker ASC, e.seq ASC,
           e.last_seen_at ASC, e.content_preview ASC,
           e.previous_content ASC, e.new_content ASC`;

function auditEventSignature(e: Record<string, unknown>): string {
  return JSON.stringify([
    normalizeLoneSurrogates(String(e.event_type || "")),
    normalizeLoneSurrogates(String(e.occurred_at || "")),
    normalizeLoneSurrogates(String(e.recorded_at || "")),
    normalizeLoneSurrogates(String(e.last_seen_at || "")),
    normalizeLoneSurrogates(String(e.platform || "")),
    normalizeLoneSurrogates(String(e.account_id || "")),
    normalizeLoneSurrogates(String(e.external_id || "")),
    normalizeLoneSurrogates(String(e.conversation_title || "")),
    normalizeLoneSurrogates(String(e.role || "")),
    normalizeLoneSurrogates(String(e.speaker || "")),
    Number(e.seq ?? -1),
    normalizeLoneSurrogates(String(e.content_preview || "")),
    normalizeLoneSurrogates(String(e.previous_content || "")),
    normalizeLoneSurrogates(String(e.new_content || "")),
  ]);
}

function auditEventSignatureRows(ctx: StorageContext): string[] {
  const stmt = ctx.db.prepare(
    `SELECT e.event_type, e.occurred_at, e.recorded_at, e.last_seen_at,
            e.platform, e.account_id, COALESCE(c.external_id, '') AS external_id,
            e.conversation_title, e.role, e.speaker, e.seq,
            e.content_preview, e.previous_content, e.new_content
     FROM audit_events e
     LEFT JOIN conversations c ON c.id = e.conversation_id
     ${AUDIT_EVENT_CANONICAL_ORDER}`
  );
  const sigs: string[] = [];
  for (const e of stmt.iterate() as Iterable<Record<string, unknown>>) {
    sigs.push(auditEventSignature(e));
  }
  // Sort the normalized signature strings themselves: SQL ordering of raw
  // values can disagree with normalized values (NULL vs "", seq NULL vs
  // -1, lone surrogate vs U+FFFD) and reintroduce order sensitivity.
  sigs.sort();
  return sigs;
}

/**
 * First differing audit event between two DBs under canonical ordering,
 * as a short human-readable diagnostic (field names + truncated values),
 * or null when the event multisets are identical.
 */
export function firstAuditEventDifference(
  liveCtx: StorageContext,
  rebuiltCtx: StorageContext
): string | null {
  const live = auditEventSignatureRows(liveCtx);
  const rebuilt = auditEventSignatureRows(rebuiltCtx);
  const trunc = (v: unknown): string => {
    const s = String(v ?? "");
    return s.length > 60 ? `${s.slice(0, 60)}…（共 ${s.length} 字）` : s;
  };
  // Show the neighbourhood of the first differing character so two long
  // values with a shared prefix do not look identical after truncation.
  const diffSnippet = (a: unknown, b: unknown): [string, string] => {
    const sa = String(a ?? "");
    const sb = String(b ?? "");
    if (sa.length <= 60 && sb.length <= 60) return [sa, sb];
    let i = 0;
    while (i < Math.min(sa.length, sb.length) && sa[i] === sb[i]) i += 1;
    const from = Math.max(0, i - 20);
    const cut = (s: string) =>
      `${from > 0 ? "…" : ""}${s.slice(from, from + 60)}${from + 60 < s.length ? "…" : ""}（共 ${s.length} 字，第 ${i + 1} 字起不同）`;
    return [cut(sa), cut(sb)];
  };
  const n = Math.min(live.length, rebuilt.length);
  for (let i = 0; i < n; i += 1) {
    if (live[i] === rebuilt[i]) continue;
    const a = JSON.parse(live[i]) as unknown[];
    const b = JSON.parse(rebuilt[i]) as unknown[];
    const diffs: string[] = [];
    for (let j = 0; j < AUDIT_EVENT_SIGNATURE_FIELDS.length; j += 1) {
      if (a[j] !== b[j]) {
        const [sa, sb] = diffSnippet(a[j], b[j]);
        diffs.push(
          `${AUDIT_EVENT_SIGNATURE_FIELDS[j]}: live=${JSON.stringify(sa)} rebuilt=${JSON.stringify(sb)}`
        );
      }
    }
    return `canonical 排序第 ${i + 1} 筆事件不同（live 共 ${live.length} 筆、rebuilt 共 ${rebuilt.length} 筆）：${diffs.join("；")}`;
  }
  if (live.length !== rebuilt.length) {
    const longer = live.length > rebuilt.length ? live : rebuilt;
    const extra = JSON.parse(longer[n]) as unknown[];
    return `前 ${n} 筆相同，${live.length > rebuilt.length ? "live" : "rebuilt"} 多出事件（live 共 ${live.length} 筆、rebuilt 共 ${rebuilt.length} 筆），多出第一筆：${extra[0]} ${extra[2]} ${extra[4]}/${extra[5]}/${trunc(extra[6])} preview=${JSON.stringify(trunc(extra[11]))}`;
  }
  return null;
}

export interface RebuildComparisonSnapshot {
  active_conversations: number;
  deleted_conversations: number;
  active_messages: number;
  deleted_messages: number;
  total_events: number;
  events_hash: string;
  conversation_hashes: Record<string, string>;
  life_stages_count: number;
  life_stages_hash: string;
  people_count: number;
  person_aliases_count: number;
  people_hash: string;
}

/**
 * Content-fingerprint snapshot used by rebuild verification.
 *
 * Hashes are computed streaming: the exact same bytes the old
 * JSON.stringify(...) implementation hashed are fed to SHA-256 in chunks,
 * so hash values are unchanged while memory stays flat regardless of
 * conversation size. Rows are consumed via statement iterators instead of
 * .all() materialisation.
 *
 * The whole read runs inside one SQLite read transaction (when the caller
 * is not already in one) so the snapshot is a consistent as-of view even
 * while the live DB keeps receiving captures/merges.
 */
export function getRebuildComparisonSnapshot(
  ctx: StorageContext,
  onProgress?: (done: number, total: number) => void
): RebuildComparisonSnapshot {
  const ownTransaction = !ctx.db.isTransaction;
  if (ownTransaction) ctx.db.exec("BEGIN;");
  try {
    const convs = ctx.db
      .prepare(
        "SELECT id, platform, account_id, external_id, is_deleted FROM conversations ORDER BY id ASC"
      )
      .all() as Array<Record<string, unknown>>;

    let activeConversations = 0;
    let deletedConversations = 0;
    let activeMessages = 0;
    let deletedMessages = 0;
    const conversationHashes: Record<string, string> = Object.create(null);

    // Single pass over messages in (conversation_id, is_deleted, seq)
    // index order, finalising each conversation's streaming hash as its
    // group ends. The bytes fed to SHA-256 are exactly the old
    // JSON.stringify({is_deleted, active:[sig...], deleted:[sig...]}),
    // so hash values are unchanged.
    const jsonQuote = (value: string): string =>
      /["\\\u0000-\u001f\uD800-\uDFFF]/.test(value)
        ? JSON.stringify(value)
        : `"${value}"`;
    onProgress?.(0, convs.length);
    let convIdx = 0;
    let hash: ReturnType<typeof crypto.createHash> | null = null;
    let inDeleted = false;
    let firstInSection = true;
    const beginConv = (c: Record<string, unknown>) => {
      const isDel = Number(c.is_deleted || 0) === 1;
      if (isDel) deletedConversations += 1;
      else activeConversations += 1;
      hash = crypto.createHash("sha256");
      hash.update(`{"is_deleted":${isDel},"active":[`, "utf8");
      inDeleted = false;
      firstInSection = true;
    };
    const finishConv = (c: Record<string, unknown>) => {
      if (!hash) beginConv(c);
      if (!inDeleted) hash!.update('],"deleted":[', "utf8");
      hash!.update("]}", "utf8");
      const key = `${String(c.platform)}/${String(c.account_id)}/${String(c.external_id)}`;
      conversationHashes[key] = hash!.digest("hex").slice(0, 24);
      hash = null;
      convIdx += 1;
      if (convIdx % 100 === 0 || convIdx === convs.length) {
        onProgress?.(convIdx, convs.length);
      }
    };

    const msgStmt = ctx.db.prepare(
      `SELECT conversation_id, role, speaker, content_md, is_deleted
       FROM messages ORDER BY conversation_id ASC, is_deleted ASC, seq ASC`
    );
    for (const m of msgStmt.iterate() as Iterable<Record<string, unknown>>) {
      const msgConvId = Number(m.conversation_id);
      // Finalise conversations with no (more) messages before this group.
      while (convIdx < convs.length && Number(convs[convIdx].id) < msgConvId) {
        finishConv(convs[convIdx]);
      }
      if (convIdx >= convs.length) break;
      const conv = convs[convIdx];
      // Orphan message whose conversation row is gone: never attribute it
      // to the next conversation.
      if (Number(conv.id) !== msgConvId) continue;
      if (!hash) beginConv(conv);
      const convIsDel = Number(conv.is_deleted || 0) === 1;
      const msgDeleted = Number(m.is_deleted || 0) === 1;
      if (msgDeleted && !inDeleted) {
        hash!.update('],"deleted":[', "utf8");
        inDeleted = true;
        firstInSection = true;
      }
      if (msgDeleted) deletedMessages += 1;
      else if (!convIsDel) activeMessages += 1;
      if (!firstInSection) hash!.update(",", "utf8");
      firstInSection = false;
      const sig = `${String(m.role)}:${String(m.speaker)}:${String(m.content_md).trim()}`;
      hash!.update(jsonQuote(sig), "utf8");
    }
    while (convIdx < convs.length) {
      finishConv(convs[convIdx]);
    }

    // Hash JSON.stringify(eventSignatures) over canonically sorted
    // normalized signatures (see AUDIT_EVENT_SIGNATURE_FIELDS) so DB-id
    // vs JSONL-append ordering noise within the same second cannot
    // change the hash.
    const eventSigs = auditEventSignatureRows(ctx);
    const eventsHashObj = crypto.createHash("sha256");
    eventsHashObj.update("[", "utf8");
    let totalEvents = 0;
    for (const sig of eventSigs) {
      if (totalEvents > 0) eventsHashObj.update(",", "utf8");
      eventsHashObj.update(JSON.stringify(sig), "utf8");
      totalEvents += 1;
    }
    eventsHashObj.update("]", "utf8");
    const eventsHash = eventsHashObj.digest("hex").slice(0, 24);

    const lifeStages = exportLifeStagesForMetadata(ctx);
    const people = exportPeopleForMetadata(ctx);
    const personAliasesCount = people.reduce((acc, p) => acc + p.aliases.length, 0);

    const snapshot: RebuildComparisonSnapshot = {
      active_conversations: activeConversations,
      deleted_conversations: deletedConversations,
      active_messages: activeMessages,
      deleted_messages: deletedMessages,
      total_events: totalEvents,
      events_hash: eventsHash,
      conversation_hashes: conversationHashes,
      life_stages_count: lifeStages.length,
      life_stages_hash: hashLifeStagesCanonical(lifeStages),
      people_count: people.length,
      person_aliases_count: personAliasesCount,
      people_hash: hashPeopleCanonical(people),
    };
    if (ownTransaction) ctx.db.exec("COMMIT;");
    return snapshot;
  } catch (err) {
    if (ownTransaction) rollbackQuietly(ctx.db);
    throw err;
  }
}

export function recordRawImport(ctx: StorageContext, rec: Omit<RawImportRecord, "id">): RawImportRecord {
  const res = ctx.db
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

export function listRawImports(ctx: StorageContext, limit = 50): RawImportRecord[] {
  const rows = ctx.db
    .prepare("SELECT * FROM raw_imports ORDER BY id DESC LIMIT ?")
    .all(Math.max(1, Math.min(200, limit))) as Array<Record<string, unknown>>;
  return rows.map((r) => rowToRawImport(r));
}

export function getRawImport(ctx: StorageContext, id: number): RawImportRecord | null {
  const r = ctx.db.prepare("SELECT * FROM raw_imports WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  return r ? rowToRawImport(r) : null;
}

export function updateRawImportReparsed(
ctx: StorageContext,
  id: number,
  summary: {
    platform?: string;
    created_count: number;
    updated_count: number;
    unchanged_count: number;
    skipped_count: number;
  }
): RawImportRecord | null {
  const existing = ctx.getRawImport(id);
  if (!existing) return null;
  ctx.db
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
  return ctx.getRawImport(id);
}

/**
 * M6: Returns a map of vault_relpath -> expected sha256 from raw_imports for authoritative
 * verification & repair of `_imports_raw/` files.
 */
export function getRawImportsSha256Map(ctx: StorageContext): Map<string, string> {
  const rows = ctx.db
    .prepare("SELECT vault_relpath, sha256 FROM raw_imports WHERE vault_relpath != '' AND sha256 != ''")
    .all() as Array<{ vault_relpath?: string; sha256?: string }>;
  const map = new Map<string, string>();
  for (const r of rows) {
    const rel = String(r.vault_relpath || "").replace(/\\/g, "/");
    const sha = String(r.sha256 || "").trim().toLowerCase();
    if (rel && /^[a-f0-9]{64}$/.test(sha)) {
      map.set(rel, sha);
    }
  }
  return map;
}

/**
 * U3: Checks whether a raw archive file with the given SHA-256 has already been imported.
 */
export function hasRawImportSha256(ctx: StorageContext, sha256: string): boolean {
  const clean = String(sha256 || "").trim().toLowerCase();
  if (!clean) return false;
  const row = ctx.db
    .prepare("SELECT 1 AS found FROM raw_imports WHERE LOWER(sha256) = ? LIMIT 1")
    .get(clean) as { found?: number } | undefined;
  return Boolean(row?.found);
}

/**
 * M2: Lists conversation folder_relpath values optionally filtered by platform / account_id
 * for taking pre-change local snapshots before batch-rewriting operations.
 */
export function getConversationFolderRelpaths(ctx: StorageContext, filter?: { platform?: string; account_id?: string }): string[] {
  const conds: string[] = ["folder_relpath != ''"];
  const params: Array<string | number> = [];
  if (filter?.platform && filter.platform !== "auto") {
    conds.push("platform = ?");
    params.push(String(filter.platform).trim().toLowerCase());
  }
  if (filter?.account_id) {
    conds.push("account_id = ?");
    params.push(sanitizeAccountId(filter.account_id));
  }
  const rows = ctx.db
    .prepare(`SELECT DISTINCT folder_relpath FROM conversations WHERE ${conds.join(" AND ")}`)
    .all(...params) as Array<{ folder_relpath?: string }>;
  return rows.map((r) => String(r.folder_relpath || "")).filter(Boolean);
}

/**
 * S4: Records the latest connected Chrome extension version (persisted in adapter_events).
 */
export function recordExtensionVersion(ctx: StorageContext, version: string): void {
  const clean = String(version || "").trim().slice(0, 40);
  if (!clean || ctx.is_read_only) return;
  const latest = ctx.getLatestExtensionVersion();
  if (latest && latest.version === clean) {
    return;
  }
  ctx.recordAdapterEvent({
    platform: "extension",
    account_id: "default",
    event_type: "extension_version",
    message_count: 0,
    detail: clean,
  });
}

/**
 * S4: Returns the most recently observed Chrome extension version, or null if none recorded.
 */
export function getLatestExtensionVersion(ctx: StorageContext): { version: string; recorded_at: string } | null {
  const row = ctx.db
    .prepare(
      `SELECT detail, recorded_at FROM adapter_events
       WHERE event_type = 'extension_version' AND detail != ''
       ORDER BY id DESC LIMIT 1`
    )
    .get() as { detail?: string; recorded_at?: string } | undefined;
  if (!row?.detail) return null;
  return {
    version: String(row.detail),
    recorded_at: String(row.recorded_at || ""),
  };
}

// ==================== A1 & A4: Maintenance Runs ====================

export function recordMaintenanceRun(
ctx: StorageContext,input: {
  task_type: string;
  status: "ok" | "warning" | "error";
  summary: string;
  details?: unknown;
  ran_at?: string;
}): MaintenanceRunRecord {
  const ranAt = input.ran_at || utcNowIso();
  const res = ctx.db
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

export function getLatestMaintenanceRuns(ctx: StorageContext): Record<string, MaintenanceRunRecord> {
  const rows = ctx.db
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

export function listMaintenanceRuns(ctx: StorageContext, limit = 30): MaintenanceRunRecord[] {
  const rows = ctx.db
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

export function recordAdapterEvent(
ctx: StorageContext,input: {
  platform: string;
  account_id?: string;
  event_type: string;
  message_count?: number;
  url?: string;
  detail?: string;
}): void {
  const plat = (input.platform || "unknown").trim().toLowerCase().slice(0, 60);
  const acct = sanitizeAccountId(input.account_id);
  ctx.db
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

export function getCollectionHealth(
ctx: StorageContext,options?: {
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

  const convStats = ctx.db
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

  const weeklyRows = ctx.db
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

  const zeroRows = ctx.db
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
  const rawImportDates = ctx.db
    .prepare(
      `SELECT platform, MAX(imported_at) AS last_imp FROM raw_imports GROUP BY platform`
    )
    .all() as Array<Record<string, unknown>>;
  const convImportDates = ctx.db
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
