import { Plugin } from "@opencode/plugin/effect";
import { fromPromise } from "@opencode/plugin/promise/adapter";
import { Effect } from "effect";
import { appendFile, mkdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { createReviewLog } from "./activity.js";
import { loadConfig, within } from "./config.js";
import { review } from "./reviewer.js";
import { ApprovalReview } from "./rpc.js";
import { registerShellEvidence } from "./shell-evidence.js";

const supportedActions = new Set(["read", "edit", "shell"]);
const truncationMarker = "[earlier text omitted] ";
const maxInFlight = 2;
const maxQueued = 8;
const sensitiveSegment =
  /^(?:\.(?:git|gitconfig|ssh|aws|config|agents|claude|codex|opencode|npmrc|netrc|env|envrc|kube|gnupg|docker|pypirc)(?:\.|$)|AGENTS\.md$|CLAUDE\.md$)/i;
const secretPattern =
  /\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w]{12,}|op:\/\/[^\s]+|AKIA[A-Z0-9]{16}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,})|-----BEGIN [^-]+PRIVATE KEY-----|\b(?:authorization\s*[:=]|(?:password|api[_-]?key|access[_-]?token)\s*[:=]\s*\S+)/i;

function boundedStrings(values, maxLength) {
  return (
    Array.isArray(values) &&
    values.length > 0 &&
    values.length <= 8 &&
    values.every(
      (value) =>
        typeof value === "string" &&
        value.length <= maxLength &&
        !secretPattern.test(value),
    )
  );
}

function fitUserMessage(message, limit) {
  if (message.length <= limit) return message;
  return (
    truncationMarker + message.slice(-(limit - truncationMarker.length))
  );
}

function lastUserMessages(messages, maxUserChars) {
  const text = messages
    .filter((message) => message.type === "user")
    .slice(-3)
    .map((message) => message.text);
  if (
    text.length === 0 ||
    text.some(
      (message) =>
        typeof message !== "string" ||
        !message.trim() ||
        secretPattern.test(message),
    )
  )
    return;
  const bounded = [];
  let remaining = maxUserChars;
  for (let index = text.length - 1; index >= 0 && remaining > 0; index--) {
    const message = text[index];
    if (message.length > remaining && remaining <= truncationMarker.length)
      break;
    const fitted = fitUserMessage(message, remaining);
    bounded.unshift(fitted);
    remaining -= fitted.length;
  }
  return bounded;
}

function toolInvocation(messages, source) {
  const message = messages.find(
    (item) => item.type === "assistant" && item.id === source.messageID,
  );
  return message?.content.find(
    (part) => part.type === "tool" && part.id === source.id,
  );
}

function sensitivePath(path) {
  return path.split(sep).some((segment) => sensitiveSegment.test(segment));
}

async function canonicalLocalPath(directory, path) {
  if (
    typeof path !== "string" ||
    !path ||
    /[?*\[\]{}\r\n]/.test(path) ||
    (/^[~]|^[a-z][\w-]*:/i.test(path) && !isAbsolute(path)) ||
    sensitivePath(path)
  )
    return;
  const file = await realpath(resolve(directory, path)).catch(() => undefined);
  if (file && !sensitivePath(file)) return file;
}

async function localPath(project, directory, path) {
  const file = await canonicalLocalPath(directory, path);
  if (file && within(project, file)) return file;
}

async function evaluateEligibility(event, messages, paths, readShell) {
  const { project, directory } = paths;
  const tool = toolInvocation(messages, event.source);
  if (event.action === "shell") {
    const input = tool?.name === "shell" ? tool.state.input : undefined;
    if (!input || event.metadata?.reason) return;
    return shellEligibility(event, input, paths, readShell);
  }

  if (tool?.name !== event.action || event.resources.length !== 1) return;
  const [resource, requested] = await Promise.all([
    localPath(project, directory, event.resources[0]),
    localPath(project, directory, tool.state.input?.path),
  ]);
  if (!resource || resource !== requested) return;
  const details = {};
  if (event.action === "edit") {
    const { oldString, newString, replaceAll } = tool.state.input;
    if (!boundedStrings([oldString, newString], 8192)) return;
    details.edit = {
      oldTextLength: oldString.length,
      newTextLength: newString.length,
      replaceAll: replaceAll === true,
    };
  }
  return { eligible: true, details };
}

