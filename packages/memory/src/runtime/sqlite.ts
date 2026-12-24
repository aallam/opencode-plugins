import { open, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** A value SQLite can bind directly. */
export type SqlValue = string | number | bigint | null | Uint8Array;

/** Result of opening a SQLite database: a handle or a human-readable failure. */
export type OpenResult = { ok: true; db: SqliteDb } | { ok: false; reason: string };

/** Synchronous SQLite handle shared by the Bun and Node runtimes. */
export interface SqliteDb {
  exec(sql: string): void;
  run(sql: string, params?: SqlValue[]): { changes: number; lastInsertRowid: number };
  get<T = Record<string, unknown>>(sql: string, params?: SqlValue[]): T | undefined;
  all<T = Record<string, unknown>>(sql: string, params?: SqlValue[]): T[];
  close(): void;
}

interface Primitives {
  exec(sql: string): void;
  run(sql: string, params: SqlValue[]): { changes: number; lastInsertRowid: number };
  get(sql: string, params: SqlValue[]): unknown;
  all(sql: string, params: SqlValue[]): unknown[];
  close(): void;
}

function makeDb(primitives: Primitives): SqliteDb {
  let closed = false;
  return {
    exec: (sql) => primitives.exec(sql),
    run: (sql, params = []) => primitives.run(sql, params),
    get: <T = Record<string, unknown>>(sql: string, params: SqlValue[] = []) =>
      primitives.get(sql, params) as T | undefined,
    all: <T = Record<string, unknown>>(sql: string, params: SqlValue[] = []) =>
      primitives.all(sql, params) as T[],
    close: () => {
      if (closed) return;
      closed = true;
      primitives.close();
    },
  };
}

function nodePrimitives(db: import("node:sqlite").DatabaseSync): Primitives {
  const statements = new Map<string, ReturnType<typeof db.prepare>>();
  const statement = (sql: string) => {
    let prepared = statements.get(sql);
    if (!prepared) {
      prepared = db.prepare(sql);
      statements.set(sql, prepared);
    }
    return prepared;
  };

  return {
    exec: (sql) => db.exec(sql),
    run: (sql, params) => {
      const result = statement(sql).run(...params);
      return {
        changes: Number(result.changes),
        lastInsertRowid: Number(result.lastInsertRowid),
      };
    },
    get: (sql, params) => statement(sql).get(...params),
    all: (sql, params) => statement(sql).all(...params),
    close: () => db.close(),
  };
}

function bunPrimitives(db: import("bun:sqlite").Database): Primitives {
  const changesNow = () => {
    const row = db.query("SELECT changes() AS c").get() as { c?: number | bigint } | undefined;
    return Number(row?.c ?? 0);
  };
  const lastRowidNow = () => {
    const row = db.query("SELECT last_insert_rowid() AS r").get() as
      { r?: number | bigint } | undefined;
    return Number(row?.r ?? 0);
  };

  return {
    exec: (sql) => db.exec(sql),
    run: (sql, params) => {
      const result = db.query(sql).run(...params);
      const changes =
        typeof result?.changes === "number"
          ? result.changes
          : typeof result?.changes === "bigint"
            ? Number(result.changes)
            : changesNow();
      const lastInsertRowid =
        result?.lastInsertRowid == null ? lastRowidNow() : Number(result.lastInsertRowid);
      return { changes, lastInsertRowid };
    },
    get: (sql, params) => db.query(sql).get(...params),
    all: (sql, params) => db.query(sql).all(...params),
    close: () => db.close(),
  };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isBunRuntime(): boolean {
  return typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
}

let nodeSqlite: Promise<typeof import("node:sqlite")> | undefined;

async function loadNodeSqlite(): Promise<typeof import("node:sqlite")> {
  nodeSqlite ??= importNodeSqlite();
  return nodeSqlite;
}

async function importNodeSqlite(): Promise<typeof import("node:sqlite")> {
  // Node emits an ExperimentalWarning when node:sqlite loads. Suppress only that warning so CLI
  // output stays usable while other warnings continue to surface.
  const original = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
    const options = args[0];
    const type =
      typeof options === "string"
        ? options
        : options !== null && typeof options === "object" && "type" in options
          ? (options as { type?: unknown }).type
          : undefined;
    const message = typeof warning === "string" ? warning : warning.message;
    if (type === "ExperimentalWarning" && message.startsWith("SQLite is an experimental feature")) {
      return;
    }
    return Reflect.apply(original, process, [warning, ...args]);
  }) as typeof process.emitWarning;
  try {
    // Keep the specifier dynamic so bundlers do not rewrite `node:sqlite`.
    const specifier = "node:sqlite";
    return (await import(specifier)) as typeof import("node:sqlite");
  } finally {
    process.emitWarning = original;
  }
}

