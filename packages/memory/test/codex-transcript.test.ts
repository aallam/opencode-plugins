import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import {
  createCodexTranscriptAdapter,
  discoverCodexTranscripts,
  parseCodexTranscript,
} from "../src/adapters/codex";
import type { Adapter, ParseBatch, SourceRef } from "../src/adapters/types";
import { runScan } from "../src/index/scan";
import { openStore } from "../src/index/store";

const fixtureRoot = fileURLToPath(new URL("./fixtures/codex-transcript/", import.meta.url));
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function collect(adapter: Adapter): Promise<{
  sources: SourceRef[];
  batches: ParseBatch[];
}> {
  const sources = (await adapter.discover()).sources;
  const batches: ParseBatch[] = [];
  for (const source of sources) {
    for await (const batch of adapter.parse(source)) batches.push(batch);
  }
  return { sources, batches };
}

async function parseSource(source: SourceRef): Promise<ParseBatch[]> {
  const batches: ParseBatch[] = [];
  for await (const batch of parseCodexTranscript(source)) batches.push(batch);
  return batches;
}

async function sessionSource(): Promise<SourceRef> {
  const sources = (await discoverCodexTranscripts(fixtureRoot)).sources;
  const source = sources.find((item) => item.path.endsWith("rollout-session-1.jsonl"));
  if (!source) throw new Error("missing Codex session fixture");
  return source;
}

