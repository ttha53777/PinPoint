/**
 * Command-line parsing, kept free of I/O so it can be tested directly.
 *
 *   pinpoint <command> [repo] …       repo defaults to "."
 *   pinpoint query [repo] <tool> [value] [key=value …]
 */

export interface ToolParams {
  /** Parameter a bare (non key=value) argument fills, e.g. `get_symbol Engine`. */
  primary?: string;
  /** Every accepted key, primary included. */
  keys: string[];
  /** Whole numbers of at least 1. */
  numbers?: string[];
  booleans?: string[];
}

export const TOOL_PARAMS: Record<string, ToolParams> = {
  search_symbols: {
    primary: "query",
    keys: ["query", "kind", "file", "exported_only", "limit"],
    numbers: ["limit"],
    booleans: ["exported_only"],
  },
  get_symbol: { primary: "name", keys: ["name", "file"] },
  who_calls: { primary: "name", keys: ["name", "file", "depth", "limit"], numbers: ["depth", "limit"] },
  what_calls: { primary: "name", keys: ["name", "file", "depth", "limit"], numbers: ["depth", "limit"] },
  find_references: { primary: "name", keys: ["name", "file", "limit"], numbers: ["limit"] },
  get_file_outline: { primary: "path", keys: ["path"] },
  get_dependencies: { primary: "path", keys: ["path", "direction", "limit"], numbers: ["limit"] },
  get_domain_overview: { primary: "domain", keys: ["domain"] },
  trace_event: { primary: "action", keys: ["action"] },
  check_boundaries: { keys: [] },
  get_stats: { keys: [] },
};

export type ToolArgs = Record<string, string | number | boolean>;

export type Cli =
  | { cmd: "help" }
  | { cmd: "version" }
  | { cmd: "serve" | "stats"; repo: string }
  | { cmd: "index"; repo: string; full: boolean }
  | { cmd: "init"; repo: string; claudeMd: boolean; mcpJson: boolean }
  | { cmd: "query"; repo: string; tool: string; args: ToolArgs };

/** Bad command line: printed with a pointer to --help, exit code 2. */
export class UsageError extends Error {}

const FLAGS: Record<string, string[]> = {
  index: ["--full"],
  init: ["--no-claude-md", "--mcp-json"],
};

export function parseCli(argv: string[], isDir: (p: string) => boolean): Cli {
  if (argv.length === 0 || argv.some((a) => a === "-h" || a === "--help")) return { cmd: "help" };
  const [cmd, ...rest] = argv as [string, ...string[]];
  if (cmd === "help") return { cmd: "help" };
  if (cmd === "-v" || cmd === "--version" || cmd === "version") return { cmd: "version" };

  const flags = new Set<string>();
  const positionals: string[] = [];
  for (const a of rest) {
    if (a.startsWith("--")) {
      if (!(FLAGS[cmd] ?? []).includes(a)) throw new UsageError(`unknown option for ${cmd}: ${a}`);
      flags.add(a);
    } else {
      positionals.push(a);
    }
  }

  const repoOnly = (): string => {
    if (positionals.length > 1) {
      throw new UsageError(`${cmd} takes one repo path, got: ${positionals.join(" ")}`);
    }
    return positionals[0] ?? ".";
  };

  switch (cmd) {
    case "serve":
    case "stats":
      return { cmd, repo: repoOnly() };
    case "index":
      return { cmd, repo: repoOnly(), full: flags.has("--full") };
    case "init":
      return { cmd, repo: repoOnly(), claudeMd: !flags.has("--no-claude-md"), mcpJson: flags.has("--mcp-json") };
    case "query":
      return parseQuery(positionals, isDir);
    default:
      throw new UsageError(`unknown command: ${cmd}`);
  }
}

