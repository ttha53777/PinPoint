#!/usr/bin/env node
import { Engine } from "./engine.js";
import { indexDbPath } from "./graph/db.js";
import { explainStartupError } from "./native.js";
import { startServer } from "./server.js";

const TOOLS: Record<string, (e: Engine, args: Record<string, string>) => string> = {
  search_symbols: (e, a) =>
    e.searchSymbols({
      query: req(a, "query"),
      kind: a.kind,
      file: a.file,
      exported_only: a.exported_only === "true",
      limit: num(a.limit),
    }),
  get_symbol: (e, a) => e.getSymbol({ name: req(a, "name"), file: a.file }),
  who_calls: (e, a) =>
    e.whoCalls({ name: req(a, "name"), file: a.file, depth: num(a.depth), limit: num(a.limit) }),
  what_calls: (e, a) =>
    e.whatCalls({ name: req(a, "name"), file: a.file, depth: num(a.depth), limit: num(a.limit) }),
  find_references: (e, a) =>
    e.findReferences({ name: req(a, "name"), file: a.file, limit: num(a.limit) }),
  get_file_outline: (e, a) => e.fileOutline({ path: req(a, "path") }),
  get_dependencies: (e, a) =>
    e.dependencies({
      path: req(a, "path"),
      direction: a.direction as "in" | "out" | "both" | undefined,
    }),
  get_domain_overview: (e, a) => e.domainOverview({ domain: req(a, "domain") }),
  trace_event: (e, a) => e.traceEvent({ action: req(a, "action") }),
  check_boundaries: (e) => e.checkBoundaries(),
  get_stats: (e) => e.stats(),
};

function req(args: Record<string, string>, key: string): string {
  const v = args[key];
  if (v === undefined) throw new Error(`missing required arg: ${key}=…`);
  return v;
}

function num(v: string | undefined): number | undefined {
  return v === undefined ? undefined : Number(v);
}

function parseArgs(rest: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of rest) {
    const eq = part.indexOf("=");
    if (eq > 0) out[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return out;
}

async function main(): Promise<void> {
  const [, , cmd, repoPath, ...rest] = process.argv;
  if (!cmd || !repoPath) {
    process.stderr.write(
      [
        "usage:",
        "  pinpoint serve <repo>                       start MCP server (stdio)",
        "  pinpoint index <repo> [--full]              build/refresh the index",
        "  pinpoint query <repo> <tool> [k=v ...]      run a tool from the shell",
        `  pinpoint stats <repo>`,
        "",
        `tools: ${Object.keys(TOOLS).join(", ")}`,
      ].join("\n") + "\n"
    );
    process.exit(1);
  }

  if (cmd === "serve") {
    await startServer(repoPath);
    return;
  }

  let engine: Engine;
  try {
    engine = Engine.open(repoPath);
  } catch (err) {
    throw new Error(explainStartupError(err));
  }
  if (cmd === "index") {
    const summary = rest.includes("--full") ? engine.fullReindex() : engine.refresh();
    process.stdout.write(
      `indexed ${repoPath} in ${summary.ms.toFixed(0)}ms ` +
        `(+${summary.added} ~${summary.changed} -${summary.deleted}, ` +
        `${summary.resolvedEdges} edges resolved, ${summary.danglingEdges} dangling)\n` +
        `db: ${indexDbPath(repoPath)}\n`
    );
  } else if (cmd === "stats") {
    process.stdout.write(engine.stats() + "\n");
  } else if (cmd === "query") {
    const [tool, ...kv] = rest;
    const fn = tool ? TOOLS[tool] : undefined;
    if (!fn) {
      process.stderr.write(`unknown tool: ${tool}\ntools: ${Object.keys(TOOLS).join(", ")}\n`);
      process.exit(1);
    }
    process.stdout.write(fn(engine, parseArgs(kv)) + "\n");
  } else {
    process.stderr.write(`unknown command: ${cmd}\n`);
    process.exit(1);
  }
}

main().catch((err) => {
  process.stderr.write(`pinpoint: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
