# Approval Review architecture

`opencode-approve` is a server plugin that reviews selected permission requests before a tool
runs. It uses a separately configured reviewer model. OpenCode owns the permission rules,
client prompts, and tool execution.

## Permission flow

```mermaid
flowchart TD
  Tool(["Proposed tool action"])
  Rules["OpenCode evaluates permission rules"]
  Review["Approval plugin reviews the request"]
  Model["Configured reviewer API"]
  Decide{"OpenCode settles permission"}
  Run(["Run the tool"])
  Block(["Block the tool"])
  Client["OpenCode client handles the prompt"]

  Tool --> Rules
  Rules -->|"Allow or deny"| Decide
  Rules -->|"Ask"| Review
  Review <-->|"Review request and verdict"| Model
  Review -->|"Hook effect"| Decide
  Decide -->|"Allow"| Run
  Decide -->|"Deny"| Block
  Decide -->|"Ask"| Client

  classDef host fill:#E8F1FF,stroke:#2F5DA8,color:#102A43
  classDef plugin fill:#EAF8EA,stroke:#2E7D32,color:#123D18
  classDef external fill:#FFF4D6,stroke:#A66A00,color:#3D2800
  class Tool,Rules,Decide,Run,Block,Client host
  class Review plugin
  class Model external
```

**Permission flow in OpenCode v2.5.1.** Blue marks OpenCode, green marks the plugin, and yellow
marks the configured reviewer. Only requests in the plugin's review scope cross the API boundary.

- **Before review.** OpenCode evaluates agent and session rules, managed policy, and any
  applicable saved approvals. A configured or managed deny stops the action before the
  permission hook. The plugin skips requests OpenCode already allows. [OpenCode permission evaluation](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/permission.ts#L225-L255)
- **During review.** In reviewer mode, the model's policy-based `allow` can approve a verified
  action. In allowlist mode, approval also requires a configured file action or an exact shell
  command. A model `deny` blocks the action when `blockOnDeny` is enabled. Otherwise a denial
  stays at `ask`. A timeout, invalid response, or request outside the review scope also leaves
  `ask` in place.
- **After review.** OpenCode can still require human approval under managed policy, even when
  the reviewer allows the action. The terminal shows remaining `ask` requests in `prompt`
  mode. Its built-in `autoaccept` answers ordinary requests with **Allow once** and leaves
  required approvals for the user. OpenCode handles saving approvals. [OpenCode terminal permission handling](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/tui/src/routes/session/index.tsx#L300-L317)

## Configuration and review data

The plugin reads user-level `approval-review.json` when it starts. It registers a permission
hook for opted-in local projects and reviews `read`, `edit`, and `shell` requests from top-level
sessions. It uses OpenCode's session API to read bounded recent user text and identify the
proposed tool call. A matching project override selects its reviewer endpoint, model, credentials,
and policy. Otherwise the server uses the default reviewer.

The review request contains that user text, the action type, and its permission resources. Shell
requests also include the command and working directory. Reviewer-mode edits include a summary
of the change's size and whether it applies to every match. File contents, tool output, and
attachments stay out of the review request. The adapter sends a typed `choice` to a System One
endpoint or asks a Chat Completions endpoint for a JSON verdict.

The local audit records the verdict and the effect returned by the hook. The final permission
can differ when OpenCode applies managed policy or the client answers a prompt. See the
[configuration guide](README.md#configure) for reviewer setup and [review data](README.md#review-data)
for the audit path.
