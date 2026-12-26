import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Engine } from "../src/engine.js";

let tmp: string;
let repo: string;
let engine: Engine;

const write = (rel: string, text: string) => {
  mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  writeFileSync(path.join(repo, rel), text);
};

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "pinpoint-dynamic-"));
  repo = path.join(tmp, "repo");
  write("tsconfig.json", JSON.stringify({
    compilerOptions: {
      strict: true, jsx: "preserve", target: "es2022", module: "esnext", moduleResolution: "bundler",
      paths: { "@/*": ["./src/*"] },
    },
  }));
  write("src/lib.ts", "export function save() {}\nexport function load() {}\nexport type Opts = { a: 1 };\nexport const svc = { run() {} };\n");
  write("src/Chart.tsx", "export default function Chart() { return <div/>; }\nexport function Legend() { return <div/>; }\n");
  engine = Engine.open(repo, { dbPath: path.join(tmp, "index.db") });
});

afterEach(() => {
  engine.db.close();
  rmSync(tmp, { recursive: true, force: true });
});

/** Uses of a symbol, as "kind path:line source". */
function uses(name: string): string[] {
  engine.refresh();
  const [target] = engine.queries.findByName(name, "src/");
  if (!target) throw new Error(`no symbol ${name}`);
  return engine.queries
    .edgesToKinds(target.id, ["calls", "renders", "instantiates", "references"])
    .map((e) => `${e.kind} ${e.srcNode?.path}:${e.line} ${e.srcNode?.name}`);
}

describe("file dependencies", () => {
  const importedBy = (file: string) => engine.dependencies({ path: file, direction: "in" });

  it("lists dynamic importers, by relative path or alias", () => {
    write("src/a.ts", 'export const a = () => import("./Chart");\n');
    write("src/b.ts", 'export const b = () => import("@/Chart");\n');
    const out = importedBy("src/Chart.tsx");
    expect(out).toContain("src/a.ts (dynamic)");
    expect(out).toContain("src/b.ts (dynamic)");
    expect(engine.dependencies({ path: "src/a.ts", direction: "out" })).toContain("src/Chart.tsx (dynamic)");
    expect(engine.fileOutline({ path: "src/a.ts" })).toContain("imports: src/Chart.tsx (dynamic)");
  });

  it("lists files that only use an import() type, not marked dynamic", () => {
    write("src/a.ts", 'export type A = import("./lib").Opts;\n');
    expect(importedBy("src/lib.ts")).toMatch(/src\/a\.ts$/);
  });

  it("lists a file once however often, and however, it imports the module", () => {
    write("src/a.ts", [
      'import { save } from "./lib";',
      'export type A = import("./lib").Opts;',
      'export async function a() { save(); await import("./lib"); await import("./lib"); }',
    ].join("\n"));
    const out = importedBy("src/lib.ts");
    expect(out.match(/src\/a\.ts/g)).toHaveLength(1);
    expect(out).not.toContain("(dynamic)");
  });

  it("follows an import of a file that isn't a module", () => {
    write("src/setup.ts", "globalThis.name;\n");
    write("src/a.ts", 'export async function a() { await import("./setup"); }\n');
    expect(importedBy("src/setup.ts")).toContain("src/a.ts (dynamic)");
  });

  it("reports packages as external and ignores computed paths", () => {
    write("src/a.ts", 'export const a = (p: string) => [import("chart.js"), import(p), import(`./${p}`)];\n');
    const out = engine.dependencies({ path: "src/a.ts", direction: "out" });
    expect(out).toBe("dependencies of src/a.ts:\n  external: chart.js");
  });
});

