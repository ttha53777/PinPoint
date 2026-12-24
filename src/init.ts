import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ClaudeCli, ServerEntry } from "./claude-cli.js";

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
  /** Register through Claude Code's local scope; without it, in .mcp.json. */
  claude?: ClaudeCli;
  /** Shown as the reference config in the "optional" hint. */
  exampleConfig?: string;
}

type McpJson = { mcpServers?: Record<string, ServerEntry> } & Record<string, unknown>;

/**
 * Adds PinPoint as an MCP server for a repo, a usage hint to CLAUDE.md. Returns lines to
 * print.
 *
 * The entry pins `command` to an absolute Node path, which keeps the server
 * on the Node its native SQLite module was built for even when a different
 * `node` comes first on PATH. Such paths only work on this machine, so the
 * entry goes in Claude Code's local scope (private to this user) rather than
 * .mcp.json, which teams commit. .mcp.json is for when Claude Code isn't
 * installed, or on request.
 */
export function initRepo(repoArg: string, opts: InitOptions): string[] {
  const repo = path.resolve(repoArg);
  if (!existsSync(repo) || !statSync(repo).isDirectory()) throw new Error(`not a directory: ${repo}`);
  const out: string[] = [];

  const mcpPath = path.join(repo, ".mcp.json");
  const mcp = readMcpJson(mcpPath);
  if (opts.claude) out.push(...registerLocal(repo, opts, opts.claude, mcp.mcpServers?.pinpoint));
  else out.push(...registerMcpJson(mcpPath, mcp, opts));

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

function readMcpJson(mcpPath: string): McpJson {
  if (!existsSync(mcpPath)) return {};
  let mcp: McpJson;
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
  return mcp;
}

function registerMcpJson(mcpPath: string, mcp: McpJson, opts: InitOptions): string[] {
  const servers = (mcp.mcpServers ??= {});
  const previous = servers.pinpoint;
  // Keep anything else on an existing entry (env such as PINPOINT_CONFIG).
  const entry = { ...previous, command: opts.nodePath, args: [opts.cliPath, "serve", "."] };
  const out: string[] = [];
  if (isDeepStrictEqual(previous, entry)) {
    out.push(`.mcp.json: pinpoint already configured`);
  } else {
    servers.pinpoint = entry;
    writeFileSync(mcpPath, JSON.stringify(mcp, null, 2) + "\n");
    out.push(`.mcp.json: ${previous ? "updated" : "added"} pinpoint (node ${opts.nodePath})`);
  }
  out.push("note: that entry has paths from this machine, so it won't work for others if you commit it");
  return out;
}

function registerLocal(repo: string, opts: InitOptions, claude: ClaudeCli, shared?: ServerEntry): string[] {
  const previous = claude.get(repo, "pinpoint");
  // An absolute repo path: local scope covers the whole git repo, so the
  // server may start in a different directory than the one being indexed.
  const entry = { ...(previous ?? shared), command: opts.nodePath, args: [opts.cliPath, "serve", repo] };
  const out: string[] = [];
  if (isDeepStrictEqual(previous, entry)) {
    out.push("MCP server: pinpoint already configured for you in this repo");
  } else {
    const add = (e: ServerEntry) =>
      claude.run(repo, ["mcp", "add-json", "--scope", "local", "pinpoint", JSON.stringify(e)]);
    // add-json won't overwrite.
    if (previous) {
      const removed = claude.run(repo, ["mcp", "remove", "--scope", "local", "pinpoint"]);
      if (!removed.ok) throw new Error(`couldn't update the pinpoint MCP server: ${removed.output}`);
    }
    const added = add(entry);
    if (!added.ok) {
      if (previous) add(previous);
      throw new Error(
        `couldn't add the pinpoint MCP server: ${added.output}\n` +
          "rerun with --mcp-json to write .mcp.json instead"
      );
    }
    out.push(`MCP server: ${previous ? "updated" : "added"} pinpoint, just for you in this repo (node ${opts.nodePath})`);
  }
  if (shared) {
    out.push("note: .mcp.json has a pinpoint entry too. Yours takes precedence, so that one can be removed");
  }
  return out;
}
