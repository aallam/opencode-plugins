<h1 align="center">opencode-approve</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@aallam/opencode-approve"><img alt="npm version" src="https://img.shields.io/npm/v/%40aallam%2Fopencode-approve"></a>
  <a href="https://github.com/aallam/opencode-plugins/blob/main/LICENSE"><img alt="license" src="https://img.shields.io/npm/l/%40aallam%2Fopencode-approve"></a>
</p>

Let an AI reviewer handle selected OpenCode permission prompts. Choose the
reviewer, its policy, and the projects that opt in. OpenCode applies its own
allow and deny rules first. The plugin reviews supported actions that reach
`ask`.

See [how approval review fits into OpenCode’s permission flow](https://github.com/aallam/opencode-plugins/blob/main/packages/approve/ARCHITECTURE.md).

## Install

```sh
opencode plugin add @aallam/opencode-approve
```

If you previously installed from a checkout, remove that checkout path from the
`plugins` array in your global `opencode.json` before installing the npm package.

## Configure

Create `~/.config/opencode/approval-review.json` and add at least one absolute
directory to `projects`. Keep this file outside your project. You can use
`$XDG_CONFIG_HOME/opencode/approval-review.json` or set `OPENCODE_APPROVAL_CONFIG`
to an absolute file path.

This example uses D3 and lets it approve actions that meet the plugin's
eligibility rules. Replace the project directory and endpoint with your own.

```json
{
  "projects": ["/absolute/path/to/trusted/project"],
  "timeoutMs": 5000,
  "reviewer": {
    "type": "systemone",
    "endpoint": "https://systemone.example.com/v1/systemone",
    "model": "d3",
    "auth": { "type": "env", "name": "SYSTEMONE_API_KEY" }
  }
}
```

Restart OpenCode and run `/approver status` in a session in the opted-in project.
For this example, expect `Approval review · d3 · on`.

To answer requests the AI leaves at `ask`, set **Settings → Permissions** to
**prompt** and start the terminal without `--auto`. OpenCode's built-in
**Auto accept** answers ordinary permission prompts with **Allow once**.

### Reviewer endpoints and credentials

Use the full endpoint URL and the model name your host exposes. The example reads
its credential from `SYSTEMONE_API_KEY`. For short-lived credentials, replace
the `auth` object with
`{ "type": "command", "argv": ["/absolute/path/to/token-helper", "token"] }`.
The helper is invoked directly and must return only the token on stdout.
By default either auth method sends an `Authorization: Bearer` header. Set
`auth.header` to a custom name such as `X-API-Key` to send the token as that
header's value. For endpoints that accept unauthenticated requests, omit `auth`.

For OpenAI or a compatible Chat Completions service, set `type` to
`chat-completions`, point `endpoint` at its full `/v1/chat/completions` URL,
and choose a chat model. Set the auth environment variable to match your
provider. The chat adapter requests a small JSON decision in the reply.
SystemOne instead receives a typed `choice` question and returns a decision in
`answers.review.choice`. Restart OpenCode after changing the configuration.

## Automatic approvals

Manage standing rules in OpenCode. An `allow` rule lets an action run directly,
and a `deny` rule blocks it. An eligible action that reaches `ask` goes to the
model, where it is reviewed against your current request and the review policy.

### Set review policy and handle prompts

The built-in policy allows routine, authorized inspection, tests, and bounded
local changes. It asks for confirmation on consequential or unclear operations,
such as production mutations or an unverified data transfer. To add your own
policy, set `reviewer.policyFile` to the absolute path of a user-controlled
Markdown file up to 16 KiB. Its contents replace the built-in policy. The
reviewer still follows the plugin's review instructions and response format.

File approvals apply to the built-in `read` and `edit` tools for existing,
non-sensitive paths in the current project.
On OpenCode v2, the plugin can approve compound commands from the built-in shell
tool, including calls from subagents, when it can match the final command and
working directory to the request. Commands can cross into another local
checkout if its directory is covered by `projects` and uses the same reviewer
configuration. OpenCode still handles any separate external-directory permission
request. Background calls and shell invocations with missing or unverifiable
evidence keep their native permission handling.

- **`allow`** approves the current request if the action is eligible. OpenCode
  can still require human approval under managed policy.
- **`ask`** leaves OpenCode's prompt in place. Unsupported actions, ambiguous
  requests, and reviewer failures also leave the prompt in place.
- **`deny`** leaves the prompt in place by default. Set `"blockOnDeny": true` to
  block actions the model denies.

Set top-level `"mode": "off"` and restart OpenCode to disable review globally.

## Choose a reviewer for a project

The top-level `reviewer` is the default. Add `projectOverrides` to the same
user-level config to select another reviewer for a particular project.

```json
{
  "projectOverrides": {
    "/absolute/path/to/project": {
      "reviewer": {
        "type": "chat-completions",
        "endpoint": "https://api.openai.com/v1/chat/completions",
        "model": "your-openai-chat-model",
        "auth": { "type": "env", "name": "OPENAI_API_KEY" }
      }
    }
  }
}
```

The project must be opted in through `projects`. When several override directories
contain the session's working directory, the most specific match wins. Each override
supplies its own full reviewer settings, including any credentials or policy file.

## Control review in a session

In the OpenCode terminal, use `/approver off` to stop model review for the
top-level session and its subagents. Use `/approver on` to resume it and
`/approver status` (or `/approver`) to see the effective reviewer and session
status. These commands apply to the same group when run from a subagent session.
When review is unavailable, the status explains the reason. The on/off choice
is saved for the top-level session across restarts. The project still needs to
be opted in through `approval-review.json`.

Use `/approver log` to open the reviewer call log for the current session. The
panel lists recent decision and chat reviewer calls with their action, model,
verdict or failure outcome, duration, and the hook effect when it differs from
the verdict. Each call also shows the reviewed shell command or file path on
one line; click it to expand or collapse it. It updates live while open and
includes subagent reviews attributed to the top-level session. The panel keeps
the last 100 calls per plugin location in memory and shows the newest 50 on
request. It omits user messages, file contents, and tool output. Press `Esc` to
close it and `f` to toggle fullscreen.

When review is off, OpenCode handles permissions directly. The terminal's
`session.permissions` setting still determines how it handles ordinary prompts.

### Show review status below the input box

Set `"showStatus": true` at the top level of `approval-review.json` and restart
OpenCode.

The prompt footer shows the current session’s reviewer model and status, such
as `AI approval · d3 · on`. It refreshes when you switch sessions or use
`/approver on` or `/approver off`. Sessions outside opted-in projects show
`AI approval · unavailable`. The indicator is hidden by default. Omit the
option or set it to `false` to hide it again.

## Review data

The plugin reviews top-level sessions in opted-in local projects and subagents
whose entire parent chain uses the same local directory. It sends recent user
messages from the top-level session within length limits and the resources
involved in the permission request. Subagent reviews also include recent user
messages from the subagent session as delegated task context within the same
length and secret limits, but those messages do not authorize the action.
Shell reviews include the command, working directory, and any verified
external directory targets.
Edit reviews include the size of the change and whether it applies to
every match. Tool output, assistant messages, file contents, and attachments
stay out of the request.
It skips recognized secret patterns, but text and command arguments may still
contain sensitive data. Use a reviewer approved for the opted-in project.

Parallel requests wait for a review slot. The queue holds up to eight requests
per plugin location, with two reviews in flight. `timeoutMs` bounds the queue
wait and the review separately. Requests that exceed either limit stay at
`ask`.

The local audit lives at `$XDG_STATE_HOME/opencode/approval-review.jsonl`
(default `~/.local/state/opencode/approval-review.jsonl`). It records the
session and tool-call IDs, action type, model decision when available, and the
effect returned by the hook. It omits request text. OpenCode can still enforce
a stricter managed rule.

## Install from a checkout

Add the absolute path to `packages/approve` to the `plugins` array in your global
`opencode.json`, then follow the [configuration instructions](#configure).
