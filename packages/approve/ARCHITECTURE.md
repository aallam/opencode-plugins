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
- **During review.** The model's policy-based `allow` can approve an eligible action.
  A model `deny` blocks the action when `blockOnDeny` is enabled. Otherwise a denial
  stays at `ask`. A timeout, invalid response, or request outside the review scope also leaves
  `ask` in place.
- **After review.** OpenCode can still require human approval under managed policy, even when
  the reviewer allows the action. The terminal shows remaining `ask` requests in `prompt`
  mode. Its built-in `autoaccept` answers ordinary requests with **Allow once** and leaves
  required approvals for the user. OpenCode handles saving approvals. [OpenCode terminal permission handling](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/tui/src/routes/session/index.tsx#L300-L317)

## Configuration and review data

The plugin reads user-level `approval-review.json` when it starts. It registers a permission
hook for opted-in local projects and reviews `read`, `edit`, and `shell` requests from top-level
sessions and their subagents in the same local directory. It uses OpenCode's session API to
identify the tool call in the session that issued it and use bounded recent user text from the
top-level session. The top-level session stores the pause setting for the whole group. A matching
project override selects its reviewer endpoint, model, credentials, and policy. Otherwise the
server uses the default reviewer.

The review request contains that user text, the action type, and its permission resources. Shell
requests also include the command and working directory. On OpenCode v2.5.1, the plugin
wraps the start phase of the built-in shell and captures the invocation in that call's
Effect context. At permission evaluation it matches the session, message, and tool-call IDs
and reads the command and directory after shell hooks have run. It preserves OpenCode's
native wait and cancel phases, and only applies a verdict if the invocation still matches.
This adapter is version-gated because the host's runtime working-directory context is
needed to distinguish local execution from a paired machine. The plugin records any
external-directory targets while OpenCode handles their permissions. It can review the shell
request when those destinations are local, opted in, and use the same reviewer configuration.

On other builds, when OpenCode supplies final shell metadata, the plugin verifies
that the working directory and inferred directory targets are within the review scope.
Without that metadata, automatic approval requires the permission resource to match
the complete command from the tool call. Edit reviews include a summary of the change's size
and whether it applies to every match. File contents, tool output, and
attachments stay out of the review request. The adapter sends a typed `choice` to a System One
endpoint or asks a Chat Completions endpoint for a JSON verdict.

The local audit records the verdict and the effect returned by the hook. The final permission
can differ when OpenCode applies managed policy or the client answers a prompt. See the
[configuration guide](README.md#configure) for reviewer setup and [review data](README.md#review-data)
for the audit path.
