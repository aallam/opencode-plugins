import { afterEach, describe, expect, test } from "vitest";
import { parseOptions } from "../src/options";
import { MemoryWorker, type MemoryWorkerSettings } from "../src/worker-client";
import type { MemoryRequest, WorkerConfig } from "../src/worker-protocol";

const FIXTURE_WORKER = new URL("./fixtures/worker-fixture.mjs", import.meta.url);
const workers: MemoryWorker[] = [];

afterEach(async () => {
  for (const worker of workers.splice(0)) {
    try {
      await worker.close();
    } catch {
      // Tests may have already recycled or terminated the worker.
    }
  }
});

function createWorker(settings: MemoryWorkerSettings): MemoryWorker {
  const { options } = parseOptions({ storePath: ":memory:" });
  const config: WorkerConfig = {
    options,
    opencodeDbPath: "/tmp/opencode-memory-worker-test.db",
    projectRoots: ["/tmp/opencode-memory-worker-test"],
  };
  const worker = new MemoryWorker(config, { workerUrl: FIXTURE_WORKER, ...settings });
  workers.push(worker);
  return worker;
}

function request(input: Record<string, unknown>): MemoryRequest {
  return {
    name: "memory_recall",
    input,
    sessionID: "ses_worker_test" as MemoryRequest["sessionID"],
    project: "/tmp/opencode-memory-worker-test",
    directory: "/tmp/opencode-memory-worker-test",
    global: true,
  };
}

function parseResult(result: { content: string }): {
  ok: boolean;
  error?: string;
  incarnation?: string;
} {
  return JSON.parse(result.content) as {
    ok: boolean;
    error?: string;
    incarnation?: string;
  };
}

async function waitForEcho(worker: MemoryWorker): Promise<{ ok: boolean; incarnation?: string }> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      return parseResult(
        await worker.execute(request({ behavior: "echo" }), new AbortController().signal),
      );
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("worker did not recover");
}

describe("memory worker recovery", () => {
  test("a blocking request times out and later requests recover on a fresh worker", async () => {
    const worker = createWorker({ requestTimeoutMs: 60, cancelGraceMs: 60 });
    const signal = new AbortController().signal;

    const initial = parseResult(await worker.execute(request({ behavior: "echo" }), signal));
    expect(initial.ok).toBe(true);

    await expect(worker.execute(request({ behavior: "block", ms: 5_000 }), signal)).rejects.toThrow(
      /memory request timed out/,
    );
    expect(worker.pendingSize).toBe(0);

    const recovered = await waitForEcho(worker);
    expect(recovered.ok).toBe(true);
    expect(recovered.incarnation).toBeDefined();
    expect(recovered.incarnation).not.toBe(initial.incarnation);
    expect(worker.pendingSize).toBe(0);
  });

  test("a timed-out queued request does not poison the worker", async () => {
    const worker = createWorker({ requestTimeoutMs: 80, cancelGraceMs: 1_000 });
    const signal = new AbortController().signal;

    const initial = parseResult(await worker.execute(request({ behavior: "echo" }), signal));
    expect(initial.ok).toBe(true);

    const [first, queued] = await Promise.allSettled([
      worker.execute(request({ behavior: "delay", ms: 1_000 }), signal),
      worker.execute(request({ behavior: "delay", ms: 1_000 }), signal),
    ]);
    expect(first.status).toBe("rejected");
    expect(queued.status).toBe("rejected");
    if (first.status === "rejected") {
      expect(String(first.reason)).toMatch(/memory request timed out/);
    }
    if (queued.status === "rejected") {
      expect(String(queued.reason)).toMatch(/memory request timed out/);
    }
    expect(worker.pendingSize).toBe(0);

    const recovered = parseResult(await worker.execute(request({ behavior: "echo" }), signal));
    expect(recovered.ok).toBe(true);
    expect(recovered.incarnation).toBe(initial.incarnation);
    expect(worker.pendingSize).toBe(0);
  });

  test("an aborted request clears its pending entry and ignores the late response", async () => {
    const worker = createWorker({ requestTimeoutMs: 1_000, cancelGraceMs: 1_000 });
    const controller = new AbortController();

    const pending = worker.execute(request({ behavior: "delay", ms: 1_000 }), controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();

    await expect(pending).rejects.toThrow(/memory request aborted/);
    expect(worker.pendingSize).toBe(0);

    const recovered = parseResult(
      await worker.execute(request({ behavior: "echo" }), new AbortController().signal),
    );
    expect(recovered.ok).toBe(true);
    expect(worker.pendingSize).toBe(0);
  });
});
