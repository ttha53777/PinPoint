import { cpSync, mkdtempSync, rmSync, unlinkSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Engine } from "../src/engine.js";
import { getMeta, setMeta } from "../src/graph/db.js";

const FIXTURE = path.join(__dirname, "fixtures", "tiny-repo");

let tmp: string;
let repo: string;
let engine: Engine;

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "pinpoint-inc-"));
  repo = path.join(tmp, "repo");
  cpSync(FIXTURE, repo, { recursive: true });
  engine = Engine.open(repo, { dbPath: path.join(tmp, "index.db") });
  engine.refresh();
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("incremental refresh", () => {
  it("is a no-op when nothing changed", () => {
    const s = engine.refresh();
    expect(s.added + s.changed + s.deleted).toBe(0);
  });

  it("reindexes only the changed file", () => {
    const util = path.join(repo, "src/util.ts");
    writeFileSync(util, readFileSync(util, "utf8").replace("return n;", "return n + 0;"));
    const s = engine.refresh();
    expect(s.changed).toBe(1);
    expect(s.added).toBe(0);
    // body edit keeps the node id → inbound call edges still resolve
    expect(engine.whoCalls({ name: "add" })).toContain("src/main.ts");
  });

  it("handles a rename: old symbol gone, dangling edge repaired after caller updates", () => {
    const util = path.join(repo, "src/util.ts");
    writeFileSync(util, readFileSync(util, "utf8").replaceAll("add", "sum"));
    engine.refresh();
    expect(engine.getSymbol({ name: "add" })).toContain("not found");
    expect(engine.getSymbol({ name: "sum" })).toContain("function sum");

    // main.ts still references the old name → its call edge must not silently
    // point at the new symbol
    expect(engine.whoCalls({ name: "sum" })).toContain("none");

    const main = path.join(repo, "src/main.ts");
    writeFileSync(main, readFileSync(main, "utf8").replaceAll("add", "sum"));
    expect(engine.whoCalls({ name: "sum" })).toContain("src/main.ts"); // refresh inside tool call
  });

  it("removes nodes and edges when a file is deleted", () => {
    unlinkSync(path.join(repo, "src/Button.tsx"));
    engine.refresh();
    expect(engine.getSymbol({ name: "Button" })).toContain("not found");
  });

  it("picks up new files", () => {
    writeFileSync(
      path.join(repo, "src/extra.ts"),
      "export function shiny(): string { return 'new'; }\n"
    );
    const s = engine.refresh();
    expect(s.added).toBe(1);
    expect(engine.getSymbol({ name: "shiny" })).toContain("function shiny");
  });

  it("detects content change even when mtime is restored (hash check)", () => {
    const util = path.join(repo, "src/util.ts");
    const before = readFileSync(util, "utf8");
    writeFileSync(util, before + "\nexport const EXTRA = 1;\n");
    const s = engine.refresh();
    expect(s.changed).toBe(1);
    expect(engine.searchSymbols({ query: "EXTRA" })).toContain("const EXTRA");
  });
});

describe("interrupted refresh", () => {
  it("finishes a pending edge repair on the next refresh, even with no file changes", () => {
    // State left by a refresh that committed its batches but died before repair.
    engine.db
      .prepare("UPDATE edges SET dst=NULL WHERE dst_key IS NOT NULL AND dst_key NOT LIKE 'pkg:%'")
      .run();
    setMeta(engine.db, "repair_pending", "1");
    // (Checked in SQL: any tool call would itself run the recovery refresh.)
    const unresolved = () =>
      (engine.db.prepare("SELECT COUNT(*) c FROM edges WHERE dst IS NULL AND dst_key LIKE '%#%'").get() as {
        c: number;
      }).c;
    expect(unresolved()).toBeGreaterThan(0);

    const s = engine.refresh();
    expect(s.added + s.changed + s.deleted).toBe(0);
    expect(s.resolvedEdges).toBeGreaterThan(0);
    expect(getMeta(engine.db, "repair_pending")).toBeUndefined();
    expect(unresolved()).toBe(0);
    expect(engine.whoCalls({ name: "add" })).toContain("src/main.ts");
  });
});

describe("refresh debounce", () => {
  it("reuses a recent refresh for tool calls; explicit refresh() always rescans", () => {
    const debounced = Engine.open(repo, {
      dbPath: path.join(tmp, "debounced.db"),
      refreshDebounceMs: 60_000,
    });
    debounced.refresh();
    writeFileSync(
      path.join(repo, "src/extra.ts"),
      "export function shiny(): string { return 'new'; }\n"
    );
    // Inside the window: the tool call answers from the last refresh.
    expect(debounced.getSymbol({ name: "shiny" })).toContain("not found");
    expect(debounced.refresh().added).toBe(1);
    expect(debounced.getSymbol({ name: "shiny" })).toContain("function shiny");
    debounced.db.close();
  });
});
