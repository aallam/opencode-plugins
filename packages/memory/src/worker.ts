import { setImmediate } from "node:timers/promises";
import { parentPort, threadId, workerData } from "node:worker_threads";
import { createDefaultAdapters } from "./adapters/defaults";
import { openStore } from "./index/store";
import { createWriter } from "./index/writer";
import { createLogger } from "./log";
import { memoryToolFactories } from "./tools/definitions";
import { fail, type ToolDeps } from "./tools/shared";
import type { WorkerCommand, WorkerConfig, WorkerResponse } from "./worker-protocol";

if (!parentPort) throw new Error("The memory index must run in a worker");
const port = parentPort;
const { options, opencodeDbPath, projectRoots } = workerData as WorkerConfig;
const logger = createLogger({ path: options.logPath, enabled: options.debug });
logger.info(`index worker ${threadId} started`);
const storeResult = await openStore(options.storePath, {
  maxStoredTextBytes: options.maxStoredTextBytes,
});
const store = storeResult.ok ? storeResult.store : undefined;
if (!storeResult.ok) logger.error(`store unavailable: ${storeResult.reason}`);
if (store && !store.fts5) logger.warn("SQLite FTS5 is unavailable; search is degraded");

const writer = store
  ? createWriter(
      store,
      createDefaultAdapters(options, projectRoots),
      {
        scanIntervalMs: options.scanIntervalMs,
        fullScanIntervalMs: options.fullScanIntervalMs,
        maxSourceBytes: options.maxSourceBytes,
        leaseTtlMs: options.writerLeaseTtlMs,
        maxIndexBytes: options.maxIndexBytes,
      },
      logger,
    )
  : undefined;
const deps: ToolDeps = {
  store,
  storeError: storeResult.ok ? undefined : storeResult.reason,
  writer,
  options,
  opencodeDbPath,
  index: () => {
    const status = writer?.status();
    return {
      ready: status?.ready ?? store?.getMeta("last_scan_at") !== undefined,
      indexing: status?.indexing ?? false,
      ...(status?.lastScanAt ? { lastScanAt: status.lastScanAt } : {}),
    };
  },
  isChildSession: async () => false,
};

const requests = new Map<number, AbortController>();
let queue = Promise.resolve();
let stopping = false;

port.on("message", (command: WorkerCommand) => {
  switch (command.type) {
    case "roots":
      for (const root of command.roots) {
        if (!projectRoots.includes(root)) projectRoots.push(root);
      }
      break;
    case "execute": {
      if (stopping) return;
      const controller = new AbortController();
      requests.set(command.id, controller);
      queue = queue.then(async () => {
        // Give cancellation messages a chance to arrive before executing a queued request.
        await setImmediate();
        try {
          await execute(command, controller.signal);
        } finally {
          requests.delete(command.id);
        }
      });
      break;
    }
    case "cancel":
      requests.get(command.id)?.abort();
      break;
    case "stop":
      if (stopping) return;
      stopping = true;
      for (const controller of requests.values()) controller.abort();
      void Promise.allSettled([queue, writer?.stop()]).then(async () => {
        store?.close();
        await logger.flush();
        port.close();
      });
      break;
  }
});

writer?.start();

async function execute(command: Extract<WorkerCommand, { type: "execute" }>, signal: AbortSignal) {
  const { id, deadline, request } = command;
  const { name, input, sessionID, project, directory, global } = request;
  let result;
  try {
    signal.throwIfAborted();
    if (Date.now() >= deadline) throw new Error("memory request timed out");
    const tool = memoryToolFactories[name]({
      ...deps,
      options: { ...options, global },
      project,
      directory,
    });
    result = await tool.execute(input, { sessionID, signal });
  } catch (error) {
    result = fail(error);
  }
  port.postMessage({ id, result } satisfies WorkerResponse);
}
