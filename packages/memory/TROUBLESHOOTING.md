# Troubleshooting

**Search is degraded or `coverage.degraded` is `fts5-unavailable`.** The bundled SQLite does not
have FTS5. The plugin falls back to bounded substring search. Results still work, but ranking is
slower.

**The store cannot open.** `memory_sources` and store-backed calls return the open failure. Check
that the cache directory is writable, or set `storePath`.

**Schema mismatch.** OpenCode, Claude or Codex changed its storage format. The adapter reports the
mismatch in `memory_sources` instead of guessing.

**The index is stale.** Check `memory_sources` for `index.indexing`, `lastScanAt`, and per-source
`error` values. The writer retries on the next poll.

**A source is locked.** SQLite sources are opened read-only with a short busy timeout. Close the
other process or wait for the next poll.

**Search returns `coverage.capped`.** The candidate window or the regex time budget was reached. Use
a more specific query, project scope, or literal matching.

**The index is larger than expected.** Check `memory_sources` and `opencode-memory status` for
`size` and `index.paused`. The default `maxIndexBytes` budget prunes oldest transcript turns and
reclaims free pages; curated docs stay indexed. Lower `maxIndexBytes` or `maxStoredTextBytes` to
shrink further, or run `opencode-memory purge` and `resume` to rebuild from sources.

## Reset the index

Stop every OpenCode process, delete the derived index and its SQLite sidecars, and start OpenCode
again:

```sh
rm ~/.cache/opencode-memory/index.db ~/.cache/opencode-memory/index.db-wal ~/.cache/opencode-memory/index.db-shm
```

The next run rebuilds the index from the source stores. Source data is never touched.
