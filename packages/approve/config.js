import { readFile, realpath, stat } from "node:fs/promises";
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

async function loadReviewerPolicy(path) {
  if (path === undefined) return;
  if (typeof path !== "string" || !isAbsolute(path)) {
    throw new Error("reviewer.policyFile must be an absolute path");
  }
  const maxBytes = 16 * 1024;
  const file = await stat(path);
  if (!file.isFile() || file.size > maxBytes) {
    throw new Error(
      "reviewer.policyFile must be a regular file of at most 16 KiB",
    );
  }
  const policy = await readFile(path, "utf8");
  if (!policy.trim() || Buffer.byteLength(policy) > maxBytes) {
    throw new Error(
      "reviewer.policyFile must contain between 1 byte and 16 KiB of policy text",
    );
  }
  return policy.trim();
}

/** Tests containment after normalization. Callers resolve symlinks before checking. */
export function within(root, target) {
  const part = relative(root, target);
  return !isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`);
}

/** Loads the user-owned policy, a disabled marker, or undefined for a missing file. */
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
  if (mode === "off") return { mode };
  if (mode !== "enforce")
    throw new Error('Approval review mode must be "enforce" or "off"');
  const projects = arrayOfStrings(raw?.projects, "projects");
  if (projects.length === 0 || !projects.every(isAbsolute)) {
    throw new Error("Configure at least one absolute project directory");
  }

  const timeoutMs = raw.timeoutMs ?? 5000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) {
    throw new Error("timeoutMs must be between 100 and 30000");
  }
  const approvalMode = raw.autoAllow?.mode ?? "allowlist";
  if (!["allowlist", "reviewer"].includes(approvalMode)) {
    throw new Error('autoAllow.mode must be "allowlist" or "reviewer"');
  }
  if (
    approvalMode === "reviewer" &&
    (raw.autoAllow.fileActions !== undefined ||
      raw.autoAllow.shellCommands !== undefined)
  ) {
    throw new Error(
      "Remove fileActions and shellCommands before enabling reviewer approvals",
    );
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
    approvalMode,
    fileActions: new Set(fileActions),
    shellCommands: new Set(shellCommands),
    blockOnDeny: raw.blockOnDeny === true,
    showStatus: raw.showStatus === true,
    auditPath: join(stateHome, "opencode", "approval-review.jsonl"),
    reviewer: await loadReviewer(raw.reviewer),
    projectOverrides: await loadProjectOverrides(raw.projectOverrides),
  };
}

async function loadReviewer(reviewer) {
  if (
    !["systemone", "chat-completions"].includes(reviewer?.type) ||
    typeof reviewer.model !== "string" ||
    !reviewer.model.trim() ||
    typeof reviewer.endpoint !== "string"
  ) {
    throw new Error("Configure a reviewer type, model, and endpoint");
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

  return {
    type: reviewer.type,
    model: reviewer.model,
    endpoint,
    auth,
    policy: await loadReviewerPolicy(reviewer.policyFile),
  };
}

async function loadProjectOverrides(value = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(
      "projectOverrides must map absolute project directories to reviewer settings",
    );
  }
  const overrides = await Promise.all(
    Object.entries(value).map(async ([path, settings]) => {
      if (!isAbsolute(path))
        throw new Error(
          "projectOverrides requires absolute project directories",
        );
      return {
        directory: await realpath(path),
        reviewer: await loadReviewer(settings?.reviewer),
      };
    }),
  );
  if (
    new Set(overrides.map(({ directory }) => directory)).size !==
    overrides.length
  ) {
    throw new Error(
      "projectOverrides contains multiple entries for the same project directory",
    );
  }
  return overrides.sort(
    (left, right) => right.directory.length - left.directory.length,
  );
}
