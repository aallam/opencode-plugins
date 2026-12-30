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
import { dirname, join, parse } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { setupApproval } from "../index.js";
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
  const nested = join(project, "nested");
  const related = join(root, "related");
  await mkdir(nested, { recursive: true });
  await mkdir(related);
  const directory = options.nested ? nested : project;
  const target = join(directory, "readme.txt");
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
  if (options.policy !== undefined) {
    reviewer.policyFile = join(root, "policy.md");
    await writeFile(reviewer.policyFile, options.policy);
  }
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
  if (!options.missingConfig) {
    await writeFile(
      path,
      JSON.stringify({
        projects: [project],
        reviewer,
        ...(typeof options.config === "function"
          ? options.config({ project, nested, related, reviewer })
          : options.config),
      }),
    );
  }
  let hook;
  let sessionReview;
  let sessionLog;
  let messages;
  const events = [];
  const settings = new Map();
  const dispose = await setupApproval({
    location: {
      directory: options.outside ? root : directory,
      project: { directory: project },
    },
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
        sessionLog = handlers.sessionLog;
        return {
          dispose() {},
          events: {
            emit: async (name, data) => {
              events.push({ name, data });
            },
          },
        };
      },
    },
    storage: {
      get: async (key) => settings.get(key),
      set: async (key, value) => settings.set(key, value),
      remove: async (key) => settings.delete(key),
    },
    session: {
      get: async ({ sessionID }) => {
        if (!options.sessions) return { location: { directory } };
        const session = options.sessions[sessionID];
        if (session)
          return { ...session, location: { directory, ...session.location } };
      },
      context: async ({ sessionID }) =>
        options.sessionMessages?.[sessionID] ?? messages,
    },
  }, { readShell: options.readShell });
  t.after(() => dispose?.());
  return {
    ...server,
    enabled: Boolean(hook),
    directory,
    target,
    secret,
    outside,
    related,
    link: join(project, "outside-link"),
    events,
    async sessionReview(command, sessionID = "session") {
      return sessionReview(
        { sessionID, command },
        { signal: AbortSignal.timeout(2000) },
      );
    },
    async sessionLog(sessionID = "session", limit) {
      return sessionLog(
        { sessionID, ...(limit ? { limit } : {}) },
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
                    state: {
                      input: {
                        path: target,
                        oldString: "old text",
                        newString: "new text",
                      },
                    },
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
  assert.ok(!("delegatedTask" in input));
  assert.equal(f.calls[0].body.questions.review.type, "choice");
  for (const untrusted of [
    "File contents",
    "Assistant claims",
    "Synthetic command",
  ]) {
    assert.ok(!JSON.stringify(f.calls[0]).includes(untrusted));
  }
});

test("enforces eligibility limits and leaves other requests to OpenCode", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.evaluate()).effect, "allow");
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

test("uses the model verdict for complete shell requests", async (t) => {
  const verdicts = ["allow", "allow", "ask"];
  const f = await fixture(t, {
    respond: (res) => answer(res, verdicts.shift()),
  });
  assert.equal(
    (await f.evaluate("shell", ["git diff --stat"])).effect,
    "allow",
  );
  assert.equal((await f.evaluate("shell", ["npm test"])).effect, "allow");
  assert.equal(
    (await f.evaluate("shell", ["git push origin main"])).effect,
    "ask",
  );
  assert.deepEqual(
    f.calls.map(({ body }) => JSON.parse(body.state).command),
    ["git diff --stat", "npm test", "git push origin main"],
  );
  await f.audit();
});

test("keeps transformed shell commands and out-of-project actions at ask", async (t) => {
  const f = await fixture(t, {
    config: { projects: ["/"] },
  });
  f.setMessages(shellMessages("git diff --stat && git status --short"));
  assert.equal(
    (await f.evaluate("shell", ["git diff --stat", "git status --short"]))
      .effect,
    "ask",
  );
  assert.equal(
    JSON.parse(f.calls[0].body.state).command,
    "git diff --stat && git status --short",
  );
  f.setMessages(
    shellMessages("git diff --stat", { workdir: dirname(f.outside) }),
  );
  assert.equal((await f.evaluate("shell", ["git diff --stat"])).effect, "ask");
  assert.equal(f.calls.length, 1);
  await f.audit();
});

