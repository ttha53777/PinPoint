import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Engine } from "../src/engine.js";
import { validateConfig } from "../src/config/validate.js";

let tmp: string;
let repo: string;
let dbPath: string;
const savedConfigEnv = process.env.PINPOINT_CONFIG;

const write = (rel: string, text: string) => {
  mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  writeFileSync(path.join(repo, rel), text);
};

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "pinpoint-lookup-"));
  repo = path.join(tmp, "repo");
  dbPath = path.join(tmp, "index.db");
  delete process.env.PINPOINT_CONFIG;
  write("tsconfig.json", JSON.stringify({ compilerOptions: { strict: true, module: "esnext", moduleResolution: "bundler" } }));
  write(
    "src/store.ts",
    [
      "export class Store {",
      "  refresh() { return 1; }",
      "}",
      "export class Cache {",
      "  refresh() { return 2; }",
      "}",
      "export function searchSymbols() { return 0; }",
      "",
    ].join("\n")
  );
  write(
    "src/use.ts",
    'import { Store } from "./store";\nexport function run() { return new Store().refresh() + searchLocal(); }\nfunction searchLocal() { return 1; }\n'
  );
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  if (savedConfigEnv === undefined) delete process.env.PINPOINT_CONFIG;
  else process.env.PINPOINT_CONFIG = savedConfigEnv;
});

const open = () => {
  const e = Engine.open(repo, { dbPath });
  e.refresh();
  return e;
};

describe("file paths", () => {
  it("normalizes ./ and .. in get_dependencies and get_file_outline", () => {
    const e = open();
    const deps = e.dependencies({ path: "./src/store.ts" });
    expect(deps).toContain("dependencies of src/store.ts");
    expect(deps).toContain("src/use.ts");
    expect(e.dependencies({ path: "src/../src/use.ts", direction: "out" })).toContain("src/store.ts");
    expect(e.fileOutline({ path: "./src/store.ts" })).toContain("class Store");
  });

  it("reports a missing file instead of 'imported by: nothing'", () => {
    const e = open();
    const out = e.dependencies({ path: "src/nope.ts" });
    expect(out).toContain("file not indexed: src/nope.ts");
    expect(out).not.toContain("imported by");
    expect(e.dependencies({ path: "src/stor.ts" })).toContain("did you mean: src/store.ts");
  });
});

describe("search_symbols filters", () => {
  it("keeps kind/file/exported_only on the exact-name fallback", () => {
    const e = open();
    // FTS finds no *function* named refresh; the fallback must not return methods.
    const byKind = e.searchSymbols({ query: "refresh", kind: "function" });
    expect(byKind).toContain("no symbols match");
    expect(byKind).toContain("kind=function");
    expect(byKind).not.toMatch(/^src\/store\.ts:2/m);
    expect(e.searchSymbols({ query: "searchLocal", exported_only: true })).not.toMatch(/^src\/use\.ts/m);
    expect(e.searchSymbols({ query: "refresh", file: "nothere" })).toContain("no symbols match");
  });
});

describe("Container.member names", () => {
  it("resolves the qualified name the tools print", () => {
    const e = open();
    expect(e.getSymbol({ name: "refresh" })).toContain("2 matches");
    const card = e.getSymbol({ name: "Store.refresh" });
    expect(card).toContain("src/store.ts:2 method Store.refresh");
    expect(card).not.toContain("Cache");
    expect(e.whoCalls({ name: "Store.refresh" })).toContain("src/use.ts");
    expect(e.findReferences({ name: "Cache.refresh" })).toContain("references to src/store.ts:5");
  });

  it("search_symbols' exact fallback accepts it too", () => {
    const e = open();
    expect(e.searchSymbols({ query: "Cache.refresh" })).toContain("Cache.refresh");
  });
});

describe("not-found suggestions", () => {
  it("suggests close names for a typo", () => {
    const out = open().getSymbol({ name: "serchSymbols" });
    expect(out).toContain("symbol not found: serchSymbols");
    expect(out).toContain("did you mean:");
    expect(out).toContain("src/store.ts:7 function searchSymbols");
  });

  it("suggests case and qualified-name near misses", () => {
    const e = open();
    expect(e.whoCalls({ name: "SEARCHSYMBOLS" })).toContain("function searchSymbols");
    expect(e.getSymbol({ name: "Store.refesh" })).toContain("method Store.refresh");
  });

  it("names the file filter and points at the symbol elsewhere", () => {
    const out = open().getSymbol({ name: "searchSymbols", file: "use.ts" });
    expect(out).toContain('in files matching "use.ts"');
    expect(out).toContain("src/store.ts:7 function searchSymbols");
  });

  it("stays quiet when nothing is close", () => {
    expect(open().getSymbol({ name: "zzqqxx" })).toBe("symbol not found: zzqqxx");
  });
});

describe("convention config errors", () => {
  it("reports a PINPOINT_CONFIG that doesn't exist", () => {
    process.env.PINPOINT_CONFIG = path.join(tmp, "missing.config.ts");
    const e = open();
    expect(e.stats()).toContain("FAILED to load");
    expect(e.stats()).toContain("doesn't exist");
    expect(e.domainOverview({ domain: "x" })).toContain("failed to load");
    expect(e.domainOverview({ domain: "x" })).not.toContain("add pinpoint.config.ts");
  });

  it("reports a config that throws on load", () => {
    write("pinpoint.config.ts", "export default { nodes: [ ;\n");
    const e = open();
    expect(e.stats()).toContain("FAILED to load");
    expect(e.checkBoundaries()).toContain("boundary rules not checked");
    expect(e.traceEvent({ action: "a.b" })).toContain("failed to load");
  });

  it("rejects an invalid config shape, naming the entry", () => {
    write(
      "pinpoint.config.ts",
      'export default { nodes: [{ type: "fil", glob: "x" }], boundaries: [{ name: "r", fromGlob: "src/**" }] };\n'
    );
    const stats = open().stats();
    expect(stats).toContain('nodes[0]: unknown type "fil"');
    expect(stats).toContain("boundaries[0]: missing toGlob");
  });

  it("still says 'no config' when there is none", () => {
    expect(open().domainOverview({ domain: "x" })).toContain("no convention config for this repo");
  });
});

describe("validateConfig", () => {
  it("accepts the example config shapes", () => {
    expect(
      validateConfig({
        nodes: [
          { type: "file", glob: "a/**", kind: "route", derive: () => null },
          { type: "export-literal-union", glob: "e.ts", kind: "event_action", typeName: "E" },
          { type: "prisma-models", schema: "prisma/schema.prisma" },
        ],
        edges: [
          { type: "call", callee: "emit", edgeKind: "emits", dst: { argIndex: 1, literal: true, toNodeKind: "e" } },
          { type: "member-access", root: "ctx.db", edgeKind: "t", toNodeKind: "m", mapName: (m: string) => m },
          { type: "call-options-literal", callee: "c", prop: "p", edgeKind: "k", toNodeKind: "n" },
          { type: "identifier-ref", glob: "a", importFromGlob: "b", edgeKind: "v" },
        ],
        boundaries: [{ name: "n", fromGlob: "a", toGlob: "b" }],
        exclude: ["x/**"],
      })
    ).toEqual([]);
  });

  it("flags wrong field types and nested dst fields", () => {
    expect(
      validateConfig({ edges: [{ type: "call", callee: "emit", edgeKind: "emits", dst: { argIndex: "1" } }] })
    ).toEqual([
      "edges[0] (call).dst: argIndex must be a number",
      "edges[0] (call).dst: missing toNodeKind",
    ]);
    expect(validateConfig(null)).toHaveLength(1);
  });
});
