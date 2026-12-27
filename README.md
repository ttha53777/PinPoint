# PinPoint

[![CI](https://github.com/ttha53777/PinPoint/actions/workflows/ci.yml/badge.svg)](https://github.com/ttha53777/PinPoint/actions/workflows/ci.yml)

PinPoint is an MCP server that gives AI coding agents a compiler-accurate map of a TypeScript/JavaScript codebase. It indexes symbols, calls, and imports into a local SQLite graph, so an agent can ask *who calls this?* and get `file:line` answers instead of grepping and reading whole files.

```
$ pinpoint query who_calls validateConfig depth=2
callers of validateConfig (depth 2):
  src/config/load.ts:37 function loadConventions (repoRoot: string) => LoadedConventions exported
  test/lookup.test.ts file test/lookup.test.ts
    src/engine.ts:56 method Engine.open (repoRoot: string, opts: EngineOptions) => Engine exported
```

On a 1,700-file Next.js + Expo repo, answers to five structural questions used a **median of 48x fewer tokens** than reading the relevant files in full (estimated at 4 characters per token).

## Use cases

| You want to… | Tool |
|---|---|
| Find where something is defined, by name or concept | `search_symbols` |
| Understand a function without opening its file | `get_symbol`, `what_calls` |
| See what a signature or behavior change could break | `who_calls` (up to 4 levels deep) |
| Rename or delete a symbol safely | `find_references` (calls, JSX renders, `new`, types, callbacks, importers) |
| Move or split a file | `get_dependencies` |
| Skim a large file | `get_file_outline` |
| Get oriented in an unfamiliar feature area | `get_domain_overview`* |
| Follow an event from its emitters to its handlers | `trace_event`* |
| Catch imports that break architecture rules | `check_boundaries`* |
| Check index health | `get_stats` |

\* Needs a [convention config](#convention-config). Everything else works with no configuration.

## Setup

Requires Node.js 20 or later.

```sh
git clone https://github.com/ttha53777/PinPoint.git && cd PinPoint
npm install && npm run build
node dist/cli.js init /path/to/your/repo
```

`init` adds PinPoint as an MCP server for you in that repo and adds a note to its `CLAUDE.md` telling agents to prefer these tools over Read and Grep (skip that with `--no-claude-md`). It keeps existing settings and is safe to rerun.

The server entry holds paths from your machine, so it's stored in your own Claude Code settings, not in the repo; each teammate runs `init` themselves. For other MCP clients, `--mcp-json` writes the repo's `.mcp.json` instead. That's also the fallback when the `claude` command isn't found.

Run `init` with the same Node.js version you installed with, because the SQLite module is native. If you later see *"can't load the SQLite module"*, run `npm rebuild better-sqlite3` or rerun `init` with the original version.

## How it works

- **Compiler-resolved edges.** ts-morph resolves symbols using each project's own `tsconfig.json`, including path aliases, nested projects in a monorepo, and workspace packages linked through `node_modules` (install dependencies before indexing; a package whose entry point is only its build output isn't followed). Edges are typed as `imports`, `calls`, `renders`, `instantiates`, or `references`. Any edge matched only by name is marked `~`. `import("./x")` is followed too, including `next/dynamic` and `React.lazy` loaders; a computed path isn't.
- **Repo-only scope.** Apart from React's types, `node_modules` typings aren't loaded, which keeps memory within Node's default heap. The repo above takes about 27s to index from scratch.
- **Incremental refresh.** Each tool call checks for changes by mtime and size, then by content hash. It reindexes the changed files and repairs the edges that cross into them, with no daemon or manual reindexing.
- **Non-blocking server.** Indexing runs in a worker thread. If an answer takes longer than 10s, as on a large repo's first index, the call returns progress instead. Finished files are kept if the server stops.
- **Strict tool contracts.** Arguments are validated against each tool's published JSON Schema before they reach the engine. Bad input and engine failures come back as `isError` results that say what went wrong, and the server keeps serving.
- **Local storage.** Each repo gets its own SQLite + FTS5 database under `~/.pinpoint/`.

## Convention config

Add a `pinpoint.config.ts` to the target repo to make its own concepts, such as routes, events, and database models, part of the graph:

```ts
import { defineConfig } from "pinpoint/config";

export default defineConfig({
  nodes: [
    { type: "export-literal-union", glob: "lib/events/actions.ts", kind: "event_action", typeName: "EventMetadata" },
    { type: "prisma-models", schema: "prisma/schema.prisma" },
  ],
  edges: [
    { type: "call", callee: "emit", edgeKind: "emits", dst: { argIndex: 1, literal: true, toNodeKind: "event_action" } },
  ],
  boundaries: [
    { name: "services must not import other services", fromGlob: "lib/services/**", toGlob: "lib/services/**" },
  ],
});
```

Extractors are declarative and need no build step. See the [full example](examples/pinpoint.config.figurints.ts) and the [config types](src/config/types.ts).

## CLI

`repo` defaults to the current directory. To get a `pinpoint` command, run `npm link` in this repo, or use `node dist/cli.js`.

```sh
pinpoint init [repo] [--no-claude-md] [--mcp-json]  # add the MCP server to a repo
pinpoint index [repo] [--full]                 # build or force-rebuild the index
pinpoint query [repo] <tool> [value] [k=v…]    # run any tool from the shell
pinpoint stats [repo]                          # index health
pinpoint serve [repo]                          # MCP server on stdio
```

| Variable | Purpose |
|---|---|
| `PINPOINT_HOME` | Where indexes are stored (default `~/.pinpoint`) |
| `PINPOINT_CONFIG` | Path to a convention config outside the target repo |
| `PINPOINT_REFRESH_DEBOUNCE_MS` | How long `serve` reuses a refresh (default `1000`, `0` disables) |

## Development

```sh
npm test                                         # fixture tests
npx tsx scripts/measure-tokens.ts /path/to/repo  # token comparison; edit its cases to suit the repo
```

`test/protocol.test.ts` tests the server end to end: it spawns the real CLI and drives it over stdio with the official MCP SDK client. It covers:

- **Discovery:** the name, parameter types, and required fields of all 11 tools
- **Invocation:** every tool against a fixture repo, plus concurrent calls
- **Validation:** missing, mistyped, and out-of-range arguments, and unknown tools
- **Fault recovery:** an engine that can't open its index returns `isError`, then answers once the cause is fixed

CI runs the suite on Node.js 20, 22, 24, and 26.

`src/indexer` detects changes, `src/analyzers` and `src/config` extract the graph, `src/graph` stores it, and `src/engine.ts` implements the tools. `src/server.ts` exposes them over MCP through a worker thread. To support another language, implement the `Analyzer` interface in `src/types.ts`.
