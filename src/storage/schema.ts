import { DatabaseSync } from "node:sqlite";
import { sanitizeBranches } from "../detectors.ts";
import { ARCHIVE_SCHEMA_VERSION, SCHEMA_MIGRATIONS } from "../schema_doc.ts";
import { toTaipeiDate } from "../time.ts";
import type { ConversationBranch } from "./types.ts";
import { inferChannelType, parseJsonSafe, rollbackQuietly, stripSnippetSentinels, utcNowIso } from "./utils.ts";

export function initArchiveDb(db: DatabaseSync, options?: { skipFtsIndex?: boolean }): void {
  db.exec("PRAGMA busy_timeout=5000;");
  db.exec("PRAGMA journal_mode=WAL;");
  db.exec("PRAGMA synchronous=NORMAL;");
  db.exec("PRAGMA cache_size=-65536;");
  db.exec("PRAGMA temp_store=MEMORY;");
  db.exec("PRAGMA foreign_keys=ON;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT NOT NULL,
      account_id TEXT NOT NULL DEFAULT 'default',
      external_id TEXT NOT NULL,
      title TEXT NOT NULL,
      url TEXT DEFAULT '',
      source_type TEXT DEFAULT 'web',
      model_name TEXT NOT NULL DEFAULT '',
      system_prompt TEXT NOT NULL DEFAULT '',
      custom_instructions TEXT NOT NULL DEFAULT '',
      project_name TEXT NOT NULL DEFAULT '',
      model_params_json TEXT NOT NULL DEFAULT '{}',
      has_sensitive INTEGER NOT NULL DEFAULT 0,
      sensitive_types_json TEXT NOT NULL DEFAULT '[]',
      branches_json TEXT NOT NULL DEFAULT '[]',
      related_conversation_ids_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL DEFAULT '',
      sidebar_missing_strikes INTEGER NOT NULL DEFAULT 0,
      is_deleted INTEGER NOT NULL DEFAULT 0,
      deleted_at TEXT NOT NULL DEFAULT '',
      message_count INTEGER DEFAULT 0,
      deleted_message_count INTEGER DEFAULT 0,
      folder_relpath TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      UNIQUE(platform, account_id, external_id)
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      speaker TEXT NOT NULL DEFAULT '',
      content_md TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT '',
      taipei_date TEXT NOT NULL DEFAULT '',
      first_seen_at TEXT NOT NULL DEFAULT '',
      last_seen_at TEXT NOT NULL DEFAULT '',
      timestamp_source TEXT NOT NULL DEFAULT 'source',
      platform_msg_id TEXT NOT NULL DEFAULT '',
      model_name TEXT NOT NULL DEFAULT '',
      citations_json TEXT NOT NULL DEFAULT '[]',
      sensitive_tags_json TEXT NOT NULL DEFAULT '[]',
      missing_strikes INTEGER NOT NULL DEFAULT 0,
      partial_missing_strikes INTEGER NOT NULL DEFAULT 0,
      edited_at TEXT NOT NULL DEFAULT '',
      previous_versions_json TEXT NOT NULL DEFAULT '[]',
      is_deleted INTEGER NOT NULL DEFAULT 0,
      deleted_at TEXT NOT NULL DEFAULT '',
      attachments_json TEXT NOT NULL DEFAULT '[]',
      msg_hash TEXT NOT NULL,
      FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_messages_conv
      ON messages(conversation_id, is_deleted, seq);

    CREATE TABLE IF NOT EXISTS assets (
      sha256 TEXT PRIMARY KEY,
      relpath TEXT NOT NULL,
      thumb_relpath TEXT NOT NULL DEFAULT '',
      original_mime TEXT DEFAULT '',
      stored_mime TEXT DEFAULT '',
      width INTEGER DEFAULT 0,
      height INTEGER DEFAULT 0,
      size_bytes INTEGER DEFAULT 0,
      ocr_text TEXT NOT NULL DEFAULT '',
      ocr_status TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_type TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL DEFAULT '',
      conversation_id INTEGER NOT NULL,
      platform TEXT NOT NULL,
      account_id TEXT NOT NULL DEFAULT 'default',
      conversation_title TEXT NOT NULL,
      role TEXT DEFAULT '',
      speaker TEXT DEFAULT '',
      seq INTEGER DEFAULT -1,
      content_preview TEXT DEFAULT '',
      previous_content TEXT DEFAULT '',
      new_content TEXT DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_audit_conv ON audit_events(conversation_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_type ON audit_events(event_type, id DESC);

    CREATE TABLE IF NOT EXISTS schema_meta (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS raw_imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT NOT NULL,
      account_id TEXT NOT NULL DEFAULT 'default',
      original_filename TEXT NOT NULL,
      vault_relpath TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      imported_at TEXT NOT NULL,
      created_count INTEGER NOT NULL DEFAULT 0,
      updated_count INTEGER NOT NULL DEFAULT 0,
      unchanged_count INTEGER NOT NULL DEFAULT 0,
      skipped_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_raw_imports_plat ON raw_imports(platform, imported_at DESC);

    CREATE TABLE IF NOT EXISTS maintenance_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_type TEXT NOT NULL,
      status TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      details_json TEXT NOT NULL DEFAULT '{}',
      ran_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_maint_type ON maintenance_runs(task_type, id DESC);

    CREATE TABLE IF NOT EXISTS adapter_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT NOT NULL,
      account_id TEXT NOT NULL DEFAULT 'default',
      event_type TEXT NOT NULL,
      message_count INTEGER NOT NULL DEFAULT 0,
      url TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '',
      recorded_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_adapter_events_plat ON adapter_events(platform, recorded_at DESC);

    CREATE TABLE IF NOT EXISTS life_stages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      color TEXT NOT NULL DEFAULT '#3b82f6',
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS people (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      display_name TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      is_self INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS person_aliases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      person_id INTEGER NOT NULL,
      platform TEXT NOT NULL,
      speaker_name TEXT NOT NULL,
      UNIQUE(platform, speaker_name),
      FOREIGN KEY(person_id) REFERENCES people(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_person_aliases_pid ON person_aliases(person_id);

    CREATE TABLE IF NOT EXISTS fts_row_map (
      conversation_id INTEGER PRIMARY KEY,
      fts_rowid INTEGER NOT NULL DEFAULT 0,
      trigram_rowid INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS conversation_embeddings (
      conversation_id INTEGER PRIMARY KEY,
      model TEXT NOT NULL,
      vector_json TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS duplicate_review_ignored (
      id_a INTEGER NOT NULL,
      id_b INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (id_a, id_b)
    );

    CREATE INDEX IF NOT EXISTS idx_conv_active_updated
      ON conversations(is_deleted, updated_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_conv_all_updated
      ON conversations(updated_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_conv_plat_updated
      ON conversations(is_deleted, platform, updated_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_conv_plat_acct_updated
      ON conversations(is_deleted, platform, account_id, updated_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_conv_sens_updated
      ON conversations(is_deleted, has_sensitive, updated_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_conv_stats_cover
      ON conversations(is_deleted, has_sensitive, platform, account_id, source_type, message_count, deleted_message_count, last_seen_at, updated_at);
    CREATE INDEX IF NOT EXISTS idx_conv_account
      ON conversations(account_id);
    CREATE INDEX IF NOT EXISTS idx_messages_stats
      ON messages(is_deleted, role, conversation_id, LENGTH(content_md));
    CREATE INDEX IF NOT EXISTS idx_messages_weekly
      ON messages(is_deleted, COALESCE(NULLIF(first_seen_at, ''), created_at), conversation_id, created_at, first_seen_at, timestamp_source);
    CREATE INDEX IF NOT EXISTS idx_messages_speaker_stats
      ON messages(is_deleted, speaker, conversation_id, created_at, first_seen_at);
    CREATE INDEX IF NOT EXISTS idx_assets_size
      ON assets(size_bytes);
  `);

  migrateColumnsIfNeeded(db);
  ensureSchemaVersion(db);
  // Temp rebuild/verify DBs skip FTS entirely: search never runs on them,
  // and building unicode61+trigram indexes over the whole archive is the
  // single most expensive part of a rebuild. A later normal open of such a
  // DB creates and backfills the FTS tables via ensureFtsTable.
  if (!options?.skipFtsIndex) ensureFtsTable(db);
}

export function ensureSchemaVersion(db: DatabaseSync): void {
  const existingRows = db
    .prepare("SELECT version FROM schema_meta")
    .all() as Array<{ version: number }>;
  const applied = new Set(existingRows.map((r) => Number(r.version)));
  const userVerRow = db.prepare("PRAGMA user_version").get() as
    | { user_version?: number }
    | undefined;
  const allMigrationsApplied = SCHEMA_MIGRATIONS.every((m) => applied.has(m.version));
  if (allMigrationsApplied && Number(userVerRow?.user_version || 0) === ARCHIVE_SCHEMA_VERSION) {
    return;
  }
  const now = utcNowIso();
  const ins = db.prepare(
    "INSERT OR IGNORE INTO schema_meta (version, applied_at, summary) VALUES (?, ?, ?)"
  );
  for (const m of SCHEMA_MIGRATIONS) {
    if (!applied.has(m.version)) {
      ins.run(m.version, now, m.summary);
    }
  }
  db.exec(`PRAGMA user_version = ${ARCHIVE_SCHEMA_VERSION};`);
}

export function migrateColumnsIfNeeded(db: DatabaseSync): void {
  const convCols = new Set(
    (db.prepare("PRAGMA table_info(conversations)").all() as Array<Record<string, unknown>>).map(
      (r) => String(r.name)
    )
  );
  const convMigrations: Array<[string, string]> = [
    ["account_id", "ALTER TABLE conversations ADD COLUMN account_id TEXT NOT NULL DEFAULT 'default';"],
    ["model_name", "ALTER TABLE conversations ADD COLUMN model_name TEXT NOT NULL DEFAULT '';"],
    ["system_prompt", "ALTER TABLE conversations ADD COLUMN system_prompt TEXT NOT NULL DEFAULT '';"],
    ["custom_instructions", "ALTER TABLE conversations ADD COLUMN custom_instructions TEXT NOT NULL DEFAULT '';"],
    ["project_name", "ALTER TABLE conversations ADD COLUMN project_name TEXT NOT NULL DEFAULT '';"],
    ["model_params_json", "ALTER TABLE conversations ADD COLUMN model_params_json TEXT NOT NULL DEFAULT '{}';"],
    ["has_sensitive", "ALTER TABLE conversations ADD COLUMN has_sensitive INTEGER NOT NULL DEFAULT 0;"],
    ["sensitive_types_json", "ALTER TABLE conversations ADD COLUMN sensitive_types_json TEXT NOT NULL DEFAULT '[]';"],
    ["branches_json", "ALTER TABLE conversations ADD COLUMN branches_json TEXT NOT NULL DEFAULT '[]';"],
    ["last_seen_at", "ALTER TABLE conversations ADD COLUMN last_seen_at TEXT NOT NULL DEFAULT '';"],
    ["sidebar_missing_strikes", "ALTER TABLE conversations ADD COLUMN sidebar_missing_strikes INTEGER NOT NULL DEFAULT 0;"],
    ["is_deleted", "ALTER TABLE conversations ADD COLUMN is_deleted INTEGER NOT NULL DEFAULT 0;"],
    ["deleted_at", "ALTER TABLE conversations ADD COLUMN deleted_at TEXT NOT NULL DEFAULT '';"],
    ["deleted_message_count", "ALTER TABLE conversations ADD COLUMN deleted_message_count INTEGER DEFAULT 0;"],
    [
      "related_conversation_ids_json",
      "ALTER TABLE conversations ADD COLUMN related_conversation_ids_json TEXT NOT NULL DEFAULT '[]';",
    ],
  ];
  for (const [col, sql] of convMigrations) {
    if (!convCols.has(col)) db.exec(sql);
  }

  const msgCols = new Set(
    (db.prepare("PRAGMA table_info(messages)").all() as Array<Record<string, unknown>>).map(
      (r) => String(r.name)
    )
  );
  const msgMigrations: Array<[string, string]> = [
    ["speaker", "ALTER TABLE messages ADD COLUMN speaker TEXT NOT NULL DEFAULT '';"],
    ["taipei_date", "ALTER TABLE messages ADD COLUMN taipei_date TEXT NOT NULL DEFAULT '';"],
    ["first_seen_at", "ALTER TABLE messages ADD COLUMN first_seen_at TEXT NOT NULL DEFAULT '';"],
    ["last_seen_at", "ALTER TABLE messages ADD COLUMN last_seen_at TEXT NOT NULL DEFAULT '';"],
    ["timestamp_source", "ALTER TABLE messages ADD COLUMN timestamp_source TEXT NOT NULL DEFAULT 'source';"],
    ["platform_msg_id", "ALTER TABLE messages ADD COLUMN platform_msg_id TEXT NOT NULL DEFAULT '';"],
    ["model_name", "ALTER TABLE messages ADD COLUMN model_name TEXT NOT NULL DEFAULT '';"],
    ["citations_json", "ALTER TABLE messages ADD COLUMN citations_json TEXT NOT NULL DEFAULT '[]';"],
    ["sensitive_tags_json", "ALTER TABLE messages ADD COLUMN sensitive_tags_json TEXT NOT NULL DEFAULT '[]';"],
    ["missing_strikes", "ALTER TABLE messages ADD COLUMN missing_strikes INTEGER NOT NULL DEFAULT 0;"],
    ["partial_missing_strikes", "ALTER TABLE messages ADD COLUMN partial_missing_strikes INTEGER NOT NULL DEFAULT 0;"],
    ["edited_at", "ALTER TABLE messages ADD COLUMN edited_at TEXT NOT NULL DEFAULT '';"],
    ["previous_versions_json", "ALTER TABLE messages ADD COLUMN previous_versions_json TEXT NOT NULL DEFAULT '[]';"],
    ["is_deleted", "ALTER TABLE messages ADD COLUMN is_deleted INTEGER NOT NULL DEFAULT 0;"],
    ["deleted_at", "ALTER TABLE messages ADD COLUMN deleted_at TEXT NOT NULL DEFAULT '';"],
  ];
  for (const [col, sql] of msgMigrations) {
    if (!msgCols.has(col)) db.exec(sql);
  }

  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_messages_taipei_date ON messages(is_deleted, taipei_date, conversation_id, created_at, seq);"
  );

  const assetCols = new Set(
    (db.prepare("PRAGMA table_info(assets)").all() as Array<Record<string, unknown>>).map(
      (r) => String(r.name)
    )
  );
  if (!assetCols.has("thumb_relpath")) {
    db.exec("ALTER TABLE assets ADD COLUMN thumb_relpath TEXT NOT NULL DEFAULT '';");
  }
  if (!assetCols.has("ocr_text")) {
    db.exec("ALTER TABLE assets ADD COLUMN ocr_text TEXT NOT NULL DEFAULT '';");
  }
  if (!assetCols.has("ocr_status")) {
    db.exec("ALTER TABLE assets ADD COLUMN ocr_status TEXT NOT NULL DEFAULT '';");
  }

  const peopleCols = new Set(
    (db.prepare("PRAGMA table_info(people)").all() as Array<Record<string, unknown>>).map(
      (r) => String(r.name)
    )
  );
  if (!peopleCols.has("is_self")) {
    db.exec("ALTER TABLE people ADD COLUMN is_self INTEGER NOT NULL DEFAULT 0;");
  }

  const evCols = new Set(
    (db.prepare("PRAGMA table_info(audit_events)").all() as Array<Record<string, unknown>>).map(
      (r) => String(r.name)
    )
  );
  if (!evCols.has("last_seen_at")) {
    db.exec("ALTER TABLE audit_events ADD COLUMN last_seen_at TEXT NOT NULL DEFAULT '';");
  }

  // Linear primary-key cursor backfill of messages.taipei_date for pre-v4 databases
  const hasBlankTaipeiDate = db
    .prepare("SELECT 1 FROM messages WHERE taipei_date = '' LIMIT 1")
    .get();
  if (hasBlankTaipeiDate) {
    const selectBlank = db.prepare(
      `SELECT m.id, m.created_at, m.first_seen_at, c.created_at AS conv_created_at
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE m.id > ? AND m.taipei_date = ''
       ORDER BY m.id ASC
       LIMIT 2000`
    );
    const updateDate = db.prepare("UPDATE messages SET taipei_date = ? WHERE id = ?");
    let lastId = 0;
    while (true) {
      const batch = selectBlank.all(lastId) as Array<Record<string, unknown>>;
      if (batch.length === 0) break;
      db.exec("BEGIN IMMEDIATE;");
      try {
        for (const r of batch) {
          const effTs = String(r.created_at || r.first_seen_at || r.conv_created_at || "");
          const td = toTaipeiDate(effTs) || "0000-00-00";
          updateDate.run(td, Number(r.id));
        }
        db.exec("COMMIT;");
      } catch (err) {
        rollbackQuietly(db);
        throw err;
      }
      lastId = Number(batch[batch.length - 1].id);
      if (batch.length < 2000) break;
    }
  }
}

export function ensureFtsTable(db: DatabaseSync): void {
  const ftsRow = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='conversations_fts'")
    .get() as Record<string, unknown> | undefined;
  const ftsSql = ftsRow ? String(ftsRow.sql || "") : "";
  const needsMainRebuild = !ftsRow || !ftsSql.includes("account_id");

  const trigramRow = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='conversations_fts_trigram'")
    .get() as Record<string, unknown> | undefined;
  const trigramSql = trigramRow ? String(trigramRow.sql || "") : "";
  const needsTrigramRebuild = !trigramRow || !trigramSql.includes("trigram");

  if (!needsMainRebuild && !needsTrigramRebuild) return;

  if (needsMainRebuild) {
    if (ftsRow) {
      db.exec("DROP TABLE conversations_fts;");
    }
    db.exec(`
      CREATE VIRTUAL TABLE conversations_fts USING fts5(
        conversation_id UNINDEXED,
        platform,
        account_id,
        title,
        full_text,
        tokenize='unicode61'
      );
    `);
  }

  if (needsTrigramRebuild) {
    if (trigramRow) {
      db.exec("DROP TABLE conversations_fts_trigram;");
    }
    db.exec(`
      CREATE VIRTUAL TABLE conversations_fts_trigram USING fts5(
        conversation_id UNINDEXED,
        platform,
        account_id,
        title,
        full_text,
        tokenize='trigram'
      );
    `);
  }

  const convs = db
    .prepare("SELECT id, platform, account_id, title, system_prompt, branches_json FROM conversations")
    .all() as Array<Record<string, unknown>>;
  const getMsgs = db.prepare(
    "SELECT content_md FROM messages WHERE conversation_id = ? ORDER BY is_deleted ASC, seq ASC"
  );
  const insFts = needsMainRebuild
    ? db.prepare(
        "INSERT INTO conversations_fts (rowid, conversation_id, platform, account_id, title, full_text) VALUES (?, ?, ?, ?, ?, ?)"
      )
    : null;
  const insTrigram = needsTrigramRebuild
    ? db.prepare(
        "INSERT INTO conversations_fts_trigram (rowid, conversation_id, platform, account_id, title, full_text) VALUES (?, ?, ?, ?, ?, ?)"
      )
    : null;
  const upsertMap = db.prepare(
    `INSERT INTO fts_row_map (conversation_id, fts_rowid, trigram_rowid)
     VALUES (?, ?, ?)
     ON CONFLICT(conversation_id) DO UPDATE SET
       fts_rowid = CASE WHEN excluded.fts_rowid > 0 THEN excluded.fts_rowid ELSE fts_row_map.fts_rowid END,
       trigram_rowid = CASE WHEN excluded.trigram_rowid > 0 THEN excluded.trigram_rowid ELSE fts_row_map.trigram_rowid END`
  );
  for (const c of convs) {
    const convId = Number(c.id);
    const msgs = getMsgs.all(convId) as Array<Record<string, unknown>>;
    const branches = sanitizeBranches(parseJsonSafe<ConversationBranch[]>(c.branches_json, []));
    const branchTexts = branches.flatMap((b) => b.messages.map((bm) => bm.content_md));
    const safeTitle = stripSnippetSentinels(String(c.title || ""));
    const fullText = stripSnippetSentinels(
      [
        String(c.system_prompt || ""),
        ...msgs.map((m) => String(m.content_md || "")),
        ...branchTexts,
      ]
        .filter(Boolean)
        .join("\n\n")
    );
    if (insFts) {
      insFts.run(convId, convId, String(c.platform), String(c.account_id), safeTitle, fullText);
    }
    if (insTrigram) {
      insTrigram.run(convId, convId, String(c.platform), String(c.account_id), safeTitle, fullText);
    }
    upsertMap.run(convId, needsMainRebuild ? convId : 0, needsTrigramRebuild ? convId : 0);
  }
}
