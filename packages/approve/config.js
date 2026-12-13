import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

function arrayOfStrings(value, label) {
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== "string" || !entry.trim())
  ) {
    throw new Error(`${label} must be an array of non-empty strings`);
  }
  return value;
}

/** Tests containment after normalization. Callers resolve symlinks before checking. */
export function within(root, target) {
  const part = relative(root, target);
  return !isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`);
}

/** Loads an opt-in policy from user-owned configuration, never project plugin options. */
export async function loadConfig(env = process.env) {
  const configHome = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  const path =
    env.OPENCODE_APPROVAL_CONFIG ||
    join(configHome, "opencode", "approval-review.json");
  if (!isAbsolute(path))
    throw new Error("Approval review config path must be absolute");

  let raw;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  const mode = raw?.mode ?? "enforce";
  if (mode === "off") return;
  if (mode !== "enforce")
    throw new Error('Approval review mode must be "enforce" or "off"');
  const projects = arrayOfStrings(raw?.projects, "projects");
  if (projects.length === 0 || !projects.every(isAbsolute)) {
    throw new Error("Configure at least one absolute project directory");
  }

  const reviewer = raw.reviewer;
  if (
    !["systemone", "chat-completions"].includes(reviewer?.type) ||
    typeof reviewer.model !== "string" ||
    !reviewer.model.trim()
  ) {
    throw new Error("Configure a reviewer type and model");
  }
  const endpoint = new URL(reviewer.endpoint);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if (
    (endpoint.protocol !== "https:" &&
      !(endpoint.protocol === "http:" && local)) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.hash ||
    endpoint.search
  ) {
    throw new Error(
      "Reviewer endpoint must be HTTPS or loopback HTTP without URL credentials or query",
    );
  }
  const auth = reviewer.auth;
  if (auth !== undefined) {
    const header = auth?.header;
    if (
      header !== undefined &&
      (typeof header !== "string" ||
        !/^[a-z][a-z0-9-]*$/i.test(header) ||
        [
          "host",
          "content-type",
          "content-length",
          "accept",
          "connection",
          "transfer-encoding",
        ].includes(header.toLowerCase()))
    ) {
      throw new Error("Invalid reviewer credential header");
    }
    if (auth?.type === "env") {
      if (
        typeof auth.name !== "string" ||
        !/^[A-Za-z_][A-Za-z0-9_]*$/.test(auth.name)
      ) {
        throw new Error("Invalid reviewer credential environment variable");
      }
    } else if (auth?.type === "command") {
      if (!isAbsolute(arrayOfStrings(auth.argv, "auth.argv")[0] ?? "")) {
        throw new Error(
          "Reviewer token helper must be an absolute executable path",
        );
      }
    } else {
      throw new Error("Invalid reviewer authentication");
    }
  }

  const timeoutMs = raw.timeoutMs ?? 5000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) {
    throw new Error("timeoutMs must be between 100 and 30000");
  }
  const fileActions = arrayOfStrings(
    raw.autoAllow?.fileActions ?? [],
    "autoAllow.fileActions",
  );
  if (!fileActions.every((action) => ["read", "edit"].includes(action))) {
    throw new Error("Automatic file approvals support read and edit only");
  }
  const shellCommands = arrayOfStrings(
    raw.autoAllow?.shellCommands ?? [],
    "autoAllow.shellCommands",
  );
  if (shellCommands.some((command) => /[\r\n;&|<>\x60$]/.test(command))) {
    throw new Error(
      "Automatic shell approvals require literal commands without shell operators",
    );
  }
  const stateHome = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return {
    projects: await Promise.all(projects.map((project) => realpath(project))),
    timeoutMs,
    fileActions: new Set(fileActions),
    shellCommands: new Set(shellCommands),
    blockOnDeny: raw.blockOnDeny === true,
    auditPath: join(stateHome, "opencode", "approval-review.jsonl"),
    reviewer: { type: reviewer.type, model: reviewer.model, endpoint, auth },
  };
}
