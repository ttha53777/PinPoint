import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Engine } from "../src/engine.js";

let tmp: string;
let repo: string;
let dbPath: string;

const write = (rel: string, text: string) => {
  mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  writeFileSync(path.join(repo, rel), text);
};

const tsconfig = (paths: Record<string, string[]>) =>
  JSON.stringify({ compilerOptions: { strict: true, moduleResolution: "bundler", module: "esnext", baseUrl: ".", paths } });

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "pinpoint-dep-"));
  repo = path.join(tmp, "repo");
  dbPath = path.join(tmp, "index.db");
  write("tsconfig.json", tsconfig({ "@/*": ["src/*"] }));
  write("src/a.ts", "export function foo() { return 1; }\n");
  write("src/barrel.ts", 'export { foo } from "./a";\n');
  write("src/b.ts", 'import { foo } from "./a";\nimport { later } from "./c";\nexport function useFoo() { return foo() + later(); }\n');
  write("src/c.ts", "export const x = 1;\n");
  write("src/viaBarrel.ts", 'import { foo } from "./barrel";\nexport function viaBarrel() { return foo(); }\n');
});

afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const open = () => {
  const e = Engine.open(repo, { dbPath });
  e.refresh();
  return e;
};

describe("dependents of an export change", () => {
  it("re-links an importer when the export it named appears", () => {
    const e = open();
    expect(e.whoCalls({ name: "later" })).toContain("not found");
    write("src/c.ts", "export const x = 1;\nexport function later() { return 2; }\n");
    const s = e.refresh();
    expect(s.dependents).toBe(1);
    expect(e.whoCalls({ name: "later" })).toContain("src/b.ts");
  });

  it("follows a symbol moved to another file and re-exported, through barrels", () => {
    const e = open();
    write("src/d.ts", "export function foo() { return 1; }\n");
    write("src/a.ts", 'export { foo } from "./d";\n');
    e.refresh();
    const callers = e.whoCalls({ name: "foo" });
    expect(callers).toContain("src/b.ts");
    expect(callers).toContain("src/viaBarrel.ts");
    expect(e.checkBoundaries()).not.toContain("broken refs");
  });

  it("links an import written before the file it names existed", () => {
    const e = open();
    write("src/early.ts", 'import { notYet } from "./later-file";\nexport function early() { return notYet(); }\n');
    e.refresh();
    write("src/later-file.ts", "export function notYet() { return 3; }\n");
    e.refresh();
    expect(e.whoCalls({ name: "notYet" })).toContain("src/early.ts");
  });

  it("leaves importers alone when an export nobody imports is added", () => {
    const e = open();
    write("src/a.ts", "export function foo() { return 1; }\nexport function unused() { return 0; }\n");
    expect(e.refresh().dependents).toBe(0);
  });

  it("keeps a removed export's uses as broken refs, and re-links them on undo without re-analysis", () => {
    const e = open();
    write("src/a.ts", "export function fooRenamed() { return 1; }\n");
    expect(e.refresh().dependents).toBe(0);
    expect(e.checkBoundaries()).toContain("src/a.ts#foo");
    write("src/a.ts", "export function foo() { return 1; }\n");
    expect(e.refresh().dependents).toBe(0); // edge repair re-links by "src/a.ts#foo"
    expect(e.whoCalls({ name: "foo" })).toContain("src/b.ts");
    expect(e.checkBoundaries()).not.toContain("broken refs");
  });

  it("leaves importers alone on a body-only edit", () => {
    const e = open();
    write("src/a.ts", "export function foo() { return 2; }\n");
    const s = e.refresh();
    expect(s.changed).toBe(1);
    expect(s.dependents).toBe(0);
  });
});

