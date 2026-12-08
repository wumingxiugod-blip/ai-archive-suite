import {
  isTimestampInTaipeiRange,
  isValidDateString,
  parseTimestampMs,
  toTaipeiDate,
  toTaipeiTime,
  todayTaipei,
} from "../time.ts";
import type { StorageContext } from "./context.ts";
import type {
  ChannelType,
  LifeStageRecord,
  StoredAttachmentMeta,
  TimelineDaySummary,
  TimelineMessageItem,
} from "./types.ts";
import { inferChannelType, parseJsonSafe, PLATFORM_LABELS } from "./utils.ts";

export function countTimelineDays(
ctx: StorageContext,options?: {
  start_date?: string;
  end_date?: string;
  platform?: string;
  account_id?: string;
}): number {
  const clauses = ["m.is_deleted = 0", "c.is_deleted = 0", "m.taipei_date != ''", "m.taipei_date != '0000-00-00'"];
  const params: Array<string | number> = [];
  if (options?.platform) {
    clauses.push("c.platform = ?");
    params.push(options.platform);
  }
  if (options?.account_id) {
    clauses.push("c.account_id = ?");
    params.push(options.account_id);
  }
  if (options?.start_date && isValidDateString(options.start_date)) {
    clauses.push("m.taipei_date >= ?");
    params.push(options.start_date);
  }
  if (options?.end_date && isValidDateString(options.end_date)) {
    clauses.push("m.taipei_date <= ?");
    params.push(options.end_date);
  }
  const row = ctx.db
    .prepare(
      `SELECT COUNT(DISTINCT m.taipei_date) AS cnt
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE ${clauses.join(" AND ")}`
    )
    .get(...params) as Record<string, unknown>;
  return Number(row?.cnt || 0);
}

