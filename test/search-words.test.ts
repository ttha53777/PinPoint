import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Engine } from "../src/engine.js";
import { nameWords } from "../src/graph/store.js";

describe("nameWords", () => {
  it.each([
    ["recordAttendance", "record Attendance"],
    ["AttendanceRecord", "Attendance Record"],
    ["parseHTTPResponse", "parse HTTP Response"],
    ["MAX_RETRY_COUNT", "MAX RETRY COUNT"],
    ["user_id", "user id"],
    ["sha1Hash", "sha1 Hash"],
    ["OAuthClient", "O Auth Client OAuth"],
    ["$store", "store"],
    ["refresh", ""],
    ["HTTP", ""],
    ["_", ""],
  ])("%s", (name, words) => expect(nameWords(name)).toBe(words));
});

describe("search_symbols by the words in a name", () => {
  let tmp: string;
  let file: string;
  let e: Engine;
  const search = (query: string) => e.searchSymbols({ query }).split("\n");

  beforeAll(() => {
    tmp = mkdtempSync(path.join(tmpdir(), "pinpoint-words-"));
    const repo = path.join(tmp, "repo");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "tsconfig.json"), "{}");
    file = path.join(repo, "src/a.ts");
    writeFileSync(
      file,
      [
        "/** Nothing to do with attendance. */",
        "export function mention() {}",
        "export function recordAttendance(id: string) { return id; }",
        "export const MAX_RETRY_COUNT = 3;",
        "export class OAuthClient {}",
        "export function attendance() {}",
        "",
      ].join("\n")
    );
    e = Engine.open(repo, { dbPath: path.join(tmp, "index.db") });
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it("finds camelCase and snake_case names, in any word order", () => {
    for (const q of ["attendance record", "record", "recordAttendance", "recordAtt*", "attend* AND rec*"]) {
      expect(search(q), q).toEqual([expect.stringContaining("function recordAttendance")]);
    }
    expect(search("retry")).toEqual([expect.stringContaining("const MAX_RETRY_COUNT")]);
    expect(search("oauth")).toEqual([expect.stringContaining("class OAuthClient")]);
  });

  it("ranks the whole name, then part of a name, then a mention", () => {
    expect(search("attendance").map((l) => l.split(" ")[2])).toEqual(["attendance", "recordAttendance", "mention"]);
  });

  it("ranks files below symbols, and finds camelCase file names", () => {
    writeFileSync(path.join(path.dirname(file), "attendance.ts"), "export const x = 1;\n");
    writeFileSync(path.join(path.dirname(file), "useDuesList.ts"), "export const y = 1;\n");
    const lines = search("attendance");
    expect(lines.slice(0, 2).map((l) => l.split(" ")[2])).toEqual(["attendance", "recordAttendance"]);
    expect(lines).toContain("src/attendance.ts file src/attendance.ts");
    expect(search("dues")).toEqual(["src/useDuesList.ts file src/useDuesList.ts"]);
  });

  it("drops the words of a renamed symbol", () => {
    writeFileSync(file, "export function trackPresence() {}\n");
    expect(search("record")[0]).toContain("no symbols match");
    expect(search("presence")).toEqual([expect.stringContaining("function trackPresence")]);
  });
});
