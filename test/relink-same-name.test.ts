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
  tmp = mkdtempSync(path.join(tmpdir(), "pinpoint-relink-"));
  repo = path.join(tmp, "repo");
  write("tsconfig.json", JSON.stringify({ compilerOptions: { strict: true, module: "esnext", moduleResolution: "bundler" } }));
  write("src/util.ts", "export function other() {}\n");
  write("src/form.ts", "export const form = { save() {} };\n");
});

afterEach(() => {
  engine.db.close();
  rmSync(tmp, { recursive: true, force: true });
});

/** Index `main`, which imports `save` before util.ts has it, then add it. */
function addSaveAfterIndexing(main: string): string {
  write("src/main.ts", main);
  engine = Engine.open(repo, { dbPath: path.join(tmp, "index.db") });
  engine.refresh();
  write("src/util.ts", "export function other() {}\nexport function save() {}\n");
  engine.refresh();
  return engine.whoCalls({ name: "save", file: "src/util.ts" });
}

describe("an importer of a name that appears later", () => {
  it("is linked to it (control)", () => {
    const callers = addSaveAfterIndexing(
      'import { save } from "./util";\nexport function main() { save(); }\n'
    );
    expect(callers).toContain("src/main.ts");
  });

  it("is linked to it when it also calls a same-named method in the changed file", () => {
    write("src/util.ts", "export const form = { save() {} };\n");
    write("src/main.ts", 'import { form, save } from "./util";\nexport function main() { save(); form.save(); }\n');
    engine = Engine.open(repo, { dbPath: path.join(tmp, "index.db") });
    engine.refresh();
    write("src/util.ts", "export const form = { save() {} };\nexport function save() {}\n");
    engine.refresh();
    // whoCalls can't tell `save` from `form.save` in one file, so read the edges.
    const targets = engine.db
      .prepare("SELECT n.kind FROM edges e JOIN nodes n ON e.dst = n.id WHERE e.kind = 'calls' AND n.name = 'save'")
      .pluck()
      .all();
    expect(targets.sort()).toEqual(["function", "method"]);
  });

  it("is linked through a barrel despite the unrelated method", () => {
    write("src/index.ts", 'export * from "./util";\n');
    const callers = addSaveAfterIndexing(
      'import { save } from "./index";\nimport { form } from "./form";\nexport function main() { save(); form.save(); }\n'
    );
    expect(callers).toContain("src/main.ts");
  });

  it("is linked to it when it also calls an unrelated method of the same name", () => {
    const callers = addSaveAfterIndexing(
      'import { save } from "./util";\nimport { form } from "./form";\nexport function main() { save(); form.save(); }\n'
    );
    expect(callers).toContain("src/main.ts");
  });
});
