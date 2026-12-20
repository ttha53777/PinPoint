import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Engine } from "../src/engine.js";

const FIXTURE = path.join(__dirname, "fixtures", "tiny-repo");

let tmp: string;
let engine: Engine;

beforeAll(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "pinpoint-refs-"));
  cpSync(FIXTURE, path.join(tmp, "repo"), { recursive: true });
  engine = Engine.open(path.join(tmp, "repo"), { dbPath: path.join(tmp, "index.db") });
  engine.refresh();
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** Sources of edges of `kind` into the symbol `name`, as "path:line srcName". */
function usesOf(name: string, kind: string): string[] {
  const [target] = engine.queries.findByName(name);
  if (!target) throw new Error(`no symbol ${name}`);
  return engine.queries
    .edgesTo(target.id, kind)
    .map((e) => `${e.srcNode?.path}:${e.line} ${e.srcNode?.name}`);
}

describe("usage edges", () => {
  it("records JSX usage as renders, once per (source, target)", () => {
    // Page renders <Button> twice; one edge, at the first line.
    expect(usesOf("Button", "renders")).toEqual(["src/Page.tsx:17 Page"]);
  });

  it("resolves default-exported components by their declared name", () => {
    expect(usesOf("Card", "renders")).toEqual(["src/Page.tsx:16 Page"]);
  });

  it("records new Foo() as instantiates", () => {
    expect(usesOf("Greeter", "instantiates")).toEqual(["src/main.ts:7 run"]);
  });

  it("records type references, attributed to the enclosing declaration", () => {
    expect(usesOf("Action", "references").sort()).toEqual([
      "src/Page.tsx:8 PageProps",
      "src/events.ts:3 emit",
      "src/events.ts:8 on",
    ]);
  });

  it("records functions passed as values (callbacks, props)", () => {
    expect(usesOf("handleClick", "references")).toEqual(["src/Page.tsx:17 Page"]);
    expect(usesOf("double", "references")).toEqual(["src/Page.tsx:13 Page"]);
  });
});

describe("tools over usage edges", () => {
  it("who_calls includes components that render a component as JSX", () => {
    const out = engine.whoCalls({ name: "Button" });
    expect(out).toContain("src/Page.tsx");
    expect(out).toContain("component Page");
    expect(out).toContain("[renders]");
  });

  it("resolves default-exported components by their declared name", () => {
    const out = engine.findReferences({ name: "Card" });
    expect(out).toContain("renders (1):");
    expect(out).toContain("src/Page.tsx:16 in Page");
  });

  it("who_calls includes `new` constructions", () => {
    const out = engine.whoCalls({ name: "Greeter" });
    expect(out).toContain("function run");
    expect(out).toContain("[instantiates]");
  });

  it("find_references lists type references, attributed to the enclosing declaration", () => {
    const out = engine.findReferences({ name: "Action" });
    expect(out).toContain("references (3):");
    expect(out).toContain("src/events.ts:3 in emit");
    expect(out).toContain("src/Page.tsx:8 in PageProps");
    expect(out).toContain("imported by (1): src/Page.tsx");
  });

  it("find_references lists functions passed as values (callbacks, props)", () => {
    expect(engine.findReferences({ name: "handleClick" })).toContain("src/Page.tsx:17 in Page");
    expect(engine.findReferences({ name: "double" })).toContain("src/Page.tsx:13 in Page");
  });

  it("dedupes repeat uses from one place to one edge", () => {
    // Page renders <Button> twice; one edge, at the first line.
    const out = engine.findReferences({ name: "Button" });
    expect(out).toContain("renders (1):");
    expect(out).toContain("src/Page.tsx:17 in Page");
  });

  it("get_symbol counts renders as callers and reports references", () => {
    expect(engine.getSymbol({ name: "Button" })).toContain("rendered by: src/Page.tsx");
    expect(engine.getSymbol({ name: "Greeter" })).toMatch(/callers: 1 {3}callees: 0 {3}references: 1/);
  });
});
