import { describe, expect, it } from "vitest";
import { IndexProgress } from "../src/cli-progress.js";

function run(isTTY: boolean, steps: [number, number][]): string {
  let text = "";
  const p = new IndexProgress({ isTTY, write: (s) => (text += s) });
  for (const [done, total] of steps) p.update(done, total);
  return text;
}

describe("IndexProgress", () => {
  it("rewrites one line on a terminal and erases it when done", () => {
    expect(run(true, [[0, 300], [200, 300], [300, 300]])).toBe(
      "\r\x1b[Kpinpoint: indexing 0 of 300 files (0%)" +
        "\r\x1b[Kpinpoint: indexing 200 of 300 files (66%)" +
        "\r\x1b[K"
    );
  });

  it("prints a line per quarter elsewhere, with no control characters", () => {
    const steps = Array.from({ length: 11 }, (_, i): [number, number] => [i * 100, 1000]);
    expect(run(false, steps)).toBe(
      [0, 300, 500, 800, 1000].map((n) => `pinpoint: indexing ${n} of 1000 files\n`).join("")
    );
  });

  it("stays quiet elsewhere for a small refresh", () => {
    expect(run(false, [[0, 5], [5, 5]])).toBe("");
  });

  it("clear() only writes when a line is showing", () => {
    let text = "";
    const p = new IndexProgress({ isTTY: true, write: (s) => (text += s) });
    p.clear();
    expect(text).toBe("");
    p.update(0, 10);
    p.clear();
    expect(text.endsWith("\r\x1b[K")).toBe(true);
  });
});