function parseQuery(positionals: string[], isDir: (p: string) => boolean): Cli {
  const [first, second] = positionals;
  // `query <tool> …` uses the current directory, unless the "tool" is really
  // a directory followed by a tool name (`query search_symbols get_symbol …`).
  const toolFirst =
    first !== undefined && first in TOOL_PARAMS && !(isDir(first) && second !== undefined && second in TOOL_PARAMS);
  const repo = toolFirst ? "." : (first ?? ".");
  const tool = toolFirst ? first : second;
  const rest = positionals.slice(toolFirst ? 1 : 2);
  if (tool === undefined) throw new UsageError("query needs a tool name");
  const params = TOOL_PARAMS[tool];
  if (!params) {
    throw new UsageError(`unknown tool: ${tool}\ntools: ${Object.keys(TOOL_PARAMS).join(", ")}`);
  }

  const raw: Record<string, string> = {};
  const bare: string[] = [];
  for (const part of rest) {
    const eq = part.indexOf("=");
    // Anything shaped like key=value is a parameter, so a typo'd key is an
    // error rather than a silent search term. A value that itself contains
    // "=" goes through its key: query=a=b.
    const key = eq > 0 ? part.slice(0, eq) : undefined;
    if (key !== undefined && /^[a-z_]+$/.test(key)) {
      if (!params.keys.includes(key)) {
        throw new UsageError(
          `${tool} has no parameter ${key}` +
            (params.keys.length ? ` (accepts: ${params.keys.join(", ")})` : " (it takes no arguments)")
        );
      }
      raw[key] = part.slice(eq + 1);
    } else {
      bare.push(part);
    }
  }
  if (bare.length > 0) {
    if (!params.primary) throw new UsageError(`${tool} takes no arguments, got: ${bare.join(" ")}`);
    if (raw[params.primary] !== undefined) {
      throw new UsageError(`${params.primary} given twice: ${params.primary}=… and ${bare.join(" ")}`);
    }
    // Search terms can be several words; anything else is one value.
    if (bare.length > 1 && tool !== "search_symbols") {
      throw new UsageError(`${tool} takes one ${params.primary}, got: ${bare.join(" ")} (quote it if it has spaces)`);
    }
    raw[params.primary] = bare.join(" ");
  }
  if (params.primary && raw[params.primary] === undefined) {
    throw new UsageError(`${tool} needs a ${params.primary}, e.g. pinpoint query ${tool} <${params.primary}>`);
  }

  const args: ToolArgs = {};
  for (const [k, v] of Object.entries(raw)) {
    if (params.numbers?.includes(k)) {
      const n = Number(v);
      if (v === "" || !Number.isFinite(n)) throw new UsageError(`${k} must be a number, got: ${v}`);
      // Same rule as the MCP schemas in server.ts.
      if (!Number.isInteger(n) || n < 1) throw new UsageError(`${k} must be a whole number of at least 1, got: ${v}`);
      args[k] = n;
    } else if (params.booleans?.includes(k)) {
      if (!["true", "false", "1", "0"].includes(v)) throw new UsageError(`${k} must be true or false, got: ${v}`);
      args[k] = v === "true" || v === "1";
    } else {
      args[k] = v;
    }
  }
  return { cmd: "query", repo, tool, args };
}

export function usage(): string {
  const tools = Object.entries(TOOL_PARAMS).map(([name, p]) => {
    const others = p.keys.filter((k) => k !== p.primary).map((k) => `${k}=`);
    return `  ${name}${p.primary ? ` <${p.primary}>` : ""}${others.length ? `  ${others.join(" ")}` : ""}`;
  });
  return [
    "usage: pinpoint <command> [repo] [options]      (repo defaults to the current directory)",
    "",
    "commands:",
    "  init [repo]                    register PinPoint with Claude Code for you in this repo, and add a",
    "                                 usage hint to CLAUDE.md",
    "       --mcp-json                write the repo's .mcp.json instead (the default without Claude Code)",
    "       --no-claude-md            leave CLAUDE.md alone",
    "  serve [repo]                   run the MCP server on stdio",
    "  index [repo] [--full]          build or refresh the index (--full rebuilds from scratch)",
    "  query [repo] <tool> [value] [key=value ...]",
    "                                 run a tool from the shell, e.g.",
    "                                   pinpoint query get_symbol Engine.refresh",
    '                                   pinpoint query search_symbols "attendance record" kind=function',
    "  stats [repo]                   index health",
    "",
    "  -h, --help                     show this help",
    "  -v, --version                  print the version",
    "",
    "tools (a bare value fills the <parameter>):",
    ...tools,
    "",
    "environment:",
    "  PINPOINT_HOME                  where indexes are stored (default ~/.pinpoint)",
    "  PINPOINT_CONFIG                convention config outside the repo",
    "  PINPOINT_REFRESH_DEBOUNCE_MS   serve: reuse a refresh within this many ms (default 1000)",
  ].join("\n");
}
