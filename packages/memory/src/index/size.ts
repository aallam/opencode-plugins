import { stat } from "node:fs/promises";
import type { SqliteDb } from "../runtime/sqlite";

const TRUNCATION_MARKER = "\n[truncated]";

/** Bounds stored text on a UTF-8 boundary and appends an explicit truncation marker. */
export function limitStoredText(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const marker = Buffer.byteLength(TRUNCATION_MARKER, "utf8") <= maxBytes ? TRUNCATION_MARKER : "";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(marker, "utf8"));
  const buffer = Buffer.from(value, "utf8");
  let cut = Math.min(budget, buffer.length);
  while (cut > 0 && cut < buffer.length && (buffer[cut]! & 0xc0) === 0x80) cut -= 1;
  return buffer.subarray(0, cut).toString("utf8") + marker;
}

/** SQLite allocation and, for a file-backed index, the on-disk footprint. */
export interface IndexSize {
  allocatedBytes: number;
  freeBytes: number;
  disk?: {
    databaseBytes: number;
    walBytes: number;
    sharedMemoryBytes: number;
    totalBytes: number;
  };
}

/** Measures the existing index without triggering scans or checkpoints. */
export async function collectIndexSize(db: SqliteDb, path: string): Promise<IndexSize> {
  const pageSize = db.get<{ page_size: number }>("PRAGMA page_size")?.page_size ?? 0;
  const pages = db.get<{ page_count: number }>("PRAGMA page_count")?.page_count ?? 0;
  const freePages =
    db.get<{ freelist_count: number }>("PRAGMA freelist_count")?.freelist_count ?? 0;
  const size: IndexSize = { allocatedBytes: pages * pageSize, freeBytes: freePages * pageSize };
  if (path === ":memory:") return size;

  const [databaseBytes, walBytes, sharedMemoryBytes] = await Promise.all([
    fileSize(path),
    fileSize(`${path}-wal`),
    fileSize(`${path}-shm`),
  ]);
  return {
    ...size,
    disk: {
      databaseBytes,
      walBytes,
      sharedMemoryBytes,
      totalBytes: databaseBytes + walBytes + sharedMemoryBytes,
    },
  };
}

async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch (error) {
    // SQLite can remove a sidecar between opening the database and measuring it.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}
