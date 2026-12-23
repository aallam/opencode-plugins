import { setTimeout as sleep } from "node:timers/promises";
import { isIndexingPaused, setIndexingPaused } from "../index/control";
import { assertTables, CORE_DDL, DDL, DROP_DDL, FTS_TABLE, SCHEMA_VERSION } from "../index/schema";
import { isBusyError, openSqliteReadWrite, type SqliteDb } from "../runtime/sqlite";

async function busyRetry<T>(operation: () => T, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      return operation();
    } catch (error) {
      if (!isBusyError(error) || Date.now() >= deadline) throw error;
      await sleep(50);
    }
  }
}

/** Result of clearing the index, including any failure to reclaim disk space afterward. */
export interface PurgeResult {
  paused: boolean;
  compactionWarning?: string;
}

/** Updates indexing for an existing memory store without touching source data. */
export async function updateIndexing(storePath: string, paused: boolean): Promise<void> {
  const db = await openIndexForControl(storePath);
  try {
    await busyRetry(() => setIndexingPaused(db, paused));
  } finally {
    db.close();
  }
}

/** Pauses and clears a confirmed, existing index. Source histories remain untouched. */
export async function purgeIndex(storePath: string): Promise<PurgeResult> {
  const db = await openIndexForControl(storePath, true);
  try {
    await busyRetry(() => setIndexingPaused(db, true));
    const deadline = Date.now() + 10_000;
    while (!clearWhenIdle(db)) {
      if (Date.now() >= deadline) {
        throw new Error(
          "Indexing is paused, but a writer is still finishing. Retry purge when the writer is idle.",
        );
      }
      await sleep(100);
    }

    let compactionWarning: string | undefined;
    try {
      db.exec("VACUUM");
      const checkpoint = db.get<{ busy: number }>("PRAGMA wal_checkpoint(TRUNCATE)");
      if (checkpoint?.busy) compactionWarning = "an open reader is keeping the WAL on disk";
    } catch (error) {
      compactionWarning = error instanceof Error ? error.message : String(error);
    }
    return { paused: isIndexingPaused(db), compactionWarning };
  } finally {
    db.close();
  }
}

async function openIndexForControl(path: string, allowLegacy = false): Promise<SqliteDb> {
  const opened = await openSqliteReadWrite(path);
  if (!opened.ok) throw new Error(opened.reason);
  try {
    assertTables(opened.db, { fts5: false });
    const version = opened.db.get<{ user_version: number }>("PRAGMA user_version")?.user_version;
    if (typeof version !== "number" || version > SCHEMA_VERSION) {
      throw new Error(`unsupported memory index schema: ${String(version)}`);
    }
    if (!allowLegacy && version !== SCHEMA_VERSION) {
      throw new Error(`memory index schema ${SCHEMA_VERSION} required; found ${version}`);
    }
    return opened.db;
  } catch (error) {
    opened.db.close();
    throw error;
  }
}

function clearWhenIdle(db: SqliteDb): boolean {
  let began = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    began = true;
    if (!isIndexingPaused(db)) throw new Error("Indexing resumed while waiting to purge");
    const lease = db.get<{ pid: number; expires_ms: number }>(
      "SELECT pid, expires_ms FROM writer_lease WHERE id = 1",
    );
    if (lease && lease.expires_ms > Date.now() && writerProcessExists(lease.pid)) {
      db.exec("ROLLBACK");
      began = false;
      return false;
    }
    const hasFts = db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [
      FTS_TABLE,
    ]);
    for (const statement of DROP_DDL) db.exec(statement);
    for (const statement of hasFts ? DDL : CORE_DDL) db.exec(statement);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    setIndexingPaused(db, true);
    db.exec("COMMIT");
    began = false;
    return true;
  } catch (error) {
    if (began) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // The original error is the useful one.
      }
    }
    if (isBusyError(error)) return false;
    throw error;
  }
}

function writerProcessExists(pid: number): boolean {
  // An expired lease can belong to a live writer that has not run its heartbeat yet.
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
