import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Engine } from "../src/engine.js";
import { openDb, setMeta } from "../src/graph/db.js";
import { Store } from "../src/graph/store.js";
import { openOnDemand } from "../src/native.js";

let tmp: string;
let repo: string;
let dbPath: string;

const write = (rel: string, text: string) => {
  mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  writeFileSync(path.join(repo, rel), text);
};

const tsconfig = (extra: object = {}) =>
  JSON.stringify({ compilerOptions: { strict: true, moduleResolution: "bundler", module: "esnext", ...extra } });

const open = () => {
  const e = Engine.open(repo, { dbPath });
  e.refresh();
  return e;
};

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "pinpoint-perf-"));
  repo = path.join(tmp, "repo");
  dbPath = path.join(tmp, "index.db");
  mkdirSync(repo);
});

afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("tsconfig without jsx", () => {
  for (const dir of ["", "mobile/"]) {
    it(`keeps .tsx links when only the importer is re-analyzed (${dir || "root"})`, () => {
      const page = 'import { Icon } from "./Icon";\nexport function Page() { return <Icon />; }\n';
      write(`${dir}tsconfig.json`, tsconfig());
      write(`${dir}src/Icon.tsx`, "export function Icon() { return null; }\n");
      write(`${dir}src/Page.tsx`, page);
      open().db.close();
      const e = open(); // restarted: nothing loaded yet
      write(`${dir}src/Page.tsx`, `${page}// comment\n`);
      expect(e.refresh().changed).toBe(1);
      expect(e.whoCalls({ name: "Icon" })).toContain(`${dir}src/Page.tsx:2`);
    });
  }
});

describe("first edit after a restart", () => {
  // Source files the root project's TypeScript program holds.
  const loaded = (e: Engine): string[] =>
    (e as any).analyzer._root
      .getProgram()
      .compilerObject.getSourceFiles()
      .map((f: { fileName: string }) => path.basename(f.fileName));

  it("loads the edited file and its imports, not the whole project", () => {
    write("tsconfig.json", tsconfig());
    write("src/dep.ts", "export function dep() { return 1; }\n");
    write("src/main.ts", 'import { dep } from "./dep";\nexport function main() { return dep(); }\n');
    write("src/unrelated.ts", "export const unrelated = 1;\n");
    open().db.close();
    const e = open();
    write("src/main.ts", 'import { dep } from "./dep";\nexport function main2() { return dep(); }\n');
    e.refresh();
    expect(e.whoCalls({ name: "dep" })).toContain("main2");
    const files = loaded(e);
    expect(files).toContain("dep.ts");
    expect(files).not.toContain("unrelated.ts");
  });

  it("still sees globals from files nothing imports", () => {
    write("tsconfig.json", tsconfig());
    write("src/api.ts", "export class Api { ping() { return 1; } }\n");
    write("src/global.d.ts", 'declare const viaDts: import("./api").Api;\n');
    write("src/augment.ts", 'import type { Api } from "./api";\ndeclare global { var viaAugment: Api; }\nexport {};\n');
    write("src/script.js", "function viaScript() { return 1; }\n");
    write("src/a.ts", "export function a() { return 0; }\n");
    write("src/b.ts", "export function b() { return 0; }\n");
    write("src/c.ts", "export function c() { return 0; }\n");
    open().db.close();
    const e = open();
    write("src/a.ts", "export function a() { return viaDts.ping(); }\n");
    write("src/b.ts", "export function b() { return viaAugment.ping(); }\n");
    write("src/c.ts", "export function c() { return viaScript(); }\n");
    e.refresh();
    const callers = e.whoCalls({ name: "Api.ping" });
    expect(callers).toContain("src/a.ts");
    expect(callers).toContain("src/b.ts");
    expect(e.whoCalls({ name: "viaScript" })).toContain("src/c.ts");
  });
});

