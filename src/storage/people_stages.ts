import { isValidDateString } from "../time.ts";
import { createPreChangeSnapshot } from "../versioning.ts";
import type { StorageContext } from "./context.ts";
import type {
  LifeStageRecord,
  PersonAliasRecord,
  PersonRecord,
  SpeakerSuggestion,
  StoredMessage,
} from "./types.ts";
import { rollbackQuietly, shortHash, utcNowIso } from "./utils.ts";

export function listLifeStages(ctx: StorageContext): LifeStageRecord[] {
  const rows = ctx.db
    .prepare("SELECT * FROM life_stages ORDER BY start_date ASC, id ASC")
    .all() as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: Number(r.id),
    name: String(r.name),
    start_date: String(r.start_date),
    end_date: String(r.end_date),
    color: String(r.color || "#3b82f6"),
    note: String(r.note || ""),
    created_at: String(r.created_at),
  }));
}

export function getLifeStage(ctx: StorageContext, id: number): LifeStageRecord | null {
  const r = ctx.db.prepare("SELECT * FROM life_stages WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  if (!r) return null;
  return {
    id: Number(r.id),
    name: String(r.name),
    start_date: String(r.start_date),
    end_date: String(r.end_date),
    color: String(r.color || "#3b82f6"),
    note: String(r.note || ""),
    created_at: String(r.created_at),
  };
}

export function createLifeStage(
ctx: StorageContext,input: {
  name: string;
  start_date: string;
  end_date: string;
  color?: string;
  note?: string;
}): LifeStageRecord {
  const name = String(input.name || "").trim().slice(0, 80);
  if (!name) throw new Error("請輸入人生階段名稱。");
  if (!isValidDateString(input.start_date) || !isValidDateString(input.end_date)) {
    throw new Error("日期格式須為 YYYY-MM-DD（Asia/Taipei）。");
  }
  if (input.start_date > input.end_date) {
    throw new Error("開始日期不可晚於結束日期。");
  }
  const color = /^#[0-9a-fA-F]{6}$/.test(String(input.color || ""))
    ? String(input.color)
    : "#3b82f6";
  const note = String(input.note || "").trim().slice(0, 400);
  const createdAt = utcNowIso();
  const res = ctx.db
    .prepare(
      "INSERT INTO life_stages (name, start_date, end_date, color, note, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    )
    .run(name, input.start_date, input.end_date, color, note, createdAt);
  ctx.persistLifeStagesMetadata();
  return {
    id: Number(res.lastInsertRowid),
    name,
    start_date: input.start_date,
    end_date: input.end_date,
    color,
    note,
    created_at: createdAt,
  };
}

export function updateLifeStage(
ctx: StorageContext,
  id: number,
  input: Partial<{ name: string; start_date: string; end_date: string; color: string; note: string }>
): LifeStageRecord | null {
  const existing = ctx.getLifeStage(id);
  if (!existing) return null;
  const name = input.name !== undefined ? String(input.name).trim().slice(0, 80) : existing.name;
  const startDate = input.start_date !== undefined ? String(input.start_date) : existing.start_date;
  const endDate = input.end_date !== undefined ? String(input.end_date) : existing.end_date;
  const color =
    input.color !== undefined && /^#[0-9a-fA-F]{6}$/.test(input.color)
      ? input.color
      : existing.color;
  const note = input.note !== undefined ? String(input.note).trim().slice(0, 400) : existing.note;
  if (!name) throw new Error("請輸入人生階段名稱。");
  if (!isValidDateString(startDate) || !isValidDateString(endDate)) {
    throw new Error("日期格式須為 YYYY-MM-DD。");
  }
  if (startDate > endDate) throw new Error("開始日期不可晚於結束日期。");

  ctx.db
    .prepare(
      "UPDATE life_stages SET name = ?, start_date = ?, end_date = ?, color = ?, note = ? WHERE id = ?"
    )
    .run(name, startDate, endDate, color, note, id);
  ctx.persistLifeStagesMetadata();
  return ctx.getLifeStage(id);
}

export function deleteLifeStage(ctx: StorageContext, id: number): boolean {
  const res = ctx.db.prepare("DELETE FROM life_stages WHERE id = ?").run(id);
  const deleted = Number(res.changes || 0) > 0;
  if (deleted) {
    ctx.persistLifeStagesMetadata();
  }
  return deleted;
}

// ==================== C3: People Directory & Cross-Platform Identity ====================

function getAliasStatsMap(ctx: StorageContext): Map<string, { count: number; first: string; last: string }> {
  const rows = ctx.db
    .prepare(
      `SELECT c.platform, m.speaker,
              COUNT(*) AS cnt,
              MIN(COALESCE(NULLIF(m.created_at, ''), m.first_seen_at)) AS first_ts,
              MAX(COALESCE(NULLIF(m.created_at, ''), m.first_seen_at)) AS last_ts
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE m.is_deleted = 0 AND c.is_deleted = 0 AND m.speaker != ''
       GROUP BY c.platform, m.speaker`
    )
    .all() as Array<Record<string, unknown>>;
  const map = new Map<string, { count: number; first: string; last: string }>();
  for (const r of rows) {
    map.set(`${String(r.platform)}::${String(r.speaker)}`, {
      count: Number(r.cnt || 0),
      first: String(r.first_ts || ""),
      last: String(r.last_ts || ""),
    });
  }
  return map;
}

export function listPeople(ctx: StorageContext): PersonRecord[] {
  const peopleRows = ctx.db
    .prepare("SELECT * FROM people ORDER BY updated_at DESC, id ASC")
    .all() as Array<Record<string, unknown>>;
  const aliasRows = ctx.db
    .prepare("SELECT * FROM person_aliases ORDER BY platform ASC, speaker_name ASC")
    .all() as Array<Record<string, unknown>>;
  const statsMap = getAliasStatsMap(ctx);

  const aliasesByPerson = new Map<number, PersonAliasRecord[]>();
  for (const a of aliasRows) {
    const pid = Number(a.person_id);
    const list = aliasesByPerson.get(pid) || [];
    list.push({
      id: Number(a.id),
      person_id: pid,
      platform: String(a.platform),
      speaker_name: String(a.speaker_name),
    });
    aliasesByPerson.set(pid, list);
  }

  return peopleRows
    .map((p) => {
      const pid = Number(p.id);
      const aliases = aliasesByPerson.get(pid) || [];
      let messageCount = 0;
      let firstSeen = "";
      let lastSeen = "";
      for (const al of aliases) {
        const st = statsMap.get(`${al.platform}::${al.speaker_name}`);
        if (!st) continue;
        messageCount += st.count;
        if (st.first && (!firstSeen || st.first < firstSeen)) firstSeen = st.first;
        if (st.last && (!lastSeen || st.last > lastSeen)) lastSeen = st.last;
      }
      return {
        id: pid,
        display_name: String(p.display_name),
        note: String(p.note || ""),
        is_self: Number(p.is_self || 0) === 1,
        created_at: String(p.created_at),
        updated_at: String(p.updated_at),
        aliases,
        message_count: messageCount,
        first_seen_at: firstSeen,
        last_seen_at: lastSeen,
      };
    })
    .sort((a, b) => b.message_count - a.message_count || a.display_name.localeCompare(b.display_name));
}

export function createPerson(
ctx: StorageContext,input: {
  display_name: string;
  note?: string;
  is_self?: boolean;
  aliases?: Array<{ platform: string; speaker_name: string }>;
}): PersonRecord {
  const displayName = String(input.display_name || "").trim().slice(0, 120);
  if (!displayName) throw new Error("請輸入人物顯示名稱。");
  const note = String(input.note || "").trim().slice(0, 400);
  const isSelf = input.is_self ? 1 : 0;
  const now = utcNowIso();

  ctx.db.exec("BEGIN IMMEDIATE;");
  let personId = 0;
  try {
    const res = ctx.db
      .prepare("INSERT INTO people (display_name, note, is_self, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run(displayName, note, isSelf, now, now);
    personId = Number(res.lastInsertRowid);
    const insAlias = ctx.db.prepare(
      "INSERT OR REPLACE INTO person_aliases (person_id, platform, speaker_name) VALUES (?, ?, ?)"
    );
    for (const al of input.aliases || []) {
      const plat = String(al.platform || "").trim().toLowerCase();
      const spk = String(al.speaker_name || "").trim();
      if (plat && spk) {
        insAlias.run(personId, plat, spk);
      }
    }
    ctx.db.exec("COMMIT;");
  } catch (err) {
    rollbackQuietly(ctx.db);
    throw err;
  }

  ctx.persistPeopleMetadata();
  return listPeople(ctx).find((p) => p.id === personId)!;
}

export function updatePerson(
ctx: StorageContext,
  id: number,
  input: {
    display_name?: string;
    note?: string;
    is_self?: boolean;
    aliases?: Array<{ platform: string; speaker_name: string }>;
  }
): PersonRecord | null {
  const existing = ctx.db.prepare("SELECT * FROM people WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  if (!existing) return null;

  const displayName =
    input.display_name !== undefined
      ? String(input.display_name).trim().slice(0, 120)
      : String(existing.display_name);
  if (!displayName) throw new Error("人物名稱不可為空。");
  const note =
    input.note !== undefined ? String(input.note).trim().slice(0, 400) : String(existing.note || "");
  const isSelf =
    input.is_self !== undefined ? (input.is_self ? 1 : 0) : Number(existing.is_self || 0);
  const now = utcNowIso();

  ctx.db.exec("BEGIN IMMEDIATE;");
  try {
    ctx.db
      .prepare("UPDATE people SET display_name = ?, note = ?, is_self = ?, updated_at = ? WHERE id = ?")
      .run(displayName, note, isSelf, now, id);
    if (Array.isArray(input.aliases)) {
      ctx.db.prepare("DELETE FROM person_aliases WHERE person_id = ?").run(id);
      const insAlias = ctx.db.prepare(
        "INSERT OR REPLACE INTO person_aliases (person_id, platform, speaker_name) VALUES (?, ?, ?)"
      );
      for (const al of input.aliases) {
        const plat = String(al.platform || "").trim().toLowerCase();
        const spk = String(al.speaker_name || "").trim();
        if (plat && spk) {
          insAlias.run(id, plat, spk);
        }
      }
    }
    ctx.db.exec("COMMIT;");
  } catch (err) {
    rollbackQuietly(ctx.db);
    throw err;
  }

  ctx.persistPeopleMetadata();
  return listPeople(ctx).find((p) => p.id === id) || null;
}

export function deletePerson(ctx: StorageContext, id: number): boolean {
  const res = ctx.db.prepare("DELETE FROM people WHERE id = ?").run(id);
  const deleted = Number(res.changes || 0) > 0;
  if (deleted) {
    ctx.persistPeopleMetadata();
  }
  return deleted;
}

/**
 * P0-6: Post-import reclassification of speaker names as Self (`role='user'`) or Other (`role='other'`).
 * Updates DB messages, recomputes msg_hash & content_hash, refreshes FTS5, and rewrites raw.json & conversation.md.
 */
export function reclassifySelfSpeaker(
ctx: StorageContext,input: {
  platform: string;
  speaker_names: string[];
  is_self: boolean;
}): { updated_messages: number; updated_conversations: number } {
  if (ctx.is_read_only) throw new Error("ArchiveStorage is opened in read-only mode");
  const platform = String(input.platform || "").trim().toLowerCase();
  const names = Array.from(
    new Set(
      (input.speaker_names || [])
        .map((s) => String(s || "").trim())
        .filter(Boolean)
    )
  );
  if (!platform || names.length === 0) {
    return { updated_messages: 0, updated_conversations: 0 };
  }
  const targetRole = input.is_self ? "user" : "other";
  const placeholders = names.map(() => "?").join(",");

  const affectedRows = ctx.db
    .prepare(
      `SELECT DISTINCT m.conversation_id
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE c.platform = ? AND m.speaker IN (${placeholders}) AND m.role != ?`
    )
    .all(platform, ...names, targetRole) as Array<{ conversation_id: number }>;

  if (affectedRows.length === 0) {
    return { updated_messages: 0, updated_conversations: 0 };
  }

  // M2: Take local-only pre-change text snapshot before batch-rewriting conversations
  const affectedFolders: string[] = [];
  for (const row of affectedRows) {
    const fRow = ctx.db
      .prepare("SELECT folder_relpath FROM conversations WHERE id = ?")
      .get(Number(row.conversation_id)) as { folder_relpath?: string } | undefined;
    if (fRow?.folder_relpath) affectedFolders.push(String(fRow.folder_relpath));
  }
  if (affectedFolders.length > 0) {
    createPreChangeSnapshot(ctx.archive_dir, "reclassify_self", affectedFolders);
  }

  let updatedMessages = 0;
  let updatedConversations = 0;
  const nameSet = new Set(names);

  for (const row of affectedRows) {
    const convId = Number(row.conversation_id);
    const conv = ctx.getConversation(convId);
    if (!conv) continue;

    let convChanged = false;
    const updateRole = (m: StoredMessage) => {
      if (nameSet.has(m.speaker) && m.role !== targetRole) {
        m.role = targetRole;
        m.msg_hash = shortHash(
          JSON.stringify({
            attachments: (m.attachments || []).map((a) => a.sha256 || a.relpath),
            content_md: m.content_md,
            role: m.role,
            speaker: m.speaker,
          }),
          16
        );
        updatedMessages += 1;
        convChanged = true;
      }
    };

    for (const m of conv.messages) updateRole(m);
    for (const dm of conv.deleted_messages) updateRole(dm);
    if (!convChanged) continue;

    const newContentHash = shortHash(
      JSON.stringify({
        title: conv.title,
        account_id: conv.account_id,
        model_name: conv.model_name,
        system_prompt: conv.system_prompt,
        custom_instructions: conv.custom_instructions,
        project_name: conv.project_name,
        model_params: conv.model_params,
        branches_count: conv.branches.length,
        branches_ids: conv.branches.map((b) => `${b.branch_id}:${b.messages.length}`),
        msgs: conv.messages.map(
          (m) =>
            `${m.msg_hash}:${m.missing_strikes || 0}:${m.partial_missing_strikes || 0}:${m.model_name || ""}:${(m.citations || []).length}`
        ),
      }),
      24
    );

    ctx.db.exec("BEGIN IMMEDIATE;");
    try {
      ctx.db
        .prepare("UPDATE conversations SET content_hash = ? WHERE id = ?")
        .run(newContentHash, convId);
      ctx.replaceConversationMessages(convId, conv.messages, conv.deleted_messages);
      ctx.updateFts(
        convId,
        conv.platform,
        conv.account_id,
        conv.title,
        conv.messages,
        conv.deleted_messages,
        conv.branches,
        conv.system_prompt,
        { isNew: false, oldPlatform: conv.platform, oldTitle: conv.title }
      );
      ctx.db.exec("COMMIT;");
    } catch (err) {
      rollbackQuietly(ctx.db);
      throw err;
    }

    ctx.writeFiles({
      folder_relpath: conv.folder_relpath,
      platform: conv.platform,
      account_id: conv.account_id,
      external_id: conv.external_id,
      title: conv.title,
      url: conv.url,
      source_type: conv.source_type,
      model_name: conv.model_name,
      system_prompt: conv.system_prompt,
      custom_instructions: conv.custom_instructions,
      project_name: conv.project_name,
      model_params: conv.model_params,
      has_sensitive: conv.has_sensitive,
      sensitive_types: conv.sensitive_types,
      branches: conv.branches,
      created_at: conv.created_at,
      updated_at: conv.updated_at,
      last_seen_at: conv.last_seen_at,
      is_deleted: conv.is_deleted,
      deleted_at: conv.deleted_at,
      messages: conv.messages,
      deleted_messages: conv.deleted_messages,
    });
    updatedConversations += 1;
  }

  return { updated_messages: updatedMessages, updated_conversations: updatedConversations };
}

/**
 * Lists the Top N (default 20) unmapped speakers across all platforms to assist human tagging (C3).
 */
export function getPeopleSuggestions(ctx: StorageContext, limit = 20): SpeakerSuggestion[] {
  const rows = ctx.db
    .prepare(
      `SELECT c.platform, m.speaker AS speaker_name,
              COUNT(*) AS message_count,
              MIN(COALESCE(NULLIF(m.created_at, ''), m.first_seen_at)) AS first_seen_at,
              MAX(COALESCE(NULLIF(m.created_at, ''), m.first_seen_at)) AS last_seen_at
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       LEFT JOIN person_aliases pa ON pa.platform = c.platform AND pa.speaker_name = m.speaker
       WHERE m.is_deleted = 0 AND c.is_deleted = 0
         AND m.speaker != ''
         AND LOWER(m.speaker) NOT IN ('me', 'user', 'assistant', 'system', 'chrome')
         AND pa.id IS NULL
       GROUP BY c.platform, m.speaker
       ORDER BY message_count DESC, last_seen_at DESC
       LIMIT ?`
    )
    .all(Math.max(1, Math.min(100, limit))) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    platform: String(r.platform),
    speaker_name: String(r.speaker_name),
    message_count: Number(r.message_count || 0),
    first_seen_at: String(r.first_seen_at || ""),
    last_seen_at: String(r.last_seen_at || ""),
  }));
}

export function getThirdPartyPrivacyNames(ctx: StorageContext): string[] {
  const names = new Set<string>();
  const peopleRows = ctx.db
    .prepare("SELECT display_name FROM people WHERE is_self = 0")
    .all() as Array<Record<string, unknown>>;
  for (const r of peopleRows) {
    const n = String(r.display_name || "").trim();
    if (n.length >= 2) names.add(n);
  }
  const aliasRows = ctx.db
    .prepare(
      `SELECT pa.speaker_name
       FROM person_aliases pa
       JOIN people p ON p.id = pa.person_id
       WHERE p.is_self = 0`
    )
    .all() as Array<Record<string, unknown>>;
  for (const r of aliasRows) {
    const n = String(r.speaker_name || "").trim();
    if (n.length >= 2) names.add(n);
  }
  const otherSpeakers = ctx.db
    .prepare(
      `SELECT DISTINCT m.speaker
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE m.is_deleted = 0 AND c.is_deleted = 0
         AND m.role != 'user' AND m.speaker != ''
         AND c.platform IN ('instagram', 'facebook', 'messenger', 'discord', 'line')`
    )
    .all() as Array<Record<string, unknown>>;
  for (const r of otherSpeakers) {
    const n = String(r.speaker || "").trim();
    if (n.length >= 2) names.add(n);
  }
  return Array.from(names);
}