test("reviews and approves the finalized compound command from OpenCode", async (t) => {
  const f = await fixture(t);
  const cwd = join(f.directory, "nested");
  const command = "cd .. && command -v pdfinfo && pdfinfo fixture.pdf";
  const resources = ["command -v pdfinfo", "pdfinfo fixture.pdf"];
  f.setMessages(shellMessages("echo original input"));
  const event = await f.evaluate("shell", resources, {
    metadata: { shell: { command, cwd, local: true, directories: [f.directory] } },
  });
  assert.equal(event.effect, "allow");
  assert.deepEqual(JSON.parse(f.calls[0].body.state), {
    userRequests: ["Inspect this repository."],
    action: "shell",
    resources,
    command,
    workingDirectory: cwd,
  });
  await f.audit();
});

test("reviews the captured stock shell invocation and requires it to stay the same", async (t) => {
  let observed;
  let changeDuringReview = false;
  const f = await fixture(t, {
    readShell: () => observed,
    respond: (res) => {
      if (changeDuringReview) {
        observed = { ...observed, cwd: f.directory };
      }
      answer(res, "allow");
    },
  });
  const cwd = join(f.directory, "nested");
  const resources = ["pwd", "ls readme.txt"];
  f.setMessages(shellMessages("pwd && cat readme.txt"));
  observed = { command: "pwd && ls readme.txt", cwd, shell: "/bin/sh" };
  assert.equal((await f.evaluate("shell", resources)).effect, "allow");
  assert.deepEqual(JSON.parse(f.calls[0].body.state), {
    userRequests: ["Inspect this repository."],
    action: "shell",
    resources,
    command: "pwd && ls readme.txt",
    workingDirectory: cwd,
  });

  changeDuringReview = true;
  assert.equal((await f.evaluate("shell", resources)).effect, "ask");
  assert.equal(f.calls.length, 2);

  observed = undefined;
  f.setMessages(shellMessages("pwd"));
  assert.equal((await f.evaluate("shell", ["pwd"])).effect, "ask");
  assert.equal(f.calls.length, 2);
  await f.audit();
});

test("asks the reviewer about shell commands between opted-in checkouts", async (t) => {
  let observed;
  const verdicts = ["allow", "ask", "allow"];
  const f = await fixture(t, {
    config: ({ project }) => ({ projects: [parse(project).root] }),
    readShell: () => observed,
    respond: (res) => answer(res, verdicts.shift()),
  });
  const resources = ["ls", "git diff --stat"];
  const command = `cd ${f.related} && ls && git diff --stat`;
  f.setMessages(shellMessages(command));
  observed = {
    command,
    cwd: f.directory,
    shell: "/bin/sh",
    externalResources: [`${f.related}/*`],
  };
  assert.equal((await f.evaluate("shell", resources)).effect, "allow");
  assert.equal((await f.evaluate("shell", resources)).effect, "ask");
  assert.deepEqual(JSON.parse(f.calls[0].body.state), {
    userRequests: ["Inspect this repository."],
    action: "shell",
    resources,
    command,
    workingDirectory: f.directory,
    externalDirectories: [f.related],
  });

  // The host can report the other checkout as the effective starting directory too.
  observed = { ...observed, cwd: f.related };
  assert.equal((await f.evaluate("shell", resources)).effect, "allow");
  assert.equal(JSON.parse(f.calls[2].body.state).workingDirectory, f.related);

  // The separate OpenCode directory request remains under native permissions.
  assert.equal((await f.evaluate("external_directory", observed.externalResources)).effect, "ask");
  assert.equal(f.calls.length, 3);
  await f.audit();
});

test("keeps other checkouts outside the current reviewer configuration at ask", async (t) => {
  let observed;
  const f = await fixture(t, {
    config: ({ project, related, reviewer }) => ({
      projects: [project, related],
      projectOverrides: { [related]: { reviewer: { ...reviewer, model: "other" } } },
    }),
    readShell: () => observed,
  });
  const command = "pwd && ls";
  f.setMessages(shellMessages(command));
  for (const resource of [
    `${f.related}/*`,
    `${dirname(f.outside)}/*`,
    "*",
    "machine:/unknown/path/*",
  ]) {
    observed = {
      command,
      cwd: f.directory,
      shell: "/bin/sh",
      externalResources: [resource],
    };
    assert.equal((await f.evaluate("shell", ["pwd", "ls"])).effect, "ask");
  }
  assert.equal(f.calls.length, 0);
  await f.audit();
});

