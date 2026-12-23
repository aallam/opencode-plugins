import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, test, vi } from "vitest";
import type { Adapter } from "../src/adapters/types";
import { parseArgs } from "../src/cli/args";
import { purgeIndex, updateIndexing } from "../src/cli/control";
import { collectStatus, formatStatus } from "../src/cli/status";
import { SCHEMA_VERSION } from "../src/index/schema";
import { openStore } from "../src/index/store";
import { seedDoc, seedSession, seedTurn } from "./support/store";

const adapter: Adapter = {
  id: "test",
  discover: async () => ({ sources: [], skipped: [] }),
  parse: async function* () {
    return;
  },
};

describe("status CLI", () => {
  test("reads counts, metadata and writer state", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-memory-cli-"));
    const path = join(dir, "index.db");
    try {
      const opened = await openStore(path);
      if (!opened.ok) throw new Error(opened.reason);
      const store = opened.store;
      seedSession(store, { id: "opencode:cli" });
      seedTurn(store, { sessionId: "opencode:cli", text: "hello" });
      seedDoc(store, { title: "Doc", body: "Body" });
      store.setMeta("last_scan_at", "1234");
      store.acquireWriterLease("cli-test", 60_000);
      store.close();

      const status = await collectStatus(path);
      const text = formatStatus(status);

      expect(status.schemaVersion).toBe(SCHEMA_VERSION);
      expect(status.fts5).toBe(true);
      expect(status.lastScanAt).toBe(1234);
      expect(status.counts.turns).toBe(1);
      expect(status.counts.docs).toBe(1);
      expect(status.writerLease?.owner).toBe("cli-test");
      expect(status.paused).toBe(false);
      expect(status.size.allocatedBytes).toBeGreaterThan(0);
      expect(status.size.disk?.databaseBytes).toBe((await stat(path)).size);
      expect(text).toContain("Counts:");
      expect(text).toContain("On disk:");
      expect(text).toContain("Writer lease: active");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("persists pause and resume in the selected store without changing its records", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-memory-cli-"));
    const path = join(dir, "index #1.db");
    try {
      const opened = await openStore(path);
      if (!opened.ok) throw new Error(opened.reason);
      seedDoc(opened.store, { title: "Keep", body: "Still searchable" });
      opened.store.close();

      await updateIndexing(path, true);
      expect(await collectStatus(path)).toMatchObject({ paused: true, counts: { docs: 1 } });
      await updateIndexing(path, false);
      expect(await collectStatus(path)).toMatchObject({ paused: false, counts: { docs: 1 } });

      const missing = join(dir, "missing.db");
      await expect(updateIndexing(missing, true)).rejects.toThrow(/cannot open/);
      await expect(stat(missing)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each([true, false])(
    "purges the index in place and preserves its FTS mode (%s)",
    async (fts5) => {
      const dir = await mkdtemp(join(tmpdir(), "opencode-memory-purge-"));
      const path = join(dir, "index.db");
      const raw = join(dir, "source.jsonl");
      try {
        await writeFile(raw, "source history");
        const opened = await openStore(path, { fts5 });
        if (!opened.ok) throw new Error(opened.reason);
        const { store } = opened;
        try {
          seedSession(store, { id: "opencode:purge" });
          seedTurn(store, { sessionId: "opencode:purge", text: "indexed text ".repeat(20_000) });
          seedDoc(store, { title: "Derived", body: "Indexed" });
          store.setMeta("last_scan_at", "1234");
          const before = await collectStatus(path);
          expect(store.acquireWriterLease("active", 30_000)).toBe(true);

          const purge = purgeIndex(path);
          try {
            await vi.waitFor(async () => expect((await collectStatus(path)).paused).toBe(true));
            expect((await collectStatus(path)).counts.docs).toBe(1);
          } finally {
            store.releaseWriterLease("active");
            await expect(purge).resolves.toEqual({ paused: true, compactionWarning: undefined });
          }

          const after = await collectStatus(path);
          expect(after).toMatchObject({
            paused: true,
            fts5,
            schemaVersion: SCHEMA_VERSION,
            counts: { sources: 0, sessions: 0, turns: 0, docs: 0, evidence: 0 },
          });
          expect(after.lastScanAt).toBeUndefined();
          expect(after.size.allocatedBytes).toBeLessThan(before.size.allocatedBytes);
          expect(await readFile(raw, "utf8")).toBe("source history");
          expect(store.acquireWriterLease("still-paused", 30_000)).toBe(false);
          await updateIndexing(path, false);
          seedDoc(store, { title: "Rebuilt", body: "Indexed again" });
          expect((await collectStatus(path)).counts.docs).toBe(1);
        } finally {
          store.close();
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  test("waits for a transient writer transaction during purge", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-memory-purge-busy-"));
    const path = join(dir, "index.db");
    try {
      const opened = await openStore(path);
      if (!opened.ok) throw new Error(opened.reason);
      const { store } = opened;
      try {
        seedDoc(store, { title: "Busy", body: "Body" });
        store.db.exec("BEGIN IMMEDIATE");
        const purge = purgeIndex(path);
        await sleep(700);
        store.db.exec("COMMIT");
        await expect(purge).resolves.toEqual({ paused: true, compactionWarning: undefined });
        expect(await collectStatus(path)).toMatchObject({ paused: true, counts: { docs: 0 } });
      } finally {
        store.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("purges despite an unexpired lease with a dead PID", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-memory-purge-dead-"));
    const path = join(dir, "index.db");
    try {
      const opened = await openStore(path);
      if (!opened.ok) throw new Error(opened.reason);
      const { store } = opened;
      try {
        seedDoc(store, { title: "Dead", body: "Body" });
        store.db.run("INSERT INTO writer_lease (id, owner, pid, expires_ms) VALUES (1, ?, ?, ?)", [
          "dead-writer",
          2_147_483_647,
          Date.now() + 60_000,
        ]);
        const started = Date.now();
        const result = await purgeIndex(path);
        expect(result).toEqual({ paused: true, compactionWarning: undefined });
        expect(Date.now() - started).toBeLessThan(2_000);
      } finally {
        store.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("estimates source coverage from discovery", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-memory-cli-"));
    const path = join(dir, "index.db");
    try {
      const opened = await openStore(path);
      if (!opened.ok) throw new Error(opened.reason);
      const store = opened.store;
      store.upsertSource({
        id: "source:one",
        harness: "claude",
        kind: "claude-jsonl",
        path: "/one.jsonl",
        mtimeMs: 1_000,
        size: 100,
        byteOffset: 100,
        lastIndexedMs: 900,
        stats: {},
      });
      store.close();

      const status = await collectStatus(path, {
        progress: true,
        discovery: async () => ({
          sources: [
            {
              adapter,
              source: {
                id: "source:one",
                harness: "claude",
                kind: "claude-jsonl",
                path: "/one.jsonl",
                mtimeMs: 1_000,
                size: 100,
                checkpoint: {},
              },
            },
            {
              adapter,
              source: {
                id: "source:two",
                harness: "claude",
                kind: "claude-jsonl",
                path: "/two.jsonl",
                mtimeMs: 2_000,
                size: 100,
                checkpoint: {},
              },
            },
          ],
          skipped: [{ path: "/skip", reason: "symlink" }],
        }),
      });

      expect(status.progress).toMatchObject({
        approximate: true,
        sourcesDiscovered: 2,
        filesDiscovered: 2,
        filesIndexed: 1,
        filesPending: 1,
        filePercent: 50,
        databases: 0,
        erroredSources: 0,
        skipped: 1,
      });
      expect(formatStatus(status)).toContain("Progress: ~50% files");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("parses CLI arguments and rejects invalid flags", () => {
    expect(parseArgs(["status", "--json", "--progress"])).toMatchObject({
      json: true,
      progress: true,
    });
    expect(parseArgs(["--store=~/index.db"]).storePath).toBe(join(homedir(), "index.db"));
    expect(parseArgs(["--store", "~/index.db"]).storePath).toBe(join(homedir(), "index.db"));
    expect(parseArgs(["--help", "--bogus"]).help).toBe(true);
    expect(parseArgs(["pause", "--json"]).command).toBe("pause");
    expect(parseArgs(["resume", "--store", "index.db"]).command).toBe("resume");
    expect(parseArgs(["purge"]).command).toBe("purge");
    expect(() => parseArgs(["purge", "--yes"])).toThrow("unknown argument");
    expect(() => parseArgs(["pause", "--progress"])).toThrow("--progress only applies to status");
    expect(() => parseArgs(["pause", "resume"])).toThrow("specify only one command");
    expect(() => parseArgs(["--store"])).toThrow("--store requires a path");
    expect(() => parseArgs(["--store", "--json"])).toThrow("--store requires a path");
    expect(() => parseArgs(["--store", "pause"])).toThrow("--store requires a path");
    expect(() => parseArgs(["--store=purge"])).toThrow("--store requires a path");
    expect(() => parseArgs(["--bogus"])).toThrow("unknown argument");
  });

  test("reports missing and empty stores as errors", async () => {
    await expect(collectStatus(join(tmpdir(), "opencode-memory-missing.db"))).rejects.toThrow(
      /cannot open/,
    );

    const dir = await mkdtemp(join(tmpdir(), "opencode-memory-cli-"));
    try {
      const path = join(dir, "empty.db");
      await writeFile(path, "");
      await expect(collectStatus(path)).rejects.toThrow(/no such table/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reports a schema without FTS5", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-memory-cli-"));
    const path = join(dir, "index.db");
    try {
      const opened = await openStore(path, { fts5: false });
      if (!opened.ok) throw new Error(opened.reason);
      opened.store.close();

      const status = await collectStatus(path);

      expect(status.fts5).toBe(false);
      expect(formatStatus(status)).toContain("FTS5: no");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("excludes errored and incomplete sources from progress", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-memory-cli-"));
    const path = join(dir, "index.db");
    try {
      const opened = await openStore(path);
      if (!opened.ok) throw new Error(opened.reason);
      const store = opened.store;
      store.upsertSource({
        id: "source:error",
        harness: "codex",
        kind: "codex-jsonl",
        path: "/error.jsonl",
        mtimeMs: 1_000,
        size: 100,
        byteOffset: 100,
        stats: {},
      });
      store.setSourceError("source:error", "boom");
      store.upsertSource({
        id: "source:partial",
        harness: "codex",
        kind: "codex-jsonl",
        path: "/partial.jsonl",
        mtimeMs: 1_000,
        size: 100,
        byteOffset: 50,
        stats: {},
      });
      store.close();

      const status = await collectStatus(path, {
        progress: true,
        discovery: async () => ({
          sources: [
            discoverySource("source:error", "/error.jsonl"),
            discoverySource("source:partial", "/partial.jsonl"),
          ],
          skipped: [],
        }),
      });

      expect(status.progress).toMatchObject({
        filesDiscovered: 2,
        filesIndexed: 0,
        filesPending: 2,
        filePercent: 0,
        erroredSources: 1,
      });
      expect(formatStatus(status)).toContain("Errored sources: 1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reports no file progress when discovery is empty", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-memory-cli-"));
    const path = join(dir, "index.db");
    try {
      const opened = await openStore(path);
      if (!opened.ok) throw new Error(opened.reason);
      opened.store.close();

      const status = await collectStatus(path, {
        progress: true,
        discovery: async () => ({ sources: [], skipped: [] }),
      });

      expect(status.progress?.filePercent).toBeNull();
      expect(formatStatus(status)).toContain("n/a (no file sources)");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function discoverySource(id: string, path: string) {
  return {
    adapter,
    source: {
      id,
      harness: "codex" as const,
      kind: "codex-jsonl" as const,
      path,
      mtimeMs: 1_000,
      size: 100,
      checkpoint: {},
    },
  };
}