describe("symbol uses", () => {
  it("follows names destructured from an awaited import", () => {
    write("src/a.ts", 'export async function a() {\n  const { save, load: l } = await import("./lib");\n  save();\n  return [l];\n}\n');
    expect(uses("save")).toEqual(["calls src/a.ts:3 a"]);
    expect(uses("load")).toEqual(["references src/a.ts:4 a"]);
  });

  it("follows members of the module, called or passed as values", () => {
    write("src/a.ts", 'export async function a() {\n  const m = await import("./lib");\n  m.save();\n  return [m.load, m.svc.run()];\n}\n');
    expect(uses("save")).toEqual(["calls src/a.ts:3 a"]);
    expect(uses("load")).toEqual(["references src/a.ts:4 a"]);
    expect(uses("svc")).toEqual(["references src/a.ts:4 a"]);
    expect(uses("run")).toEqual(["calls src/a.ts:4 a"]);
  });

  it("follows .then(m => m.X) and .then(({ X }) => X)", () => {
    write("src/a.ts", 'export const A = import("./Chart").then((m) => m.Legend);\nexport const B = import("./Chart").then(({ Legend }) => Legend);\n');
    expect(uses("Legend")).toEqual(["references src/a.ts:1 A", "references src/a.ts:2 B"]);
  });

  it("follows modules loaded together with Promise.all", () => {
    write("src/a.ts", 'export async function a() {\n  const [{ save }, c] = await Promise.all([import("./lib"), import("./Chart")]);\n  save();\n  c.Legend();\n}\n');
    expect(uses("save")).toEqual(["calls src/a.ts:3 a"]);
    expect(uses("Legend")).toEqual(["calls src/a.ts:4 a"]);
  });

  it("follows names re-exported by a barrel", () => {
    write("src/index.ts", 'export * from "./lib";\nexport { load as fetchIt } from "./lib";\n');
    write("src/a.ts", 'export async function a() {\n  const { save, fetchIt } = await import("./index");\n  save(); fetchIt();\n}\n');
    expect(uses("save")).toEqual(["calls src/a.ts:3 a"]);
    expect(uses("load")).toEqual(["calls src/a.ts:3 a"]);
  });

  it("counts a loader handed to lazy() or dynamic() as a use of the default export", () => {
    write("src/a.ts", [
      "declare function lazy(x: unknown): unknown;",
      'export const A = lazy(() => import("./Chart"));',
      'export const B = lazy({ loader: async () => { return await import("./Chart"); } });',
      'export const C = lazy(() => import("./Chart").then((m) => ({ default: m.default })));',
    ].join("\n"));
    expect(uses("Chart")).toEqual(["references src/a.ts:2 A", "references src/a.ts:3 B", "references src/a.ts:4 C"]);
    expect(uses("Legend")).toEqual([]);
  });

  it("doesn't claim the default export for other imports of the module", () => {
    write("src/a.ts", 'export const load = () => import("./Chart");\nexport async function a() { (await load()).Legend(); }\n');
    expect(uses("Chart")).toEqual([]);
    expect(uses("Legend")).toEqual(["calls src/a.ts:2 a"]);
  });

  it("follows import() types", () => {
    write("src/a.ts", 'export interface A { o?: import("./lib").Opts | null }\nexport type S = typeof import("./lib").save;\n');
    expect(uses("Opts")).toEqual(["references src/a.ts:1 A"]);
    expect(uses("save")).toEqual(["references src/a.ts:2 S"]);
  });

  it("doesn't confuse a local with a same-named module member", () => {
    write("src/a.ts", [
      'export async function a() { const { save } = await import("./lib"); save(); }',
      "export function b(o: { save(): void }) { const { save } = o; save(); return [save]; }",
    ].join("\n"));
    expect(uses("save")).toEqual(["calls src/a.ts:1 a"]);
  });
});

describe("incremental refresh", () => {
  it("links a use whose export appears later", () => {
    write("src/a.ts", 'export async function a() {\n  const { later } = await import("./lib");\n  later();\n}\n');
    engine.refresh();
    write("src/lib.ts", "export function save() {}\nexport function later() {}\n");
    expect(uses("later")).toEqual(["calls src/a.ts:3 a"]);
  });

  it("links an import whose file appears later", () => {
    write("src/a.ts", 'export async function a() {\n  const { late } = await import("./late");\n  late();\n}\n');
    engine.refresh();
    write("src/late.ts", "export function late() {}\n");
    expect(uses("late")).toEqual(["calls src/a.ts:3 a"]);
    expect(engine.dependencies({ path: "src/late.ts" })).toContain("src/a.ts (dynamic)");
  });
});

it("check_boundaries catches a dynamic import across a boundary", () => {
  engine.db.close();
  write("pinpoint.config.ts", 'export default { boundaries: [{ name: "ui must not import lib", fromGlob: "src/ui/**", toGlob: "src/lib.ts" }] };\n');
  write("src/ui/a.ts", 'export const a = () => import("../lib");\n');
  engine = Engine.open(repo, { dbPath: path.join(tmp, "index.db") });
  expect(engine.checkBoundaries()).toContain("src/ui/a.ts:1 imports src/lib.ts");
});
