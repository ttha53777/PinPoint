#!/usr/bin/env node
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { findClaude } from "./claude-cli.js";
import { parseCli, UsageError, usage, type ToolArgs } from "./cli-args.js";
import { IndexProgress } from "./cli-progress.js";
import type { Engine } from "./engine.js";
import { indexDbPath } from "./graph/db.js";
import { initRepo } from "./init.js";
import { checkNativeModule, explainStartupError } from "./native.js";
import { startServer } from "./server.js";
import { PACKAGE_ROOT, VERSION } from "./version.js";

type Args = ToolArgs;
const s = (a: Args, k: string) => a[k] as string;
const sOpt = (a: Args, k: string) => a[k] as string | undefined;
const n = (a: Args, k: string) => a[k] as number | undefined;

const TOOLS: Record<string, (e: Engine, a: Args) => string> = {
  search_symbols: (e, a) =>
    e.searchSymbols({
      query: s(a, "query"),
      kind: sOpt(a, "kind"),
      file: sOpt(a, "file"),
      exported_only: a.exported_only as boolean | undefined,
      limit: n(a, "limit"),
    }),
  get_symbol: (e, a) => e.getSymbol({ name: s(a, "name"), file: sOpt(a, "file") }),
  who_calls: (e, a) =>
    e.whoCalls({ name: s(a, "name"), file: sOpt(a, "file"), depth: n(a, "depth"), limit: n(a, "limit") }),
  what_calls: (e, a) =>
    e.whatCalls({ name: s(a, "name"), file: sOpt(a, "file"), depth: n(a, "depth"), limit: n(a, "limit") }),
  find_references: (e, a) => e.findReferences({ name: s(a, "name"), file: sOpt(a, "file"), limit: n(a, "limit") }),
  get_file_outline: (e, a) => e.fileOutline({ path: s(a, "path") }),
  get_dependencies: (e, a) => {
    const direction = sOpt(a, "direction");
    if (direction !== undefined && !["in", "out", "both"].includes(direction)) {
      throw new UsageError(`direction must be in, out or both, got: ${direction}`);
    }
    return e.dependencies({ path: s(a, "path"), direction: direction as "in" | "out" | "both" | undefined, limit: n(a, "limit") });
  },
  get_domain_overview: (e, a) => e.domainOverview({ domain: s(a, "domain") }),
  trace_event: (e, a) => e.traceEvent({ action: s(a, "action") }),
  check_boundaries: (e) => e.checkBoundaries(),
  get_stats: (e) => e.stats(),
};

const progress = new IndexProgress(process.stderr);

const isDir = (p: string) => existsSync(p) && statSync(p).isDirectory();

async function openEngine(repo: string): Promise<Engine> {
  if (!isDir(repo)) throw new UsageError(`not a directory: ${repo}`);
  // Loaded on demand: it pulls in the TypeScript compiler, which serve only needs in its worker.
  const { Engine } = await import("./engine.js");
  try {
    return Engine.open(repo, { onProgress: progress.update });
  } catch (err) {
    throw new Error(explainStartupError(err));
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cli = parseCli(argv, isDir);
  switch (cli.cmd) {
    case "help":
      // Bare `pinpoint` is a mistake (exit 1, stderr); asking for help isn't.
      if (argv.length === 0) {
        process.stderr.write(usage() + "\n");
        process.exitCode = 1;
      } else {
        process.stdout.write(usage() + "\n");
      }
      return;
    case "version":
      process.stdout.write(`pinpoint ${VERSION}\n`);
      return;
    case "serve":
      if (!isDir(cli.repo)) throw new UsageError(`not a directory: ${cli.repo}`);
      await startServer(cli.repo);
      return;
    case "init": {
      // Pin the server to this Node only if the SQLite module loads under it.
      checkNativeModule();
      const cliPath = path.join(PACKAGE_ROOT, "dist", "cli.js");
      if (!existsSync(cliPath)) throw new Error(`${cliPath} not found — run \`npm run build\` in ${PACKAGE_ROOT} first`);
      const lines = initRepo(cli.repo, {
        nodePath: process.execPath,
        cliPath,
        claudeMd: cli.claudeMd,
        claude: cli.mcpJson ? undefined : findClaude(),
        exampleConfig: path.join(PACKAGE_ROOT, "examples", "pinpoint.config.figurints.ts"),
      });
      process.stdout.write(lines.join("\n") + "\n");
      return;
    }
    case "index": {
      const engine = await openEngine(cli.repo);
      const summary = cli.full ? engine.fullReindex() : engine.refresh();
      process.stdout.write(
        `indexed ${cli.repo} in ${summary.ms.toFixed(0)}ms ` +
          `(+${summary.added} ~${summary.changed} -${summary.deleted}, ` +
          `${summary.resolvedEdges} edges resolved, ${summary.danglingEdges} dangling)\n` +
          `db: ${indexDbPath(cli.repo)}\n`
      );
      return;
    }
    case "stats":
      process.stdout.write((await openEngine(cli.repo)).stats() + "\n");
      return;
    case "query":
      process.stdout.write(TOOLS[cli.tool]!(await openEngine(cli.repo), cli.args) + "\n");
      return;
  }
}

main().catch((err) => {
  progress.clear();
  const msg = err instanceof Error ? err.message : String(err);
  if (err instanceof UsageError) {
    process.stderr.write(`pinpoint: ${msg}\nrun \`pinpoint --help\` for usage\n`);
    process.exit(2);
  }
  process.stderr.write(`pinpoint: ${msg}\n`);
  process.exit(1);
});
