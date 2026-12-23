import { lstat } from "node:fs/promises";

/** Combines SQLite main and WAL metadata so WAL-only writes trigger rescans. */
export async function sqliteSourceFingerprint(path: string): Promise<{
  mtimeMs: number;
  size: number;
}> {
  const main = await lstat(path);
  const wal = await lstat(`${path}-wal`).catch(() => undefined);
  return {
    mtimeMs: Math.max(main.mtimeMs, wal?.mtimeMs ?? 0),
    size: main.size + (wal?.size ?? 0),
  };
}
