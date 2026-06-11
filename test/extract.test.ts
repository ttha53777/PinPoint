import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Engine } from "../src/engine.js";

const FIXTURE = path.join(__dirname, "fixtures", "tiny-repo");

let tmp: string;
let engine: Engine;

beforeAll(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "pinpoint-test-"));
  cpSync(FIXTURE, path.join(tmp, "repo"), { recursive: true });
  engine = Engine.open(path.join(tmp, "repo"), { dbPath: path.join(tmp, "index.db") });
  engine.refresh();
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("symbol extraction", () => {
  it("finds exported functions with signature and doc", () => {
    const out = engine.getSymbol({ name: "add" });
    expect(out).toContain("src/util.ts:2 function add");
    expect(out).toContain("(a: number, b: number) => number");
    expect(out).toContain("doc: Adds two numbers together.");
    expect(out).toContain("exported");
  });

  it("extracts internal functions as non-exported", () => {
    const out = engine.searchSymbols({ query: "helper" });
    expect(out).toContain("src/util.ts:6 function helper");
    expect(out).not.toContain("helper (n: number) => number exported");
  });

  it("extracts consts, classes, methods, and components", () => {
    expect(engine.searchSymbols({ query: "VERSION" })).toContain("const VERSION");
    expect(engine.searchSymbols({ query: "Greeter" })).toContain("class Greeter");
    expect(engine.searchSymbols({ query: "greet", kind: "method" })).toContain(
      "method Greeter.greet"
    );
    expect(engine.searchSymbols({ query: "Button" })).toContain("component Button");
  });

  it("produces a compact file outline with imports", () => {
    const out = engine.fileOutline({ path: "src/main.ts" });
    expect(out).toContain("function run");
    expect(out).toContain("imports:");
    expect(out).toContain("src/util.ts#add"); // @/ alias resolved
  });
});

describe("call and import graph", () => {
  it("who_calls resolves cross-file calls through the @/ alias", () => {
    const out = engine.whoCalls({ name: "add" });
    expect(out).toContain("src/main.ts");
    expect(out).toContain("function run");
  });

  it("who_calls resolves method calls", () => {
    const out = engine.whoCalls({ name: "greet" });
    expect(out).toContain("src/main.ts");
  });

  it("what_calls lists callees", () => {
    const out = engine.whatCalls({ name: "run" });
    expect(out).toContain("add");
    expect(out).toContain("emit");
  });

  it("dependencies shows both directions", () => {
    const out = engine.dependencies({ path: "src/util.ts" });
    expect(out).toContain("imported by:");
    expect(out).toContain("src/main.ts");
  });
});

describe("convention layer", () => {
  it("extracts event_action nodes from the literal union", () => {
    const out = engine.searchSymbols({ query: '"user.created"', kind: "event_action" });
    expect(out).toContain("event_action user.created");
  });

  it("trace_event shows emitters and handlers", () => {
    const out = engine.traceEvent({ action: "user.created" });
    expect(out).toContain("emitted by: src/main.ts");
    expect(out).toContain("run");
    expect(out).toContain("handled by: src/handlers.ts");
  });

  it("an event with no emitters says so", () => {
    const out = engine.traceEvent({ action: "user.deleted" });
    expect(out).toContain("emitted by: nothing found");
    expect(out).toContain("handled by: no handlers");
  });

  it("check_boundaries reports configured rules", () => {
    const out = engine.checkBoundaries();
    expect(out).toContain("util must not import main: OK");
  });
});

describe("stats", () => {
  it("reports counts and extractor matches", () => {
    const out = engine.stats();
    expect(out).toMatch(/files: \d+/);
    expect(out).toContain("convention config:");
    expect(out).toContain("node/event_action=2");
    expect(out).toContain("edge/emits=1");
  });
});