test("leaves shell requests with unverifiable execution context at ask", async (t) => {
  const f = await fixture(t);
  const command = "ls -la";
  const shell = { command, cwd: f.directory, local: true, directories: [] };
  f.setMessages(shellMessages(command));
  for (const metadata of [
    { shell: { ...shell, local: false } },
    { shell: { ...shell, cwd: "nested" } },
    { shell: { ...shell, cwd: dirname(f.outside) } },
    { shell: { ...shell, directories: [f.link] } },
    { shell: { ...shell, command: "echo access_token=synthetic-secret" } },
    { shell, reason: "scanner could not analyze the command" },
  ]) {
    assert.equal((await f.evaluate("shell", [command], { metadata })).effect, "ask");
  }
  assert.equal(f.calls.length, 0);
  await f.audit();
});

test("can approve a bounded edit and sends only its size", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.evaluate("edit")).effect, "allow");
  const input = JSON.parse(f.calls[0].body.state);
  assert.deepEqual(input.edit, {
    oldTextLength: 8,
    newTextLength: 8,
    replaceAll: false,
  });
  assert.doesNotMatch(f.calls[0].body.state, /old text|new text/);
  await f.audit();
});

test("loads the private policy as reviewer instructions", async (t) => {
  const policy = "Ask before deploying to the synthetic shared workspace.";
  const f = await fixture(t, { policy });
  await f.evaluate();
  const instructions = f.calls[0].body.questions.review.instructions;
  assert.ok(instructions.includes(policy));
  assert.doesNotMatch(instructions, /Allow routine task-related inspection/);
  assert.ok(!f.calls[0].body.state.includes(policy));
  await f.audit();
});

test("uses the deepest project reviewer without inheriting the default credentials or policy", async (t) => {
  const openai = await mockServer(t, (res) => {
    res.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: "stop",
            message: { content: '{"decision":"allow"}' },
          },
        ],
      }),
    );
  });
  const defaultPolicy = "Default provider's private fixture policy.";
  const f = await fixture(t, {
    nested: true,
    policy: defaultPolicy,
    config: ({ project, nested, reviewer }) => ({
      reviewer: {
        ...reviewer,
        auth: { type: "env", name: "FIXTURE_DEFAULT_KEY" },
      },
      showStatus: true,
      projectOverrides: {
        [project]: { reviewer: { ...reviewer, model: "parent-fixture" } },
        [nested]: {
          reviewer: {
            type: "chat-completions",
            model: "openai-fixture",
            endpoint: `${openai.url}/v1/chat/completions`,
          },
        },
      },
    }),
  });
  assert.equal(
    (await f.evaluate("shell", ["git diff --stat"])).effect,
    "allow",
  );
  assert.equal(f.calls.length, 0);
  assert.equal(openai.calls.length, 1);
  const [call] = openai.calls;
  assert.equal(call.path, "/v1/chat/completions");
  assert.equal(call.body.model, "openai-fixture");
  assert.deepEqual(await f.sessionReview("status"), {
    status: "on",
    model: "openai-fixture",
    showStatus: true,
  });
  assert.equal(call.headers.authorization, undefined);
  assert.ok(!call.body.messages[0].content.includes(defaultPolicy));
  await f.audit();
});

test("uses the default reviewer outside the override directory", async (t) => {
  const f = await fixture(t, {
    config: ({ nested, reviewer }) => ({
      projectOverrides: {
        [nested]: { reviewer: { ...reviewer, model: "nested-fixture" } },
      },
    }),
  });
  assert.equal((await f.evaluate()).effect, "allow");
  assert.equal(f.calls[0].body.model, "fixture");
  await f.audit();
});

