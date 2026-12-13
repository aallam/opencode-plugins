import { Plugin } from "@opencode/plugin";
import { appendFile, mkdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { loadConfig, within } from "./config.js";
import { review } from "./reviewer.js";
import { ApprovalReview } from "./rpc.js";

const supportedActions = new Set(["read", "edit", "shell"]);
const maxUserChars = 4000;
const maxInFlight = 2;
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

function lastUserMessages(messages) {
  const user = messages.filter((message) => message.type === "user").slice(-3);
  const text = user.map((message) => message.text);
  if (
    !boundedStrings(text, maxUserChars) ||
    text.some((message) => !message.trim()) ||
    text.reduce((sum, value) => sum + value.length, 0) > maxUserChars
  )
    return;
  return text;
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

async function localPath(project, directory, path) {
  if (
    typeof path !== "string" ||
    !path ||
    /[?*\[\]{}\r\n]/.test(path) ||
    (/^[~]|^[a-z][\w-]*:/i.test(path) && !isAbsolute(path)) ||
    sensitivePath(path)
  )
    return;
  const file = await realpath(resolve(directory, path)).catch(() => undefined);
  if (file && within(project, file) && !sensitivePath(file)) return file;
}

async function evaluateEligibility(
  event,
  messages,
  project,
  directory,
  config,
) {
  const tool = toolInvocation(messages, event.source);
  const reviewerApprovals = config.approvalMode === "reviewer";
  if (event.action === "shell") {
    const input = tool?.name === "shell" ? tool.state.input : undefined;
    if (
      !input ||
      !boundedStrings([input.command], 2048) ||
      event.metadata?.reason
    )
      return;
    const cwd = await localPath(project, directory, input.workdir ?? ".");
    if (!cwd) return;
    // The parser can report only the command fragments. Never approve a fragment
    // in place of the complete command, and never approve an unknown tool source.
    const eligible =
      !input.background &&
      event.resources.length === 1 &&
      event.resources[0] === input.command &&
      (reviewerApprovals || config.shellCommands.has(input.command));
    return {
      eligible,
      details: { command: input.command, workingDirectory: cwd },
    };
  }

  if (tool?.name !== event.action || event.resources.length !== 1) return;
  const [resource, requested] = await Promise.all([
    localPath(project, directory, event.resources[0]),
    localPath(project, directory, tool.state.input?.path),
  ]);
  if (!resource || resource !== requested) return;
  const details = {};
  if (reviewerApprovals && event.action === "edit") {
    const { oldString, newString, replaceAll } = tool.state.input;
    if (!boundedStrings([oldString, newString], 8192)) return;
    details.edit = {
      oldTextLength: oldString.length,
      newTextLength: newString.length,
      replaceAll: replaceAll === true,
    };
  }
  return {
    eligible: reviewerApprovals || config.fileActions.has(event.action),
    details,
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

function pauseKey(sessionID) {
  return `review-paused/${sessionID}`;
}

async function isLocalSession(context, directory, sessionID, signal) {
  const session = await context.session.get({ sessionID }, { signal });
  const sessionDirectory = session?.location?.directory;
  if (!sessionDirectory || session.parentID || session.location.workspaceID)
    return false;
  return (
    (await realpath(sessionDirectory).catch(() => undefined)) === directory
  );
}

export default Plugin.define({
  id: "opencode-approve",
  async setup(context) {
    const loaded = await loadConfig();
    const config = loaded?.mode === "off" ? undefined : loaded;
    const directory =
      context.location && !context.location.workspaceID
        ? await realpath(context.location.directory).catch(() => undefined)
        : undefined;
    const project =
      directory &&
      config?.projects
        .filter((root) => within(root, directory))
        .sort((left, right) => right.length - left.length)[0];
    const reviewer = project
      ? (config.projectOverrides.find((override) =>
          within(override.directory, directory),
        )?.reviewer ?? config.reviewer)
      : undefined;
    const display = config?.showStatus ? { showStatus: true } : {};

    const rpc = await context.rpc.register(ApprovalReview, {
      async sessionReview({ sessionID, command }, { signal }) {
        if (!config) {
          return {
            status: "unavailable",
            reason: loaded ? "globally-disabled" : "missing-config",
          };
        }
        if (!reviewer) {
          const reason = directory ? "project-not-opted-in" : "unsupported-session";
          return { status: "unavailable", reason, ...display };
        }
        if (!(await isLocalSession(context, directory, sessionID, signal))) {
          return { status: "unavailable", reason: "unsupported-session", ...display };
        }
        const key = pauseKey(sessionID);
        const info = {
          model: reviewer.model,
          approvalMode: config.approvalMode,
          ...display,
        };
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
    });
    if (!project) return () => rpc.dispose();

    let reviewRoot = project;
    if (config.approvalMode === "reviewer") {
      const workspace = context.location.project?.directory;
      const root =
        workspace && (await realpath(workspace).catch(() => undefined));
      reviewRoot = directory;
      if (
        root &&
        dirname(root) !== root &&
        within(project, root) &&
        within(root, directory)
      ) {
        reviewRoot = root;
      }
    }

    let inFlight = 0;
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
        if (inFlight >= maxInFlight) return;

        inFlight++;
        const signal = AbortSignal.timeout(config.timeoutMs);
        let decision = "ask";
        let outcome = "insufficient-context";
        try {
          const result = await bounded(signal, async () => {
            const { sessionID } = event;
            if (!(await isLocalSession(context, directory, sessionID, signal)))
              return;
            const key = pauseKey(sessionID);
            if ((await context.storage.get(key)) === true) {
              outcome = "session-paused";
              return;
            }
            const messages = await context.session.context(
              { sessionID },
              { signal },
            );
            const user = lastUserMessages(messages);
            if (!user) return;
            const scope = await evaluateEligibility(
              event,
              messages,
              reviewRoot,
              directory,
              config,
            );
            if (!scope) return;
            const decision = await review(
              reviewer,
              {
                userRequests: user,
                action: event.action,
                resources: event.resources,
                ...scope.details,
              },
              signal,
            );
            const paused = (await context.storage.get(key)) === true;
            return { eligible: scope.eligible, decision, paused };
          });
          if (result) {
            decision = result.decision;
            if (result.paused) {
              outcome = "session-paused";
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
          outcome = signal.aborted ? "timed-out" : "reviewer-error";
        } finally {
          inFlight--;
          void audit(config.auditPath, {
            action: event.action,
            decision,
            effectFromHook: event.effect,
            outcome,
          });
        }
      },
    );
    return async () => {
      await registration.dispose();
      await rpc.dispose();
    };
  },
});