/** Opens or creates a SQLite file, preferring Bun's driver when available. */
export async function openSqlite(path: string): Promise<OpenResult> {
  try {
    if (isBunRuntime()) {
      const mod = await import("bun:sqlite");
      return { ok: true, db: makeDb(bunPrimitives(new mod.Database(path, { create: true }))) };
    }
    const mod = await loadNodeSqlite();
    return { ok: true, db: makeDb(nodePrimitives(new mod.DatabaseSync(path))) };
  } catch (error) {
    return { ok: false, reason: `cannot open ${path}: ${describeError(error)}` };
  }
}

/** Opens an existing SQLite file with query-only enforcement and a short busy timeout. */
export async function openSqliteReadOnly(path: string): Promise<OpenResult> {
  return openExistingSqlite(path, true);
}

/** Opens an existing index for control updates, without creating or migrating it. */
export async function openSqliteReadWrite(path: string): Promise<OpenResult> {
  return openExistingSqlite(path, false);
}

function sqliteUrl(path: string, params: Record<string, string>): string {
  const url = pathToFileURL(resolve(path));
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.href;
}

async function isWalDatabase(path: string): Promise<boolean> {
  const handle = await open(path, "r").catch(() => undefined);
  if (!handle) return false;
  try {
    const header = Buffer.alloc(20);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    return bytesRead >= header.length && (header[18] === 2 || header[19] === 2);
  } catch {
    return false;
  } finally {
    await handle.close();
  }
}

async function readOnlyPlans(path: string): Promise<("normal" | "immutable")[]> {
  if (!(await isWalDatabase(path))) return ["normal"];
  const [wal, shm] = await Promise.all([
    stat(`${path}-wal`).catch(() => undefined),
    stat(`${path}-shm`).catch(() => undefined),
  ]);
  const pendingWal = (wal?.size ?? 0) > 0;
  if (pendingWal) return ["normal"];
  if (wal && shm) return ["normal", "immutable"];
  return ["immutable", "normal"];
}

async function openExistingSqlite(path: string, readOnly: boolean): Promise<OpenResult> {
  if (path === ":memory:") {
    return { ok: false, reason: "in-memory database (:memory:) has no file to read" };
  }
  if (path.trim() === "") {
    return { ok: false, reason: "empty database path" };
  }

  const plans = readOnly ? await readOnlyPlans(path) : (["normal"] as const);
  let failure: OpenResult | undefined;
  for (const plan of plans) {
    const result = await openSqliteAttempt(path, readOnly, plan === "immutable");
    if (result.ok) return result;
    failure = result;
  }
  return failure ?? { ok: false, reason: `cannot open ${path}` };
}

async function openSqliteAttempt(
  path: string,
  readOnly: boolean,
  immutable: boolean,
): Promise<OpenResult> {
  const immutableUrl = immutable ? sqliteUrl(path, { mode: "ro", immutable: "1" }) : undefined;
  let db: SqliteDb;
  try {
    if (isBunRuntime()) {
      const mod = await import("bun:sqlite");
      const target = immutableUrl ?? path;
      db = makeDb(bunPrimitives(new mod.Database(target, { readonly: readOnly, create: false })));
    } else {
      const mod = await loadNodeSqlite();
      const target = immutableUrl ?? (readOnly ? path : sqliteUrl(path, { mode: "rw" }));
      db = makeDb(nodePrimitives(new mod.DatabaseSync(target, { readOnly })));
    }
  } catch (error) {
    return { ok: false, reason: `cannot open ${path}: ${describeError(error)}` };
  }

  try {
    if (readOnly) db.exec("PRAGMA query_only = 1");
    db.exec("PRAGMA busy_timeout = 500");
    db.get("SELECT count(*) AS n FROM sqlite_master");
  } catch (error) {
    try {
      db.close();
    } catch {
      // The open failed; the close is best effort.
    }
    return { ok: false, reason: `cannot read ${path}: ${describeError(error)}` };
  }

  return { ok: true, db };
}

/** Returns true when the database was built with FTS5. */
export function hasFts5(db: SqliteDb): boolean {
  try {
    db.exec("CREATE VIRTUAL TABLE temp.__opencode_memory_fts5_probe USING fts5(x)");
    db.exec("DROP TABLE temp.__opencode_memory_fts5_probe");
    return true;
  } catch {
    return false;
  }
}

/** Returns true when an error is SQLite lock contention rather than a real failure. */
export function isBusyError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const shaped = error as { code?: unknown; errcode?: unknown; message?: unknown };
  if (shaped.code === "SQLITE_BUSY") return true;
  if (typeof shaped.errcode === "number" && (shaped.errcode & 255) === 5) return true;
  return (
    typeof shaped.message === "string" && /SQLITE_BUSY|database is locked/i.test(shaped.message)
  );
}
