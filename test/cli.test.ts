import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseCli, TOOL_PARAMS, UsageError, usage } from "../src/cli-args.js";
import type { ServerEntry } from "../src/claude-cli.js";
import { CLAUDE_MD_HINT, initRepo } from "../src/init.js";
import { explainStartupError } from "../src/native.js";

const noDirs = () => false;
const parse = (...argv: string[]) => parseCli(argv, noDirs);

describe("parseCli", () => {
  it("handles help and version", () => {
    for (const a of [[], ["help"], ["--help"], ["-h"], ["query", "get_symbol", "--help"]]) {
      expect(parseCli(a, noDirs)).toEqual({ cmd: "help" });
    }
    for (const a of ["--version", "-v", "version"]) expect(parse(a)).toEqual({ cmd: "version" });
  });

  it("defaults repo to the current directory", () => {
    expect(parse("serve")).toEqual({ cmd: "serve", repo: "." });
    expect(parse("stats", "../app")).toEqual({ cmd: "stats", repo: "../app" });
    expect(parse("index", "--full")).toEqual({ cmd: "index", repo: ".", full: true });
    expect(parse("init", "app", "--no-claude-md")).toEqual({ cmd: "init", repo: "app", claudeMd: false, mcpJson: false });
    expect(parse("init", "--mcp-json")).toEqual({ cmd: "init", repo: ".", claudeMd: true, mcpJson: true });
  });

  it("takes the tool first or after a repo", () => {
    expect(parse("query", "get_symbol", "Engine")).toEqual({
      cmd: "query",
      repo: ".",
      tool: "get_symbol",
      args: { name: "Engine" },
    });
    expect(parse("query", "../app", "get_symbol", "name=Engine", "file=src")).toEqual({
      cmd: "query",
      repo: "../app",
      tool: "get_symbol",
      args: { name: "Engine", file: "src" },
    });
    // A directory that happens to share a tool's name, followed by a tool.
    const isDir = (p: string) => p === "get_stats";
    expect(parseCli(["query", "get_stats", "get_symbol", "x"], isDir)).toMatchObject({
      repo: "get_stats",
      tool: "get_symbol",
    });
  });

  it("fills the primary parameter from a bare value and converts types", () => {
    expect(parse("query", "search_symbols", "attendance", "record", "limit=5", "exported_only=true")).toMatchObject({
      args: { query: "attendance record", limit: 5, exported_only: true },
    });
    expect(parse("query", "who_calls", "Engine.refresh", "depth=2")).toMatchObject({
      args: { name: "Engine.refresh", depth: 2 },
    });
    // A value containing "=" goes through its key.
    expect(parse("query", "search_symbols", "query=a=b")).toMatchObject({ args: { query: "a=b" } });
    expect(parse("query", "check_boundaries")).toMatchObject({ tool: "check_boundaries", args: {} });
  });

  it("rejects bad command lines with a reason", () => {
    const bad: [string[], RegExp][] = [
      [["frobnicate"], /unknown command: frobnicate/],
      [["index", "--fast"], /unknown option for index: --fast/],
      [["serve", "a", "b"], /one repo path/],
      [["query"], /needs a tool name/],
      [["query", ".", "get_simbol", "x"], /unknown tool: get_simbol/],
      [["query", "get_symbol"], /get_symbol needs a name/],
      [["query", "get_symbol", "a", "b"], /takes one name/],
      [["query", "get_symbol", "x", "nmae=y"], /has no parameter nmae \(accepts: name, file\)/],
      [["query", "get_symbol", "x", "name=y"], /name given twice/],
      [["query", "check_boundaries", "x"], /takes no arguments/],
      [["query", "who_calls", "x", "depth=two"], /depth must be a number/],
      [["query", "who_calls", "x", "depth=0"], /depth must be a whole number of at least 1, got: 0/],
      [["query", "what_calls", "x", "depth=1.5"], /depth must be a whole number/],
      [["query", "find_references", "x", "limit=-5"], /limit must be a whole number/],
      [["query", "search_symbols", "x", "limit=0"], /limit must be a whole number/],
      [["query", "search_symbols", "x", "exported_only=yes"], /exported_only must be true or false/],
    ];
    for (const [argv, re] of bad) {
      expect(() => parseCli(argv, noDirs), argv.join(" ")).toThrow(UsageError);
      expect(() => parseCli(argv, noDirs), argv.join(" ")).toThrow(re);
    }
  });

  it("documents every tool in the help text", () => {
    const text = usage();
    for (const tool of Object.keys(TOOL_PARAMS)) expect(text).toContain(tool);
    expect(text).toContain("get_symbol <name>  file=");
  });
});

