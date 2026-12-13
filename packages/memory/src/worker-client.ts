import { resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { describeError, type ToolResult } from "./tools/shared";
import type { MemoryRequest, WorkerCommand, WorkerConfig, WorkerResponse } from "./worker-protocol";

const REQUEST_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 2_000;
const RESTART_DELAY_MS = 1_000;
const MAX_IN_FLIGHT = 32;

interface PendingRequest {
  finish(result: ToolResult | Error): void;
}

/** A reference to the shared worker for a location's index. */
export interface MemoryWorkerLease {
  execute(request: MemoryRequest, signal: AbortSignal): Promise<ToolResult>;
  release(): Promise<void>;
}

interface WorkerEntry {
  client: MemoryWorker;
  users: number;
  configKey: string;
  closing?: Promise<void>;
}

const WORKERS_KEY = Symbol.for("@aallam/opencode-memory/workers-v1");

/** Returns the registry shared by independently loaded OpenCode locations. */
export function processMemoryWorkers(): MemoryWorkers {
  const processScope = globalThis as typeof globalThis & { [WORKERS_KEY]?: MemoryWorkers };
  return (processScope[WORKERS_KEY] ??= new MemoryWorkers());
}

class MemoryWorkers {
  private readonly entries = new Map<string, WorkerEntry>();

  async acquire(config: WorkerConfig): Promise<MemoryWorkerLease> {
    const { options, projectRoots, opencodeDbPath } = config;
    const path = options.storePath === ":memory:" ? options.storePath : resolve(options.storePath);
    const configKey = JSON.stringify([
      resolve(opencodeDbPath),
      resolve(options.claudeRoot),
      resolve(options.codexRoot),
      options.scanIntervalMs,
      options.fullScanIntervalMs,
      options.maxSourceBytes,
      options.writerLeaseTtlMs,
    ]);
    let entry = this.entries.get(path);
    if (entry?.closing) {
      await entry.closing;
      return this.acquire(config);
    }
    if (!entry) {
      entry = {
        client: new MemoryWorker({ ...config, options: { ...options, storePath: path } }),
        users: 0,
        configKey,
      };
      this.entries.set(path, entry);
    } else if (entry.configKey !== configKey) {
      throw new Error("locations sharing a memory index must use the same indexing options");
    }
    entry.client.addRoots(projectRoots);
    entry.users++;
    const active = entry;
    let released = false;
    return {
      execute(request, signal) {
        if (released) return Promise.reject(new Error("memory worker lease is closed"));
        return active.client.execute(request, signal);
      },
      release: async () => {
        if (released) return;
        released = true;
        if (--active.users > 0) return;
        active.closing = active.client.close().finally(() => this.entries.delete(path));
        await active.closing;
      },
    };
  }
}

class MemoryWorker {
  private worker?: Worker;
  private failed?: Error;
  private retryAt = 0;
  private closed = false;
  private nextId = 0;
  private readonly roots = new Set<string>();
  private readonly pending = new Map<number, PendingRequest>();

  constructor(private readonly config: WorkerConfig) {
    for (const root of config.projectRoots) this.roots.add(root);
    this.start();
  }

  addRoots(roots: string[]): void {
    const added = roots.filter((root) => !this.roots.has(root));
    for (const root of added) this.roots.add(root);
    if (added.length && this.worker) this.post(this.worker, { type: "roots", roots: added });
  }

  async execute(request: MemoryRequest, signal: AbortSignal): Promise<ToolResult> {
    if (signal.aborted) throw new Error("memory request aborted");
    if (this.closed) throw new Error("memory worker is closed");
    if (this.pending.size >= MAX_IN_FLIGHT) throw new Error("memory worker is busy");
    const worker = this.worker ?? this.start();
    if (!worker) throw this.failed ?? new Error("memory worker is unavailable");

    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const deadline = Date.now() + REQUEST_TIMEOUT_MS;
      const finish = (result: ToolResult | Error) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        if (result instanceof Error) reject(result);
        else resolve(result);
      };
      // Keep timed-out calls in the in-flight count until the worker replies or exits.
      const cancel = (reason: string) => {
        finish(new Error(reason));
        if (this.worker === worker) this.post(worker, { type: "cancel", id });
      };
      const onAbort = () => cancel("memory request aborted");
      const timer = setTimeout(() => cancel("memory request timed out"), REQUEST_TIMEOUT_MS);
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { finish });
      this.post(worker, { type: "execute", id, deadline, request });
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const worker = this.worker;
    if (!worker) return;
    this.rejectPending(new Error("memory worker is closed"));
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        worker.off("exit", done);
        resolve();
      };
      const timer = setTimeout(() => {
        void worker.terminate().catch(() => undefined);
        done();
      }, STOP_TIMEOUT_MS);
      worker.once("exit", done);
      if (!this.post(worker, { type: "stop" })) done();
    });
  }

  private start(): Worker | undefined {
    if (Date.now() < this.retryAt) return undefined;
    try {
      const worker = new Worker(new URL("./worker.js", import.meta.url), {
        workerData: { ...this.config, projectRoots: [...this.roots] },
      });
      this.worker = worker;
      this.failed = undefined;
      worker.unref();
      worker.on("message", ({ id, result }: WorkerResponse) => {
        if (this.worker !== worker) return;
        const pending = this.pending.get(id);
        this.pending.delete(id);
        pending?.finish(result);
      });
      worker.on("error", (error) => this.workerFailed(worker, describeError(error)));
      worker.on("messageerror", (error) => this.workerFailed(worker, describeError(error)));
      worker.on("exit", (code) => this.workerFailed(worker, `worker exited with code ${code}`));
      return worker;
    } catch (error) {
      this.recordFailure(describeError(error));
      return undefined;
    }
  }

  private post(worker: Worker, command: WorkerCommand): boolean {
    try {
      worker.postMessage(command);
      return true;
    } catch (error) {
      this.workerFailed(worker, describeError(error));
      return false;
    }
  }

  private workerFailed(worker: Worker, reason: string): void {
    if (this.worker !== worker) return;
    this.worker = undefined;
    if (this.closed) return;
    this.recordFailure(reason);
    void worker.terminate().catch(() => undefined);
  }

  private recordFailure(reason: string): void {
    this.failed = new Error(`memory worker unavailable: ${reason}`);
    this.retryAt = Date.now() + RESTART_DELAY_MS;
    this.rejectPending(this.failed);
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) pending.finish(error);
    this.pending.clear();
  }
}
