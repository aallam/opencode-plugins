import { homedir } from "node:os";
import { join } from "node:path";
import { resolveCacheDir } from "./paths";

/** Default maximum bytes stored for one turn text or document body. */
export const DEFAULT_MAX_STORED_TEXT_BYTES = 256 * 1024;
/** Default maximum total derived-index bytes including SQLite sidecars. */
export const DEFAULT_MAX_INDEX_BYTES = 512 * 1024 * 1024;

/** Validated plugin options with defaults applied. */
export interface Options {
  storePath: string;
  opencodeDbPath?: string;
  claudeRoot: string;
  codexRoot: string;
  logPath: string;
  nudge: boolean;
  primary: boolean;
  global: boolean;
  maxSourceBytes: number;
  maxStoredTextBytes: number;
  maxIndexBytes: number;
  scanIntervalMs: number;
  fullScanIntervalMs: number;
  writerLeaseTtlMs: number;
  debug: boolean;
}

const KNOWN_OPTIONS = new Set([
  "storePath",
  "opencodeDbPath",
  "claudeRoot",
  "codexRoot",
  "logPath",
  "nudge",
  "primary",
  "global",
  "maxSourceBytes",
  "maxStoredTextBytes",
  "maxIndexBytes",
  "scanIntervalMs",
  "fullScanIntervalMs",
  "writerLeaseTtlMs",
  "debug",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && Number.isInteger(value)
    ? value
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** Parses plugin options, applies defaults, and reports invalid or unknown keys. */
export function parseOptions(raw: unknown): { options: Options; warnings: string[] } {
  const warnings: string[] = [];
  const input = isRecord(raw) ? raw : {};
  if (raw !== undefined && !isRecord(raw)) {
    warnings.push("options must be an object; using defaults");
  }

  const options: Options = {
    storePath: join(resolveCacheDir(), "index.db"),
    claudeRoot: join(homedir(), ".claude"),
    codexRoot: join(homedir(), ".codex"),
    logPath: join(resolveCacheDir(), "recall.log"),
    nudge: true,
    primary: true,
    global: true,
    maxSourceBytes: 32 * 1024 * 1024,
    maxStoredTextBytes: DEFAULT_MAX_STORED_TEXT_BYTES,
    maxIndexBytes: DEFAULT_MAX_INDEX_BYTES,
    scanIntervalMs: 30_000,
    fullScanIntervalMs: 300_000,
    writerLeaseTtlMs: 30_000,
    debug: process.env.RECALL_DEBUG === "1",
  };

  for (const key of Object.keys(input)) {
    if (!KNOWN_OPTIONS.has(key)) warnings.push(`unknown option: ${key}`);
  }

  const storePath = nonEmptyString(input.storePath);
  if (storePath !== undefined) options.storePath = storePath;
  else if (input.storePath !== undefined) warnings.push("storePath must be a non-empty string");

  const opencodeDbPath = nonEmptyString(input.opencodeDbPath);
  if (opencodeDbPath !== undefined) options.opencodeDbPath = opencodeDbPath;
  else if (input.opencodeDbPath !== undefined) {
    warnings.push("opencodeDbPath must be a non-empty string");
  }

  const claudeRoot = nonEmptyString(input.claudeRoot);
  if (claudeRoot !== undefined) options.claudeRoot = claudeRoot;
  else if (input.claudeRoot !== undefined) warnings.push("claudeRoot must be a non-empty string");

  const codexRoot = nonEmptyString(input.codexRoot);
  if (codexRoot !== undefined) options.codexRoot = codexRoot;
  else if (input.codexRoot !== undefined) warnings.push("codexRoot must be a non-empty string");

  const logPath = nonEmptyString(input.logPath);
  if (logPath !== undefined) options.logPath = logPath;
  else if (input.logPath !== undefined) warnings.push("logPath must be a non-empty string");

  for (const key of ["nudge", "primary", "global", "debug"] as const) {
    const value = input[key];
    if (typeof value === "boolean") options[key] = value;
    else if (value !== undefined) warnings.push(`${key} must be a boolean`);
  }

  for (const key of [
    "maxSourceBytes",
    "maxStoredTextBytes",
    "maxIndexBytes",
    "scanIntervalMs",
    "fullScanIntervalMs",
    "writerLeaseTtlMs",
  ] as const) {
    const value = positiveInteger(input[key]);
    if (value !== undefined) options[key] = value;
    else if (input[key] !== undefined) warnings.push(`${key} must be a positive integer`);
  }

  return { options, warnings };
}
