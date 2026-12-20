import fs from "node:fs";
import path from "node:path";
import type { StorageContext } from "./context.ts";
import {
  hasLoneSurrogate,
  matchMessageIndices,
  messageKeysMatch,
  messageMatchKeys,
  normalizeLoneSurrogates,
  safePreview,
  shortHash,
  utcNowIso,
  writeFileAtomic,
} from "./utils.ts";

// ==================== Duplicate conversation manual review ====================

const COMPARE_CONTENT_MAX = 4000;
const PREVIEW_CONTENT_MAX = 1000;

export interface CompareMessage {
  seq: number;
  role: string;
  speaker: string;
  content_md: string;
  content_truncated: boolean;
  content_length: number;
  created_at: string;
  status: "same" | "only_a" | "only_b";
  matched_seq: number | null;
}

export interface CompareConversationMeta {
  id: number;
  platform: string;
  account_id: string;
  external_id: string;
  title: string;
  message_count: number;
  created_at: string;
  updated_at: string;
  folder_relpath: string;
}

function truncateContent(content: string, max: number): { text: string; truncated: boolean } {
  const normalized = normalizeLoneSurrogates(content);
  if (normalized.length <= max) return { text: normalized, truncated: false };
  return { text: safePreview(normalized, max), truncated: true };
}

function loadConvMeta(ctx: StorageContext, id: number): CompareConversationMeta | null {
  const row = ctx.db
    .prepare(
      `SELECT id, platform, account_id, external_id, title, message_count,
              created_at, updated_at, folder_relpath
       FROM conversations WHERE id = ?`
    )
    .get(id) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    id: Number(row.id),
    platform: String(row.platform || ""),
    account_id: String(row.account_id || "default"),
    external_id: String(row.external_id || ""),
    title: String(row.title || ""),
    message_count: Number(row.message_count || 0),
    created_at: String(row.created_at || ""),
    updated_at: String(row.updated_at || ""),
    folder_relpath: String(row.folder_relpath || ""),
  };
}

interface RawMsg {
  seq: number;
  role: string;
  speaker: string;
  content_md: string;
  created_at: string;
  msg_hash: string;
  attachments_json: string;
}

function loadActiveMessages(ctx: StorageContext, convId: number): RawMsg[] {
  const rows = ctx.db
    .prepare(
      `SELECT seq, role, speaker, content_md, created_at, msg_hash, attachments_json
       FROM messages WHERE conversation_id = ? AND is_deleted = 0 ORDER BY seq ASC`
    )
    .all(convId) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    seq: Number(r.seq || 0),
    role: String(r.role || ""),
    speaker: String(r.speaker || ""),
    content_md: String(r.content_md || ""),
    created_at: String(r.created_at || ""),
    msg_hash: String(r.msg_hash || ""),
    attachments_json: String(r.attachments_json || "[]"),
  }));
}

function rawMessageKeys(m: RawMsg) {
  // Exact + normalized (punctuation/wrapper-insensitive) match keys;
  // attachment signature included so two image-only messages with empty
  // text do not falsely match.
  let attSig = "";
  try {
    const atts = JSON.parse(m.attachments_json) as Array<Record<string, unknown>>;
    attSig = (Array.isArray(atts) ? atts : [])
      .map((a) => String(a?.sha256 || a?.relpath || ""))
      .filter(Boolean)
      .sort()
      .join(",");
  } catch {
    attSig = "";
  }
  return messageMatchKeys({
    role: m.role,
    content_md: m.content_md,
    attachment_signature: attSig,
  });
}