export function listTimelineDays(
ctx: StorageContext,options?: {
  start_date?: string;
  end_date?: string;
  platform?: string;
  account_id?: string;
  limit?: number;
  offset?: number;
}): TimelineDaySummary[] {
  const clauses = ["m.is_deleted = 0", "c.is_deleted = 0", "m.taipei_date != ''", "m.taipei_date != '0000-00-00'"];
  const params: Array<string | number> = [];
  if (options?.platform) {
    clauses.push("c.platform = ?");
    params.push(options.platform);
  }
  if (options?.account_id) {
    clauses.push("c.account_id = ?");
    params.push(options.account_id);
  }
  if (options?.start_date && isValidDateString(options.start_date)) {
    clauses.push("m.taipei_date >= ?");
    params.push(options.start_date);
  }
  if (options?.end_date && isValidDateString(options.end_date)) {
    clauses.push("m.taipei_date <= ?");
    params.push(options.end_date);
  }

  const stages = ctx.listLifeStages();
  const limit = Math.max(1, Math.min(1000, options?.limit ?? 365));
  const offset = Math.max(0, options?.offset ?? 0);

  const rows = ctx.db
    .prepare(
      `SELECT m.taipei_date AS day_date,
              COUNT(*) AS message_count,
              SUM(CASE WHEN m.timestamp_source = 'captured' THEN 1 ELSE 0 END) AS captured_count,
              GROUP_CONCAT(DISTINCT c.platform) AS platforms_csv
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE ${clauses.join(" AND ")}
       GROUP BY m.taipei_date
       ORDER BY m.taipei_date DESC
       LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset) as Array<Record<string, unknown>>;

  return rows.map((r) => {
    const date = String(r.day_date || "");
    const platforms = String(r.platforms_csv || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .sort();
    return {
      date,
      message_count: Number(r.message_count || 0),
      captured_count: Number(r.captured_count || 0),
      platforms,
      life_stages: stages
        .filter((s) => date >= s.start_date && date <= s.end_date)
        .map((s) => ({ id: s.id, name: s.name, color: s.color })),
    };
  });
}

export function getTimelineMessages(
ctx: StorageContext,options: {
  date?: string;
  start_date?: string;
  end_date?: string;
  platform?: string;
  account_id?: string;
  limit?: number;
  offset?: number;
}): {
  start_date: string;
  end_date: string;
  total: number;
  captured_count: number;
  life_stages: LifeStageRecord[];
  items: TimelineMessageItem[];
} {
  const startDate =
    options.date && isValidDateString(options.date)
      ? options.date
      : options.start_date && isValidDateString(options.start_date)
        ? options.start_date
        : "";
  const endDate =
    options.date && isValidDateString(options.date)
      ? options.date
      : options.end_date && isValidDateString(options.end_date)
        ? options.end_date
        : startDate;

  const clauses = ["m.is_deleted = 0", "c.is_deleted = 0", "m.taipei_date != ''", "m.taipei_date != '0000-00-00'"];
  const params: Array<string | number> = [];
  if (options.platform) {
    clauses.push("c.platform = ?");
    params.push(options.platform);
  }
  if (options.account_id) {
    clauses.push("c.account_id = ?");
    params.push(options.account_id);
  }
  if (startDate) {
    clauses.push("m.taipei_date >= ?");
    params.push(startDate);
  }
  if (endDate) {
    clauses.push("m.taipei_date <= ?");
    params.push(endDate);
  }

  const whereSql = clauses.join(" AND ");
  const totalsRow = ctx.db
    .prepare(
      `SELECT COUNT(*) AS cnt,
              SUM(CASE WHEN m.timestamp_source = 'captured' THEN 1 ELSE 0 END) AS cap_cnt
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE ${whereSql}`
    )
    .get(...params) as Record<string, unknown>;
  const total = Number(totalsRow?.cnt || 0);
  const capturedCount = Number(totalsRow?.cap_cnt || 0);

  // Build person alias lookup map
  const personLookup = new Map<string, { id: number; name: string; note: string }>();
  for (const person of ctx.listPeople()) {
    for (const al of person.aliases) {
      personLookup.set(`${al.platform}::${al.speaker_name}`, {
        id: person.id,
        name: person.display_name,
        note: person.note,
      });
    }
  }

  const limit = Math.max(1, Math.min(2000, options.limit ?? 500));
  const offset = Math.max(0, options.offset ?? 0);

  const rows =
    total > 0
      ? (ctx.db
          .prepare(
            `SELECT m.*, c.platform, c.account_id, c.title AS conversation_title, c.created_at AS conv_created_at
             FROM messages m
             JOIN conversations c ON c.id = m.conversation_id
             WHERE ${whereSql}
             ORDER BY COALESCE(unixepoch(COALESCE(NULLIF(m.created_at, ''), m.first_seen_at), 'subsec'), 0) ASC, COALESCE(NULLIF(m.created_at, ''), m.first_seen_at) ASC, m.conversation_id ASC, m.seq ASC
             LIMIT ? OFFSET ?`
          )
          .all(...params, limit, offset) as Array<Record<string, unknown>>)
      : [];

  const items: TimelineMessageItem[] = rows.map((r) => {
    const effTs = String(r.created_at || r.first_seen_at || r.conv_created_at || "");
    const tDate = String(r.taipei_date || "") || toTaipeiDate(effTs);
    const plat = String(r.platform);
    const speaker = String(r.speaker || "");
    const person = speaker ? personLookup.get(`${plat}::${speaker}`) : undefined;
    const tsSource: "source" | "captured" = r.timestamp_source === "captured" ? "captured" : "source";
    const sensitiveTags = parseJsonSafe<string[]>(r.sensitive_tags_json, []).filter(Boolean);
    return {
      id: Number(r.id),
      conversation_id: Number(r.conversation_id),
      conversation_title: String(r.conversation_title),
      platform: plat,
      account_id: String(r.account_id || "default"),
      channel_type: inferChannelType(plat),
      seq: Number(r.seq || 0),
      role: String(r.role || "assistant"),
      speaker,
      ...(person ? { person_id: person.id, person_name: person.name, person_note: person.note } : {}),
      content_md: String(r.content_md || ""),
      created_at: effTs,
      first_seen_at: String(r.first_seen_at || effTs),
      taipei_date: tDate,
      taipei_time: toTaipeiTime(effTs),
      timestamp_source: tsSource,
      ...(r.model_name ? { model_name: String(r.model_name) } : {}),
      ...(sensitiveTags.length > 0 ? { sensitive_tags: sensitiveTags } : {}),
      attachments: parseJsonSafe<StoredAttachmentMeta[]>(r.attachments_json, []),
    };
  });

  items.sort((a, b) => {
    const am = parseTimestampMs(a.created_at) ?? 0;
    const bm = parseTimestampMs(b.created_at) ?? 0;
    return am - bm || a.conversation_id - b.conversation_id || a.seq - b.seq;
  });

  const stages = ctx.listLifeStages().filter((s) => {
    if (!startDate && !endDate) return true;
    const effStart = startDate || "0000-01-01";
    const effEnd = endDate || "9999-12-31";
    return s.start_date <= effEnd && s.end_date >= effStart;
  });

  return {
    start_date: startDate,
    end_date: endDate,
    total,
    captured_count: capturedCount,
    life_stages: stages,
    items,
  };
}

export function getOnThisDayMemories(ctx: StorageContext, dateStr?: string): {
  date: string;
  month_day: string;
  is_leap_day: boolean;
  years: Array<{
    year: number;
    years_ago: number;
    taipei_date: string;
    conversation_count: number;
    message_count: number;
    conversations: Array<{
      id: number;
      title: string;
      platform: string;
      platform_label: string;
      account_id: string;
      taipei_date: string;
      message_count: number;
      has_uncertain_timestamps: boolean;
      previews: Array<{
        role: string;
        speaker: string;
        snippet: string;
        created_at: string;
        timestamp_source: string;
        time_uncertain: boolean;
      }>;
    }>;
  }>;
} {
  const targetDate = isValidDateString(String(dateStr || "").trim())
    ? String(dateStr).trim()
    : todayTaipei();
  const targetYear = Number(targetDate.slice(0, 4));
  const monthDay = targetDate.slice(5, 10); // MM-DD
  const isLeapDay = monthDay === "02-29";

  const rows = ctx.db
    .prepare(
      `SELECT m.conversation_id,
              m.taipei_date,
              m.role,
              m.speaker,
              m.content_md,
              COALESCE(NULLIF(m.created_at, ''), m.first_seen_at) AS eff_ts,
              COALESCE(m.timestamp_source, 'exact') AS timestamp_source,
              c.title,
              c.platform,
              c.account_id
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE m.is_deleted = 0
         AND c.is_deleted = 0
         AND m.taipei_date != ''
         AND substr(m.taipei_date, 6, 5) = ?
         AND CAST(substr(m.taipei_date, 1, 4) AS INTEGER) < ?
       ORDER BY m.taipei_date DESC, m.conversation_id ASC, m.seq ASC`
    )
    .all(monthDay, targetYear) as Array<Record<string, unknown>>;

  const byYear = new Map<
    number,
    Map<
      number,
      {
        id: number;
        title: string;
        platform: string;
        platform_label: string;
        account_id: string;
        taipei_date: string;
        message_count: number;
        has_uncertain_timestamps: boolean;
        previews: Array<{
          role: string;
          speaker: string;
          snippet: string;
          created_at: string;
          timestamp_source: string;
          time_uncertain: boolean;
        }>;
      }
    >
  >();

  for (const r of rows) {
    const td = String(r.taipei_date || "");
    const yr = Number(td.slice(0, 4));
    if (!Number.isInteger(yr) || yr >= targetYear) continue;
    let yearConvs = byYear.get(yr);
    if (!yearConvs) {
      yearConvs = new Map();
      byYear.set(yr, yearConvs);
    }
    const convId = Number(r.conversation_id);
    const tsSource = String(r.timestamp_source || "exact");
    const timeUncertain = tsSource === "captured";
    let entry = yearConvs.get(convId);
    if (!entry) {
      const plat = String(r.platform || "");
      entry = {
        id: convId,
        title: String(r.title || "Untitled"),
        platform: plat,
        platform_label: PLATFORM_LABELS[plat] || plat,
        account_id: String(r.account_id || "default"),
        taipei_date: td,
        message_count: 0,
        has_uncertain_timestamps: false,
        previews: [],
      };
      yearConvs.set(convId, entry);
    }
    entry.message_count += 1;
    if (timeUncertain) entry.has_uncertain_timestamps = true;
    if (entry.previews.length < 3) {
      const rawText = String(r.content_md || "").replace(/\s+/g, " ").trim();
      entry.previews.push({
        role: String(r.role || "user"),
        speaker: String(r.speaker || ""),
        snippet: rawText.slice(0, 180),
        created_at: String(r.eff_ts || ""),
        timestamp_source: tsSource,
        time_uncertain: timeUncertain,
      });
    }
  }

  const years = Array.from(byYear.entries())
    .sort((a, b) => b[0] - a[0]) // newest past year first (1 year ago, 2 years ago, ...)
    .map(([yr, convMap]) => {
      const convs = Array.from(convMap.values()).sort((a, b) => b.message_count - a.message_count);
      return {
        year: yr,
        years_ago: targetYear - yr,
        taipei_date: `${yr}-${monthDay}`,
        conversation_count: convs.length,
        message_count: convs.reduce((sum, c) => sum + c.message_count, 0),
        conversations: convs,
      };
    });

  return {
    date: targetDate,
    month_day: monthDay,
    is_leap_day: isLeapDay,
    years,
  };
}

/**
 * U2: Lists all Taipei calendar years that have at least one non-deleted message.
 */
export function getAvailableArchiveYears(ctx: StorageContext): number[] {
  const rows = ctx.db
    .prepare(
      `SELECT DISTINCT CAST(substr(taipei_date, 1, 4) AS INTEGER) AS yr
       FROM messages
       WHERE is_deleted = 0 AND taipei_date != '' AND length(taipei_date) >= 4
       ORDER BY yr DESC`
    )
    .all() as Array<{ yr?: number }>;
  return rows
    .map((r) => Number(r.yr))
    .filter((y) => Number.isInteger(y) && y >= 1970 && y <= 2200);
}

/**
 * U1: Returns active conversations and their active messages for offline viewer search shards.
 */
export function listActiveConversationsForViewerShards(ctx: StorageContext): Array<{
  id: number;
  platform: string;
  account_id: string;
  title: string;
  folder_relpath: string;
  created_at: string;
  updated_at: string;
  messages: Array<{
    seq: number;
    role: string;
    speaker: string;
    content_md: string;
    eff_ts: string;
  }>;
}> {
  const convRows = ctx.db
    .prepare(
      `SELECT id, platform, account_id, title, folder_relpath, created_at, updated_at
       FROM conversations
       WHERE is_deleted = 0
       ORDER BY COALESCE(NULLIF(updated_at, ''), created_at) DESC, id DESC`
    )
    .all() as Array<{
    id: number;
    platform: string;
    account_id: string;
    title: string;
    folder_relpath: string;
    created_at: string;
    updated_at: string;
  }>;

  const msgStmt = ctx.db.prepare(
    `SELECT seq, role, speaker, content_md, COALESCE(NULLIF(created_at, ''), first_seen_at) AS eff_ts
     FROM messages
     WHERE conversation_id = ? AND is_deleted = 0
     ORDER BY seq ASC`
  );

  return convRows.map((c) => ({
    ...c,
    messages: msgStmt.all(c.id) as Array<{
      seq: number;
      role: string;
      speaker: string;
      content_md: string;
      eff_ts: string;
    }>,
  }));
}

/**
 * U2: Lists non-deleted messages within an inclusive Asia/Taipei YYYY-MM-DD range for yearly reviews.
 */
export function listMessagesForTaipeiDateRange(
ctx: StorageContext,
  startDate: string,
  endDate: string
): Array<{
  conversation_id: number;
  taipei_date: string;
  role: string;
  speaker: string;
  content_md: string;
  title: string;
  platform: string;
}> {
  return ctx.db
    .prepare(
      `SELECT m.conversation_id, m.taipei_date, m.role, m.speaker, m.content_md,
              c.title, c.platform
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE m.is_deleted = 0
         AND c.is_deleted = 0
         AND m.taipei_date >= ?
         AND m.taipei_date <= ?
       ORDER BY m.taipei_date ASC, m.conversation_id ASC, m.seq ASC`
    )
    .all(startDate, endDate) as Array<{
    conversation_id: number;
    taipei_date: string;
    role: string;
    speaker: string;
    content_md: string;
    title: string;
    platform: string;
  }>;
}
