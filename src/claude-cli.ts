import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export type ServerEntry = Record<string, unknown>;

/** The parts of Claude Code that `pinpoint init` uses. */
export interface ClaudeCli {
  /** The repo's locally scoped server, if it has one. */
  get(repo: string, name: string): ServerEntry | undefined;
  /** Runs `claude <args>` in the repo. */
  run(repo: string, args: string[]): { ok: boolean; output: string };
}

/** Claude Code as installed on this machine, or undefined if it isn't on PATH. */
export function findClaude(): ClaudeCli | undefined {
  if (spawnSync("claude", ["--version"], { stdio: "ignore" }).status !== 0) return undefined;
  return {
    get: readLocalServer,
    run(repo, args) {
      const r = spawnSync("claude", args, { cwd: repo, encoding: "utf8" });
      return { ok: r.status === 0, output: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() || String(r.error ?? "") };
    },
  };
}

/**
 * Read from Claude Code's config file, since `claude mcp get` only prints
 * prose. Read-only, and any surprise counts as "none": writes go through the
 * claude command, which refuses to overwrite an entry missed here.
 */
function readLocalServer(repo: string, name: string): ServerEntry | undefined {
  try {
    const file = path.join(process.env.CLAUDE_CONFIG_DIR ?? homedir(), ".claude.json");
    const { projects } = JSON.parse(readFileSync(file, "utf8")) as {
      projects?: Record<string, { mcpServers?: Record<string, ServerEntry> }>;
    };
    // Claude Code files local servers under the git root, when there is one.
    const git = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: repo, encoding: "utf8" });
    const root = git.status === 0 ? git.stdout.trim() : realpathSync(repo);
    return projects?.[root]?.mcpServers?.[name];
  } catch {
    return undefined;
  }
}
