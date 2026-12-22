# PinPoint

A semantic knowledge-graph MCP server for any codebase. PinPoint indexes a repo into a queryable graph (SQLite + FTS5) so AI coding agents answer structural questions — *who calls this? what's in this file? what handles this event?* — in a few hundred tokens instead of reading raw files. Measured median token reduction on a real ~100K LOC Next.js app: **24x**.

## How it works

- **Generic core** (zero config): a TypeScript/JavaScript analyzer built on ts-morph loads the target repo's own `tsconfig.json` (path aliases like `@/*` resolve automatically) and extracts files, symbols (with compact signatures + first JSDoc line), and compiler-resolved usage edges into a per-repo SQLite database at `~/.pinpoint/<hash>-<name>/index.db`. Edge kinds: `imports`, `calls`, `renders` (`<Foo />`), `instantiates` (`new Foo()`), and `references` (type annotations, `extends`, values passed as callbacks like `onClick={save}`).
- **Nested projects**: a directory with its own `tsconfig.json` (an Expo app, a monorepo package) is analyzed with its own compiler options and aliases, so `~/…` in `mobile/` resolves against `mobile/tsconfig.json`, not the root's.
- **Repo-only types**: third-party typings in `node_modules` are never loaded (except React's, which flow through every component). The graph only links repo declarations, and skipping the rest halves memory: a 250K LOC Next.js + Expo repo indexes in ~27s within Node's default heap. Method calls on third-party objects (`browser.close()`) are dropped rather than guessed.
- **Convention layer** (optional): a `pinpoint.config.ts` in the target repo promotes its domain patterns — routes, services, event emits/handlers, DB-model usage, permission gates — to first-class graph nodes and edges, using a closed set of declarative extractors. See `examples/pinpoint.config.figurints.ts`.
- **Always fresh**: every tool call runs a lazy incremental check (mtime/size fast path → content hash → reindex only changed files → repair cross-file edges). Zero-change check is ~35ms; editing a few files usually costs <500ms (1–3s for the first edit of a session); no daemon, no manual reindexing.
- **Never blocks the client**: `serve` indexes in a worker thread. A tool call that can't be answered within 10s (the first index of a large repo) returns progress instead (*"600 of 1707 files done"*). Finished files are kept if the server stops midway.

## Setup

```sh
npm install && npm run build
node dist/cli.js init /path/to/repo      # or `pinpoint init` from inside the repo
```

`init` adds PinPoint to the repo's `.mcp.json` (merging with servers already there) and appends a hint to its CLAUDE.md telling agents to prefer the pinpoint tools over Read/Grep (`--no-claude-md` skips that). It's safe to rerun. The entry it writes looks like:

```json
{
  "mcpServers": {
    "pinpoint": {
      "command": "/absolute/path/to/node",
      "args": ["/Users/thalhat/PinPoint/dist/cli.js", "serve", "."]
    }
  }
}
```

`command` is the absolute path of the Node that ran `init`, not bare `node`: the SQLite module is native and only loads under the Node.js version it was built with, so the server must not depend on which `node` comes first on PATH. Run `init` with the same Node you ran `npm install` with.

**Troubleshooting:** if the tools answer *"can't load the SQLite module: it was built for Node.js X"*, either run `npm rebuild better-sqlite3` here with the Node you want to use, or rerun `init` with the Node it was built for. A server that can't start still answers every tool call with the reason, so the agent sees it.

## Tools

| Tool | Answers |
|---|---|
| `search_symbols` | where is X defined? (FTS over names/signatures/docs/paths, kind/file filters) |
| `get_symbol` | what is X? (signature, doc, callers, events emitted, models touched) |
| `who_calls` / `what_calls` | call graph in/out (calls, JSX renders, `new`), depth 1–4, `~` marks name-matched edges |
| `find_references` | every use of a symbol, grouped by calls / renders / instantiates / references, plus importing files |
| `get_file_outline` | file skeleton: one line per symbol + imports |
| `get_dependencies` | imports in/out of a file, incl. external packages |
| `get_domain_overview` | one-screen map of a feature area (routes, services, events, models)* |
| `trace_event` | event action → declaration, every emitter, every handler* |
| `check_boundaries` | architecture-rule violations over the import graph* |
| `get_stats` | index health, extractor match counts |

\* needs a `pinpoint.config.ts` in the target repo.

## CLI

```sh
pinpoint init [repo] [--no-claude-md]          # register in .mcp.json (+ CLAUDE.md hint)
pinpoint index [repo] [--full]                 # build / force-rebuild the index
pinpoint query [repo] <tool> [value] [k=v…]    # run any tool from the shell
pinpoint stats [repo]
pinpoint serve [repo]                          # MCP server on stdio
pinpoint --help | --version
```

`repo` defaults to the current directory. A bare value fills the tool's main parameter, so `pinpoint query get_symbol Engine.refresh` is `name=Engine.refresh`, and `pinpoint query search_symbols attendance record kind=function` searches for both words. Unknown parameters and non-numeric numbers are rejected with the accepted list (exit code 2); `--help` lists each tool's parameters.

`PINPOINT_HOME` moves the index store; `PINPOINT_CONFIG` points at a convention config outside the target repo. `PINPOINT_REFRESH_DEBOUNCE_MS` (default 1000, `0` to disable) lets `serve` reuse an index refresh for tool calls made within that many ms of the last one.

## Convention config

```ts
import { defineConfig } from "pinpoint/config";

export default defineConfig({
  nodes: [
    { type: "file", glob: "app/api/**/route.ts", kind: "route", derive: (p, f) => /* name from path */ },
    { type: "export-literal-union", glob: "lib/events/actions.ts", kind: "event_action", typeName: "EventMetadata" },
    { type: "prisma-models", schema: "prisma/schema.prisma" },
  ],
  edges: [
    { type: "call", callee: "emit", edgeKind: "emits", dst: { argIndex: 1, literal: true, toNodeKind: "event_action" } },
    { type: "member-access", root: "ctx.db", edgeKind: "touches_model", toNodeKind: "prisma_model" },
  ],
  boundaries: [
    { name: "services must not import other services", fromGlob: "lib/services/**", toGlob: "lib/services/**" },
  ],
});
```

Extractor kinds: `file`, `export-literal-union` (type-alias unions, interface keys, const object/array registries), `prisma-models`, `call`, `call-options-literal`, `member-access`, `identifier-ref`. Configs are loaded via jiti — no build step.

## Development

```sh
npm test                    # fixture tests
FIGURINTS=1 npm test        # + integration test against /Users/thalhat/figurints
npx tsx scripts/measure-tokens.ts   # token-savings measurement
```

Architecture: `src/indexer` (scan/diff/incremental orchestration) → `src/analyzers/typescript` (ts-morph extraction) + `src/config` (convention extractors) → `src/graph` (SQLite store/queries) → `src/engine.ts` (tool implementations) → `src/engine-worker.ts` (runs the engine off the main thread) ← `src/engine-client.ts` ← `src/server.ts` (MCP stdio); `src/cli.ts` uses the engine directly. Additional languages can be added by implementing the `Analyzer` interface in `src/types.ts`.