describe("initRepo", () => {
  let repo: string;
  const opts = { nodePath: "/opt/node20/bin/node", cliPath: "/opt/pinpoint/dist/cli.js", claudeMd: true };
  const mcp = () => JSON.parse(readFileSync(path.join(repo, ".mcp.json"), "utf8"));
  const claudeMd = () => readFileSync(path.join(repo, "CLAUDE.md"), "utf8");

  beforeEach(() => {
    repo = mkdtempSync(path.join(tmpdir(), "pinpoint-init-"));
    writeFileSync(path.join(repo, "tsconfig.json"), "{}");
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it("creates .mcp.json pinned to the given node, and a CLAUDE.md hint", () => {
    const out = initRepo(repo, opts).join("\n");
    expect(mcp()).toEqual({
      mcpServers: { pinpoint: { command: opts.nodePath, args: [opts.cliPath, "serve", "."] } },
    });
    expect(claudeMd()).toBe(`${CLAUDE_MD_HINT}\n`);
    expect(out).toContain(".mcp.json: added pinpoint (node /opt/node20/bin/node)");
    expect(out).toContain("paths from this machine");
    expect(out).toContain("optional: add a pinpoint.config.ts");
    expect(out).not.toContain("note: no tsconfig");
  });

  it("merges with existing servers and keeps the entry's env", () => {
    writeFileSync(
      path.join(repo, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          other: { command: "x" },
          pinpoint: { command: "node", args: ["/old/cli.js", "serve", "."], env: { PINPOINT_CONFIG: "c.ts" } },
        },
      })
    );
    writeFileSync(path.join(repo, "CLAUDE.md"), "# Repo\nUse tabs.");
    const out = initRepo(repo, opts).join("\n");
    expect(mcp().mcpServers).toEqual({
      other: { command: "x" },
      pinpoint: { command: opts.nodePath, args: [opts.cliPath, "serve", "."], env: { PINPOINT_CONFIG: "c.ts" } },
    });
    expect(out).toContain(".mcp.json: updated pinpoint");
    expect(claudeMd()).toBe(`# Repo\nUse tabs.\n\n${CLAUDE_MD_HINT}\n`);
  });

  it("is idempotent", () => {
    initRepo(repo, opts);
    const before = [readFileSync(path.join(repo, ".mcp.json"), "utf8"), claudeMd()];
    const out = initRepo(repo, opts).join("\n");
    expect([readFileSync(path.join(repo, ".mcp.json"), "utf8"), claudeMd()]).toEqual(before);
    expect(out).toContain("already configured");
    expect(out).toContain("CLAUDE.md: already mentions pinpoint");
  });

  it("can skip CLAUDE.md, and notes a repo that doesn't look like JS/TS", () => {
    rmSync(path.join(repo, "tsconfig.json"));
    const out = initRepo(repo, { ...opts, claudeMd: false }).join("\n");
    expect(existsSync(path.join(repo, "CLAUDE.md"))).toBe(false);
    expect(out).toContain("note: no tsconfig.json");
  });

  it("refuses to overwrite an unparseable .mcp.json", () => {
    writeFileSync(path.join(repo, ".mcp.json"), "{ nope");
    expect(() => initRepo(repo, opts)).toThrow(/isn't valid JSON/);
    expect(readFileSync(path.join(repo, ".mcp.json"), "utf8")).toBe("{ nope");
  });

  describe("with Claude Code", () => {
    /** Stands in for `claude mcp`, including its refusal to overwrite. */
    const fakeClaude = (server?: ServerEntry, failAdds = 0) => {
      const calls: string[] = [];
      const fake = {
        server,
        calls,
        get: () => fake.server,
        run: (_repo: string, args: string[]) => {
          calls.push(args[1]!);
          if (args[1] === "remove") fake.server = undefined;
          else if (failAdds-- > 0) return { ok: false, output: "nope" };
          else if (fake.server) return { ok: false, output: "already exists" };
          else fake.server = JSON.parse(args.at(-1)!);
          return { ok: true, output: "" };
        },
      };
      return fake;
    };
    const entry = () => ({ command: opts.nodePath, args: [opts.cliPath, "serve", repo] });

    it("registers locally and leaves .mcp.json alone", () => {
      const claude = fakeClaude();
      expect(initRepo(repo, { ...opts, claude }).join("\n")).toContain("Claude Code: added pinpoint, just for you");
      expect(claude.server).toEqual(entry());
      expect(existsSync(path.join(repo, ".mcp.json"))).toBe(false);
      expect(initRepo(repo, { ...opts, claude }).join("\n")).toContain("already configured");
      expect(claude.calls).toEqual(["add-json"]);
    });

    it("updates an existing entry, keeping its env", () => {
      const env = { PINPOINT_CONFIG: "c.ts" };
      const claude = fakeClaude({ command: "/old/node", args: [], env });
      expect(initRepo(repo, { ...opts, claude }).join("\n")).toContain("updated pinpoint");
      expect(claude.server).toEqual({ ...entry(), env });
    });

    it("takes the env from a .mcp.json entry, without changing that file", () => {
      const env = { PINPOINT_CONFIG: "c.ts" };
      const before = JSON.stringify({ mcpServers: { pinpoint: { command: "x", args: [], env } } });
      writeFileSync(path.join(repo, ".mcp.json"), before);
      const claude = fakeClaude();
      expect(initRepo(repo, { ...opts, claude }).join("\n")).toContain("note: .mcp.json has a pinpoint entry too");
      expect(claude.server).toEqual({ ...entry(), env });
      expect(readFileSync(path.join(repo, ".mcp.json"), "utf8")).toBe(before);
    });

    it("puts the old entry back when the update fails", () => {
      const old = { command: "/old/node", args: [] };
      const claude = fakeClaude(old, 1);
      expect(() => initRepo(repo, { ...opts, claude })).toThrow(/couldn't add pinpoint to Claude Code: nope/);
      expect(claude.server).toEqual(old);
    });
  });

  it("rejects a path that isn't a directory", () => {
    mkdirSync(path.join(repo, "sub"));
    expect(() => initRepo(path.join(repo, "missing"), opts)).toThrow(/not a directory/);
  });
});

describe("explainStartupError", () => {
  it("explains a native module built for another Node.js", () => {
    const err = new Error(
      "The module '/x/better_sqlite3.node'\nwas compiled against a different Node.js version using\n" +
        "NODE_MODULE_VERSION 115. This version of Node.js requires\nNODE_MODULE_VERSION 147. Please try re-compiling"
    );
    const msg = explainStartupError(err);
    expect(msg).toContain("built for Node.js 20");
    expect(msg).toContain("(Node.js 26)");
    expect(msg).toContain("npm rebuild better-sqlite3");
    expect(msg).toContain("pinpoint init");
  });

  it("passes other errors through", () => {
    expect(explainStartupError(new Error("disk full"))).toBe("disk full");
  });
});