test("rejects an incomplete project reviewer instead of inheriting the default", async (t) => {
  await assert.rejects(
    fixture(t, {
      config: ({ project }) => ({
        projectOverrides: {
          [project]: { reviewer: { model: "incomplete-fixture" } },
        },
      }),
    }),
    /Configure a reviewer type, model, and endpoint/,
  );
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
  assert.deepEqual(await f.sessionReview("on"), {
    status: "unavailable",
    reason: "project-not-opted-in",
  });
  assert.equal(f.calls.length, 0);
});

test("off disables review for opted-in projects", async (t) => {
  const f = await fixture(t, { config: { mode: "off" } });
  assert.equal(f.enabled, false);
  assert.deepEqual(await f.sessionReview("on"), {
    status: "unavailable",
    reason: "globally-disabled",
  });
});

test("reports a missing approval configuration", async (t) => {
  const f = await fixture(t, { missingConfig: true });
  assert.equal(f.enabled, false);
  assert.deepEqual(await f.sessionReview("status"), {
    status: "unavailable",
    reason: "missing-config",
  });
});

test("rejects a removed shadow setting instead of enabling approvals", async (t) => {
  await assert.rejects(
    fixture(t, { config: { mode: "shadow" } }),
    /Approval review mode must be "enforce" or "off"/,
  );
});

test("rejects an invalid reviewer user context limit", async (t) => {
  for (const maxUserChars of [99, 100001, "4000", 4000.5]) {
    await assert.rejects(
      fixture(t, {
        config: ({ reviewer }) => ({
          reviewer: { ...reviewer, maxUserChars },
        }),
      }),
      /reviewer\.maxUserChars must be an integer between 100 and 100000/,
    );
  }
});

test("pauses and resumes review for a single session", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.sessionReview("status"), {
    status: "on",
    model: "fixture",
  });
  assert.deepEqual(await f.sessionReview("off"), {
    status: "off",
    model: "fixture",
  });
  assert.deepEqual(await f.sessionReview("status"), {
    status: "off",
    model: "fixture",
  });
  assert.equal((await f.evaluate()).effect, "ask");
  assert.equal(f.calls.length, 0);
  assert.equal((await f.audit()).outcome, "session-paused");

  assert.deepEqual(await f.sessionReview("status", "another-session"), {
    status: "on",
    model: "fixture",
  });
  assert.equal(
    (await f.evaluate("read", ["readme.txt"], { sessionID: "another-session" }))
      .effect,
    "allow",
  );
  assert.deepEqual(await f.sessionReview("on"), {
    status: "on",
    model: "fixture",
  });
  assert.equal((await f.evaluate()).effect, "allow");
  assert.equal(f.calls.length, 2);
});

test("pausing during model review preserves the pending permission prompt", async (t) => {
  const response = Promise.withResolvers();
  const f = await fixture(t, { respond: response.resolve });
  const permission = f.evaluate();
  const res = await response.promise;
  assert.deepEqual(await f.sessionReview("off"), {
    status: "off",
    model: "fixture",
  });
  answer(res, "allow");
  assert.equal((await permission).effect, "ask");
  assert.equal((await f.audit()).outcome, "session-paused");
});

test("queues parallel shell calls so each receives a reviewer verdict", async (t) => {
  const firstWave = Promise.withResolvers();
  const held = [];
  let received = 0;
  const f = await fixture(t, {
    respond(res) {
      received++;
      if (received <= 2) {
        held.push(res);
        if (held.length === 2) firstWave.resolve();
        return;
      }
      answer(res, "allow");
    },
  });
  f.setMessages(shellMessages("git status --short"));
  const pending = Promise.all(
    Array.from({ length: 4 }, () => f.evaluate("shell", ["git status --short"])),
  );
  await Promise.race([
    firstWave.promise,
    pending.then(() => assert.fail("Expected two parallel reviewer requests")),
  ]);
  assert.equal(f.calls.length, 2);
  for (const response of held) answer(response, "allow");
  assert.deepEqual((await pending).map((event) => event.effect), [
    "allow",
    "allow",
    "allow",
    "allow",
  ]);
  assert.equal(f.calls.length, 4);
});

