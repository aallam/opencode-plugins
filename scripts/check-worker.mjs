import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock } from "node:test";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import plugin from "../dist/index.js";
// OpenCode loads a separate plugin module for each location.
import anotherLocation from "../dist/index.js?second-location";

const dir = await realpath(await mkdtemp(join(tmpdir(), "opencode-memory-worker-")));
const options = {
  storePath: join(dir, "index.db"),
  claudeRoot: join(dir, "claude"),
  codexRoot: join(dir, "codex"),
  opencodeDbPath: join(dir, "history.db"),
  logPath: join(dir, "worker.log"),
  scanIntervalMs: 100,
  debug: true,
};
const cleanups = [];

async function location(plugin, name) {
  const directory = join(dir, name);
  await mkdir(directory);
  await writeFile(join(directory, "AGENTS.md"), `# Instructions\n\n${name}anchor\n`);
  const tools = new Map();
  const dispose = await plugin.setup({
    options,
    location: { directory },
    session: {
      get: async ({ sessionID }) => ({ parentID: sessionID === "ses_child" ? "ses_parent" : null }),
      hook: async () => ({ dispose: async () => {} }),
    },
    tool: {
      transform: async (register) => {
        register({
          namespace() {},
          add(tool) {
            tools.set(tool.name, tool);
          },
        });
        return { dispose: async () => {} };
      },
    },
  });
  const cleanup = async () => {
    cleanups.splice(cleanups.indexOf(cleanup), 1);
    await dispose();
  };
  cleanups.push(cleanup);
  return {
    cleanup,
    call: async (name, input = {}, signal = new AbortController().signal, id = "ses_parent") => {
      const result = await tools.get(name).execute(input, { sessionID: id, signal });
      return JSON.parse(result.content);
    },
  };
}

const lock = new DatabaseSync(options.storePath);
let locked = false;
try {
  lock.exec("PRAGMA journal_mode = WAL; BEGIN IMMEDIATE");
  locked = true;
  const first = await location(plugin, "first");
  const second = await location(anotherLocation, "second");
  const controller = new AbortController();
  const blockedRequest = first.call("memory_sources", {}, controller.signal);
  await sleep(100);
  controller.abort();
  assert.match((await blockedRequest).error, /request aborted/);

  // Advance only the host's deadline while the real worker is still blocked inside SQLite.
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const timedRequest = first.call("memory_sources");
    await setImmediate();
    mock.timers.tick(15_000);
    assert.match((await timedRequest).error, /request timed out/);
  } finally {
    mock.timers.reset();
  }

  lock.exec("COMMIT");
  locked = false;
  const deadline = Date.now() + 5000;
  let result;
  do {
    result = await second.call("memory_recall", {
      query: "secondanchor",
      layer: "docs",
      scope: "project",
    });
    assert.equal(result.ok, true, result.error);
    if (result.results.length) break;
    await sleep(50);
  } while (Date.now() < deadline);
  assert.equal(result.results.length, 1, "worker should index the second location");
  assert.match((await first.call("memory_sources", {}, undefined, "ses_child")).error, /primary/);
  await first.cleanup();
  assert.equal((await second.call("memory_sources")).ok, true);
  await second.cleanup();
  const log = await readFile(options.logPath, "utf8");
  assert.equal((log.match(/index worker \d+ started/g) ?? []).length, 1);
} finally {
  if (locked) lock.exec("ROLLBACK");
  lock.close();
  await Promise.all([...cleanups].map((cleanup) => cleanup()));
  await rm(dir, { recursive: true, force: true });
}
