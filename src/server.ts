import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { Engine } from "./engine.js";
import { explainStartupError } from "./native.js";
import { VERSION } from "./version.js";

const log = (msg: string) => process.stderr.write(`pinpoint: ${msg}\n`);

/**
 * Tool calls within this window of the last refresh reuse it. An agent's own
 * edit-then-query takes longer than this (a model turn sits between them), so
 * in practice it only collapses parallel/back-to-back calls. 0 disables.
 */
const DEFAULT_REFRESH_DEBOUNCE_MS = 1000;

function refreshDebounceMs(): number {
  const raw = process.env.PINPOINT_REFRESH_DEBOUNCE_MS;
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_REFRESH_DEBOUNCE_MS;
}

/**
 * Opens on first use and keeps the result. A failure is thrown (with the
 * reason) but not kept, so the next call tries again.
 */
export function openOnDemand<T>(open: () => T): () => T {
  let opened: { value: T } | undefined;
  return () => {
    try {
      opened ??= { value: open() };
    } catch (err) {
      throw new Error(`PinPoint failed to start: ${explainStartupError(err)}`);
    }
    return opened.value;
  };
}

export async function startServer(repoPath: string): Promise<void> {
  // If the engine can't open (most often: the native SQLite module was built
  // for another Node.js), keep serving and answer tool calls with the reason,
  // retrying on each in case it was temporary (a locked database). Exiting
  // instead shows up in clients as a bare "failed to connect", with the
  // explanation buried in a log.
  const e = openOnDemand(() => Engine.open(repoPath, { refreshDebounceMs: refreshDebounceMs() }));
  let ready: Engine | undefined;
  try {
    ready = e();
  } catch (err) {
    log((err as Error).message);
  }
  const server = new McpServer({ name: "pinpoint", version: VERSION });

  const text = (fn: () => string) => {
    try {
      return { content: [{ type: "text" as const, text: fn() }] };
    } catch (err) {
      return {
        content: [
          { type: "text" as const, text: `error: ${err instanceof Error ? err.message : String(err)}` },
        ],
        isError: true,
      };
    }
  };

  server.registerTool(
    "search_symbols",
    {
      description:
        "Find function/class/type/component definitions by name or concept. Use this INSTEAD of Grep when looking for where something is defined — it returns only definitions (with file:line and signature), not every mention. Supports FTS syntax (AND, OR, prefix*) over names, signatures, docs, and file paths.",
      inputSchema: {
        query: z.string().describe("search terms, e.g. 'attendance record' or 'recalc*'"),
        kind: z
          .string()
          .optional()
          .describe("filter: function|class|interface|type|const|component|enum|route|service|event_action|prisma_model"),
        file: z.string().optional().describe("filter by file path substring or glob"),
        exported_only: z.boolean().optional(),
        limit: z.number().optional().describe("default 20, max 100"),
      },
    },
    async (args) => text(() => e().searchSymbols(args))
  );

  server.registerTool(
    "get_symbol",
    {
      description:
        "Full card for one symbol: location, signature, doc, caller/callee counts, who calls it, and domain facts (events it emits, models it touches). Use INSTEAD of reading the file when you need to understand what a function is and how it's used.",
      inputSchema: {
        name: z.string().describe("symbol name, Container.member (e.g. Engine.refresh), or node id"),
        file: z.string().optional().describe("disambiguate when the name exists in multiple files"),
      },
    },
    async (args) => text(() => e().getSymbol(args))
  );

  server.registerTool(
    "who_calls",
    {
      description:
        "Reverse call graph: everything that calls a symbol — including components that render it as JSX ([renders]) and code that constructs it with new ([instantiates]) — with file:line. Use before changing a function's behavior or signature to see the blast radius. '~' prefix marks name-matched (lower confidence) edges. For type/value references too, use find_references.",
      inputSchema: {
        name: z.string().describe("symbol name, Container.member (e.g. Engine.refresh), or node id"),
        file: z.string().optional(),
        depth: z.number().optional().describe("traversal depth, default 1, max 4"),
        limit: z.number().optional(),
      },
    },
    async (args) => text(() => e().whoCalls(args))
  );

  server.registerTool(
    "find_references",
    {
      description:
        "Every use of a symbol, grouped by kind: calls, JSX renders, `new`, and references (type annotations, extends, values passed as callbacks like onClick={save}), each with file:line and the enclosing function, plus files that import it. Use INSTEAD of Grep to find usages of a function, component, class, type, or const before renaming, changing, or deleting it.",
      inputSchema: {
        name: z.string().describe("symbol name, Container.member (e.g. Engine.refresh), or node id"),
        file: z.string().optional().describe("disambiguate when the name exists in multiple files"),
        limit: z.number().optional().describe("default 50, max 300"),
      },
    },
    async (args) => text(() => e().findReferences(args))
  );

  server.registerTool(
    "what_calls",
    {
      description:
        "Forward call graph: what a symbol calls, with file:line. Use to understand a function's dependencies without reading its body.",
      inputSchema: {
        name: z.string().describe("symbol name, Container.member (e.g. Engine.refresh), or node id"),
        file: z.string().optional(),
        depth: z.number().optional().describe("traversal depth, default 1, max 4"),
        limit: z.number().optional(),
      },
    },
    async (args) => text(() => e().whatCalls(args))
  );

  server.registerTool(
    "get_file_outline",
    {
      description:
        "Skeleton of a file: every symbol (one line each, with signature) plus its imports — ~10x fewer tokens than reading the file. ALWAYS try this before Read when you only need to know what's in a file.",
      inputSchema: { path: z.string().describe("repo-relative or absolute file path") },
    },
    async (args) => text(() => e().fileOutline(args))
  );

  server.registerTool(
    "get_dependencies",
    {
      description:
        "Import graph for one file: what it imports (internal + external packages) and every file that imports it. Use to assess impact before moving/renaming a file.",
      inputSchema: {
        path: z.string(),
        direction: z.enum(["in", "out", "both"]).optional(),
      },
    },
    async (args) => text(() => e().dependencies(args))
  );

  server.registerTool(
    "get_domain_overview",
    {
      description:
        "One-screen map of a domain/feature area: its routes (with required permissions), service functions, events emitted/handled, DB models touched, and validation schemas. Use FIRST when starting work in an unfamiliar area — replaces reading 5+ files.",
      inputSchema: { domain: z.string().describe("domain name, e.g. 'attendance'") },
    },
    async (args) => text(() => e().domainOverview(args))
  );

  server.registerTool(
    "trace_event",
    {
      description:
        "For an event action (e.g. 'excuse.approved'): where it's declared, every emitter, and every handler — with file:line. Use to follow side-effect chains across module boundaries.",
      inputSchema: { action: z.string() },
    },
    async (args) => text(() => e().traceEvent(args))
  );

  server.registerTool(
    "check_boundaries",
    {
      description:
        "Architecture check: evaluates the repo's configured boundary rules (e.g. 'services must not import other services') over the import graph, plus broken references in the index.",
      inputSchema: {},
    },
    async () => text(() => e().checkBoundaries())
  );

  server.registerTool(
    "get_stats",
    {
      description:
        "Index health: file/node/edge counts by kind, dangling edges, low-confidence call ratio, convention extractor match counts, last index time.",
      inputSchema: {},
    },
    async () => text(() => e().stats())
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  if (!ready) return;
  const warm = ready;
  log(`serving ${warm.repoRoot}`);

  // Warm the index after the handshake so the first tool call is fast,
  // without blocking MCP initialization.
  setTimeout(() => {
    try {
      const s = warm.refresh();
      log(`index warm (+${s.added} ~${s.changed} -${s.deleted}) in ${s.ms.toFixed(0)}ms`);
    } catch (err) {
      log(`warm index failed: ${String(err)}`);
    }
  }, 50);
}
