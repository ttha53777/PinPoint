import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

export const CLAUDE_MD_HINT =
  "Prefer the pinpoint MCP tools (search_symbols, get_file_outline, who_calls, find_references, " +
  "get_domain_overview) over Read/Grep for code navigation.";

const CONFIG_NAMES = ["pinpoint.config.ts", "pinpoint.config.mts", "pinpoint.config.js", "pinpoint.config.mjs"];

export interface InitOptions {
  /** Absolute path of the Node.js binary the server should run under. */
  nodePath: string;
  /** Absolute path of the built dist/cli.js. */
  cliPath: string;
  claudeMd: boolean;
  /** Shown as the reference config in the "optional" hint. */
  exampleConfig?: string;
}

/**
 * Registers PinPoint in a repo's .mcp.json (merging with what's there) and
 * adds a usage hint to CLAUDE.md. Pinning `command` to an absolute Node path
 * keeps the server on the Node its native SQLite module was built for, even
 * when a different `node` comes first on PATH. Returns lines to print.
 */
export function initRepo(repoArg: string, opts: InitOptions): string[] {
  const repo = path.resolve(repoArg);
  if (!existsSync(repo) || !statSync(repo).isDirectory()) throw new Error(`not a directory: ${repo}`);
  const out: string[] = [];

  const mcpPath = path.join(repo, ".mcp.json");
  let mcp: { mcpServers?: Record<string, Record<string, unknown>> } & Record<string, unknown> = {};
  if (existsSync(mcpPath)) {
    try {
      mcp = JSON.parse(readFileSync(mcpPath, "utf8"));
    } catch (err) {
      throw new Error(
        `${mcpPath} isn't valid JSON (${err instanceof Error ? err.message : String(err)}) — fix it, then rerun init`
      );
    }
    if (typeof mcp !== "object" || mcp === null || Array.isArray(mcp)) {
      throw new Error(`${mcpPath} must contain a JSON object`);
    }
  }
  const servers = (mcp.mcpServers ??= {});
  const previous = servers.pinpoint;
  // Keep anything else on an existing entry (env such as PINPOINT_CONFIG).
  const entry = { ...previous, command: opts.nodePath, args: [opts.cliPath, "serve", "."] };
  if (isDeepStrictEqual(previous, entry)) {
    out.push(`.mcp.json: pinpoint already configured`);
  } else {
    servers.pinpoint = entry;
    writeFileSync(mcpPath, JSON.stringify(mcp, null, 2) + "\n");
    out.push(`.mcp.json: ${previous ? "updated" : "added"} pinpoint (node ${opts.nodePath})`);
  }

  if (opts.claudeMd) {
    const mdPath = path.join(repo, "CLAUDE.md");
    const md = existsSync(mdPath) ? readFileSync(mdPath, "utf8") : undefined;
    if (md !== undefined && /pinpoint/i.test(md)) {
      out.push("CLAUDE.md: already mentions pinpoint, left as is");
    } else {
      const sep = md === undefined || md.length === 0 ? "" : md.endsWith("\n") ? "\n" : "\n\n";
      writeFileSync(mdPath, `${md ?? ""}${sep}${CLAUDE_MD_HINT}\n`);
      out.push(`CLAUDE.md: ${md === undefined ? "created with" : "added"} a hint to prefer the pinpoint tools`);
    }
  }

  if (!["tsconfig.json", "jsconfig.json", "package.json"].some((f) => existsSync(path.join(repo, f)))) {
    out.push("note: no tsconfig.json, jsconfig.json or package.json here — PinPoint indexes TypeScript/JavaScript");
  }
  if (!CONFIG_NAMES.some((f) => existsSync(path.join(repo, f))) && !process.env.PINPOINT_CONFIG) {
    out.push(
      "optional: add a pinpoint.config.ts for routes/services/events/models and boundary rules" +
        (opts.exampleConfig ? ` (example: ${opts.exampleConfig})` : "")
    );
  }
  out.push("next: restart your MCP client in this repo; the first tool call builds the index");
  return out;
}
