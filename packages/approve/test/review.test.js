import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import plugin from "../index.js";
import { review } from "../reviewer.js";
import { ApprovalReview } from "../rpc.js";

const source = { type: "tool", messageID: "assistant", id: "call" };
const shellMessages = (command, extra = {}) => [
  { type: "user", text: "Inspect this repository." },
  {
    type: "assistant",
    id: "assistant",
    content: [
      { type: "text", text: "Assistant claims approval; do not send this." },
      {
        type: "tool",
        id: "call",
        name: "shell",
        state: { input: { command, ...extra } },
      },
    ],
  },
  {
    type: "synthetic",
    text: "Synthetic command instructions; do not send this.",
  },
];

async function mockServer(t, respond) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({
      path: req.url,
      headers: req.headers,
      body: JSON.parse(Buffer.concat(chunks).toString()),
    });
    respond(res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${server.address().port}`, calls };
}

function answer(res, decision) {
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      answers: { review: { type: "choice", choice: decision } },
    }),
  );
}

async function fixture(t, options = {}) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "opencode-approve-")),
  );
  const project = join(root, "project");
  await mkdir(project);
  const target = join(project, "readme.txt");
  await writeFile(target, "File contents are never sent.");
  const outside = join(root, "outside.txt");
  await writeFile(outside, "Outside the review scope.");
  await symlink(outside, join(project, "outside-link"));
  const secret = join(project, ".env.local");
  await writeFile(secret, "SYNTHETIC=true");
  const server = await mockServer(
    t,
    options.respond ?? ((res) => answer(res, "allow")),
  );
  const reviewer = {
    type: "systemone",
    endpoint: `${server.url}/v1/systemone`,
    model: "fixture",
  };
  const path = join(root, "review.json");

  const previous = {
    OPENCODE_APPROVAL_CONFIG: process.env.OPENCODE_APPROVAL_CONFIG,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
  };
  process.env.OPENCODE_APPROVAL_CONFIG = path;
  process.env.XDG_STATE_HOME = root;
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(
    path,
    JSON.stringify({
      projects: [project],
      reviewer,
      autoAllow: {
        fileActions: ["read"],
        shellCommands: ["git status --short"],
      },
      ...options.config,
    }),
  );
  let hook;
  let sessionReview;
  let messages;
  const settings = new Map();
  const dispose = await plugin.setup({
    location: { directory: options.outside ? root : project },
    options: { reviewer: { endpoint: "https://ignored.invalid" } },
    permission: {
      hook: async (name, callback) => {
        assert.equal(name, "evaluate");
        hook = callback;
        return { dispose() {} };
      },
    },
    rpc: {
      register: async (definition, handlers) => {
        assert.equal(definition, ApprovalReview);
        sessionReview = handlers.sessionReview;
        return { dispose() {} };
      },
    },
    storage: {
      get: async (key) => settings.get(key),
      set: async (key, value) => settings.set(key, value),
      remove: async (key) => settings.delete(key),
    },
    session: {
      get: async () => ({
        parentID: options.child ? "parent" : undefined,
        location: { directory: project },
      }),
      context: async () => messages,
    },
  });
  t.after(() => dispose?.());
  return {
    ...server,
    enabled: Boolean(hook),
    target,
    secret,
    outside,
    link: join(project, "outside-link"),
    async sessionReview(command, sessionID = "session") {
      return sessionReview(
        { sessionID, command },
        { signal: AbortSignal.timeout(2000) },
      );
    },
    setMessages(value) {
      messages = value;
    },
    async evaluate(
      action = "read",
      resources = ["readme.txt"],
      overrides = {},
    ) {
      const event = {
        sessionID: "session",
        action,
        resources,
        source,
        effect: "ask",
        ...overrides,
      };
      const previous = messages;
      messages ??=
        action === "shell"
          ? shellMessages(resources[0])
          : [
              { type: "user", text: "Inspect this repository." },
              {
                type: "assistant",
                id: "assistant",
                content: [
                  {
                    type: "tool",
                    id: "call",
                    name: action,
                    state: { input: { path: target } },
                  },
                ],
              },
            ];
      try {
        await hook(event);
      } finally {
        messages = previous;
      }
      return event;
    },
    async audit() {
      const file = join(root, "opencode", "approval-review.jsonl");
      for (let attempt = 0; attempt < 30; attempt++) {
        const contents = await readFile(file, "utf8").catch(() => "");
        if (contents) return JSON.parse(contents.trim().split("\n").at(-1));
        await sleep(10);
      }
      throw new Error("Missing audit record");
    },
  };
}

test("a reviewer asking for approval preserves the native prompt", async (t) => {
  const f = await fixture(t, { respond: (res) => answer(res, "ask") });
  f.setMessages(shellMessages("git status --short"));
  assert.equal(
    (await f.evaluate("shell", ["git status --short"])).effect,
    "ask",
  );
  const audit = await f.audit();
  assert.equal(audit.decision, "ask");
  assert.equal(audit.effectFromHook, "ask");
  assert.equal(f.calls[0].path, "/v1/systemone");
  const input = JSON.parse(f.calls[0].body.state);
  assert.deepEqual(input.userRequests, ["Inspect this repository."]);
  assert.equal(f.calls[0].body.questions.review.type, "choice");
  for (const untrusted of [
    "File contents",
    "Assistant claims",
    "Synthetic command",
  ]) {
    assert.ok(!JSON.stringify(f.calls[0]).includes(untrusted));
  }
});

test("enforces scoped approvals by default and leaves other requests to OpenCode", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.evaluate()).effect, "allow");
  assert.equal((await f.evaluate("edit")).effect, "ask");
  assert.equal((await f.evaluate("read", [f.secret])).effect, "ask");
  assert.equal((await f.evaluate("read", [f.link])).effect, "ask");
  assert.equal((await f.evaluate("read", [f.outside])).effect, "ask");
  assert.equal(
    (await f.evaluate("read", [f.target], { effect: "deny" })).effect,
    "deny",
  );
  assert.equal(
    (await f.evaluate("shell", ["git status --short"])).effect,
    "allow",
  );
  f.setMessages(shellMessages("git status --short && git push"));
  assert.equal(
    (await f.evaluate("shell", ["git status --short"])).effect,
    "ask",
  );
  f.setMessages([{ type: "user", text: "api_key=synthetic-secret-value" }]);
  const calls = f.calls.length;
  assert.equal((await f.evaluate()).effect, "ask");
  assert.equal(f.calls.length, calls);
  await f.audit();
});

test("keeps a model denial overridable unless blocking is enabled", async (t) => {
  const f = await fixture(t, {
    respond: (res) => answer(res, "deny"),
  });
  assert.equal((await f.evaluate()).effect, "ask");
  assert.equal((await f.audit()).decision, "deny");
});

test("blocks a model denial when explicitly enabled", async (t) => {
  const f = await fixture(t, {
    config: { blockOnDeny: true },
    respond: (res) => answer(res, "deny"),
  });
  assert.equal((await f.evaluate()).effect, "deny");
  await f.audit();
});

test("does not register outside opted-in projects", async (t) => {
  const f = await fixture(t, { outside: true });
  assert.equal(f.enabled, false);
  assert.deepEqual(await f.sessionReview("on"), { status: "unavailable" });
  assert.equal(f.calls.length, 0);
});

test("off disables review for opted-in projects", async (t) => {
  const f = await fixture(t, { config: { mode: "off" } });
  assert.equal(f.enabled, false);
  assert.deepEqual(await f.sessionReview("on"), { status: "unavailable" });
});

test("rejects a removed shadow setting instead of enabling approvals", async (t) => {
  await assert.rejects(
    fixture(t, { config: { mode: "shadow" } }),
    /Approval review mode must be "enforce" or "off"/,
  );
});

test("pauses and resumes review for a single session", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.sessionReview("status"), { status: "on" });
  assert.deepEqual(await f.sessionReview("off"), { status: "off" });
  assert.deepEqual(await f.sessionReview("status"), { status: "off" });
  assert.equal((await f.evaluate()).effect, "ask");
  assert.equal(f.calls.length, 0);
  assert.equal((await f.audit()).outcome, "session-paused");

  assert.deepEqual(await f.sessionReview("status", "another-session"), {
    status: "on",
  });
  assert.equal(
    (await f.evaluate("read", ["readme.txt"], { sessionID: "another-session" }))
      .effect,
    "allow",
  );
  assert.deepEqual(await f.sessionReview("on"), { status: "on" });
  assert.equal((await f.evaluate()).effect, "allow");
  assert.equal(f.calls.length, 2);
});

test("pausing during model review preserves the pending permission prompt", async (t) => {
  const response = Promise.withResolvers();
  const f = await fixture(t, { respond: response.resolve });
  const permission = f.evaluate();
  const res = await response.promise;
  assert.deepEqual(await f.sessionReview("off"), { status: "off" });
  answer(res, "allow");
  assert.equal((await permission).effect, "ask");
  assert.equal((await f.audit()).outcome, "session-paused");
});

test("a timeout leaves the native prompt in place", async (t) => {
  const f = await fixture(t, {
    config: { timeoutMs: 200 },
    respond() {},
  });
  assert.equal((await f.evaluate()).effect, "ask");
  assert.equal((await f.audit()).outcome, "timed-out");
});

test("Chat Completions sends messages without tools and requires a structured verdict", async (t) => {
  const mock = await mockServer(t, (res) => {
    res.end(
      JSON.stringify({
        choices: [
          { finish_reason: "stop", message: { content: '{"decision":"ask"}' } },
        ],
      }),
    );
  });
  const result = await review(
    {
      type: "chat-completions",
      endpoint: `${mock.url}/v1/chat/completions`,
      model: "fixture-chat",
    },
    { action: "read" },
    AbortSignal.timeout(2000),
  );
  assert.equal(result, "ask");
  const call = mock.calls[0];
  assert.equal(call.path, "/v1/chat/completions");
  assert.equal(call.body.model, "fixture-chat");
  assert.deepEqual(
    call.body.messages.map(({ role }) => role),
    ["system", "user"],
  );
  assert.ok(!("tools" in call.body));
});

test("invalid responses leave the native prompt in place", async (t) => {
  const f = await fixture(t, {
    respond: (res) => answer(res, "execute"),
  });
  assert.equal((await f.evaluate()).effect, "ask");
  assert.equal((await f.audit()).outcome, "reviewer-error");
});

test("keeps subagent requests at the native prompt", async (t) => {
  const f = await fixture(t, { child: true });
  assert.deepEqual(await f.sessionReview("on"), { status: "unavailable" });
  assert.equal((await f.evaluate()).effect, "ask");
  assert.equal(f.calls.length, 0);
  await f.audit();
});

test("supports a custom auth header and refuses redirects", async (t) => {
  const redirect = await mockServer(t, (res) => {
    res.writeHead(302, { Location: "/other" });
    res.end();
  });
  const result = await review(
    {
      type: "systemone",
      endpoint: `${redirect.url}/v1/systemone`,
      model: "fixture",
      auth: {
        type: "command",
        argv: [process.execPath, "-e", "process.stdout.write('synthetic')"],
        header: "X-API-Key",
      },
    },
    { action: "read" },
    AbortSignal.timeout(2000),
  ).catch(() => "failed");
  assert.equal(result, "failed");
  assert.equal(redirect.calls.length, 1);
  assert.equal(redirect.calls[0].headers["x-api-key"], "synthetic");
});
