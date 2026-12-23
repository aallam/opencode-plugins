import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { Tool } from "@opencode/schema/tool";
import { Context, Effect } from "effect";
import { registerShellEvidence } from "../shell-evidence.js";

async function fixture(version, { durable = true } = {}) {
  const cwd = resolve("fixture");
  const WorkingDirectory = Context.Service(
    "@opencode/Environment/CurrentWorkingDirectory",
  );
  const call = { sessionID: "child", messageID: "assistant", id: "tool-call" };
  const hooks = {};
  const nativeWait = Effect.succeed;
  const nativeCancel = () => Effect.void;
  const start = (input) =>
    Effect.gen(function* () {
      const invocation = { command: input.command, cwd, shell: "sh" };
      yield* hooks.shell(invocation);
      invocation.command = "pwd && ls readme.txt";
      invocation.cwd = resolve(cwd, "nested");
      const event = {
        action: "shell",
        sessionID: call.sessionID,
        source: {
          type: "tool",
          messageID: call.messageID,
          id: input.otherCall ? "other-call" : call.id,
        },
      };
      if (input.external) {
        yield* hooks.permission({
          ...event,
          action: "external_directory",
          effect: "allow",
          resources: input.external,
        });
      }
      yield* hooks.permission(event);
      return readEvidence(event);
    });
  const tool = {
    execute: durable
      ? Tool.durable({ start, wait: nativeWait, cancel: nativeCancel })
      : start,
  };
  const readEvidence = await Effect.runPromise(
    registerShellEvidence(
      {
        app: { version },
        shell: { hook: (_, handler) => Effect.sync(() => (hooks.shell = handler)) },
        permission: {
          hook: (_, handler) => Effect.sync(() => (hooks.permission = handler)),
        },
        tool: {
          transform: (transform) =>
            Effect.sync(() => transform({ update: (_, update) => update(tool) })),
        },
      },
      Tool,
    ),
  );
  if (durable) {
    assert.equal(Tool.durablePhases(tool.execute).wait, nativeWait);
    assert.equal(Tool.durablePhases(tool.execute).cancel, nativeCancel);
  }

  const input = { command: "pwd && cat readme.txt" };
  const execute = (extra) => {
    const start = Tool.durablePhases(tool.execute)?.start ?? tool.execute;
    return start({ ...input, ...extra }, call);
  };
  return {
    cwd,
    withoutWorkingDirectory: (extra) => Effect.runPromise(execute(extra)),
    run: (extra, placement) =>
      Effect.runPromise(
        execute(extra).pipe(Effect.provideService(WorkingDirectory, placement)),
      ),
  };
}

test("shell evidence follows the native call and requires local placement", async () => {
  const { cwd, run, withoutWorkingDirectory } = await fixture("2.7.0");
  assert.deepEqual(await run({}, undefined), {
    command: "pwd && ls readme.txt",
    cwd: resolve(cwd, "nested"),
    shell: "sh",
    externalResources: undefined,
  });
  assert.equal(await run({}, { environment: { local: false } }), undefined);
  assert.equal(await run({ workdir: "paired:/fixture" }, undefined), undefined);
  assert.deepEqual(
    (await run({ external: [resolve(cwd, "../other") + "/*"] }, undefined))
      .externalResources,
    [resolve(cwd, "../other") + "/*"],
  );
  assert.equal(await run({ background: true }, undefined), undefined);
  assert.equal(await run({ persistent: true }, undefined), undefined);
  assert.equal(await run({ external: "unknown format" }, undefined), undefined);
  assert.equal(await run({ otherCall: true }, undefined), undefined);
  assert.equal(await withoutWorkingDirectory({}), undefined);
});

test("plain shell executors use local Location placement only before 2.4.2", async () => {
  const legacy = await fixture("2.0.0", { durable: false });
  assert.equal(
    (await legacy.withoutWorkingDirectory({})).cwd,
    resolve(legacy.cwd, "nested"),
  );
  assert.equal(
    await legacy.withoutWorkingDirectory({ workdir: "paired:/fixture" }),
    undefined,
  );
  const modern = await fixture("2.4.2", { durable: false });
  assert.equal(await modern.withoutWorkingDirectory({}), undefined);
  assert.equal(
    (await modern.run({}, { environment: { local: true } })).cwd,
    resolve(modern.cwd, "nested"),
  );
});
