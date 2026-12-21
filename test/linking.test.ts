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
