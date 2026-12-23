import type { SqliteDb } from "../runtime/sqlite";

/** Current derived-store schema version. */
export const SCHEMA_VERSION = 4;

/** Name of the optional FTS5 table. */
export const FTS_TABLE = "search_fts";
const FTS_ROW_MAP = "search_fts_rows";

/** Tables required for every store, independent of FTS5. */
export const REQUIRED_TABLES = [
  "meta",
  "sources",
  "sessions",
  "turns",
  "docs",
  "doc_evidence",
  "writer_lease",
] as const;

/** DDL for tables that do not require FTS5. */
export const CORE_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sources (
    id TEXT PRIMARY KEY,
    harness TEXT NOT NULL,
    kind TEXT NOT NULL,
    path TEXT NOT NULL,
    mtime_ms INTEGER,
    size INTEGER,
    byte_offset INTEGER,
    line_offset INTEGER,
    checkpoint TEXT NOT NULL DEFAULT '{}',
    last_indexed_ms INTEGER,
    error TEXT,
    stats TEXT NOT NULL DEFAULT '{}'
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    harness TEXT NOT NULL,
    external_id TEXT NOT NULL,
    parent_id TEXT,
    project TEXT,
    directory TEXT,
    title TEXT,
    created_ms INTEGER,
    updated_ms INTEGER,
    turn_count INTEGER NOT NULL DEFAULT 0,
    metadata TEXT NOT NULL DEFAULT '{}'
  )`,
  `CREATE TABLE IF NOT EXISTS turns (
    id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    harness TEXT NOT NULL,
    seq INTEGER NOT NULL,
    role TEXT NOT NULL,
    kind TEXT NOT NULL,
    tool_name TEXT,
    time_ms INTEGER,
    text TEXT NOT NULL,
    project TEXT,
    directory TEXT,
    citation TEXT NOT NULL DEFAULT '{}',
    hash TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS docs (
    id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    harness TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    body TEXT NOT NULL,
    project TEXT,
    source_path TEXT NOT NULL,
    source_line INTEGER,
    updated_ms INTEGER,
    citation TEXT NOT NULL DEFAULT '{}',
    hash TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS doc_evidence (
    id TEXT PRIMARY KEY,
    doc_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    harness TEXT NOT NULL,
    session_id TEXT,
    turn_id TEXT,
    source_path TEXT,
    line INTEGER,
    label TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS writer_lease (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    owner TEXT NOT NULL,
    pid INTEGER NOT NULL,
    expires_ms INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS turns_session_seq_idx ON turns (session_id, seq)`,
  `CREATE INDEX IF NOT EXISTS turns_project_time_idx ON turns (project, time_ms)`,
  `CREATE INDEX IF NOT EXISTS turns_harness_time_idx ON turns (harness, time_ms)`,
  `CREATE INDEX IF NOT EXISTS turns_source_idx ON turns (source_id)`,
  `CREATE INDEX IF NOT EXISTS docs_project_idx ON docs (project)`,
  `CREATE INDEX IF NOT EXISTS docs_harness_kind_idx ON docs (harness, kind)`,
  `CREATE INDEX IF NOT EXISTS docs_source_idx ON docs (source_id)`,
  `CREATE INDEX IF NOT EXISTS doc_evidence_doc_idx ON doc_evidence (doc_id)`,
  `CREATE INDEX IF NOT EXISTS doc_evidence_session_idx ON doc_evidence (harness, session_id)`,
  `CREATE INDEX IF NOT EXISTS doc_evidence_source_idx ON doc_evidence (source_id)`,
  `CREATE INDEX IF NOT EXISTS sessions_harness_project_idx ON sessions (harness, project, updated_ms)`,
  `CREATE INDEX IF NOT EXISTS sessions_source_idx ON sessions (source_id)`,
];

/** DDL that removes every derived table before a rebuild. */
export const DROP_DDL: readonly string[] = [
  `DROP TABLE IF EXISTS search_fts`,
  `DROP TABLE IF EXISTS search_fts_rows`,
  `DROP TABLE IF EXISTS doc_evidence`,
  `DROP TABLE IF EXISTS turns`,
  `DROP TABLE IF EXISTS docs`,
  `DROP TABLE IF EXISTS sessions`,
  `DROP TABLE IF EXISTS sources`,
  `DROP TABLE IF EXISTS writer_lease`,
  `DROP TABLE IF EXISTS meta`,
];

/** DDL for the optional FTS5 table. */
export const FTS_DDL: readonly string[] = [
  `CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
    record_id UNINDEXED,
    layer UNINDEXED,
    harness UNINDEXED,
    project UNINDEXED,
    title,
    body,
    tool_name,
    content='',
    contentless_delete=1,
    tokenize = 'unicode61 remove_diacritics 2'
  )`,
  `CREATE TABLE IF NOT EXISTS search_fts_rows (
    rowid INTEGER PRIMARY KEY,
    record_id TEXT NOT NULL UNIQUE
  )`,
];

/** Complete schema DDL when FTS5 is available. */
export const DDL: readonly string[] = [...CORE_DDL, ...FTS_DDL];

/** Options controlling optional schema pieces. */
export interface MigrateOptions {
  fts5?: boolean;
}

/** Migrates the derived store. Older schemas are rebuilt because the index is disposable. */
export function migrate(db: SqliteDb, options: MigrateOptions = {}): boolean {
  const fts5 = options.fts5 ?? true;
  const version = schemaVersion(db);
  if (version === SCHEMA_VERSION) {
    if (fts5 && (!tableExists(db, FTS_TABLE) || !tableExists(db, FTS_ROW_MAP))) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const hadFts = tableExists(db, FTS_TABLE);
        for (const statement of FTS_DDL) db.exec(statement);
        if (!hadFts) backfillFts(db);
        assertTables(db, { fts5 });
        db.exec("COMMIT");
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // The original failure is the one worth reporting.
        }
        throw error;
      }
      return false;
    }
    assertTables(db, { fts5 });
    return false;
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const statement of DROP_DDL) db.exec(statement);
    for (const statement of CORE_DDL) db.exec(statement);
    if (fts5) for (const statement of FTS_DDL) db.exec(statement);
    assertTables(db, { fts5 });
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec("COMMIT");
    return true;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The original failure is the one worth reporting.
    }
    throw error;
  }
}

function schemaVersion(db: SqliteDb): number {
  const row = db.get<{ user_version: number }>("PRAGMA user_version");
  const version = Number(row?.user_version ?? 0);
  if (!Number.isInteger(version) || version < 0) {
    throw new Error(`invalid store schema version: ${String(row?.user_version)}`);
  }
  if (version > SCHEMA_VERSION) {
    throw new Error(`store schema ${version} is newer than supported ${SCHEMA_VERSION}`);
  }
  return version;
}

function tableExists(db: SqliteDb, name: string): boolean {
  return (
    db.get<{ present: number }>(
      "SELECT 1 AS present FROM sqlite_master WHERE name = ? AND type IN ('table', 'view')",
      [name],
    ) !== undefined
  );
}

function backfillFts(db: SqliteDb): void {
  db.exec("DELETE FROM search_fts_rows");
  const insert = (
    recordId: string,
    layer: "turn" | "doc",
    harness: string,
    project: string | null,
    title: string,
    body: string,
    toolName: string | null,
  ) => {
    const rowid = db.run("INSERT INTO search_fts_rows (record_id) VALUES (?)", [
      recordId,
    ]).lastInsertRowid;
    db.run(
      `INSERT INTO search_fts (rowid, record_id, layer, harness, project, title, body, tool_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [rowid, recordId, layer, harness, project, title, body, toolName],
    );
  };
  for (const turn of db.all<{
    id: string;
    harness: string;
    project: string | null;
    text: string;
    tool_name: string | null;
  }>("SELECT id, harness, project, text, tool_name FROM turns")) {
    insert(turn.id, "turn", turn.harness, turn.project, "", turn.text, turn.tool_name);
  }
  for (const doc of db.all<{
    id: string;
    harness: string;
    project: string | null;
    title: string;
    description: string | null;
    body: string;
  }>("SELECT id, harness, project, title, description, body FROM docs")) {
    const body = doc.description ? `${doc.description}\n${doc.body}` : doc.body;
    insert(doc.id, "doc", doc.harness, doc.project, doc.title, body, null);
  }
}

/** Throws when the required tables are missing. */
export function assertTables(db: SqliteDb, options: MigrateOptions = {}): void {
  const fts5 = options.fts5 ?? true;
  const rows = db.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type IN ('table', 'view')",
  );
  const names = new Set(rows.map((row) => row.name));
  const required = fts5 ? [...REQUIRED_TABLES, FTS_TABLE] : [...REQUIRED_TABLES];
  const missing = required.filter((table) => !names.has(table));
  if (missing.length > 0) {
    throw new Error(`store schema is missing tables: ${missing.join(", ")}`);
  }
}
