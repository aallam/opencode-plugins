import * as OpenCode from "@opencode/plugin/effect";
import { Context, Effect, Option } from "effect";
import { isAbsolute } from "node:path";

const Invocation = Context.Reference("@aallam/opencode-approve/shell", {
  defaultValue: () => undefined,
});

// OpenCode can place a local session's cwd on a paired machine.
// The shell hook does not expose that placement. Read the host's per-call
// context and require it on releases that support a per-session environment.
const WorkingDirectory = Context.Service(
  "@opencode/Environment/CurrentWorkingDirectory",
);

/**
 * Observe the stock shell invocation for its matching native permission event.
 * Keep the host's permission checks and durable wait and cancel phases.
 */
export const registerShellEvidence = Effect.fnUntraced(function* (
  context,
  toolApi = OpenCode.Tool,
) {
  if (
    typeof context.shell?.hook !== "function" ||
    typeof context.permission?.hook !== "function" ||
    typeof context.tool?.transform !== "function"
  )
    return;

  // Before 2.4.2, a shell without an explicit machine used its Location's
  // environment. The caller registers this adapter only in local Locations.
  const version = context.app?.version ?? "";
  const usesLocationEnvironment = /^2\.(?:[0-3]\.\d+|4\.[01])$/.test(
    version,
  );
  // The built-in shell used a plain executor before durable tools shipped.
  const usesPlainExecutor = /^2\.(?:[0-3]\.\d+|4\.[0-4])$/.test(version);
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
      if (
        event.action === "external_directory" &&
        state.externalResources !== null
      ) {
        state.externalResources = Array.isArray(event.resources)
          ? [...(state.externalResources ?? []), ...event.resources]
          : null;
      }
      if (event.action === "shell") evidence.set(event, state);
    }),
  );
  yield* context.tool.transform((editor) => {
    editor.update("shell", (tool) => {
      const execute = tool.execute;
      if (typeof execute !== "function") return;
      const phases = toolApi?.durablePhases?.(execute);
      if (!phases && !usesPlainExecutor) return;
      if (phases && typeof toolApi.durable !== "function") return;

      const observe = (start) =>
        (input, call) =>
          Effect.gen(function* () {
            const cwd = yield* Effect.serviceOption(WorkingDirectory);
            const local = Option.isSome(cwd)
              ? cwd.value === undefined || cwd.value?.environment?.local === true
              : usesLocationEnvironment;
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
            return yield* start(input, call).pipe(
              Effect.provideService(Invocation, state),
            );
          });
      tool.execute = phases
        ? toolApi.durable({ ...phases, start: observe(phases.start) })
        : observe(execute);
    });
  });
  return (event) => {
    const state = evidence.get(event);
    const invocation = state?.invocation;
    if (
      !state?.local ||
      state.background ||
      state.externalResources === null ||
      !invocation ||
      typeof invocation.shell !== "string" ||
      !invocation.shell ||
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
    call &&
    event.source?.type === "tool" &&
    event.sessionID === call.sessionID &&
    event.source.messageID === call.messageID &&
    event.source.id === call.id
  );
}
