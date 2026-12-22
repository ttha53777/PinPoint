import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Engine } from "../src/engine.js";
import { getMeta, setMeta } from "../src/graph/db.js";

let tmp: string;
let repo: string;
let a: Engine;
let b: Engine;

const write = (rel: string, text: string) => {
  mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  writeFileSync(path.join(repo, rel), text);
};
const tsconfig = (paths: object = {}) =>
  JSON.stringify({ compilerOptions: { strict: true, moduleResolution: "bundler", module: "esnext", paths } });
const main = (imports: string, body: string) => `${imports}\nexport function main() { return ${body}; }\n`;

/** Two servers on one index, each with its project loaded (main.ts, impl.ts, util.ts). */
beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "pinpoint-multi-"));
  repo = path.join(tmp, "repo");
  write("tsconfig.json", tsconfig());
  write("src/impl.ts", "export function real() { return 1; }\n");
  write("src/util.ts", "export function old() { return 1; }\n");
  write("src/main.ts", main('import { old } from "./util";', "old()"));
  const open = () => Engine.open(repo, { dbPath: path.join(tmp, "index.db") });
  a = open();
  b = open();
  a.refresh();
  for (const [i, e] of [a, b].entries()) {
    write("src/main.ts", main('import { old } from "./util";', `old() + ${i}`));
    expect(e.refresh().changed).toBe(1);
  }
});

afterEach(() => {
  a.db.close();
  b.db.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("an edit another server indexed first", () => {
  it("is seen when a file using it is analyzed", () => {
    write("src/util.ts", 'export { real as helper } from "./impl";\n');
    expect(a.refresh().changed).toBe(1);
    write("src/main.ts", main('import { helper } from "./util";', "helper()"));
    expect(b.whoCalls({ name: "real" })).toContain("src/main.ts");
  });

  it("is seen after any number of refreshes with nothing to analyze", () => {
    write("src/util.ts", 'export { real as helper } from "./impl";\n');
    a.refresh();
    expect(b.refresh().changed).toBe(0);
    b.refresh();
    write("src/main.ts", main('import { helper } from "./util";', "helper()"));
    expect(b.whoCalls({ name: "real" })).toContain("src/main.ts");
  });

  it("is seen when it moves a symbol to a new file and deletes the old one", () => {
    write("src/lib/util.ts", "export function old() { return 2; }\n");
    unlinkSync(path.join(repo, "src/util.ts"));
    a.refresh();
    write("src/main.ts", main('import { old } from "./lib/util";', "old()"));
    expect(b.whoCalls({ name: "old" })).toContain("src/main.ts");
  });

  it("is seen when it changes the tsconfig", () => {
    write("tsconfig.json", tsconfig({ "~/*": ["./src/*"] }));
    a.refresh();
    write("src/main.ts", main('import { real } from "~/impl";', "real()"));
    expect(b.whoCalls({ name: "real" })).toContain("src/main.ts");
  });
});

it("keeps export changes another server records during a refresh", () => {
  const theirs = JSON.stringify({ "src/impl.ts": ["real"] });
  const indexer = (b as any).indexer;
  const dependentsOf = indexer.dependentsOf.bind(indexer);
  indexer.dependentsOf = (...args: unknown[]) => {
    const out = dependentsOf(...args);
    setMeta(a.db, "surface_changed", theirs);
    return out;
  };
  write("src/util.ts", "export function old() { return 3; }\nexport const added = 1;\n");
  b.refresh();
  expect(getMeta(b.db, "surface_changed")).toBe(theirs);
  indexer.dependentsOf = dependentsOf;
  b.refresh();
  expect(getMeta(b.db, "surface_changed")).toBeUndefined();
});
