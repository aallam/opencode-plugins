import type { SqliteDb } from "../runtime/sqlite";

const PAUSE_KEY = "indexing_paused";

/** Reads the pause setting shared by all writers of this index. */
export function isIndexingPaused(db: SqliteDb): boolean {
  return (
    db.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", [PAUSE_KEY])?.value === "1"
  );
}

/** Persists the desired writer state without changing the existing index contents. */
export function setIndexingPaused(db: SqliteDb, paused: boolean): void {
  db.run(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [PAUSE_KEY, paused ? "1" : "0"],
  );
}
