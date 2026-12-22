import { describe, expect, it } from "vitest";
import { parseCli, TOOL_PARAMS, UsageError, usage } from "../src/cli-args.js";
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
  });

  it("passes other errors through", () => {
    expect(explainStartupError(new Error("disk full"))).toBe("disk full");
  });
});
