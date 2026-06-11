/**
 * Integration test against the real figurints repo.
 * Run with: FIGURINTS=1 npx vitest run test/figurints.integration.test.ts
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Engine } from "../src/engine.js";

const REPO = "/Users/thalhat/figurints";
const enabled = process.env.FIGURINTS === "1" && existsSync(REPO);

describe.skipIf(!enabled)("figurints integration", () => {
  let tmp: string;
  let engine: Engine;

  beforeAll(() => {
    tmp = mkdtempSync(path.join(tmpdir(), "pinpoint-fig-"));
    process.env.PINPOINT_CONFIG = path.join(__dirname, "..", "examples", "pinpoint.config.figurints.ts");
    engine = Engine.open(REPO, { dbPath: path.join(tmp, "index.db") });
    const s = engine.refresh();
    expect(s.ms).toBeLessThan(60_000);
  });

  afterAll(() => {
    delete process.env.PINPOINT_CONFIG;
    rmSync(tmp, { recursive: true, force: true });
  });

  it("indexes the expected convention nodes", () => {
    expect(engine.queries.nodesByKind("prisma_model").length).toBe(29);
    expect(engine.queries.nodesByKind("service").length).toBe(21);
    expect(engine.queries.nodesByKind("route").length).toBeGreaterThan(50);
    expect(engine.queries.nodesByKind("event_action").length).toBeGreaterThan(40);
    expect(engine.queries.nodesByKind("permission").length).toBeGreaterThan(5);
  });

  it("finds the attendance route with its permission", () => {
    const out = engine.searchSymbols({ query: '"api/attendance"', kind: "route" });
    expect(out).toContain("POST /api/attendance");
    const overview = engine.domainOverview({ domain: "attendance" });
    expect(overview).toContain("POST /api/attendance (MANAGE_ATTENDANCE)");
    expect(overview).toContain("recordAttendance");
    expect(overview).toContain("AttendanceRecord");
  });

  it("traces attendance.recorded from emitter to handler", () => {
    const out = engine.traceEvent({ action: "attendance.recorded" });
    expect(out).toContain("emitted by: lib/services/attendance-service.ts");
    expect(out).toContain("handled by: lib/events/handlers/recalc-attendance.ts");
  });

  it("agrees with CI lint: no service→service imports", () => {
    const out = engine.checkBoundaries();
    expect(out).toContain("services must not import other services: OK");
  });

  it("resolves route → service call edges", () => {
    const out = engine.whoCalls({ name: "recordAttendance" });
    expect(out).toContain("app/api/attendance/route.ts");
  });

  it("incremental no-op refresh is fast", () => {
    const s = engine.refresh();
    expect(s.added + s.changed + s.deleted).toBe(0);
    expect(s.ms).toBeLessThan(2_000);
  });
});