function normalizeTitleForCompare(title: string): string {
  return String(title || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function firstPromptSimilarity(aMsgs: RawMsg[], bMsgs: RawMsg[]): number | null {
  const firstUser = (msgs: RawMsg[]) =>
    msgs.find((m) => m.role === "user")?.content_md.slice(0, 240) || "";
  const a = firstUser(aMsgs);
  const b = firstUser(bMsgs);
  if (!a || !b) return null;
  // Same floor as findDuplicateOrSimilarConversations so list and
  // compare pages never disagree on short prompts.
  if (normalizeTitleForCompare(a).length < 20 || normalizeTitleForCompare(b).length < 20) {
    return null;
  }
  const grams = (s: string): Set<string> => {
    const compact = normalizeTitleForCompare(s).replace(/\s+/g, "");
    const out = new Set<string>();
    if (compact.length < 3) {
      if (compact) out.add(compact);
      return out;
    }
    for (let i = 0; i <= compact.length - 3; i += 1) out.add(compact.slice(i, i + 3));
    return out;
  };
  const ga = grams(a);
  const gb = grams(b);
  if (ga.size === 0 || gb.size === 0) return null;
  let inter = 0;
  for (const x of ga) if (gb.has(x)) inter += 1;
  const union = ga.size + gb.size - inter;
  return union > 0 ? Number((inter / union).toFixed(4)) : null;
}

export function compareConversations(ctx: StorageContext, idA: number, idB: number) {
  if (idA === idB) throw new Error("無法將對話與自身對照。");
  const metaA = loadConvMeta(ctx, idA);
  const metaB = loadConvMeta(ctx, idB);
  if (!metaA) throw new Error(`找不到對話 #${idA}`);
  if (!metaB) throw new Error(`找不到對話 #${idB}`);

  const msgsA = loadActiveMessages(ctx, idA);
  const msgsB = loadActiveMessages(ctx, idB);

  // Multiset matching: each B message can match at most one A message,
  // so repeated identical messages are counted correctly. Exact matches
  // pair first, then normalized matches (full/half-width punctuation,
  // markdown wrappers, capture packaging) for the remainder.
  const keysA = msgsA.map(rawMessageKeys);
  const keysB = msgsB.map(rawMessageKeys);
  const pairs = matchMessageIndices(keysA, keysB);

  const bStatus: Array<"same" | "only_b"> = msgsB.map(() => "only_b");
  const bMatchedSeq: Array<number | null> = msgsB.map(() => null);
  let sameCount = 0;
  const outA: CompareMessage[] = msgsA.map((m, idx) => {
    let matchedSeq: number | null = null;
    const bIdx = pairs.get(idx);
    if (bIdx !== undefined) {
      bStatus[bIdx] = "same";
      bMatchedSeq[bIdx] = m.seq;
      matchedSeq = msgsB[bIdx].seq;
      sameCount += 1;
    }
    const t = truncateContent(m.content_md, COMPARE_CONTENT_MAX);
    return {
      seq: m.seq,
      role: m.role,
      speaker: m.speaker,
      content_md: t.text,
      content_truncated: t.truncated,
      content_length: m.content_md.length,
      created_at: m.created_at,
      status: matchedSeq !== null ? "same" : "only_a",
      matched_seq: matchedSeq,
    };
  });
  const outB: CompareMessage[] = msgsB.map((m, idx) => {
    const t = truncateContent(m.content_md, COMPARE_CONTENT_MAX);
    return {
      seq: m.seq,
      role: m.role,
      speaker: m.speaker,
      content_md: t.text,
      content_truncated: t.truncated,
      content_length: m.content_md.length,
      created_at: m.created_at,
      status: bStatus[idx],
      matched_seq: bMatchedSeq[idx],
    };
  });

  const onlyA = msgsA.length - sameCount;
  const onlyB = msgsB.length - sameCount;
  const unionCount = sameCount + onlyA + onlyB;
  const contentSameRate = unionCount > 0 ? Number((sameCount / unionCount).toFixed(4)) : 1;

  // First position (by seq order) where the two conversations diverge.
  let firstDiff: { a_seq: number | null; b_seq: number | null } | null = null;
  const maxLen = Math.max(msgsA.length, msgsB.length);
  for (let i = 0; i < maxLen; i += 1) {
    const a = msgsA[i];
    const b = msgsB[i];
    if (!a || !b || !messageKeysMatch(keysA[i], keysB[i])) {
      firstDiff = { a_seq: a ? a.seq : null, b_seq: b ? b.seq : null };
      break;
    }
  }

  const titleSame =
    normalizeTitleForCompare(metaA.title) !== "" &&
    normalizeTitleForCompare(metaA.title) === normalizeTitleForCompare(metaB.title);

  return {
    a: metaA,
    b: metaB,
    title_same: titleSame,
    same_external_id: Boolean(
      metaA.platform === metaB.platform &&
        metaA.external_id.trim() &&
        metaA.external_id.trim() === metaB.external_id.trim()
    ),
    account_same:
      (metaA.account_id.trim() || "default") === (metaB.account_id.trim() || "default"),
    first_prompt_similarity: firstPromptSimilarity(msgsA, msgsB),
    stats: {
      a_count: msgsA.length,
      b_count: msgsB.length,
      same_count: sameCount,
      only_a_count: onlyA,
      only_b_count: onlyB,
      content_same_rate: contentSameRate,
      first_diff: firstDiff,
    },
    // Messages that merging B into A would add (preview before merge).
    merge_preview: {
      target_id: idA,
      source_id: idB,
      added_count: onlyB,
      added_messages: outB
        .filter((m) => m.status === "only_b")
        .slice(0, 50)
        .map((m) => ({
          seq: m.seq,
          role: m.role,
          content_preview: safePreview(m.content_md, 200),
        })),
    },
    messages_a: outA,
    messages_b: outB,
    content_max_chars: COMPARE_CONTENT_MAX,
  };
}

export function ensureDuplicateIgnoredTable(ctx: StorageContext): void {
  ctx.db.exec(
    `CREATE TABLE IF NOT EXISTS duplicate_review_ignored (
       id_a INTEGER NOT NULL,
       id_b INTEGER NOT NULL,
       created_at TEXT NOT NULL,
       PRIMARY KEY (id_a, id_b)
     );`
  );
}

export function ignoreDuplicatePair(
  ctx: StorageContext,
  idA: number,
  idB: number
): { id_a: number; id_b: number; ignored: boolean } {
  if (ctx.is_read_only) throw new Error("ArchiveStorage is opened in read-only mode");
  if (idA === idB) throw new Error("無法忽略對話與自身的配對。");
  if (!loadConvMeta(ctx, idA)) throw new Error(`找不到對話 #${idA}`);
  if (!loadConvMeta(ctx, idB)) throw new Error(`找不到對話 #${idB}`);
  ensureDuplicateIgnoredTable(ctx);
  const lo = Math.min(idA, idB);
  const hi = Math.max(idA, idB);
  ctx.db
    .prepare(
      "INSERT OR IGNORE INTO duplicate_review_ignored (id_a, id_b, created_at) VALUES (?, ?, ?)"
    )
    .run(lo, hi, utcNowIso());
  return { id_a: lo, id_b: hi, ignored: true };
}

export function listIgnoredDuplicatePairs(ctx: StorageContext): Set<string> {
  const exists = ctx.db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'duplicate_review_ignored'"
    )
    .get() as Record<string, unknown> | undefined;
  if (!exists) {
    // Query path must not run DDL on a read-only database.
    if (ctx.is_read_only) return new Set();
    ensureDuplicateIgnoredTable(ctx);
  }
  const rows = ctx.db
    .prepare("SELECT id_a, id_b FROM duplicate_review_ignored")
    .all() as Array<Record<string, unknown>>;
  return new Set(rows.map((r) => `${Number(r.id_a)}:${Number(r.id_b)}`));
}

// ==================== Rebuild-verify review details & repair ====================

export function resolveInsideArchive(ctx: StorageContext, folderRelpath: string): string | null {
  const rel = String(folderRelpath || "").replace(/\\/g, "/").trim();
  if (!rel || rel.startsWith("/") || /^[a-zA-Z]:/.test(rel)) return null;
  const parts = rel.split("/").filter((p) => p && p !== ".");
  if (parts.length === 0 || parts.some((p) => p === "..")) return null;
  const root = path.resolve(ctx.archive_dir);
  const target = path.resolve(root, ...parts);
  if (target !== root && !target.startsWith(root + path.sep)) return null;
  if (target === root) return null;
  // Symlink guard: the nearest existing ancestor must really live inside
  // the archive dir, not point outside it.
  try {
    const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : root;
    let probe = target;
    while (!fs.existsSync(probe) && probe !== root) probe = path.dirname(probe);
    if (fs.existsSync(probe)) {
      const realProbe = fs.realpathSync(probe);
      if (realProbe !== realRoot && !realProbe.startsWith(realRoot + path.sep)) return null;
    }
  } catch {
    return null;
  }
  return target;
}

export interface MissingFolderItem {
  conversation_id: number;
  platform: string;
  account_id: string;
  external_id: string;
  title: string;
  message_count: number;
  deleted_message_count: number;
  is_deleted: boolean;
  folder_relpath: string;
  expected_files: string[];
  folder_exists: boolean;
  preview_messages: Array<{
    seq: number;
    role: string;
    content_md: string;
    content_truncated: boolean;
  }>;
}

export function findMissingConversationFolders(ctx: StorageContext): MissingFolderItem[] {
  const rows = ctx.db
    .prepare(
      `SELECT id, platform, account_id, external_id, title, message_count,
              deleted_message_count, is_deleted, folder_relpath
       FROM conversations ORDER BY id ASC`
    )
    .all() as Array<Record<string, unknown>>;
  const missing: MissingFolderItem[] = [];
  for (const r of rows) {
    const folderRelpath = String(r.folder_relpath || "");
    const absDir = resolveInsideArchive(ctx, folderRelpath);
    const rawExists = absDir ? fs.existsSync(path.join(absDir, "raw.json")) : false;
    const mdExists = absDir ? fs.existsSync(path.join(absDir, "conversation.md")) : false;
    // Rebuild can use either file; only report when neither exists.
    if (rawExists || mdExists) continue;
    const convId = Number(r.id);
    const msgs = loadActiveMessages(ctx, convId).slice(0, 20);
    missing.push({
      conversation_id: convId,
      platform: String(r.platform || ""),
      account_id: String(r.account_id || "default"),
      external_id: String(r.external_id || ""),
      title: String(r.title || ""),
      message_count: Number(r.message_count || 0),
      deleted_message_count: Number(r.deleted_message_count || 0),
      is_deleted: Number(r.is_deleted || 0) === 1,
      folder_relpath: folderRelpath,
      expected_files: [`${folderRelpath}/raw.json`, `${folderRelpath}/conversation.md`],
      folder_exists: absDir ? fs.existsSync(absDir) : false,
      preview_messages: msgs.map((m) => {
        const t = truncateContent(m.content_md, PREVIEW_CONTENT_MAX);
        return {
          seq: m.seq,
          role: m.role,
          content_md: t.text,
          content_truncated: t.truncated,
        };
      }),
    });
  }
  return missing;
}

export interface SurrogateEventItem {
  line_number: number;
  event_type: string;
  conversation_title: string;
  field: string;
  affected_fields: string[];
  diff_index: number;
  jsonl_char: string;
  jsonl_code_point: string;
  db_char: string;
  db_code_point: string;
  jsonl_preview: string;
  db_preview: string;
}

function codePointLabel(text: string, index: number): string {
  if (index >= text.length) return "(無)";
  const cp = text.codePointAt(index);
  if (cp === undefined) return "(無)";
  return `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;
}

function readJsonlLines(ctx: StorageContext): string[] {
  if (!fs.existsSync(ctx.audit_log_path)) return [];
  const raw = fs.readFileSync(ctx.audit_log_path, "utf8");
  return raw.split(/\r?\n/);
}

export function findSurrogateAuditEvents(ctx: StorageContext): SurrogateEventItem[] {
  const lines = readJsonlLines(ctx);
  const items: SurrogateEventItem[] = [];
  const fields = ["content_preview", "previous_content", "new_content", "conversation_title"];
  // Per-event DB lookup (only for the few bad lines) instead of loading
  // the whole audit_events table.
  const findDbEvent = ctx.db.prepare(
    `SELECT e.conversation_title, e.content_preview, e.previous_content, e.new_content
     FROM audit_events e
     LEFT JOIN conversations c ON c.id = e.conversation_id
     WHERE e.event_type = ? AND e.recorded_at = ? AND e.platform = ?
       AND e.account_id = ? AND COALESCE(c.external_id, '') = ? AND e.seq = ?
       AND (? = '' OR e.occurred_at = ?)
     LIMIT 1`
  );
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    // Cheap pre-filter: lone surrogates are stored as \uD800-\uDFFF escapes.
    if (!/\\u[dD][89a-fA-F][0-9a-fA-F]{2}/.test(line)) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const affectedFields = fields.filter((f) => hasLoneSurrogate(String(obj[f] || "")));
    const badField = affectedFields[0];
    if (!badField) continue;
    const jsonlVal = String(obj[badField] || "");
    const dbRow = findDbEvent.get(
      String(obj.event_type || ""),
      String(obj.recorded_at || obj.occurred_at || ""),
      String(obj.platform || "").toLowerCase(),
      String(obj.account_id || "default"),
      String(obj.external_id || ""),
      typeof obj.seq === "number" ? obj.seq : -1,
      String(obj.occurred_at || ""),
      String(obj.occurred_at || "")
    ) as Record<string, unknown> | undefined;
    const dbVal = dbRow ? String(dbRow[badField] || "") : normalizeLoneSurrogates(jsonlVal);
    let diffIndex = 0;
    while (
      diffIndex < Math.min(jsonlVal.length, dbVal.length) &&
      jsonlVal[diffIndex] === dbVal[diffIndex]
    ) {
      diffIndex += 1;
    }
    items.push({
      line_number: i + 1,
      event_type: String(obj.event_type || ""),
      conversation_title: normalizeLoneSurrogates(String(obj.conversation_title || "")),
      field: badField,
      affected_fields: affectedFields,
      diff_index: diffIndex,
      jsonl_char: jsonlVal[diffIndex] || "",
      jsonl_code_point: codePointLabel(jsonlVal, diffIndex),
      db_char: dbVal[diffIndex] || "",
      db_code_point: codePointLabel(dbVal, diffIndex),
      jsonl_preview: safePreview(normalizeLoneSurrogates(jsonlVal), 200),
      db_preview: safePreview(dbVal, 200),
    });
  }
  return items;
}

export function getRebuildReviewDetails(ctx: StorageContext) {
  const missing = findMissingConversationFolders(ctx);
  const surrogateEvents = findSurrogateAuditEvents(ctx);
  const counts = ctx.db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM conversations WHERE is_deleted = 0) AS active_conversations,
         (SELECT COUNT(*) FROM conversations WHERE is_deleted = 1) AS deleted_conversations,
         (SELECT COUNT(*) FROM messages m JOIN conversations c ON c.id = m.conversation_id
           WHERE m.is_deleted = 0 AND c.is_deleted = 0) AS active_messages,
         (SELECT COUNT(*) FROM audit_events) AS total_events`
    )
    .get() as Record<string, unknown>;
  const missingMessages = missing
    .filter((m) => !m.is_deleted)
    .reduce((acc, m) => acc + m.message_count, 0);

  const items: Array<Record<string, unknown>> = [];
  if (missing.length > 0) {
    items.push({
      type: "missing_conversation_folders",
      title: `缺對話資料夾 ${missing.length} 篇（共 ${missingMessages} 則訊息只在資料庫）`,
      detail:
        "這些對話完整訊息還在 archive.db，但磁碟上沒有 raw.json / conversation.md，重建時會少掉它們。修法：從資料庫補寫磁碟檔（不覆寫既有檔）。",
      suggested_repair: "repair_missing_folders",
      conversations: missing,
    });
  }
  if (surrogateEvents.length > 0) {
    items.push({
      type: "audit_surrogate_events",
      title: `事件日誌 emoji 代理字元不一致 ${surrogateEvents.length} 筆`,
      detail:
        "_audit_events.jsonl 裡有孤立代理字元（emoji 被切一半），資料庫裡是 U+FFFD，重建去重誤判為新事件。修法：先備份 jsonl，再把孤立代理對齊為 U+FFFD。",
      suggested_repair: "repair_audit_surrogates",
      events: surrogateEvents,
    });
  }

  return {
    checked_at: utcNowIso(),
    ok: items.length === 0,
    live_counts: {
      active_conversations: Number(counts.active_conversations || 0),
      deleted_conversations: Number(counts.deleted_conversations || 0),
      active_messages: Number(counts.active_messages || 0),
      total_events: Number(counts.total_events || 0),
    },
    missing_folder_count: missing.length,
    missing_message_count: missingMessages,
    surrogate_event_count: surrogateEvents.length,
    items,
  };
}

