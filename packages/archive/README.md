<h1 align="center">opencode-archive</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@aallam/opencode-archive"><img alt="npm version" src="https://img.shields.io/npm/v/%40aallam%2Fopencode-archive"></a>
  <a href="https://github.com/aallam/opencode-plugins/blob/main/LICENSE"><img alt="license" src="https://img.shields.io/npm/l/%40aallam%2Fopencode-archive"></a>
</p>

Adds archive and browsing commands to the OpenCode v2 terminal. `/archive` keeps
the session history and closes its terminal tab.

## Install

```sh
opencode plugin add @aallam/opencode-archive
```

Open a new OpenCode terminal, enter a session, and archive it:

1. Run `/archive`, or open the command palette with `Ctrl+P` and choose
   **Archive current session**.
2. Confirm the prompt to archive the session and close its tab. **Cancel** is
   selected by default.

If you installed an earlier local copy, remove its entry from `cli.json` and remove
its link or directory from `~/.config/opencode/plugins/` before using the npm package.

## Browse the archive

Run `/archived` or choose **Browse archived sessions** from the command palette.
The picker lists archived sessions across projects on the connected OpenCode
server.

- Search the loaded sessions by title, directory, or session ID.
- Choose **Load more archived sessions** to browse older entries.
- Press Enter to open a read-only transcript of user and assistant messages.
- Scroll with the arrow keys, Page Up, or Page Down.
- Press **Ctrl+L** to load older messages, **Esc** to go back to the picker, or
  **Ctrl+U** to unarchive and open the normal composer.

For a session you've opened by ID, `/unarchive` or **Unarchive current session**
restores it to the regular session list.

## Use from a checkout

Add the absolute path to the `packages/archive` directory to the `plugins` array
in `~/.config/opencode/cli.json`, keeping any other entries.