describe("tsconfig changes", () => {
  it("re-resolves files when a path alias is added, and stays right after restart", () => {
    write("src/alias.ts", 'import { foo } from "#lib/a";\nexport function viaAlias() { return foo(); }\n');
    const e = open();
    expect(e.whatCalls({ name: "viaAlias" })).toContain("none");
    write("tsconfig.json", tsconfig({ "@/*": ["src/*"], "#lib/*": ["src/*"] }));
    e.refresh();
    expect(e.whatCalls({ name: "viaAlias" })).toContain("src/a.ts");
    expect(open().whatCalls({ name: "viaAlias" })).toContain("src/a.ts");
  });

  it("ignores cosmetic tsconfig edits", () => {
    const e = open();
    write("tsconfig.json", tsconfig({ "@/*": ["src/*"] }).replace("{", "{\n  // comment\n"));
    const s = e.refresh();
    expect(s.changed).toBe(1); // the tsconfig itself
    expect(s.reconfigured).toBe(0);
  });

  it("re-analyzes a nested project only when its own config changes", () => {
    write("pkg/tsconfig.json", tsconfig({}));
    write("pkg/x.ts", "export const y = 1;\n");
    const e = open();
    write("pkg/tsconfig.json", tsconfig({ "~/*": ["./*"] }));
    const s = e.refresh();
    expect(s.changed).toBe(1); // the config
    expect(s.reconfigured).toBe(1); // pkg/x.ts, not src/*
  });
});

describe("object-literal and arrow-property methods", () => {
  beforeEach(() => {
    write(
      "src/svc.ts",
      "export const userService = {\n  create(name: string) { return name; },\n  remove: (id: number) => id,\n} as const;\n" +
        "export class Store { save = (v: string) => v; }\n"
    );
    write(
      "src/use.ts",
      'import { userService, Store } from "./svc";\nexport function run() { userService.create("a"); userService.remove(1); new Store().save("x"); }\n'
    );
  });

  it("indexes them as methods and links their callers", () => {
    const e = open();
    const outline = e.fileOutline({ path: "src/svc.ts" });
    expect(outline).toContain("method userService.create (name: string) => string");
    expect(outline).toContain("method userService.remove");
    expect(outline).toContain("method Store.save");
    for (const name of ["create", "remove", "save"]) {
      expect(e.whoCalls({ name })).toContain("src/use.ts");
    }
    // The object itself is still referenced.
    expect(e.findReferences({ name: "userService" })).toContain("src/use.ts");
  });
});

describe("imported by, through barrels", () => {
  it("lists files importing a symbol via named, star, aliased and nested re-exports", () => {
    write("src/star.ts", 'export * from "./a";\n');
    write("src/viaStar.ts", 'import { foo } from "./star";\nexport const s = foo;\n');
    write("src/alias.ts", 'export { foo as bar } from "./a";\n');
    write("src/viaAlias.ts", 'import { bar } from "./alias";\nexport const t = bar();\n');
    write("src/outer.ts", 'export * from "./barrel";\n');
    write("src/viaOuter.ts", 'import { foo } from "./outer";\nexport const u = foo();\n');
    write("src/other.ts", 'import { x } from "./star";\nexport const v = x;\n');
    const out = open().findReferences({ name: "foo", file: "src/a.ts" });
    const importedBy = out.slice(out.indexOf("imported by"));
    expect(importedBy).toMatch(/directly: .*src\/b\.ts/);
    expect(importedBy).toContain("via src/barrel.ts (2): src/outer.ts src/viaBarrel.ts"); // barrel of a barrel
    for (const [file, via] of [
      ["src/viaBarrel.ts", "src/barrel.ts"],
      ["src/viaStar.ts", "src/star.ts"],
      ["src/viaAlias.ts", "src/alias.ts"],
      ["src/viaOuter.ts", "src/outer.ts"],
    ]) {
      expect(importedBy).toMatch(new RegExp(`via ${via} \\(\\d+\\): .*${file}`));
    }
    expect(importedBy).not.toContain("src/other.ts"); // imports a different name from the barrel
    // The usage edges themselves already followed barrels.
    expect(out).toContain("src/viaAlias.ts:2");
  });

  it("re-links importers of an aliased re-export when the name appears", () => {
    write("src/alias.ts", 'export { later as soon } from "./c";\n');
    write("src/viaAlias.ts", 'import { soon } from "./alias";\nexport const t = soon();\n');
    const e = open();
    write("src/c.ts", "export const x = 1;\nexport function later() { return 2; }\n");
    e.refresh();
    expect(e.whoCalls({ name: "later" })).toContain("src/viaAlias.ts");
  });
});