async function shellEligibility(event, input, paths, readShell) {
  const { project, directory, resolveShellPath } = paths;
  const shell = event.metadata?.shell;
  if (shell === undefined) {
    if (readShell) {
      const observed = readShell(event);
      if (
        !observed ||
        !boundedStrings([observed.command], 2048) ||
        !observed.command.trim()
      )
        return;
      const external = observed.externalResources ?? [];
      if (external.length && !boundedStrings(external, 2048)) return;
      // Supported OpenCode versions report local external directory boundaries as
      // absolute directory globs. Leave unknown or machine-qualified forms at ask.
      if (external.some((resource) => !resource.endsWith("/*"))) return;
      const [cwd, ...destinations] = await Promise.all([
        resolveShellPath(observed.cwd),
        ...external.map((resource) => resolveShellPath(resource.slice(0, -1))),
      ]);
      if (!cwd || destinations.some((path) => !path)) return;
      return {
        eligible: !input.background,
        details: {
          command: observed.command,
          workingDirectory: cwd,
          ...(destinations.length ? { externalDirectories: destinations } : {}),
        },
        stillMatches: () => {
          const current = readShell(event);
          return (
            current?.command === observed.command &&
            current.cwd === observed.cwd &&
            current.shell === observed.shell &&
            current.externalResources === observed.externalResources
          );
        },
      };
    }

    if (!boundedStrings([input.command], 2048)) return;
    const cwd = await localPath(project, directory, input.workdir ?? ".");
    if (!cwd) return;
    return {
      eligible:
        !input.background &&
        event.resources.length === 1 &&
        event.resources[0] === input.command,
      details: { command: input.command, workingDirectory: cwd },
    };
  }

  // OpenCode supplies the command and initial cwd after its shell hooks run.
  if (shell?.local !== true || !Array.isArray(shell.directories)) return;
  if (!boundedStrings([shell.command], 2048) || !shell.command.trim()) return;
  const resolved = await Promise.all(
    [shell.cwd, ...shell.directories].map(resolveShellPath),
  );
  if (resolved.some((path) => !path)) return;
  const externalDirectories = resolved.filter((path) => !within(project, path));
  return {
    eligible: !input.background,
    details: {
      command: shell.command,
      workingDirectory: resolved[0],
      ...(externalDirectories.length ? { externalDirectories } : {}),
    },
  };
}

async function audit(path, entry) {
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const status = await stat(path).catch(() => undefined);
    if ((status?.size ?? 0) >= 1024 * 1024) return;
    await appendFile(
      path,
      JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n",
      {
        mode: 0o600,
      },
    );
  } catch {
    // Audit I/O must never change a permission outcome.
  }
}

async function emitActivity(registration, name, data) {
  try {
    await registration.events.emit(name, data);
  } catch {
    // Activity display must never change a permission outcome.
  }
}

