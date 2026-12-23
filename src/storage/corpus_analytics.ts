import { once } from "node:events";
import type { Writable } from "node:stream";
import { redactPrivacyText } from "../detectors.ts";
import type { JobProgressReport } from "../job_progress.ts";
import {
  isTimestampInTaipeiRange,
  isValidDateString,
  parseTimestampMs,
  toTaipeiDate,
  toTaipeiTime,
} from "../time.ts";
import type { StorageContext } from "./context.ts";
import { listIgnoredDuplicatePairs } from "./review.ts";
import { toStoredMessage } from "./row_mappers.ts";
import type {
  ChannelType,
  ConversationBranch,
  DeletedMessageRecord,
  LifeStageRecord,
  StoredMessage,
} from "./types.ts";
import {
  escapeSqlLike,
  firstPromptSimilarity,
  normalizeMessageForCompare,
  inferChannelType,
  matchMessageIndices,
  messageMatchKeys,
  parseIsoMs,
  parseJsonSafe,
  PLATFORM_LABELS,
  computeMsgHash,
  sanitizeAccountId,
  shortHash,
  unionTrailingPackaging,
  utcNowIso,
  rollbackQuietly,
} from "./utils.ts";

function buildCorpusRecordsForConversation(
ctx: StorageContext,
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
export async function streamCorpusJsonl(
ctx: StorageContext,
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
    onProgress?: JobProgressReport;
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
    const stage = ctx.getLifeStage(options.life_stage_id);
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
  const convPageStmt = ctx.db.prepare(
    `SELECT * FROM conversations WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC, id ASC LIMIT ? OFFSET ?`
  );
  const getMsgsStmt = ctx.db.prepare(
    "SELECT * FROM messages WHERE conversation_id = ? AND is_deleted = 0 ORDER BY seq ASC"
  );

  const thirdPartyNames = redactPrivacy ? ctx.getThirdPartyPrivacyNames() : [];
  const personPlaceholders = new Map<string, string>();
  const stages = ctx.listLifeStages();

  const totalConvs = Number(
    (
      ctx.db
        .prepare(`SELECT COUNT(*) AS n FROM conversations WHERE ${clauses.join(" AND ")}`)
        .get(...params) as Record<string, unknown>
    )?.n || 0
  );
  options?.onProgress?.({ phase: "匯出語料", done: 0, total: totalConvs });
  let offset = 0;
  let processedConvs = 0;
  let recordCount = 0;
  let excludedSensitiveCount = 0;

  while (true) {
    const convBatch = convPageStmt.all(...params, pageSize, offset) as Array<Record<string, unknown>>;
    if (convBatch.length === 0) break;

    for (const conv of convBatch) {
      const msgs = (getMsgsStmt.all(Number(conv.id)) as Array<Record<string, unknown>>).map(
        toStoredMessage
      );
      const built = buildCorpusRecordsForConversation(ctx, conv, msgs, {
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

    processedConvs += convBatch.length;
    options?.onProgress?.({ phase: "匯出語料", done: processedConvs, total: totalConvs });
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

export function exportCorpusJsonl(
ctx: StorageContext,options?: {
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
    const stage = ctx.getLifeStage(options.life_stage_id);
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

  const convs = ctx.db
    .prepare(`SELECT * FROM conversations WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC, id ASC`)
    .all(...params) as Array<Record<string, unknown>>;
  const getMsgs = ctx.db.prepare(
    "SELECT * FROM messages WHERE conversation_id = ? AND is_deleted = 0 ORDER BY seq ASC"
  );

  const thirdPartyNames = redactPrivacy ? ctx.getThirdPartyPrivacyNames() : [];
  const personPlaceholders = new Map<string, string>();
  const stages = ctx.listLifeStages();

  const lines: string[] = [];
  let excludedSensitiveCount = 0;

  for (const conv of convs) {
    const msgs = (getMsgs.all(Number(conv.id)) as Array<Record<string, unknown>>).map(toStoredMessage);
    const built = buildCorpusRecordsForConversation(ctx, conv, msgs, {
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

export interface ExternalConversationMeta {
  external_id: string;
  message_count: number;
  updated_at: string;
}

/**
 * Archived conversations for incremental sidebar batch backup. Returns
 * message_count/updated_at alongside the id so the extension can tell
 * "already archived and unchanged" apart from "continued elsewhere"
 * instead of skipping purely on id presence.
 */
export function listExternalConversationMeta(
  ctx: StorageContext,
  platform: string,
  accountId?: string
): ExternalConversationMeta[] {
  const platKey = (platform || "").trim().toLowerCase();
  if (!platKey) return [];
  const clauses = ["platform = ?", "is_deleted = 0"];
  const params: string[] = [platKey];
  if (accountId && accountId.trim()) {
    clauses.push("account_id = ?");
    params.push(sanitizeAccountId(accountId));
  }
  const rows = ctx.db
    .prepare(
      `SELECT external_id, message_count, updated_at FROM conversations
       WHERE ${clauses.join(" AND ")}
       ORDER BY updated_at DESC, id DESC`
    )
    .all(...params) as Array<{
    external_id?: string;
    message_count?: number;
    updated_at?: string;
  }>;
  return rows
    .filter((r) => Boolean(r.external_id))
    .map((r) => ({
      external_id: String(r.external_id),
      message_count: Number(r.message_count ?? 0),
      updated_at: String(r.updated_at || ""),
    }));
}

export function listExternalIds(ctx: StorageContext, platform: string, accountId?: string): string[] {
  return listExternalConversationMeta(ctx, platform, accountId).map((r) => r.external_id);
}

export function mergeConversations(
ctx: StorageContext,
  sourceId: number,
  targetId: number
): {
  target_id: number;
  source_id: number;
  merged_message_count: number;
  added_messages: number;
  tail_union_count: number;
} {
  if (ctx.is_read_only) throw new Error("ArchiveStorage is opened in read-only mode");
  if (sourceId === targetId) {
    throw new Error("來源與目標對話不可相同。");
  }
  const source = ctx.getConversation(sourceId);
  const target = ctx.getConversation(targetId);
  if (!source) throw new Error(`找不到來源對話 #${sourceId}`);
  if (!target) throw new Error(`找不到目標對話 #${targetId}`);

  // Pairing queues (multiset): each source message that duplicates an
  // existing one pairs with a specific combined message, so trailing
  // packaging lines can be unioned into the kept copy (date tail from
  // one capture + time tail from the other). Normalized keys
  // (punctuation/wrapper-insensitive) so a copy captured with
  // full-width punctuation or different markdown packaging is not
  // re-added as a duplicate. Short messages have no normalized key and
  // only dedupe on exact hash / platform id.
  const combined: StoredMessage[] = [];
  const byPlatformId = new Map<string, number[]>();
  const byHash = new Map<string, number[]>();
  const byNormalized = new Map<string, number[]>();
  const enqueue = (map: Map<string, number[]>, key: string, idx: number) => {
    const q = map.get(key) || [];
    q.push(idx);
    map.set(key, q);
  };
  const register = (m: StoredMessage, idx: number, platform: string) => {
    if (m.platform_msg_id) enqueue(byPlatformId, m.platform_msg_id, idx);
    enqueue(byHash, m.msg_hash, idx);
    const keys = messageMatchKeys({ ...m, platform });
    if (keys.normalized) enqueue(byNormalized, keys.normalized, idx);
  };
  for (const m of target.messages) {
    combined.push({ ...m });
    register(combined[combined.length - 1], combined.length - 1, target.platform);
  }

  let addedMessages = 0;
  let tailUnionCount = 0;
  const consumed = new Set<number>();
  for (const m of source.messages) {
    const keys = messageMatchKeys({ ...m, platform: source.platform });
    // Exact/normalized pairing first; platform-id-only pairing still
    // dedupes (existing behaviour) but never splices tails, since
    // content sameness is unproven there.
    let pairIdx: number | undefined;
    let provenSame = false;
    const takeFrom = (map: Map<string, number[]>, key: string | null) => {
      if (!key) return undefined;
      const q = map.get(key);
      if (!q) return undefined;
      // One combined message absorbs at most one duplicate copy
      // (multiset pairing); extra identical source copies are added.
      while (q.length > 0 && consumed.has(q[0])) q.shift();
      return q.length > 0 ? q.shift() : undefined;
    };
    pairIdx = takeFrom(byHash, m.msg_hash);
    if (pairIdx !== undefined) provenSame = true;
    if (pairIdx === undefined) {
      pairIdx = takeFrom(byNormalized, keys.normalized);
      if (pairIdx !== undefined) provenSame = true;
    }
    if (pairIdx === undefined && m.platform_msg_id) {
      pairIdx = takeFrom(byPlatformId, m.platform_msg_id);
    }
    if (pairIdx !== undefined) {
      consumed.add(pairIdx);
      if (provenSame) {
        const kept = combined[pairIdx];
        // Tail union only when both sides are the same platform; the
        // helper itself further restricts it to Google AI Mode, so a
        // non-google (or cross-platform) merge never splices tails and
        // messages differing only by a trailing time stay separate.
        const unioned = unionTrailingPackaging(
          kept.content_md,
          m.content_md,
          target.platform === source.platform ? target.platform : undefined
        );
        if (unioned !== kept.content_md) {
          kept.content_md = unioned;
          kept.msg_hash = computeMsgHash(kept);
          tailUnionCount += 1;
        }
      }
      continue;
    }
    // Added source messages are NOT registered for pairing: only
    // target messages absorb duplicates, so the result is the exact
    // multiset union max(count_target, count_source) and re-merge
    // is idempotent. Source-internal repeats stay as they were.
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

  ctx.db.exec("BEGIN IMMEDIATE;");
  try {
    ctx.db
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
    ctx.replaceConversationMessages(targetId, finalActive, finalDeleted);
    ctx.updateFts(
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
    ctx.db
      .prepare("UPDATE conversations SET is_deleted = 1, deleted_at = ? WHERE id = ?")
      .run(now, sourceId);
    ctx.db.exec("COMMIT;");
  } catch (err) {
    rollbackQuietly(ctx.db);
    throw err;
  }

  ctx.recordEvent({
    event_type: "conversation_merged",
    occurred_at: now,
    conversation_id: targetId,
    platform: target.platform,
    account_id: target.account_id,
    conversation_title: target.title,
    content_preview: `已合併來源對話 #${sourceId}（${source.title}），新增 ${addedMessages} 則訊息${tailUnionCount > 0 ? `，時間尾巴聯集 ${tailUnionCount} 則` : ""}`,
  });
  ctx.recordEvent({
    event_type: "conversation_deleted",
    occurred_at: now,
    conversation_id: sourceId,
    platform: source.platform,
    account_id: source.account_id,
    conversation_title: source.title,
    content_preview: `已合併至目標對話 #${targetId}（${target.title}）並軟刪除`,
  });

  ctx.writeFiles({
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
  ctx.writeFiles({ ...source, is_deleted: true, deleted_at: now });

  return {
    target_id: targetId,
    source_id: sourceId,
    merged_message_count: finalActive.length,
    added_messages: addedMessages,
    tail_union_count: tailUnionCount,
  };
}

// ==================== P3-5: Duplicate / Similar Conversation Detection & Linking ====================

export function linkRelatedConversations(ctx: StorageContext, idA: number, idB: number): { id_a: number; id_b: number; related_a: number[]; related_b: number[] } {
  if (ctx.is_read_only) throw new Error("ArchiveStorage is opened in read-only mode");
  if (idA === idB) throw new Error("無法將對話與自身關聯。");
  const rowA = ctx.db
    .prepare("SELECT id, related_conversation_ids_json FROM conversations WHERE id = ?")
    .get(idA) as Record<string, unknown> | undefined;
  const rowB = ctx.db
    .prepare("SELECT id, related_conversation_ids_json FROM conversations WHERE id = ?")
    .get(idB) as Record<string, unknown> | undefined;
  if (!rowA || !rowB) throw new Error("找不到指定的對話。");

  const setA = new Set<number>(parseJsonSafe<number[]>(rowA.related_conversation_ids_json, []));
  const setB = new Set<number>(parseJsonSafe<number[]>(rowB.related_conversation_ids_json, []));
  setA.add(idB);
  setB.add(idA);
  const listA = Array.from(setA).sort((x, y) => x - y);
  const listB = Array.from(setB).sort((x, y) => x - y);

  ctx.db.exec("BEGIN IMMEDIATE;");
  try {
    ctx.db
      .prepare("UPDATE conversations SET related_conversation_ids_json = ? WHERE id = ?")
      .run(JSON.stringify(listA), idA);
    ctx.db
      .prepare("UPDATE conversations SET related_conversation_ids_json = ? WHERE id = ?")
      .run(JSON.stringify(listB), idB);
    ctx.db.exec("COMMIT;");
  } catch (err) {
    rollbackQuietly(ctx.db);
    throw err;
  }

  return { id_a: idA, id_b: idB, related_a: listA, related_b: listB };
}

export interface DuplicateSubsetInfo {
  subset_id: number;
  superset_id: number;
  subset_message_count: number;
  superset_message_count: number;
}

export function findDuplicateOrSimilarConversations(ctx: StorageContext, limit = 40): Array<{
  reason: string;
  /** Legacy field: first-prompt similarity (NOT whole-content similarity). */
  similarity: number;
  title_same: boolean;
  first_prompt_similarity: number | null;
  /**
   * Set when one conversation's messages are entirely contained in the
   * other (exact/normalized message multiset subset), e.g. a resumed
   * Codex session whose
   * new rollout file replayed the old history. Detection only — merging
   * stays a manual decision in the review UI.
   */
  subset: DuplicateSubsetInfo | null;
  /** Same platform and same non-empty external_id. */
  same_external_id: boolean;
  /** Both rows carry the same account_id. */
  account_same: boolean;
  conversations: Array<{
    id: number;
    platform: string;
    account_id: string;
    external_id: string;
    title: string;
    message_count: number;
    created_at: string;
    updated_at: string;
  }>;
}> {
  const convs = ctx.db
    .prepare(
      `SELECT c.id, c.platform, c.account_id, c.external_id, c.title, c.message_count, c.created_at, c.updated_at,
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

  const items = convs.map((c) => {
    const title = String(c.title || "");
    const firstMsg = String(c.first_user_msg || "").slice(0, 240);
    return {
      id: Number(c.id),
      platform: String(c.platform),
      account_id: String(c.account_id || "").trim() || "default",
      external_id: String(c.external_id || "").trim(),
      title,
      message_count: Number(c.message_count || 0),
      created_at: String(c.created_at || ""),
      updated_at: String(c.updated_at || ""),
      normTitle: normalize(normalizeMessageForCompare(title, String(c.platform))),
      firstMsg,
    };
  });

  const results: Array<{
    reason: string;
    similarity: number;
    title_same: boolean;
    first_prompt_similarity: number | null;
    subset: DuplicateSubsetInfo | null;
    same_external_id: boolean;
    account_same: boolean;
    conversations: Array<{
      id: number;
      platform: string;
      account_id: string;
      external_id: string;
      title: string;
      message_count: number;
      created_at: string;
      updated_at: string;
    }>;
  }> = [];
  const seenPairs = new Set<string>();
  const ignoredPairs = listIgnoredDuplicatePairs(ctx);

  // Message match keys, loaded lazily only for candidate pairs and
  // cached per conversation so repeated pairings (one long session vs
  // many short ones) do not re-query. Matching is exact first, then
  // normalized (punctuation/wrapper-insensitive), so a copy captured
  // with full-width punctuation still counts as contained.
  const keyCache = new Map<
    number,
    { keys: ReturnType<typeof messageMatchKeys>[]; total: number; unmatchable: number }
  >();
  const msgStmt = ctx.db.prepare(
    `SELECT role, content_md, attachments_json FROM messages
     WHERE conversation_id = ? AND is_deleted = 0 ORDER BY seq ASC`
  );
  const loadKeys = (convId: number, platform: string) => {
    let entry = keyCache.get(convId);
    if (entry) return entry;
    const rows = msgStmt.all(convId) as Array<Record<string, unknown>>;
    const keys = rows.map((r) => {
      let attSig = "";
      try {
        const atts = JSON.parse(String(r.attachments_json || "[]")) as Array<
          Record<string, unknown>
        >;
        attSig = (Array.isArray(atts) ? atts : [])
          .map((a) => String(a?.sha256 || a?.relpath || ""))
          .filter(Boolean)
          .sort()
          .join(",");
      } catch {
        attSig = "";
      }
      return messageMatchKeys({
        role: String(r.role || ""),
        content_md: String(r.content_md || ""),
        attachment_signature: attSig,
        platform,
      });
    });
    entry = {
      keys,
      total: keys.length,
      unmatchable: keys.filter((k) => !k.matchable).length,
    };
    keyCache.set(convId, entry);
    return entry;
  };
  const isSubsetOf = (
    small: ReturnType<typeof loadKeys>,
    big: ReturnType<typeof loadKeys>
  ): boolean => {
    // Empty messages without attachments cannot be proven contained.
    if (small.unmatchable > 0) return false;
    if (small.total === 0 || small.total > big.total) return false;
    return matchMessageIndices(small.keys, big.keys).size === small.total;
  };
  const detectSubset = (
    a: (typeof items)[number],
    b: (typeof items)[number]
  ): DuplicateSubsetInfo | null => {
    const ka = loadKeys(a.id, a.platform);
    const kb = loadKeys(b.id, b.platform);
    if (ka.total === 0 || kb.total === 0) return null;
    if (isSubsetOf(ka, kb) && (ka.total < kb.total || a.id < b.id)) {
      return {
        subset_id: a.id,
        superset_id: b.id,
        subset_message_count: ka.total,
        superset_message_count: kb.total,
      };
    }
    if (isSubsetOf(kb, ka)) {
      return {
        subset_id: b.id,
        superset_id: a.id,
        subset_message_count: kb.total,
        superset_message_count: ka.total,
      };
    }
    return null;
  };

  // Collect every candidate before applying `limit` so subset pairs can be
  // sorted to the front instead of being crowded out by title collisions.
  for (let i = 0; i < items.length; i += 1) {
    const a = items[i];
    for (let j = i + 1; j < items.length; j += 1) {
      const b = items[j];
      const pairKey = `${Math.min(a.id, b.id)}:${Math.max(a.id, b.id)}`;
      if (seenPairs.has(pairKey)) continue;
      if (ignoredPairs.has(pairKey)) continue;

      const titleSame = Boolean(
        a.normTitle && a.normTitle.length >= 6 && a.normTitle === b.normTitle
      );
      const promptSim = firstPromptSimilarity(a.firstMsg, b.firstMsg, a.platform, b.platform);
      const sameExternalId = Boolean(
        a.platform === b.platform && a.external_id && a.external_id === b.external_id
      );
      const accountSame = a.account_id === b.account_id;
      // Account drift: same conversation captured once as "default"
      // and once under the real account id (or two drifted ids).
      const accountDrift = sameExternalId && !accountSame;
      let reason = "";
      // Honest similarity: never report title equality as 100% content
      // similarity. `similarity` is the first-prompt similarity (0 when
      // unknown); use compare API for whole-content same rate.
      let sim = promptSim ?? 0;
      if (accountDrift) {
        reason = "同一編號、帳號不同，疑似帳號飄移重複";
      } else if (titleSame) {
        reason = a.platform === b.platform ? "同平台標題完全相同" : "跨平台標題完全相同";
      } else if (promptSim !== null && promptSim >= 0.72) {
        reason = a.platform === b.platform ? "首則提問高度相似" : "跨平台重複提問";
        sim = promptSim;
      }
      if (reason) {
        seenPairs.add(pairKey);
        const subset = detectSubset(a, b);
        if (subset && accountDrift) {
          reason = "子集重複（同一編號、帳號不同，疑似帳號飄移）";
        } else if (subset) {
          reason =
            subset.subset_message_count === subset.superset_message_count
              ? "子集重複（內容完全相同）"
              : "子集重複";
        }
        // Order subset pairs superset-first so the compare view's
        // "merge right into left" adds 0 messages.
        const ordered =
          subset && subset.superset_id === b.id ? [b, a] : [a, b];
        results.push({
          reason,
          similarity: sim,
          title_same: titleSame,
          first_prompt_similarity: promptSim,
          subset,
          same_external_id: sameExternalId,
          account_same: accountSame,
          conversations: ordered.map((c) => ({
            id: c.id,
            platform: c.platform,
            account_id: c.account_id,
            external_id: c.external_id,
            title: c.title,
            message_count: c.message_count,
            created_at: c.created_at,
            updated_at: c.updated_at,
          })),
        });
      }
    }
  }

  const driftScore = (r: (typeof results)[number]) =>
    r.same_external_id && !r.account_same ? 1 : 0;
  return results
    .sort(
      (x, y) =>
        // Account-drift subsets first (near-certain duplicates),
        // then other subsets, then drift without subset evidence.
        driftScore(y) * (y.subset ? 2 : 1) - driftScore(x) * (x.subset ? 2 : 1) ||
        Number(Boolean(y.subset)) - Number(Boolean(x.subset)) ||
        Number(y.title_same) - Number(x.title_same) ||
        y.similarity - x.similarity
    )
    .slice(0, Math.max(0, limit));
}

// ==================== P3-2: Asset Text / OCR Indexing ====================

export function listPendingOcrAssets(ctx: StorageContext, limit = 50): Array<{
  sha256: string;
  relpath: string;
  stored_mime: string;
  size_bytes: number;
}> {
  const rows = ctx.db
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

export function updateAssetOcr(ctx: StorageContext, sha256: string, ocrText: string, status: string): number {
  const cleanText = String(ocrText || "").trim().slice(0, 120_000);
  ctx.db
    .prepare("UPDATE assets SET ocr_text = ?, ocr_status = ? WHERE sha256 = ?")
    .run(cleanText, status, sha256);

  if (!cleanText) return 0;

  // Refresh FTS5 for any conversations referencing this asset
  const likePat = `%${escapeSqlLike(sha256)}%`;
  const convRows = ctx.db
    .prepare(
      `SELECT DISTINCT conversation_id
       FROM messages
       WHERE attachments_json LIKE ? ESCAPE '\\'`
    )
    .all(likePat) as Array<{ conversation_id: number }>;

  let refreshed = 0;
  for (const row of convRows) {
    const conv = ctx.getConversation(Number(row.conversation_id));
    if (!conv) continue;
    ctx.updateFts(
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

export function saveConversationEmbedding(
ctx: StorageContext,input: {
  conversation_id: number;
  model: string;
  vector: number[];
  content_hash: string;
}): void {
  ctx.db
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

export function listConversationEmbeddings(ctx: StorageContext, model?: string): Array<{
  conversation_id: number;
  model: string;
  vector: number[];
  content_hash: string;
}> {
  const rows = model
    ? (ctx.db
        .prepare(
          `SELECT e.conversation_id, e.model, e.vector_json, e.content_hash
           FROM conversation_embeddings e
           JOIN conversations c ON c.id = e.conversation_id
           WHERE c.is_deleted = 0 AND e.model = ?`
        )
        .all(model) as Array<Record<string, unknown>>)
    : (ctx.db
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

export function listConversationsForEmbedding(
ctx: StorageContext,
  model: string,
  limit = 200
): Array<{ id: number; title: string; content_hash: string; text: string }> {
  const rows = ctx.db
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

  const getMsgs = ctx.db.prepare(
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

export function listAllConversationIndexEntries(ctx: StorageContext): Array<{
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
  const rows = ctx.db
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

export function getAnalytics(ctx: StorageContext, options?: { start_date?: string; end_date?: string }): {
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

  const totalsRow = ctx.db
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

  const dayRows = ctx.db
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

  const platRows = ctx.db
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

  const modelRows = ctx.db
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
  const tsRows = ctx.db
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