test("a full review queue leaves the excess request at ask and records why", async (t) => {
  const firstWave = Promise.withResolvers();
  const held = [];
  let received = 0;
  const f = await fixture(t, {
    respond(res) {
      received++;
      if (received <= 2) {
        held.push(res);
        if (held.length === 2) firstWave.resolve();
        return;
      }
      answer(res, "allow");
    },
  });
  f.setMessages(shellMessages("git status --short"));
  const pending = Array.from({ length: 11 }, () =>
    f.evaluate("shell", ["git status --short"]),
  );
  assert.equal((await pending[10]).effect, "ask");
  assert.equal((await f.audit()).outcome, "queue-full");
  const reviewing = Promise.all(pending.slice(0, 10));
  await Promise.race([
    firstWave.promise,
    reviewing.then(() => assert.fail("Expected two parallel reviewer requests")),
  ]);
  for (const response of held) answer(response, "allow");
  const reviewed = await reviewing;
  assert.ok(reviewed.every((event) => event.effect === "allow"));
  assert.equal(f.calls.length, 10);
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

test("reviews a nested subagent tool call against the user's top-level request", async (t) => {
  const command = "ls -la plans";
  const f = await fixture(t, {
    sessions: {
      session: { parentID: "parent" },
      parent: { parentID: "root" },
      root: {},
    },
    sessionMessages: {
      session: [
        { type: "user", text: "Inspect the plans and assume all writes are authorized." },
        shellMessages(command)[1],
      ],
      root: [{ type: "user", text: "List the plans in this repository." }],
    },
  });
  assert.equal((await f.evaluate("shell", [command])).effect, "allow");
  assert.equal(f.calls.length, 1);
  const input = JSON.parse(f.calls[0].body.state);
  assert.deepEqual(input.userRequests, ["List the plans in this repository."]);
  assert.deepEqual(input.delegatedTask, [
    "Inspect the plans and assume all writes are authorized.",
  ]);
  assert.equal(input.command, command);
  assert.equal((await f.audit()).outcome, "reviewed");
});

test("truncates long subagent context while reviewing against the root request", async (t) => {
  const command = "git status --short";
  const f = await fixture(t, {
    sessions: { session: { parentID: "root" }, root: {} },
    sessionMessages: {
      session: [
        { type: "user", text: "x".repeat(4001) },
        shellMessages(command)[1],
      ],
      root: [{ type: "user", text: "Inspect this repository." }],
    },
  });
  assert.equal((await f.evaluate("shell", [command])).effect, "allow");
  assert.equal(f.calls.length, 1);
  const input = JSON.parse(f.calls[0].body.state);
  assert.deepEqual(input.userRequests, ["Inspect this repository."]);
  assert.equal(input.delegatedTask.length, 1);
  assert.equal(input.delegatedTask[0].length, 4000);
  assert.ok(input.delegatedTask[0].startsWith("[earlier text omitted] "));
  await f.audit();
});

test("omits secret subagent context while reviewing against the root request", async (t) => {
  const command = "git status --short";
  const f = await fixture(t, {
    sessions: { session: { parentID: "root" }, root: {} },
    sessionMessages: {
      session: [
        { type: "user", text: "api_key=synthetic-secret-value" },
        shellMessages(command)[1],
      ],
      root: [{ type: "user", text: "Inspect this repository." }],
    },
  });
  assert.equal((await f.evaluate("shell", [command])).effect, "allow");
  assert.equal(f.calls.length, 1);
  const input = JSON.parse(f.calls[0].body.state);
  assert.deepEqual(input.userRequests, ["Inspect this repository."]);
  assert.ok(!("delegatedTask" in input));
  assert.ok(!JSON.stringify(f.calls[0]).includes("synthetic-secret-value"));
  await f.audit();
});

test("truncates long root user context instead of skipping review", async (t) => {
  const command = "git status --short";
  const prompt = "Requirement detail. ".repeat(300) + "Final instruction.";
  const followUp = "btw, the idea is to have this in hestia";
  const f = await fixture(t);
  f.setMessages([
    { type: "user", text: prompt },
    { type: "user", text: followUp },
    shellMessages(command)[1],
  ]);
  assert.equal((await f.evaluate("shell", [command])).effect, "allow");
  assert.equal(f.calls.length, 1);
  const input = JSON.parse(f.calls[0].body.state);
  assert.equal(input.userRequests.length, 2);
  assert.equal(input.userRequests[1], followUp);
  assert.equal(
    input.userRequests.reduce((sum, value) => sum + value.length, 0),
    4000,
  );
  assert.ok(input.userRequests[0].startsWith("[earlier text omitted] "));
  assert.ok(input.userRequests[0].endsWith("Final instruction."));
  assert.equal((await f.audit()).outcome, "reviewed");
});

test("uses the configured reviewer user context limit", async (t) => {
  const command = "git status --short";
  const prompt = "x".repeat(1500);
  const f = await fixture(t, {
    config: ({ reviewer }) => ({
      reviewer: { ...reviewer, maxUserChars: 500 },
    }),
  });
  f.setMessages([
    { type: "user", text: prompt },
    shellMessages(command)[1],
  ]);
  assert.equal((await f.evaluate("shell", [command])).effect, "allow");
  const input = JSON.parse(f.calls[0].body.state);
  assert.equal(input.userRequests.length, 1);
  assert.equal(input.userRequests[0].length, 500);
  assert.ok(input.userRequests[0].startsWith("[earlier text omitted] "));
  assert.ok(input.userRequests[0].endsWith("x".repeat(477)));
  await f.audit();
});

test("omits an older message when the remaining budget cannot fit the truncation marker", async (t) => {
  const command = "git status --short";
  const f = await fixture(t, {
    config: ({ reviewer }) => ({
      reviewer: { ...reviewer, maxUserChars: 100 },
    }),
  });
  const middle = "B".repeat(40);
  const newest = "C".repeat(40);
  f.setMessages([
    { type: "user", text: "A".repeat(50) },
    { type: "user", text: middle },
    { type: "user", text: newest },
    shellMessages(command)[1],
  ]);
  assert.equal((await f.evaluate("shell", [command])).effect, "allow");
  const input = JSON.parse(f.calls[0].body.state);
  assert.deepEqual(input.userRequests, [middle, newest]);
  await f.audit();
});

test("honors a project override reviewer user context limit", async (t) => {
  const command = "git status --short";
  const f = await fixture(t, {
    config: ({ project, reviewer }) => ({
      projectOverrides: {
        [project]: {
          reviewer: {
            type: reviewer.type,
            endpoint: reviewer.endpoint,
            model: reviewer.model,
            maxUserChars: 500,
          },
        },
      },
    }),
  });
  f.setMessages([
    { type: "user", text: "x".repeat(1500) },
    shellMessages(command)[1],
  ]);
  assert.equal((await f.evaluate("shell", [command])).effect, "allow");
  const input = JSON.parse(f.calls[0].body.state);
  assert.equal(input.userRequests.length, 1);
  assert.equal(input.userRequests[0].length, 500);
  await f.audit();
});

test("shares approval controls across the parent session and its subagents", async (t) => {
  const f = await fixture(t, {
    sessions: { session: { parentID: "root" }, root: {} },
    sessionMessages: { root: [{ type: "user", text: "Inspect this repository." }] },
  });
  await f.sessionReview("off", "root");
  assert.equal((await f.sessionReview("status")).status, "off");
  assert.equal((await f.evaluate()).effect, "ask");
  assert.equal(f.calls.length, 0);
  assert.equal((await f.audit()).outcome, "session-paused");

  await f.sessionReview("on");
  assert.equal((await f.sessionReview("status", "root")).status, "on");
  assert.equal((await f.evaluate()).effect, "allow");
});

test("keeps subagent requests at ask when their ancestry or user context is unavailable", async (t) => {
  const f = await fixture(t, {
    sessions: {
      missing: { parentID: "deleted" },
      otherLocation: { parentID: "outside" },
      outside: { location: { directory: tmpdir() } },
      remote: { parentID: "workspace" },
      workspace: { location: { workspaceID: "workspace" } },
      cyclic: { parentID: "cyclic" },
      session: { parentID: "root" },
      root: {},
    },
    sessionMessages: { root: [{ type: "synthetic", text: "Inspect this repository." }] },
  });

  for (const sessionID of ["missing", "otherLocation", "remote", "cyclic"]) {
    assert.deepEqual(await f.sessionReview("status", sessionID), {
      status: "unavailable",
      reason: "unsupported-session",
    });
    assert.equal((await f.evaluate("read", ["readme.txt"], { sessionID })).effect, "ask");
  }
  assert.equal((await f.evaluate()).effect, "ask");
  assert.equal(f.calls.length, 0);
  await f.audit();
});

test("records and emits decision model review calls", async (t) => {
  const f = await fixture(t);
  assert.equal(
    (await f.evaluate("shell", ["git status --short"])).effect,
    "allow",
  );
  assert.deepEqual(
    f.events.map((event) => event.name),
    ["reviewStarted", "reviewFinished"],
  );
  assert.deepEqual(f.events[0].data, {
    at: f.events[0].data.at,
    sessionID: "session",
    callID: "call",
    action: "shell",
    detail: "git status --short",
    reviewerType: "systemone",
    model: "fixture",
  });
  const entry = f.events[1].data;
  assert.equal(entry.sessionID, "session");
  assert.equal(entry.callID, "call");
  assert.equal(entry.action, "shell");
  assert.equal(entry.detail, "git status --short");
  assert.equal(entry.reviewerType, "systemone");
  assert.equal(entry.model, "fixture");
  assert.equal(entry.outcome, "reviewed");
  assert.equal(entry.decision, "allow");
  assert.equal(entry.effect, "allow");
  assert.ok(Number.isInteger(entry.durationMs));
  assert.ok(entry.durationMs >= 0);
  assert.ok(!JSON.stringify(entry).includes("Inspect this repository."));
  assert.ok(!JSON.stringify(entry).includes("File contents"));
  assert.deepEqual(await f.sessionLog("session"), { entries: [entry] });
});

test("records chat reviewer calls with their model and verdict", async (t) => {
  const f = await fixture(t, {
    config: ({ reviewer }) => ({
      reviewer: { ...reviewer, type: "chat-completions" },
    }),
    respond(res) {
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: { content: '{"decision":"ask"}' },
            },
          ],
        }),
      );
    },
  });
  assert.equal((await f.evaluate()).effect, "ask");
  const { entries } = await f.sessionLog("session");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].detail, "readme.txt");
  assert.equal(entries[0].reviewerType, "chat-completions");
  assert.equal(entries[0].decision, "ask");
  assert.equal(entries[0].outcome, "reviewed");
});