export function repairMissingConversationFolders(
  ctx: StorageContext,
  conversationIds: number[]
): { repaired: number[]; skipped: Array<{ conversation_id: number; reason: string }> } {
  if (ctx.is_read_only) throw new Error("ArchiveStorage is opened in read-only mode");
  // Only repair conversations that are missing right now.
  const missingNow = new Map(
    findMissingConversationFolders(ctx).map((m) => [m.conversation_id, m])
  );
  const repaired: number[] = [];
  const skipped: Array<{ conversation_id: number; reason: string }> = [];
  for (const id of [...new Set(conversationIds)]) {
    const item = missingNow.get(id);
    if (!item) {
      skipped.push({ conversation_id: id, reason: "目前不在缺檔清單（可能已修復或檔案存在）" });
      continue;
    }
    const absDir = resolveInsideArchive(ctx, item.folder_relpath);
    if (!absDir) {
      skipped.push({ conversation_id: id, reason: "folder_relpath 路徑檢查未通過" });
      continue;
    }
    if (
      fs.existsSync(path.join(absDir, "raw.json")) ||
      fs.existsSync(path.join(absDir, "conversation.md"))
    ) {
      skipped.push({ conversation_id: id, reason: "檔案已存在，不覆寫" });
      continue;
    }
    const conv = ctx.getConversation(id, { eventsLimit: 1 });
    if (!conv) {
      skipped.push({ conversation_id: id, reason: "找不到對話" });
      continue;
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
    repaired.push(id);
  }
  if (repaired.length > 0) {
    ctx.recordMaintenanceRun({
      task_type: "rebuild_review_repair",
      status: "ok",
      summary: `補寫缺失對話磁碟檔 ${repaired.length} 篇（#${repaired.join(", #")}）`,
      details: { action: "repair_missing_folders", repaired, skipped },
    });
  }
  return { repaired, skipped };
}

function normalizeValueDeep(value: unknown): unknown {
  if (typeof value === "string") return normalizeLoneSurrogates(value);
  if (Array.isArray(value)) return value.map(normalizeValueDeep);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = normalizeValueDeep(v);
    }
    return out;
  }
  return value;
}

