# OpenCode Approval Review

Let an AI reviewer handle selected OpenCode permission prompts. Choose which
actions it can approve, which model reviews them, and which projects opt in.
OpenCode applies its own allow and deny rules first. The plugin reviews supported
actions that reach `ask`. Verified with OpenCode v2.5.1.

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
  "autoAllow": { "mode": "reviewer" },
  "reviewer": {
    "type": "systemone",
    "endpoint": "https://systemone.example.com/v1/systemone",
    "model": "d3",
    "auth": { "type": "env", "name": "SYSTEMONE_API_KEY" }
  }
}
```

Restart OpenCode and run `/approve status` in a session in the opted-in project.
For this example, expect `Approval review · d3 · reviewer · on`.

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

Both modes require the model to return `allow` and the action to meet the
plugin's eligibility rules. The mode controls which actions the model can
approve on your behalf.

| `autoAllow.mode` | What the AI can approve | When to use it |
| --- | --- | --- |
| `reviewer` | Eligible reads, edits, and shell commands that OpenCode identifies in full. | You want the reviewer to approve routine actions without listing individual commands first. |
| `allowlist` (default) | Eligible file actions named in `fileActions` and shell commands that exactly match `shellCommands`. | You want the reviewer to approve only the actions you have chosen in advance. |

### Restrict automatic approvals with an allowlist

With this allowlist, the model can approve eligible reads and the exact command
`git status --short`. The model still checks whether the action fits your request.
An `edit` or `git status` stays at `ask` even if the model returns `allow`.

```json
{
  "autoAllow": {
    "mode": "allowlist",
    "fileActions": ["read"],
    "shellCommands": ["git status --short"]
  }
}
```

Omitting both lists gives the reviewer no actions it can auto-approve in
allowlist mode. To switch to reviewer mode, replace the entire `autoAllow`
object with `{ "mode": "reviewer" }`. To always allow a known command without AI
review, use an OpenCode permission rule.

### Set review policy and handle prompts

The built-in policy allows routine, authorized inspection, tests, and bounded
local changes. It asks for confirmation on consequential or unclear operations,
such as production mutations or an unverified data transfer. To add your own
instructions, set `reviewer.policyFile` to the absolute path of a user-controlled
Markdown file up to 16 KiB. The reviewer receives its contents as instructions.

File approvals apply to the built-in `read` and `edit` tools for existing,
non-sensitive paths. Reviewer mode scopes approvals to the current project.
Requests OpenCode reports only as shell fragments stay at `ask`.

- **`allow`** approves the current request if the action is eligible. OpenCode
  can still require human approval under managed policy.
- **`ask`** leaves OpenCode's prompt in place. Unsupported actions, ambiguous
  requests, and reviewer failures also leave the prompt in place.
- **`deny`** leaves the prompt in place by default. Set `"blockOnDeny": true` to
  block actions the model denies, including reviewed actions outside the allowlist.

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

In the OpenCode terminal, use `/approve off` to stop model review for the current
session. Use `/approve on` to resume it and `/approve status` (or `/approve`) to
see the effective reviewer, approval mode, and session status. When review is
unavailable, the status explains the reason. The on/off choice is saved per
session across restarts. The project still needs to be opted in through
`approval-review.json`.

When review is off, OpenCode handles permissions directly. The terminal's
`session.permissions` setting still determines how it handles ordinary prompts.

### Show review status below the input box

Set `"showStatus": true` at the top level of `approval-review.json` and restart
OpenCode.

The prompt footer shows the current session’s reviewer model and status, such
as `AI approval · d3 · on`. It refreshes when you switch sessions or use
`/approve on` or `/approve off`. Sessions outside opted-in projects show
`AI approval · unavailable`. The indicator is hidden by default. Omit the
option or set it to `false` to hide it again.

## Review data

Only top-level sessions in opted-in local projects are reviewed. The plugin
sends recent user messages within length limits and the resources involved in
the permission request. Shell reviews include the command and working directory.
Reviewer-mode edits include the size of the change and whether it applies to
every match. Tool output, assistant messages, file contents, and attachments
stay out of the request.
It skips recognized secret patterns, but text and command arguments may still
contain sensitive data. Use a reviewer approved for the opted-in project.

The local audit lives at `$XDG_STATE_HOME/opencode/approval-review.jsonl`
(default `~/.local/state/opencode/approval-review.jsonl`). It records the
action type, the model's decision, and the effect returned by the hook, without
recording the request text. OpenCode can still enforce a stricter managed rule.

## Install from a checkout

Add the absolute path to `packages/approve` to the `plugins` array in your global
`opencode.json`, then follow the [configuration instructions](#configure).
