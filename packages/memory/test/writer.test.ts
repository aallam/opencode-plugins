import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Adapter, ParseBatch, SourceRef } from "../src/adapters/types";
import { updateIndexing } from "../src/cli/control";
import { openStore, type Store } from "../src/index/store";
import { createWriter, type Writer } from "../src/index/writer";
import { createLogger } from "../src/log";

const dirs: string[] = [];
const stores: Store[] = [];
const writers: Writer[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "opencode-memory-writer-"));
  dirs.push(dir);
  return dir;
}

async function newStore(): Promise<Store> {
  const opened = await openStore(join(await tempDir(), "index.db"));
  expect(opened.ok).toBe(true);
  if (!opened.ok) throw new Error(opened.reason);
  stores.push(opened.store);
  return opened.store;
}

async function source(path: string): Promise<SourceRef> {
  const info = await stat(path);
  return {
    id: `writer:${path}`,
    harness: "claude",
    kind: "claude-memory",
    path,
    mtimeMs: info.mtimeMs,
    size: info.size,
    checkpoint: {},
  };
}

afterEach(async () => {
  for (const writer of writers.splice(0)) await writer.stop();
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      // Already closed.
    }
  }
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("background writer", () => {
  test("drains the current source, skips new work while paused, and resumes from the checkpoint", async () => {
    const store = await newStore();
    const dir = await tempDir();
    const first = join(dir, "first.md");
    const second = join(dir, "second.md");
    await writeFile(first, "one");
    await writeFile(second, "two");
    const sources = [
      { ...(await source(first)), mtimeMs: 2 },
      { ...(await source(second)), mtimeMs: 1 },
    ];
    let releaseFirst = () => {};
    const firstMayFinish = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const parsed: string[] = [];
    let discoveries = 0;
    const adapter: Adapter = {
      id: "test",
      discover: async () => {
        discoveries += 1;
        return { sources, skipped: [] };
      },
      parse: async function* (input) {
        parsed.push(input.path);
        if (input.path === first) await firstMayFinish;
        yield {
          sourceId: input.id,
          sessions: [],
          turns: [],
          docs: [],
          evidence: [],
          checkpoint: { byteOffset: input.size },
          stats: {},
        };
      },
    };
    const writer = createWriter(
      store,
      [adapter],
      { scanIntervalMs: 25, concurrency: 1 },
      createLogger({ path: join(dir, "recall.log"), enabled: false }),
    );
    writers.push(writer);
    try {
      await updateIndexing(store.path, true);
      writer.start();
      await sleep(50);
      expect(discoveries).toBe(0);

      await updateIndexing(store.path, false);
      await vi.waitFor(() => expect(parsed).toEqual([first]), { timeout: 2_000 });
      await updateIndexing(store.path, true);
      releaseFirst();
      await vi.waitFor(() =>
        expect(writer.status()).toMatchObject({ paused: true, indexing: false }),
      );
      expect(store.listSources()).toHaveLength(1);
      expect(store.listSources()[0]?.checkpoint?.byteOffset).toBe(3);
      expect(parsed).toEqual([first]);

      await updateIndexing(store.path, false);
      await vi.waitFor(() => expect(store.listSources()).toHaveLength(2), { timeout: 2_000 });
      expect(parsed).toEqual([first, second]);
      expect(writer.status().paused).toBe(false);
    } finally {
      releaseFirst();
    }
  });

  test("runs a scan slice and reports status", async () => {
    const store = await newStore();
    const dir = await tempDir();
    const path = join(dir, "memory.md");
    await writeFile(path, "wrapper", "utf8");
    const one = await source(path);
    let calls = 0;

    const fake: Adapter = {
      id: "test",
      discover: async () => ({ sources: [one], skipped: [] }),
      parse: async function* (input) {
        calls += 1;
        const text = await readFile(input.path, "utf8");
        yield {
          sourceId: input.id,
          sessions: [],
          turns: [
            {
              id: `${input.id}:turn`,
              sourceId: input.id,
              sessionId: `${input.id}:session`,
              harness: "claude",
              seq: 1,
              role: "user",
              kind: "message",
              text,
              hash: "hash",
            },
          ],
          docs: [],
          evidence: [],
          checkpoint: { byteOffset: Buffer.byteLength(text) },
          stats: { turns: 1 },
        } satisfies ParseBatch;
      },
    };

    const writer = createWriter(
      store,
      [fake],
      {
        owner: "writer-test",
        scanIntervalMs: 60_000,
        idleDelayMs: 5,
        scanBudgetMs: 60_000,
        leaseTtlMs: 2_000,
      },
      createLogger({ path: join(dir, "recall.log"), enabled: false }),
    );
    writers.push(writer);
    writer.start();

    await vi.waitFor(() => expect(writer.status().ready).toBe(true), { timeout: 2_000 });
    expect(calls).toBeGreaterThan(0);
    expect(writer.status().processed).toBeGreaterThan(0);

    await writer.stop();
    expect(store.getMeta("last_scan_at")).toBeDefined();
  });
});
