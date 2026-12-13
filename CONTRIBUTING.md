# Development and releasing

## Development

Use Node.js 22.5 or newer and install from the repository root:

```sh
npm ci
npm run check
```

To run a package's checks on its own, use `npm run check --workspace packages/memory`
or `npm run check --workspace packages/archive`. The memory workspace also provides
`format`, `format:check`, `lint`, `typecheck`, `test`, and `build`.

The memory performance smoke test is opt-in:

```sh
cd packages/memory
PERF=1 npx vitest run test/perf.test.ts
```

See the [memory OpenCode smoke test](packages/memory/test/e2e/README.md) and
the [archive plugin's local setup](packages/archive/README.md#use-from-a-checkout).

## Releasing

The npm packages version independently. Tags use `memory-v<version>`,
`archive-v<version>`, or `approve-v<version>`. Older `v<version>` tags belong to memory and remain in history.
Each tag after a package's initial setup stages one package through GitHub
Actions. A maintainer approves the staged package with 2FA before it becomes public.

Configure npm trusted publishing separately for each package. Use repository
`aallam/opencode-plugins`, workflow `publish.yml`, and environment `npm`. Use
staged publishing with direct publishing disabled. npm requires a public
repository for provenance.
[Trusted publishing](https://docs.npmjs.com/trusted-publishers/)

### First release of a new package

The `archive-v0.1.0` and `approve-v0.1.0` tags record initial releases
without triggering `publish.yml`. npm requires the package to exist before it can have a trusted
publisher. Check, pack, and stage the first release with an authenticated npm
CLI:

```sh
npm run check --workspace packages/approve
npm pack --workspace packages/approve
npm stage publish ./aallam-opencode-approve-0.1.0.tgz --access public
```

Staging a new package creates a public `0.0.0-stage` placeholder. After approving
`0.1.0` with 2FA, configure the package's trusted publisher for later tags.
[Staged publishing](https://docs.npmjs.com/staged-publishing/)

### Subsequent releases

For an existing package, update its version from the repository root. For example:

```sh
npm run check --workspace packages/memory
npm version patch --workspace packages/memory --no-git-tag-version
```

Commit the package manifest and root lockfile, then tag that commit with the
matching package prefix and version, for example `memory-v0.1.7`. Push the commit
and its tag. The workflow verifies the version, checks the selected package, and
stages it on npm.

Review and approve the staged version with npm CLI 11.15.0 or newer on Node.js
22.14.0 or newer, or use the **Staged Packages** tab on npmjs.com:

```sh
npm stage list @aallam/opencode-memory
npm stage view <stage-id>
npm stage download <stage-id>
npm stage approve <stage-id>
npm view @aallam/opencode-memory version
```

If approval returns `409 Conflict` while automated review is pending, wait and
retry approval for the same stage ID.
