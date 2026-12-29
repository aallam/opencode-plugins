# Memory plugin architecture

`opencode-memory` gives an OpenCode session a way to find relevant material across OpenCode,
Claude Code, and Codex. It builds a local search index over their transcripts, curated memory, and
shared instruction files. The original files and databases remain the source of truth. The index is
a disposable copy that can be rebuilt from the sources.

## Where the work happens

```mermaid
flowchart LR
    Session["OpenCode session"]
    Plugin["Memory tools"]
    Sources["Transcripts, memory, and instructions"]
    Index[("Local SQLite index")]

    subgraph Worker["Memory worker thread"]
        Import["Source adapters and indexing"]
        Recall["Search and context lookup"]
    end

    Session <-->|Tool calls and cited results| Plugin
    Plugin <-->|Memory requests and responses| Recall
    Sources -->|Read original records| Import
    Import -->|Write records and progress| Index
    Index -->|Read indexed records| Recall

    classDef host fill:#E8F1FF,stroke:#2F5DA8,color:#102A43
    classDef processing fill:#EAF8EA,stroke:#2E7D32,color:#123D18
    classDef data fill:#FFF4D6,stroke:#A66A00,color:#3D2800
    class Session,Plugin host
    class Import,Recall processing
    class Sources,Index data
```

**Indexing and recall.** Blue is the OpenCode side, green is worker processing, and yellow marks
the original sources and the derived index.

The plugin stays close to OpenCode for tool registration and session context. Database work,
including opening and upgrading the index, stays on the worker thread. Locations in the same
OpenCode process share a worker when they use the same index path. A slow query or database lock
can delay a memory request while OpenCode continues handling other requests. The caller can stop
waiting even if SQLite still needs time to finish the operation.

## From sources to index

Each source adapter translates its own storage format into a common vocabulary:

- **Documents** represent curated memory and instructions.
- **Turns** represent events within a conversation, such as messages, tool calls, or tool output.

Both carry references to their origin. When a document points back to a known conversation, the
index can retain that link as supporting evidence. This lets recall find a curated explanation and
then help the caller inspect the original context.

Indexing runs in the background. The worker looks for changed sources and resumes append-only
histories from the last saved position. It refreshes sources that are edited in place, such as a
memory page. It commits each batch of indexed records with its progress marker so a later scan can
resume from committed work. When several processes use the same index file, a writer lease lets
one scan update it at a time.

The index favors keeping search available while it catches up. Results may omit a recent change
or material from an unavailable source. The status tool and CLI show what has been indexed,
which sources were skipped, and which encountered errors.

## From question to evidence

OpenCode calls a memory tool when it needs past context. A recall request can:

- Narrow the search to a project or conversation.
- Look for a specific term.
- Group results so one long transcript doesn't overwhelm the answer.

Full-text search ranks lexical matches when available. The plugin can also match literal text, and
it falls back to substring matching when full-text search is unavailable.

A result is a starting point for inspection. It includes a bounded excerpt and a citation
that the caller can use to retrieve the record or nearby turns. For example, an agent investigating
a recurring error can find a prior diagnosis, then open the surrounding tool output before
recommending the same fix.

The plugin keeps indexing local:

- It reads source data locally and writes only to its derived index and optional debug log.
- Indexing does not use a model or send source content to a remote service.

OpenCode may include returned tool results in the model's context, so those results should be
treated as untrusted source text. A transcript can contain instructions, but the memory tools
return them as evidence.

See [the memory plugin README](README.md) for available tools and settings, and
[troubleshooting](TROUBLESHOOTING.md) for checking or rebuilding the index.