async function bounded(signal, work) {
  let onAbort;
  try {
    return await Promise.race([
      new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      }),
      work(),
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function reviewSlots() {
  let active = 0;
  const waiting = [];
  function release() {
    const grant = waiting.shift();
    if (grant) grant();
    else active--;
  }
  return async (signal) => {
    signal.throwIfAborted();
    if (active < maxInFlight) {
      active++;
      return release;
    }
    if (waiting.length >= maxQueued) return;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        waiting.splice(waiting.indexOf(grant), 1);
        reject(signal.reason);
      };
      const grant = () => {
        signal.removeEventListener("abort", onAbort);
        resolve(release);
      };
      waiting.push(grant);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  };
}

function pauseKey(sessionID) {
  return `review-paused/${sessionID}`;
}

async function localRootSessionID(context, directory, sessionID, signal) {
  const seen = new Set();
  while (!signal.aborted && !seen.has(sessionID)) {
    seen.add(sessionID);
    const session = await context.session.get({ sessionID }, { signal });
    const location = session?.location;
    if (
      !location?.directory ||
      location.workspaceID ||
      (await realpath(location.directory).catch(() => undefined)) !== directory
    )
      return;
    if (!session.parentID) return sessionID;
    sessionID = session.parentID;
  }
}

async function approvalScope(location) {
  const loaded = await loadConfig();
  const config = loaded?.inactiveReason ? undefined : loaded;
  const directory =
    location && !location.workspaceID
      ? await realpath(location.directory).catch(() => undefined)
      : undefined;
  const project =
    directory &&
    config?.projects
      .filter((root) => within(root, directory))
      .sort((left, right) => right.length - left.length)[0];
  return { loaded, config, directory, project };
}

function reviewerFor(config, directory) {
  return (
    config.projectOverrides.find((override) => within(override.directory, directory))
      ?.reviewer ?? config.reviewer
  );
}

/**
 * Register the approval RPC and review hook using the Promise SDK.
 * The native adapter supplies shell evidence when the host exposes it.
 */
export async function setupApproval(context, { scope, readShell } = {}) {
  const { loaded, config, directory, project } =
    scope ?? (await approvalScope(context.location));
  const reviewer = project ? reviewerFor(config, directory) : undefined;
  const display = config?.showStatus ? { showStatus: true } : {};
  const activity = createReviewLog();

  const rpc = await context.rpc.register(ApprovalReview, {
    async sessionReview({ sessionID, command }, { signal }) {
      if (!config) {
        return {
          status: "unavailable",
          reason: loaded?.inactiveReason ?? "missing-config",
        };
      }
      if (!reviewer) {
        const reason = directory ? "project-not-opted-in" : "unsupported-session";
        return { status: "unavailable", reason, ...display };
      }
      const rootSessionID = await localRootSessionID(
        context,
        directory,
        sessionID,
        signal,
      );
      if (!rootSessionID) {
        return { status: "unavailable", reason: "unsupported-session", ...display };
      }
      const key = pauseKey(rootSessionID);
      const info = { model: reviewer.model, ...display };
      if (command === "off") {
        await context.storage.set(key, true);
        return { status: "off", ...info };
      }
      if (command === "on") {
        await context.storage.remove(key);
        return { status: "on", ...info };
      }
      return {
        status: (await context.storage.get(key)) === true ? "off" : "on",
        ...info,
      };
    },
    async sessionLog({ sessionID, limit }, { signal }) {
      signal.throwIfAborted();
      return { entries: activity.list(sessionID, limit) };
    },
  });
  if (!project) return () => rpc.dispose();

  const workspace = context.location.project?.directory;
  const root = workspace && (await realpath(workspace).catch(() => undefined));
  const reviewRoot =
    root &&
    dirname(root) !== root &&
    within(project, root) &&
    within(root, directory)
      ? root
      : directory;
  const paths = {
    project: reviewRoot,
    directory,
    async resolveShellPath(path) {
      if (typeof path !== "string" || !isAbsolute(path)) return;
      const target = await canonicalLocalPath(directory, path);
      if (!target || dirname(target) === target) return;
      if (
        within(reviewRoot, target) ||
        (config.projects.some((root) => within(root, target)) &&
          reviewerFor(config, target) === reviewer)
      )
        return target;
    },
  };

  const acquireReviewSlot = reviewSlots();
  const registration = await context.permission.hook(
    "evaluate",
    async (event) => {
      if (
        event.effect !== "ask" ||
        !supportedActions.has(event.action) ||
        event.source?.type !== "tool" ||
        !boundedStrings(event.resources, 2048)
      )
        return;
      const queueSignal = AbortSignal.timeout(config.timeoutMs);
      let release;
      let signal;
      let decision = "ask";
      let outcome = "insufficient-context";
      let attempted = false;
      let decisionKnown = false;
      let activitySessionID = event.sessionID;
      let activityDetail = event.action;
      let reviewStartedAt = 0;
      try {
        release = await acquireReviewSlot(queueSignal);
        if (!release) {
          outcome = "queue-full";
          return;
        }
        signal = AbortSignal.timeout(config.timeoutMs);
        const result = await bounded(signal, async () => {
          const { sessionID } = event;
          const rootSessionID = await localRootSessionID(
            context,
            directory,
            sessionID,
            signal,
          );
          if (!rootSessionID) return;
          const key = pauseKey(rootSessionID);
          if ((await context.storage.get(key)) === true) {
            outcome = "session-paused";
            return;
          }
          const messages = await context.session.context(
            { sessionID },
            { signal },
          );
          // A subagent's initial prompt is written by its parent agent.
          const userMessages =
            sessionID === rootSessionID
              ? messages
              : await context.session.context(
                  { sessionID: rootSessionID },
                  { signal },
                );
          const user = lastUserMessages(userMessages, reviewer.maxUserChars);
          if (!user) return;
          const delegatedTask =
            sessionID === rootSessionID
              ? undefined
              : lastUserMessages(messages, reviewer.maxUserChars);
          const scope = await evaluateEligibility(
            event,
            messages,
            paths,
            readShell,
          );
          if (!scope) return;
          signal.throwIfAborted();
          activitySessionID = rootSessionID;
          const detail =
            event.action === "shell"
              ? scope.details.command
              : event.resources[0];
          if (typeof detail === "string" && detail.trim())
            activityDetail = detail;
          reviewStartedAt = performance.now();
          attempted = true;
          await emitActivity(rpc, "reviewStarted", {
            at: new Date().toISOString(),
            sessionID: activitySessionID,
            callID: event.source.id,
            action: event.action,
            detail: activityDetail,
            reviewerType: reviewer.type,
            model: reviewer.model,
          });
          const decision = await review(
            reviewer,
            {
              userRequests: user,
              ...(delegatedTask ? { delegatedTask } : {}),
              action: event.action,
              resources: event.resources,
              ...scope.details,
            },
            signal,
          );
          const paused = (await context.storage.get(key)) === true;
          return { ...scope, decision, paused };
        });
        if (result) {
          decision = result.decision;
          decisionKnown = true;
          if (result.paused) {
            outcome = "session-paused";
            return;
          }
          if (result.stillMatches?.() === false) {
            outcome = "invocation-changed";
            return;
          }
          outcome = "reviewed";
          if (decision === "allow" && result.eligible) event.effect = "allow";
          if (decision === "deny" && config.blockOnDeny) {
            event.effect = "deny";
            event.message =
              "Approval reviewer found the action outside the user's request.";
          }
        }
      } catch {
        if (signal?.aborted) outcome = "timed-out";
        else if (!signal && queueSignal.aborted) outcome = "queue-timed-out";
        else outcome = "reviewer-error";
      } finally {
        release?.();
        void audit(config.auditPath, {
          sessionID: event.sessionID,
          callID: event.source.id,
          action: event.action,
          decision,
          effectFromHook: event.effect,
          outcome,
        });
        if (attempted) {
          const finished = {
            at: new Date().toISOString(),
            sessionID: activitySessionID,
            callID: event.source.id,
            action: event.action,
            detail: activityDetail,
            reviewerType: reviewer.type,
            model: reviewer.model,
            outcome,
            ...(decisionKnown ? { decision } : {}),
            effect: event.effect,
            durationMs: Math.max(
              0,
              Math.round(performance.now() - reviewStartedAt),
            ),
          };
          activity.add(finished);
          await emitActivity(rpc, "reviewFinished", finished);
        }
      }
    },
  );
  return async () => {
    await registration.dispose();
    await rpc.dispose();
  };
}

const id = "opencode-approve";
export default Plugin.define({
  id,
  effect: (context) =>
    Effect.gen(function* () {
      const scope = yield* Effect.promise(() => approvalScope(context.location));
      const readShell = scope.project
        ? yield* registerShellEvidence(context)
        : undefined;
      yield* fromPromise({
        id,
        setup: (promiseContext) =>
          setupApproval(promiseContext, { scope, readShell }),
      }).effect(context);
    }),
});
