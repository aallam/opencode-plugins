# OpenCode Approval Review

A configurable reviewer for OpenCode permission prompts, verified with v2.5.1.
It reviews an action only when OpenCode would already ask you. A configured deny
still wins.

See [how approval review fits into OpenCode’s permission flow](https://github.com/aallam/opencode-plugins/blob/main/packages/approve/ARCHITECTURE.md).

## Install

```sh
opencode plugin add @aallam/opencode-approve
```

If you previously installed from a checkout, remove that checkout path from the
`plugins` array in your global `opencode.json` before installing the npm package.

## Configure

The plugin is inactive until you supply a configuration and opt in a project.

Create `~/.config/opencode/approval-review.json` (honors `XDG_CONFIG_HOME`).
Keep this file outside any project. The plugin also accepts an absolute
`OPENCODE_APPROVAL_CONFIG` environment variable.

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

Use the full endpoint URL and the model name your host exposes. For a service
that issues short-lived bearer credentials, replace the `auth` object with
`{ "type": "command", "argv": ["/absolute/path/to/token-helper", "token"] }`.
The helper is invoked directly and must return only the token on stdout.
By default either auth method sends an `Authorization: Bearer` header. Set
`auth.header` to a custom name such as `X-API-Key` to send the token as that
header's value. Omit `auth` for an endpoint that doesn't require it.

For OpenAI or a compatible Chat Completions service, set `type` to
`chat-completions`, point `endpoint` at its full `/v1/chat/completions` URL,
and choose a chat model. Set the auth environment variable to match your
provider. The chat adapter requests a small JSON decision in the reply.
SystemOne instead receives a typed `choice` question and returns a decision in
`answers.review.choice`. Restart OpenCode after saving the configuration.

## Control review in a session

In the OpenCode terminal, use `/approve off` to stop model review for the current
session. Use `/approve on` to resume it and `/approve status` (or `/approve`) to
check its setting. The choice is saved for that session across restarts. Other
sessions use their own settings. The project still needs to be opted in through
`approval-review.json`.

When review is off, OpenCode handles permissions directly. The terminal's
`session.permissions` setting still determines how it handles ordinary prompts.

## Automatic approvals

Review applies in opted-in projects. Set `"mode": "off"` to disable it.
Automatic approvals require an explicit `autoAllow` entry. For example:

```json
{
  "autoAllow": {
    "fileActions": ["read"],
    "shellCommands": ["git status --short"]
  }
}
```

File approvals support `read` and `edit` for existing, non-sensitive paths
inside an opted-in project and only apply to the corresponding built-in tool.
Shell approvals require the complete literal command to match the allowlist.
Only list commands you trust in that project. Unrecognized actions, ambiguous
requests, and reviewer failures leave OpenCode's prompt in place.

A model `deny` also leaves the prompt in place by default. Set
`"blockOnDeny": true` if you want a model denial to block the action. The plugin never creates an **Allow always** rule. Run OpenCode
without `--auto` if you want its native prompt to wait for you.

## Review data

Only top-level sessions in opted-in local projects are reviewed. The plugin
sends the latest bounded user text, permission resources, and the proposed
command for shell requests.
It excludes tool output, assistant messages, file contents, and attachments.
It skips recognized secret patterns, but text and command arguments may still
contain sensitive data. Use a reviewer approved for the opted-in project.

The local audit lives at `$XDG_STATE_HOME/opencode/approval-review.jsonl`
(default `~/.local/state/opencode/approval-review.jsonl`). It records the
action type, the model's decision, and the effect returned by the hook, without
recording the request text. OpenCode can still enforce a stricter managed rule.

## Install from a checkout

Add the absolute path to `packages/approve` to the `plugins` array in your global
`opencode.json`, then follow the [configuration instructions](#configure).
