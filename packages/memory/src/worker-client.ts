import { resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { describeError, type ToolResult } from "./tools/shared";
import type { MemoryRequest, WorkerCommand, WorkerConfig, WorkerResponse } from "./worker-protocol";

const REQUEST_TIMEOUT_MS = 15_000;
const CANCEL_GRACE_MS = 500;
const STOP_TIMEOUT_MS = 2_000;
const RESTART_DELAY_MS = 1_000;
const MAX_IN_FLIGHT = 32;
const WORKER_QUEUE_NOTE = "memory worker requests run serially";

interface PendingRequest {
  finish(result: ToolResult | Error): void;
}

/** Internal worker settings; tests use short timeouts and a fixture worker. */
export interface MemoryWorkerSettings {
  requestTimeoutMs?: number;
  cancelGraceMs?: number;
  workerUrl?: URL | string;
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
      options.maxStoredTextBytes,
      options.maxIndexBytes,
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

/** Runs memory requests on one worker thread and recovers from stuck requests. */
export class MemoryWorker {
  private worker?: Worker;
  private failed?: Error;
  private retryAt = 0;
  private closed = false;
  private nextId = 0;
  private cancelGraceTimer?: NodeJS.Timeout;
  private readonly requestTimeoutMs: number;
  private readonly cancelGraceMs: number;
  private readonly workerUrl: URL | string;
  private readonly roots = new Set<string>();
  private readonly pending = new Map<number, PendingRequest>();
  private readonly cancelled = new Set<number>();

  constructor(
    private readonly config: WorkerConfig,
    settings: MemoryWorkerSettings = {},
  ) {
    this.requestTimeoutMs = settings.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    this.cancelGraceMs = settings.cancelGraceMs ?? CANCEL_GRACE_MS;
    this.workerUrl = settings.workerUrl ?? new URL("./worker.js", import.meta.url);
    for (const root of config.projectRoots) this.roots.add(root);
    this.start();
  }

  /** Number of requests still waiting for a worker response. */
  get pendingSize(): number {
    return this.pending.size;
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
      const deadline = Date.now() + this.requestTimeoutMs;
      let settled = false;
      const finish = (result: ToolResult | Error) => {
        if (settled) return;
        settled = true;
        this.pending.delete(id);
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        if (result instanceof Error) reject(result);
        else resolve(result);
      };
      const cancel = (reason: string) => {
        if (settled) return;
        this.cancelled.add(id);
        finish(new Error(reason));
        if (this.worker === worker) {
          this.post(worker, { type: "cancel", id });
          this.scheduleCancelGrace(worker);
        }
      };
      const onAbort = () => cancel("memory request aborted");
      const timer = setTimeout(() => cancel("memory request timed out"), this.requestTimeoutMs);
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { finish });
      this.post(worker, { type: "execute", id, deadline, request });
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.clearCancelGrace();
    this.cancelled.clear();
    const worker = this.worker;
    this.rejectPending(new Error("memory worker is closed"));
    if (!worker) return;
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
      const worker = new Worker(this.workerUrl, {
        workerData: { ...this.config, projectRoots: [...this.roots] },
      });
      this.worker = worker;
      this.failed = undefined;
      worker.unref();
      worker.on("message", ({ id, result }: WorkerResponse) => {
        if (this.worker !== worker) return;
        if (this.cancelled.delete(id)) {
          if (this.cancelled.size === 0) this.clearCancelGrace();
          return;
        }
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

  private scheduleCancelGrace(worker: Worker): void {
    this.clearCancelGrace();
    this.cancelGraceTimer = setTimeout(() => {
      this.cancelGraceTimer = undefined;
      if (this.worker === worker && this.cancelled.size > 0) {
        this.recoverStuckWorker(worker);
      }
    }, this.cancelGraceMs);
    this.cancelGraceTimer.unref();
  }

  private clearCancelGrace(): void {
    if (!this.cancelGraceTimer) return;
    clearTimeout(this.cancelGraceTimer);
    this.cancelGraceTimer = undefined;
  }

  private recoverStuckWorker(worker: Worker): void {
    if (this.worker !== worker) return;
    this.worker = undefined;
    this.failed = undefined;
    this.retryAt = 0;
    this.clearCancelGrace();
    this.cancelled.clear();
    this.rejectPending(
      new Error(
        `memory worker restarted after a request timed out while busy; ${WORKER_QUEUE_NOTE}`,
      ),
    );
    void worker.terminate().catch(() => undefined);
  }

  private workerFailed(worker: Worker, reason: string): void {
    if (this.worker !== worker) return;
    this.worker = undefined;
    this.clearCancelGrace();
    this.cancelled.clear();
    if (this.closed) return;
    this.recordFailure(reason);
    void worker.terminate().catch(() => undefined);
  }

  private recordFailure(reason: string): void {
    this.failed = new Error(`memory worker unavailable: ${reason}; ${WORKER_QUEUE_NOTE}`);
    this.retryAt = Date.now() + RESTART_DELAY_MS;
    this.rejectPending(this.failed);
  }

  private rejectPending(error: Error): void {
    for (const pending of [...this.pending.values()]) pending.finish(error);
    this.pending.clear();
  }
}
