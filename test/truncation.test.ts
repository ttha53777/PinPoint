import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Engine } from "../src/engine.js";

let tmp: string;
let e: Engine;

/** 120 callers of hit() in b.ts; 35 more files import hit and use it as a value. */
beforeAll(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "pinpoint-truncation-"));
  const repo = path.join(tmp, "repo");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  const write = (rel: string, text: string) => writeFileSync(path.join(repo, rel), text);
  write("tsconfig.json", JSON.stringify({ compilerOptions: { strict: true, module: "esnext", moduleResolution: "bundler" } }));
  write("src/a.ts", "export function hit() { return 1; }\nexport interface Member { id: string }\nexport function unused() {}\n");
  write(
    "src/b.ts",
    ['import { hit, type Member } from "./a";']
      .concat(Array.from({ length: 120 }, (_, i) => `export function c${i}(m: Member) { return hit(); }`))
      .concat("export const alias = hit;")
      .join("\n")
  );
  for (let i = 0; i < 35; i++) {
    write(`src/u${i}.ts`, `import { c${i} } from "./b";\nimport { hit } from "./a";\nexport function d${i}() { return c${i}; }\nexport const h${i} = [hit];\n`);
  }
  write("src/deep.ts", 'import { c0 } from "./b";\nexport function deep() { return c0({ id: "" }); }\n');
  e = Engine.open(repo, { dbPath: path.join(tmp, "index.db") });
});

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const last = (s: string) => s.split("\n").at(-1);

describe("cut-off lists", () => {
  it("counts every caller left out, at every depth", () => {
    expect(last(e.whoCalls({ name: "hit" }))).toBe("… +100 more (raise limit, max 100)");
    expect(last(e.whoCalls({ name: "hit", depth: 2 }))).toBe("… +101 more (raise limit, max 100)");
  });

  it("doesn't suggest raising a limit that is at its max", () => {
    expect(last(e.whoCalls({ name: "hit", limit: 100 }))).toBe("… +20 more (find_references lists up to 300)");
    expect(last(e.whoCalls({ name: "hit", limit: 500, depth: 2 }))).toBe("… +21 more (lower depth)");
  });

  it("find_references marks kinds past the limit, and limit covers importers too", () => {
    const out = e.findReferences({ name: "hit", limit: 5 });
    expect(out).toMatch(/calls \(120\):\n/);
    expect(out).toMatch(/references \(\d+\): not shown\n/);
    expect(out).toContain("imported by (36): ");
    expect(out).toContain("… +31 more (raise limit, max 300)");
    expect(e.findReferences({ name: "hit" })).toContain("… +6 more (raise limit, max 300)");
    expect(e.findReferences({ name: "hit", limit: 300 })).not.toContain("more (");
  });

  it("get_dependencies takes the limit its hint asks for", () => {
    expect(e.dependencies({ path: "src/a.ts" })).toContain("… +6 more (raise limit, max 300)");
    expect(e.dependencies({ path: "src/a.ts", limit: 50 })).not.toContain("more (");
  });
});

describe("who_calls with no callers", () => {
  it("points at the references of a type", () => {
    expect(e.whoCalls({ name: "Member" })).toBe(
      "callers of Member: none, but 120 other references (as a type or value) — see find_references"
    );
  });

  it("still says none for an unused symbol", () => {
    expect(e.whoCalls({ name: "unused" })).toBe("callers of unused: none");
  });
});