describe("memory limit", () => {
  it("builds the same graph when projects are dropped between batches", () => {
    write("tsconfig.json", tsconfig());
    write("mobile/tsconfig.json", tsconfig());
    // Each file calls the next one, so links cross every batch boundary.
    for (const dir of ["src", "mobile/src"]) {
      for (let i = 0; i < 130; i++) {
        write(`${dir}/f${i}.ts`, `import { fn${(i + 1) % 130} as next } from "./f${(i + 1) % 130}";\nexport function fn${i}(): number { return next(); }\n`);
      }
    }
    const build = (name: string, maxHeapBytes?: number) => {
      const e = Engine.open(repo, { dbPath: path.join(tmp, name) });
      const analyzer = (e as any).analyzer;
      if (maxHeapBytes !== undefined) analyzer.maxHeapBytes = maxHeapBytes;
      const roots = new Set<unknown>();
      const analyze = analyzer.analyze.bind(analyzer);
      analyzer.analyze = (paths: string[]) => {
        const out = analyze(paths);
        if (analyzer._root) roots.add(analyzer._root);
        return out;
      };
      e.refresh();
      const edges = e.db.prepare("SELECT src, dst, dst_key, kind, line FROM edges ORDER BY 1, 3, 4, 5").all();
      e.db.close();
      return { edges, roots: roots.size };
    };
    const kept = build("kept.db", Infinity);
    const dropped = build("dropped.db", 0);
    expect(kept.roots).toBe(1);
    expect(dropped.roots).toBeGreaterThan(1);
    expect(kept.edges.length).toBeGreaterThanOrEqual(520);
    expect(dropped.edges).toEqual(kept.edges);
  });
});

describe("several servers on one index", () => {
  it("waits for another process that is writing to the new database", async () => {
    const sqlite = createRequire(import.meta.url).resolve("better-sqlite3");
    const holder = spawn(process.execPath, [
      "-e",
      `const db = new (require(${JSON.stringify(sqlite)}))(${JSON.stringify(dbPath)});
       db.exec("CREATE TABLE other (x); BEGIN IMMEDIATE");
       console.log("locked");
       setTimeout(() => { db.exec("COMMIT"); db.close(); }, 400);`,
    ]);
    const exited = new Promise((r) => holder.on("exit", r));
    await new Promise((r) => holder.stdout.once("data", r));
    const db = openDb(dbPath, repo);
    expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
    db.close();
    await exited;
  });

  it("takes the write lock when a transaction starts, before it reads", () => {
    const a = openDb(dbPath, repo);
    const b = openDb(dbPath, repo);
    b.pragma("busy_timeout = 0");
    new Store(a).transaction(() => {
      expect(() => setMeta(b, "k", "v")).toThrow(/locked/);
    });
    setMeta(b, "k", "v");
    a.close();
    b.close();
  });

  it("retries a failed open on the next call, then keeps the result", () => {
    let calls = 0;
    const get = openOnDemand(() => {
      if (++calls === 1) throw new Error("database is locked");
      return calls;
    });
    expect(get).toThrow("PinPoint failed to start: database is locked");
    expect(get()).toBe(2);
    expect(get()).toBe(2);
  });
});

describe("domain overview", () => {
  it("attributes edges to the exact file, not paths that contain it", () => {
    write("tsconfig.json", tsconfig());
    write(
      "pinpoint.config.ts",
      `export default {
        nodes: [{ type: "file", glob: "lib/*-service.ts", kind: "service", derive: () => ({ name: "pay" }) }],
        edges: [{ type: "call", callee: "emit", edgeKind: "emits", dst: { argIndex: 0, literal: true, toNodeKind: "event_action" } }],
      };\n`
    );
    const emits = (name: string) =>
      `declare function emit(n: string): void;\nexport function go() { emit("${name}"); }\n`;
    write("lib/pay-service.ts", emits("mine"));
    write("old/lib/pay-service.ts", emits("other"));
    const out = open().domainOverview({ domain: "pay" });
    expect(out).toContain("events emitted: mine");
    expect(out).not.toContain("other");
  });
});

describe("search limit", () => {
  it("shows the best matches and counts the rest, with and without filters", () => {
    write("tsconfig.json", tsconfig());
    const fns = (n: number, prefix: string) =>
      Array.from({ length: n }, (_, i) => `export function item${prefix}${i}() {}\n`).join("");
    write("src/a.ts", fns(12, "A"));
    write("lib/b.ts", `${fns(8, "B")}export type itemT = string;\nfunction itemHidden() {}\n`);
    const e = open();
    const search = (args: object) => e.searchSymbols({ query: "item*", ...args }).split("\n");
    const all = search({ limit: 100 });
    expect(all).toHaveLength(22);
    expect(search({ limit: 5 })).toEqual([...all.slice(0, 5), "… +17 more (refine query)"]);
    expect(search({ limit: 5, kind: "function" }).at(-1)).toBe("… +16 more (refine query)");
    expect(search({ limit: 5, file: "lib/" }).at(-1)).toBe("… +5 more (refine query)");
    expect(search({ limit: 5, file: "lib/", exported_only: true }).at(-1)).toBe("… +4 more (refine query)");
    expect(search({ limit: 22 })).toEqual(all); // exactly full: nothing more
  });
});
