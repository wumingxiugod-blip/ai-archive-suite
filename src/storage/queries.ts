import fs from "node:fs";
import path from "node:path";
import { sanitizeBranches, sanitizeModelParams } from "../detectors.ts";
import { ARCHIVE_SCHEMA_VERSION } from "../schema_doc.ts";
import { isValidDateString, toTaipeiDate } from "../time.ts";
import type { StorageContext } from "./context.ts";
import { rowToAuditEvent, toDeletedMessage, toStoredMessage } from "./row_mappers.ts";
import type {
  AuditEvent,
  AuditEventType,
  ChannelType,
  ConversationBranch,
  ConversationSummary,
  IntegrityCheckResult,
  StoredConversation,
} from "./types.ts";
import {
  ACTIVITY_PLATFORMS,
  buildSafeLikeSnippet,
  escapeSqlLike,
  inferChannelType,
  NOTES_PLATFORMS,
  parseJsonSafe,
  renderSafeSnippetHtml,
  sanitizeExternalUrl,
  SNIPPET_MARK_END,
  SNIPPET_MARK_START,
  SOCIAL_PLATFORMS,
  stripSnippetSentinels,
} from "./utils.ts";

export function listConversations(
ctx: StorageContext,options: {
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
    const stage = ctx.getLifeStage(options.life_stage_id);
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
        const cntRow = ctx.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM conversations_fts JOIN conversations c ON c.id = conversations_fts.conversation_id ${where}`
          )
          .get(...params) as Record<string, unknown>;
        total = Number(cntRow?.cnt || 0);
        if (total > 0) {
          rows = ctx.db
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
        const cntRow = ctx.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM conversations_fts_trigram JOIN conversations c ON c.id = conversations_fts_trigram.conversation_id ${where}`
          )
          .get(...params) as Record<string, unknown>;
        total = Number(cntRow?.cnt || 0);
        if (total > 0) {
          rows = ctx.db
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
      const cntRow = ctx.db
        .prepare(`SELECT COUNT(*) AS cnt FROM conversations c ${where}`)
        .get(...params) as Record<string, unknown>;
      total = Number(cntRow?.cnt || 0);
      if (total > 0) {
        rows = ctx.db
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
    const cntRow = ctx.db
      .prepare(`SELECT COUNT(*) AS cnt FROM conversations c ${where}`)
      .get(...params) as Record<string, unknown>;
    total = Number(cntRow?.cnt || 0);
    rows = ctx.db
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

export function getConversation(
ctx: StorageContext,
  convId: number,
  options?: { eventsLimit?: number; eventsOffset?: number }
): (StoredConversation & {
  events: AuditEvent[];
  events_total: number;
  events_has_more: boolean;
}) | null {
  const conv = ctx.db
    .prepare("SELECT * FROM conversations WHERE id = ?")
    .get(convId) as Record<string, unknown> | undefined;
  if (!conv) return null;

  const eventsLimit = Math.max(1, Math.min(2000, options?.eventsLimit ?? 200));
  const eventsOffset = Math.max(0, options?.eventsOffset ?? 0);

  const activeRows = ctx.db
    .prepare("SELECT * FROM messages WHERE conversation_id = ? AND is_deleted = 0 ORDER BY seq ASC")
    .all(convId) as Array<Record<string, unknown>>;
  const deletedRows = ctx.db
    .prepare(
      "SELECT * FROM messages WHERE conversation_id = ? AND is_deleted = 1 ORDER BY deleted_at ASC, seq ASC"
    )
    .all(convId) as Array<Record<string, unknown>>;
  const eventCountRow = ctx.db
    .prepare("SELECT COUNT(*) AS cnt FROM audit_events WHERE conversation_id = ?")
    .get(convId) as Record<string, unknown>;
  const eventsTotal = Number(eventCountRow?.cnt || 0);
  const eventRows = ctx.db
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
    events: eventRows.map((r) => rowToAuditEvent(r)),
    events_total: eventsTotal,
    events_has_more: eventsOffset + eventRows.length < eventsTotal,
  };
}

export function listEvents(
ctx: StorageContext,options?: {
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

  const cntRow = ctx.db
    .prepare(`SELECT COUNT(*) AS cnt FROM audit_events ${where}`)
    .get(...params) as Record<string, unknown>;
  const rows = ctx.db
    .prepare(`SELECT * FROM audit_events ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset) as Array<Record<string, unknown>>;

  return {
    items: rows.map((r) => rowToAuditEvent(r)),
    total: Number(cntRow?.cnt || 0),
    limit,
    offset,
    has_more: offset + rows.length < Number(cntRow?.cnt || 0),
  };
}

export function exportEventsJsonl(
ctx: StorageContext,options?: {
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
  const stmt = ctx.db.prepare(
    `SELECT * FROM audit_events ${where} ORDER BY id ASC LIMIT ? OFFSET ?`
  );

  const lines: string[] = [];
  let offset = 0;
  while (true) {
    const batch = stmt.all(...params, pageSize, offset) as Array<Record<string, unknown>>;
    if (batch.length === 0) break;
    for (const row of batch) {
      lines.push(JSON.stringify(rowToAuditEvent(row)));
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

export function getStats(ctx: StorageContext): {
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
  const convCounts = ctx.db
    .prepare(
      `SELECT
         SUM(CASE WHEN is_deleted = 0 THEN 1 ELSE 0 END) AS active_cnt,
         SUM(CASE WHEN is_deleted = 1 THEN 1 ELSE 0 END) AS del_cnt,
         SUM(CASE WHEN is_deleted = 0 AND has_sensitive = 1 THEN 1 ELSE 0 END) AS sens_cnt
       FROM conversations`
    )
    .get() as Record<string, unknown>;
  const convRows = ctx.db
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

  const msgGroupRows = ctx.db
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
  const delMsgRow = ctx.db
    .prepare("SELECT COUNT(*) AS cnt FROM messages WHERE is_deleted = 1")
    .get() as Record<string, unknown>;
  const delMsgs = Number(delMsgRow?.cnt || 0);

  const selfGroupRows = ctx.db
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
  const eventCount = ctx.db
    .prepare("SELECT COUNT(*) AS cnt FROM audit_events")
    .get() as Record<string, unknown>;
  const assetRow = ctx.db
    .prepare("SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS total_bytes FROM assets")
    .get() as Record<string, unknown>;
  const byPlatformRows = ctx.db
    .prepare(
      `SELECT platform, COUNT(*) AS cnt, SUM(message_count) AS msgs,
              MAX(COALESCE(NULLIF(last_seen_at, ''), updated_at)) AS last_collected_at
       FROM conversations
       WHERE is_deleted = 0
       GROUP BY platform
       ORDER BY cnt DESC`
    )
    .all() as Array<Record<string, unknown>>;
  const accountRows = ctx.db
    .prepare("SELECT DISTINCT account_id FROM conversations ORDER BY account_id ASC")
    .all() as Array<Record<string, unknown>>;

  let dbSize = 0;
  try {
    dbSize = fs.statSync(ctx.db_path).size;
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
    integrity: ctx.lastIntegrityCheck,
    archive_dir: ctx.archive_dir,
    db_path: ctx.db_path,
    by_platform: byPlatformRows.map((r) => ({
      platform: String(r.platform),
      cnt: Number(r.cnt || 0),
      msgs: Number(r.msgs || 0),
      last_collected_at: String(r.last_collected_at || ""),
    })),
    accounts: accountRows.map((r) => String(r.account_id || "default")),
  };
}
