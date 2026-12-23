import type { Info, ToolContext } from "@opencode/plugin/promise/tool";
import type { Writer } from "../index/writer";
import type { Store } from "../index/store";
import type { Options } from "../options";
import { isWithin, normalizeProject } from "../paths";
import { escapeLike } from "../sql";

/** Runtime services shared by the memory tools. */
export interface ToolDeps {
  store?: Store;
  storeError?: string;
  options: Options;
  writer?: Writer;
  opencodeDbPath: string;
  project?: string;
  directory?: string;
  index?: () => { ready: boolean; indexing: boolean; lastScanAt?: number };
  isChildSession: (sessionID: string) => Promise<boolean>;
}

/** The session data a memory tool needs when running outside OpenCode's thread. */
export type MemoryToolContext = Pick<ToolContext, "sessionID" | "signal">;

/** Tool metadata and an implementation that needs only the memory context. */
export type MemoryTool = Omit<Info, "execute"> & {
  execute(input: unknown, context: MemoryToolContext): Promise<ToolResult>;
};

/** A tool result whose content is bounded JSON. */
export interface ToolResult {
  content: string;
}

/** Serializes a successful tool payload. */
export function ok(payload: Record<string, unknown>): ToolResult {
  return { content: JSON.stringify({ ok: true, ...payload }) };
}

/** Serializes a structured tool error without throwing into OpenCode. */
export function fail(error: unknown): ToolResult {
  return { content: JSON.stringify({ ok: false, error: describeError(error) }) };
}

/** Resolves a requested project or directory against the session directory. */
export function resolveToolProject(deps: ToolDeps, value?: string): string | undefined {
  const base = deps.directory ?? deps.project;
  const input = value ?? deps.project ?? deps.directory;
  return input ? normalizeProject(input, base) : undefined;
}

/** Rejects cross-project targets when global search is disabled. */
export function assertProjectAllowed(
  deps: ToolDeps,
  project: string | undefined,
): string | undefined {
  if (deps.options.global !== false) return project;
  const allowed = deps.project ?? deps.directory;
  if (!allowed) throw new Error("project scope is unavailable");
  const root = normalizeProject(allowed, deps.directory);
  if (!project || !isWithin(root, normalizeProject(project, deps.directory))) {
    throw new Error("project is outside the current project");
  }
  return project;
}

/** Resolves and validates a project input for a tool call. */
export function requireToolProject(deps: ToolDeps, value?: string): string | undefined {
  return assertProjectAllowed(deps, resolveToolProject(deps, value));
}

/** Rejects a stored session that belongs to another project when global is disabled. */
export function assertSessionAllowed(store: Store, deps: ToolDeps, sessionID: string): void {
  if (deps.options.global !== false) return;
  const row = store.db.get<{ project: string | null }>(
    "SELECT project FROM sessions WHERE id = ?",
    [sessionID],
  );
  if (row?.project) {
    assertProjectAllowed(deps, normalizeProject(row.project, deps.directory));
  }
}

/** Returns the store or throws the recorded open failure. */
export function requireStore(deps: ToolDeps): Store {
  if (!deps.store) throw new Error(deps.storeError ?? "memory index is unavailable");
  return deps.store;
}

export { normalizeSessionId } from "../session-id";
export { escapeLike };

/** Returns true when the tool call belongs to a child session. */
export async function rejectChildSession(
  deps: ToolDeps,
  sessionID: string,
): Promise<ToolResult | undefined> {
  try {
    if (await deps.isChildSession(sessionID)) {
      return fail("memory tools are only available to the primary session");
    }
  } catch {
    // If the parent lookup fails, allow the call; hiding is a convenience, not a security boundary.
  }
  return undefined;
}

export { boundCitation, parseCitation, parseJson } from "../json";

/** Builds an exact-or-descendant project predicate for an aliased table. */
export function projectPredicate(
  project: string,
  alias: string,
): { sql: string; params: string[] } {
  return {
    sql: `(${alias}.project = ? OR ${alias}.project LIKE ? ESCAPE '\\')`,
    params: [project, `${escapeLike(project)}/%`],
  };
}

/** Collapses whitespace and returns a short description. */
export function firstLine(value: string | null | undefined, max = 160): string {
  if (!value) return "";
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length <= max ? normalized : `${normalized.slice(0, max)}...`;
}

/** Returns a human-readable error message. */
export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Encodes an offset cursor for a tool-level list. */
export function encodeOffsetCursor(offset: number, queryHash: string): string {
  return Buffer.from(JSON.stringify({ offset, queryHash }), "utf8").toString("base64url");
}

/** Decodes a tool-level offset cursor and rejects a changed query. */
export function decodeOffsetCursor(cursor: string | undefined, queryHash: string): number {
  if (!cursor) return 0;
  let parsed: { offset?: unknown; queryHash?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      offset?: unknown;
      queryHash?: unknown;
    };
  } catch {
    throw new Error("invalid cursor");
  }
  if (parsed.queryHash !== queryHash) throw new Error("cursor does not match the current query");
  if (typeof parsed.offset !== "number" || !Number.isInteger(parsed.offset) || parsed.offset < 0) {
    throw new Error("invalid cursor offset");
  }
  return parsed.offset;
}
