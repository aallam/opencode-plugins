# Approval Review architecture

`opencode-approve` is a server plugin that reviews selected permission requests before a tool
runs. It uses a separately configured reviewer model. OpenCode owns the permission rules,
client prompts, and tool execution.

## Permission flow

```mermaid
flowchart TD
  Tool(["Proposed tool action"])
  Rules["OpenCode evaluates permission rules"]
  Queue["Wait for a review slot"]
  Review["Approval plugin reviews the request"]
  Model["Configured reviewer API"]
  Decide{"OpenCode settles permission"}
  Run(["Run the tool"])
  Block(["Block the tool"])
  Client["OpenCode client handles the prompt"]

  Tool --> Rules
  Rules -->|"Allow, deny, or unsupported ask"| Decide
  Rules -->|"Supported ask"| Queue
  Queue -->|"Slot available"| Review
  Queue -->|"Full or timed out"| Decide
  Review <-->|"Review request and verdict"| Model
  Review -->|"Hook effect"| Decide
  Decide -->|"Allow"| Run
  Decide -->|"Deny"| Block
  Decide -->|"Ask"| Client

  classDef host fill:#E8F1FF,stroke:#2F5DA8,color:#102A43
  classDef plugin fill:#EAF8EA,stroke:#2E7D32,color:#123D18
  classDef external fill:#FFF4D6,stroke:#A66A00,color:#3D2800
  class Tool,Rules,Decide,Run,Block,Client host
  class Queue,Review plugin
  class Model external
```

**Permission flow in OpenCode v2.** Blue marks OpenCode, green marks the plugin, and yellow
marks the configured reviewer. Only requests in the plugin's review scope cross the API boundary.

- **Before review.** OpenCode evaluates agent and session rules, managed policy, and any
  applicable saved approvals. A configured or managed deny stops the action before the
  permission hook. The plugin skips requests OpenCode already allows. [OpenCode permission evaluation](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/permission.ts#L254-L285)
- **Queueing.** Each plugin location runs up to two reviews concurrently and queues up to
  eight more in arrival order. `timeoutMs` limits the wait for a slot and gives each review
  a separate deadline once it gets a slot. A full queue or an expired wait leaves the
  request at `ask` without calling the reviewer.
- **During review.** The model's policy-based `allow` can approve an eligible action.
  A model `deny` blocks the action when `blockOnDeny` is enabled. Otherwise a denial
  stays at `ask`. A timeout, invalid response, or request outside the review scope also leaves
  `ask` in place.
- **After review.** OpenCode can still require human approval under managed policy, even when
  the reviewer allows the action. The terminal shows remaining `ask` requests in `prompt`
  mode. Its built-in `autoaccept` answers ordinary requests with **Allow once** and leaves
  required approvals for the user. OpenCode handles saving approvals. [OpenCode terminal permission handling](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/tui/src/routes/session/index.tsx#L328-L349)

## Configuration and review data

### Scope and reviewer

- **Projects.** At startup, the plugin reads user-level `approval-review.json` and registers a
  hook for opted-in local projects. It reviews `read`, `edit`, and `shell` requests.
- **Sessions.** A subagent must share its top-level session's local directory. The plugin looks up
  the call in the issuing session and takes recent user text from the top-level session. Subagent
  reviews also include recent user text from the issuing session as delegated task context within
  the same limits, without treating it as user authorization. A single pause setting on the
  top-level session controls review for the whole group.
- **Reviewer.** A matching project override selects the endpoint, model, credentials, context
  budget, and policy. Without an override, the plugin uses the default reviewer.

### What the reviewer receives

| Request | Data sent |
| --- | --- |
| All reviewed requests | Review policy, recent top-level user text truncated to the reviewer context budget, action type, and permission resources |
| Subagents | Recent user messages from the subagent session as delegated task context within the same limits |
| Shell | Command, working directory, and any verified external directory targets |
| Edit | Change size and whether it applies to every match |

File contents, tool output, and attachments stay out of the request. System One receives a typed
`choice`. The Chat Completions adapter requests a JSON verdict.

### How shell calls are verified

1. **Capture.** The plugin wraps the built-in shell's executor or durable start phase and
   keeps the invocation in the call's Effect context. OpenCode retains its native wait and cancel
   phases.
2. **Match.** At permission evaluation, the plugin matches the session, message, and tool-call IDs.
   It reads the command and directory after shell hooks have run and checks that the invocation
   still matches before applying the verdict.
3. **Check destinations.** OpenCode handles its external-directory permissions. The plugin can
   review a cross-checkout shell request when the recorded destinations are local, opted in, and
   use the same reviewer configuration.

#### Placement evidence

Compound-shell review uses the hooks and invocation evidence OpenCode provides. The adapter uses
the host's working-directory context to distinguish local execution from a paired machine.
Before OpenCode 2.4.2, an unqualified shell working directory used the local Location's
environment. With newer hosts, missing placement evidence keeps the request at `ask`. The
plugin can also use final shell metadata when the permission event provides it.

#### Runtime modules and durable tools

OpenCode's server loader resolves plugin imports of `effect` and `@opencode/plugin`, including
`@opencode/plugin/effect`, to virtual modules embedded in the running OpenCode binary. It rejects
loading them from a plugin's `node_modules` and requires plugins to use the host's modules.

The package's declared `@opencode/plugin` and `effect` dependencies exist for local scripts,
tests, and type and module resolution aligned with the target host release; OpenCode does not
execute these dependencies at runtime. The adapter preserves the host's durable phases and wraps
the original executor on releases that predate durable tools.

### Audit log

- **Correlation.** The log includes the session ID, tool-call ID, and action.
- **Result.** Compare `decision` with `effectFromHook` to see whether the plugin applied the
  reviewer's verdict. `insufficient-context` means the plugin skipped model review.
  `queue-full` and `queue-timed-out` explain why a request stayed at `ask` before review.
- **Final permission.** OpenCode's managed policy or the client's answer can change the result
  after the hook.

### Reviewer call log

- **Events.** The server plugin emits `reviewStarted` and `reviewFinished` RPC events around
  each reviewer call. Both carry the root session ID, tool-call ID, action, reviewed command or
  path, reviewer type, and model. The finished event adds the verdict when available, hook
  effect, outcome, and duration.
- **History.** Each plugin location keeps the last 100 reviewer calls in memory. The
  `sessionLog` RPC method returns matching entries newest first for the `/approver log` session
  panel. Only calls that reach `review()` are logged; skipped requests stay in the audit log.
- **Privacy.** Reviewer call events and history include the reviewed shell command or file
  path, but omit user messages, file contents, and tool output.

See the [configuration guide](README.md#configure) for reviewer setup and
[review data](README.md#review-data) for the audit path.
