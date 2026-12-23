import { Tool } from "@opencode/plugin/effect";
import { Context, Effect, Option } from "effect";
import { isAbsolute } from "node:path";

const Invocation = Context.Reference("@aallam/opencode-approve/shell", {
  defaultValue: () => undefined,
});

// OpenCode can place a local session's cwd on a paired machine.
// The shell hook does not expose that placement. Read the host's per-call
// context on verified versions and require it to be present.
const WorkingDirectory = Context.Service(
  "@opencode/Environment/CurrentWorkingDirectory",
);

/**
 * Observe the stock shell's final invocation without replacing its permission
 * checks or its durable wait and cancel phases. The returned reader exposes
 * evidence only for the corresponding native permission event.
 */
export const registerShellEvidence = Effect.fnUntraced(function* (context) {
  const evidence = new WeakMap();
  yield* context.shell.hook("create.before", (invocation) =>
    Effect.gen(function* () {
      const state = yield* Invocation;
      if (!state) return;
      // The native shell updates this object through the end of preparation.
      state.invocation = state.invocation === undefined ? invocation : null;
    }),
  );
  yield* context.permission.hook("evaluate", (event) =>
    Effect.gen(function* () {
      const state = yield* Invocation;
      if (!state || !matchesCall(event, state.call)) return;
      if (event.action === "external_directory") {
        state.externalResources = [...(state.externalResources ?? []), ...event.resources];
      }
      if (event.action === "shell") evidence.set(event, state);
    }),
  );
  yield* context.tool.transform((editor) => {
    editor.update("shell", (tool) => {
      const phases = Tool.durablePhases(tool.execute);
      if (!phases) return;
      tool.execute = Tool.durable({
        ...phases,
        start: (input, call) =>
          Effect.gen(function* () {
            const cwd = yield* Effect.serviceOption(WorkingDirectory);
            const local =
              Option.isSome(cwd) &&
              (cwd.value === undefined || cwd.value?.environment?.local === true);
            const workdir = input?.workdir;
            const localWorkdir =
              workdir === undefined ||
              (typeof workdir === "string" &&
                !workdir.replace(/^[a-z]:[\\/]/i, "").includes(":"));
            const state = {
              call,
              local: local && localWorkdir,
              background: input?.background || input?.persistent === true,
            };
            return yield* phases.start(input, call).pipe(
              Effect.provideService(Invocation, state),
            );
          }),
      });
    });
  });
  return (event) => {
    const state = evidence.get(event);
    const invocation = state?.invocation;
    if (
      !state?.local ||
      state.background ||
      !invocation ||
      typeof invocation.cwd !== "string" ||
      !isAbsolute(invocation.cwd)
    )
      return;
    return {
      command: invocation.command,
      cwd: invocation.cwd,
      shell: invocation.shell,
      externalResources: state.externalResources,
    };
  };
});

function matchesCall(event, call) {
  return (
    event.source?.type === "tool" &&
    event.sessionID === call.sessionID &&
    event.source.messageID === call.messageID &&
    event.source.id === call.id
  );
}