export function repairAuditSurrogates(ctx: StorageContext): {
  repaired_lines: number[];
  backup_relpath: string;
} {
  if (ctx.is_read_only) throw new Error("ArchiveStorage is opened in read-only mode");
  const auditPath = ctx.audit_log_path;
  if (!fs.existsSync(auditPath)) {
    return { repaired_lines: [], backup_relpath: "" };
  }
  const originalRaw = fs.readFileSync(auditPath, "utf8");
  const lines = originalRaw.split(/\r?\n/);
  const repairedLines: number[] = [];
  const outLines = lines.map((line, idx) => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (!/\\u[dD][89a-fA-F][0-9a-fA-F]{2}/.test(trimmed)) return line;
    let obj: unknown;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return line;
    }
    const normalized = normalizeValueDeep(obj);
    if (JSON.stringify(normalized) === JSON.stringify(obj)) return line;
    repairedLines.push(idx + 1);
    return JSON.stringify(normalized);
  });
  if (repairedLines.length === 0) {
    return { repaired_lines: [], backup_relpath: "" };
  }

  // Backup first, written from the exact bytes we read; abort if the
  // backup cannot be verified or the file changed under us (a new event
  // appended meanwhile would be silently lost by the overwrite).
  const stamp = utcNowIso().replace(/[:]/g, "").replace("T", "-").replace("Z", "");
  const backupName = `_audit_events.jsonl.bak-${stamp}-${shortHash(originalRaw, 6)}`;
  const backupPath = path.join(ctx.archive_dir, backupName);
  writeFileAtomic(backupPath, originalRaw);
  const backupRaw = fs.readFileSync(backupPath, "utf8");
  if (backupRaw !== originalRaw) {
    try { fs.unlinkSync(backupPath); } catch { /* ignore */ }
    throw new Error("備份 _audit_events.jsonl 內容不一致，已中止修復。");
  }
  if (fs.readFileSync(auditPath, "utf8") !== originalRaw) {
    throw new Error("_audit_events.jsonl 在修復期間被修改，已中止修復（備份保留）。");
  }

  const trailingNewline = originalRaw.endsWith("\n") ? "\n" : "";
  const body = outLines.join("\n").replace(/\n+$/, "");
  writeFileAtomic(auditPath, `${body}${trailingNewline || "\n"}`);

  ctx.recordMaintenanceRun({
    task_type: "rebuild_review_repair",
    status: "ok",
    summary: `對齊 _audit_events.jsonl 孤立代理字元 ${repairedLines.length} 筆（備份 ${backupName}）`,
    details: {
      action: "repair_audit_surrogates",
      repaired_lines: repairedLines,
      backup_relpath: backupName,
    },
  });
  return { repaired_lines: repairedLines, backup_relpath: backupName };
}
