import { describe, expect, it } from "vitest";
import { explainStartupError } from "../src/native.js";

describe("explainStartupError", () => {
  it("explains a native module built for another Node.js", () => {
    const err = new Error(
      "The module '/x/better_sqlite3.node'\nwas compiled against a different Node.js version using\n" +
        "NODE_MODULE_VERSION 115. This version of Node.js requires\nNODE_MODULE_VERSION 147. Please try re-compiling"
    );
    const msg = explainStartupError(err);
    expect(msg).toContain("built for Node.js 20");
    expect(msg).toContain("(Node.js 26)");
    expect(msg).toContain("npm rebuild better-sqlite3");
  });

  it("passes other errors through", () => {
    expect(explainStartupError(new Error("disk full"))).toBe("disk full");
  });
});
