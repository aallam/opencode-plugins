# OpenCode Archive

Adds `/archive` to the OpenCode v2 terminal. It archives the current session through
OpenCode's session API, keeps the history, and closes the session's terminal tab.

## Install

```sh
opencode plugin add @aallam/opencode-archive
```

Open a new OpenCode terminal, enter a session, and run `/archive`. You can also open
the command palette with `Ctrl+P` and choose **Archive current session**.

If you installed an earlier local copy, remove its entry from `cli.json` and remove
its link or directory from `~/.config/opencode/plugins/` before using the npm package.

## Use from a checkout

Add the absolute file URL of `packages/archive/tui.js` to the `plugins` array in
`~/.config/opencode/cli.json`, keeping any other entries.
