import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Engine } from "../src/engine.js";

const FIXTURE = path.join(__dirname, "fixtures", "tiny-repo");

let tmp: string;
let engine: Engine;

beforeAll(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "pinpoint-resolution-"));
  cpSync(FIXTURE, path.join(tmp, "repo"), { recursive: true });
  engine = Engine.open(path.join(tmp, "repo"), { dbPath: path.join(tmp, "index.db") });
  engine.refresh();
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("module resolution", () => {
  it("omits return types it can only infer as any", () => {
    // Card returns JSX; with no React typings in the fixture that infers as any.
    expect(engine.getSymbol({ name: "Card" })).toContain("src/Card.tsx:1 component Card () exported");
  });

  it("analyzes a nested tsconfig project with its own path aliases", () => {
    const out = engine.whoCalls({ name: "useTheme" });
    expect(out).toContain("mobile/src/Screen.tsx");
    expect(out).not.toContain("~"); // resolved via the checker, not a name guess
  });

  it("resolves calls from a nested project into the root project", () => {
    expect(engine.whoCalls({ name: "add" })).toContain("component Screen");
  });

  it("does not guess targets for method calls on third-party objects", () => {
    // browser.close() on an untyped playwright object must not link to src/session.ts#close.
    expect(engine.whoCalls({ name: "close" })).toBe("callers of close: none");
  });
});