describe("Codex transcript adapter", () => {
  test("discovers active and archived rollouts", async () => {
    const adapter = createCodexTranscriptAdapter({ root: fixtureRoot });
    const { sources } = await collect(adapter);
    const paths = sources.map((source) => source.path);

    expect(sources).toHaveLength(2);
    expect(paths.some((path) => path.includes("sessions/2026/01/01"))).toBe(true);
    expect(paths.some((path) => path.includes("archived_sessions"))).toBe(true);
  });

  test("deduplicates event messages against response items", async () => {
    const batches = await parseSource(await sessionSource());
    const turns = batches.flatMap((batch) => batch.turns);
    const userTurns = turns.filter((turn) => turn.role === "user" && turn.kind === "message");
    const assistantTurns = turns.filter(
      (turn) => turn.role === "assistant" && turn.kind === "message",
    );

    expect(userTurns).toHaveLength(1);
    expect(userTurns[0]?.text).toBe("Please inspect the enum");
    expect(assistantTurns).toHaveLength(1);
    expect(assistantTurns[0]?.text).toBe("I will inspect it.");
    expect(batches[0]?.stats.deduped).toBe(2);
  });

  test("attaches the agent memory citation to the assistant turn", async () => {
    const batches = await parseSource(await sessionSource());
    const assistant = batches
      .flatMap((batch) => batch.turns)
      .find((turn) => turn.role === "assistant" && turn.kind === "message");

    expect(assistant?.citation?.memoryCitation).toEqual({
      entries: [{ path: "MEMORY.md", line: 10 }],
    });
  });

  test("links tool output to the call and its command metadata", async () => {
    const batches = await parseSource(await sessionSource());
    const turns = batches.flatMap((batch) => batch.turns);
    const tool = turns.find((turn) => turn.kind === "tool" && turn.toolName === "exec_command");
    const output = turns.find(
      (turn) => turn.kind === "tool-output" && turn.toolName === "exec_command",
    );

    expect(tool?.text).toContain("rg enum");
    expect(output?.text).toBe("enum found");
    expect(output?.citation).toMatchObject({
      callId: "call-1",
      command: ["/bin/zsh", "-lc", "rg enum"],
      cwd: "/Users/fixture",
      exitCode: 0,
    });
  });

  test("indexes an unmatched patch result", async () => {
    const batches = await parseSource(await sessionSource());
    const patch = batches
      .flatMap((batch) => batch.turns)
      .find((turn) => turn.toolName === "apply_patch");

    expect(patch).toMatchObject({
      kind: "tool-output",
      text: "patch applied",
      citation: { callId: "missing-call", success: true },
    });
  });

  test("keeps reasoning and summary text without encrypted content", async () => {
    const batches = await parseSource(await sessionSource());
    const turns = batches.flatMap((batch) => batch.turns);
    const reasoning = turns.find((turn) => turn.kind === "reasoning");
    const summary = turns.find((turn) => turn.kind === "summary");

    expect(reasoning?.text).toBe("Check the enum.");
    expect(reasoning?.text).not.toContain("secret");
    expect(summary?.text).toBe("The enum was found.");
  });

  test("enriches a web search turn from its event", async () => {
    const batches = await parseSource(await sessionSource());
    const search = batches
      .flatMap((batch) => batch.turns)
      .find((turn) => turn.toolName === "web_search");

    expect(search?.text).toContain("terraform enum");
    expect(search?.citation?.query).toBe("terraform enum");
  });

  test("counts unknown event types", async () => {
    const batches = await parseSource(await sessionSource());
    expect(batches[0]?.stats["unknown:event_msg:future_event"]).toBe(1);
  });

  test("extracts session metadata and title", async () => {
    const batches = await parseSource(await sessionSource());
    const session = batches[0]?.sessions[0];

    expect(session).toMatchObject({
      id: "codex:thread-1",
      project: "/Users/fixture",
      title: "Please inspect the enum",
      metadata: {
        cliVersion: "1.0.0",
        modelProvider: "openai",
        source: "cli",
        originator: "codex-tui",
        model: "gpt-6",
        timezone: "Europe/Paris",
        approvalPolicy: "on-request",
      },
    });
  });

  test("preserves session title and creation time when appending a reply", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-memory-codex-"));
    dirs.push(dir);
    const sessionDir = join(dir, "sessions", "2026", "01", "01");
    await mkdir(sessionDir, { recursive: true });
    const path = join(sessionDir, "rollout-session.jsonl");
    const lines = [
      JSON.stringify({
        timestamp: "2026-01-02T03:00:00.000Z",
        type: "session_meta",
        payload: {
          id: "thread-meta",
          timestamp: "2026-01-02T03:00:00.000Z",
          cwd: "/Users/fixture",
        },
      }),
      JSON.stringify({
        timestamp: "2026-01-02T03:00:02.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "first codex message" }],
        },
      }),
    ];
    await writeFile(path, `${lines.join("\n")}\n`, "utf8");
    const opened = await openStore(join(dir, "index.db"));
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const store = opened.store;
    try {
      const adapter = createCodexTranscriptAdapter({ root: dir });
      await runScan(store, [adapter], { scanBudgetMs: 60_000, concurrency: 1 });
      const before = store.db.get<{
        title: string;
        created_ms: number;
        updated_ms: number;
      }>("SELECT title, created_ms, updated_ms FROM sessions WHERE id = ?", ["codex:thread-meta"]);
      expect(before).toBeDefined();

      const reply = JSON.stringify({
        timestamp: "2026-01-02T03:00:05.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "reply" }],
        },
      });
      await appendFile(path, `${reply}\n`, "utf8");
      await runScan(store, [adapter], { scanBudgetMs: 60_000, concurrency: 1 });
      const after = store.db.get<{
        title: string;
        created_ms: number;
        updated_ms: number;
      }>("SELECT title, created_ms, updated_ms FROM sessions WHERE id = ?", ["codex:thread-meta"]);
      expect(after?.title).toBe(before?.title);
      expect(after?.created_ms).toBe(before?.created_ms);
      expect(after?.updated_ms).toBe(Date.parse("2026-01-02T03:00:05.000Z"));
    } finally {
      store.close();
    }
  });

  test("parses an archived rollout", async () => {
    const sources = (await discoverCodexTranscripts(fixtureRoot)).sources;
    const source = sources.find((item) => item.path.includes("archived_sessions"));
    expect(source).toBeDefined();
    if (!source) return;

    const batches = await parseSource(source);
    expect(batches[0]?.sessions[0]).toMatchObject({
      id: "codex:thread-2",
      project: "/Users/archive",
      title: "archived task",
    });
  });
});
