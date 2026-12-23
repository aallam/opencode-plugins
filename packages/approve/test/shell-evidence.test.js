import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { Tool } from "@opencode/plugin/effect";
import { Context, Effect } from "effect";
import { registerShellEvidence } from "../shell-evidence.js";

test("shell evidence follows the native call and requires local placement", async () => {
  const cwd = resolve("fixture");
  const WorkingDirectory = Context.Service(
    "@opencode/Environment/CurrentWorkingDirectory",
  );
  const call = { sessionID: "child", messageID: "assistant", id: "tool-call" };
  const hooks = {};
  const nativeWait = Effect.succeed;
  const nativeCancel = () => Effect.void;
  const tool = {
    execute: Tool.durable({
      start: (input) =>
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
        }),
      wait: nativeWait,
      cancel: nativeCancel,
    }),
  };
  const readEvidence = await Effect.runPromise(
    registerShellEvidence({
      shell: { hook: (_, handler) => Effect.sync(() => (hooks.shell = handler)) },
      permission: {
        hook: (_, handler) => Effect.sync(() => (hooks.permission = handler)),
      },
      tool: {
        transform: (transform) =>
          Effect.sync(() => transform({ update: (_, update) => update(tool) })),
      },
    }),
  );
  assert.equal(Tool.durablePhases(tool.execute).wait, nativeWait);
  assert.equal(Tool.durablePhases(tool.execute).cancel, nativeCancel);

  const input = { command: "pwd && cat readme.txt" };
  const run = (extra, placement) =>
    Effect.runPromise(
      tool.execute({ ...input, ...extra }, call).pipe(
        Effect.provideService(WorkingDirectory, placement),
      ),
    );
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
  assert.equal(await run({ otherCall: true }, undefined), undefined);
  assert.equal(await Effect.runPromise(tool.execute(input, call)), undefined);
});