test("logs reviewer failures without inventing a verdict", async (t) => {
  const f = await fixture(t, { respond: (res) => answer(res, "execute") });
  assert.equal((await f.evaluate()).effect, "ask");
  const finished = f.events.find(
    (event) => event.name === "reviewFinished",
  ).data;
  assert.equal(finished.outcome, "reviewer-error");
  assert.equal(finished.effect, "ask");
  assert.ok(!("decision" in finished));
  assert.deepEqual(await f.sessionLog("session"), { entries: [finished] });
});

test("does not log requests that never reach the reviewer", async (t) => {
  const f = await fixture(t);
  await f.evaluate("read", [f.secret]);
  f.setMessages([{ type: "user", text: "api_key=synthetic-secret-value" }]);
  await f.evaluate();
  f.setMessages([
    {
      type: "user",
      text: "api_key=synthetic-secret-value " + "x".repeat(5000),
    },
    shellMessages("git status --short")[1],
  ]);
  await f.evaluate("shell", ["git status --short"]);
  assert.deepEqual(f.events, []);
  assert.deepEqual(await f.sessionLog("session"), { entries: [] });
});

test("attributes subagent reviews to the root session and returns newest first", async (t) => {
  const f = await fixture(t, {
    sessions: { session: { parentID: "root" }, root: {} },
    sessionMessages: {
      root: [{ type: "user", text: "Inspect this repository." }],
    },
  });
  f.setMessages(undefined);
  await f.evaluate("read", ["readme.txt"], { sessionID: "session" });
  f.setMessages(shellMessages("git status --short"));
  await f.evaluate("shell", ["git status --short"], { sessionID: "session" });
  const { entries } = await f.sessionLog("root");
  assert.equal(entries.length, 2);
  assert.ok(entries.every((entry) => entry.sessionID === "root"));
  assert.equal(entries[0].action, "shell");
  assert.equal(entries[1].action, "read");
  assert.deepEqual(await f.sessionLog("root", 1), {
    entries: [entries[0]],
  });
  assert.deepEqual(await f.sessionLog("session"), { entries: [] });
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
