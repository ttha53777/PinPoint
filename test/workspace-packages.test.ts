import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Engine } from "../src/engine.js";

let tmp: string;
let repo: string;
let engine: Engine;

function write(root: string, files: Record<string, string>) {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    writeFileSync(path.join(root, f), text);
  }
}

function link(target: string, at: string) {
  mkdirSync(path.dirname(at), { recursive: true });
  symlinkSync(target, at, "dir");
}

beforeAll(() => {
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "pinpoint-workspace-")));
  const real = path.join(tmp, "real-repo");
  // The way npm, pnpm and yarn install a workspace: node_modules/<name> is a
  // symlink to the package's folder in the repo.
  write(real, {
    "tsconfig.json": `{"compilerOptions":{"module":"ESNext","moduleResolution":"bundler","customConditions":["source"]}}`,
    "packages/core/package.json": `{"name":"@acme/core","exports":{".":{"source":"./src/index.ts","default":"./dist/index.js"}}}`,
    "packages/core/src/index.ts": `export * from "./save";\n`,
    "packages/core/src/save.ts": `export function save(id: string) { return id; }\nexport class Store { put(x: string) { return x; } }\n`,
    "packages/app/package.json": `{"name":"@acme/app"}`,
    "packages/app/tsconfig.json": `{"extends":"../../tsconfig.json"}`,
    "packages/app/src/nested.ts": `import { save } from "@acme/core";\nexport function fromNested() { return save("a"); }\n`,
    "scripts/root.ts": `import { save, Store } from "@acme/core";\nexport function fromRoot() { return save(new Store().put("b")); }\n`,
    "scripts/other.ts": `import { outside } from "outside";\nexport function usesOutside() { return outside(); }\n`,
  });
  write(path.join(tmp, "outside"), {
    "package.json": `{"name":"outside","types":"index.ts"}`,
    "index.ts": `export function outside() { return 1; }\n`,
  });
  link(path.join(real, "packages/core"), path.join(real, "packages/app/node_modules/@acme/core"));
  link(path.join(real, "packages/core"), path.join(real, "node_modules/@acme/core"));
  link(path.join(tmp, "outside"), path.join(real, "node_modules/outside"));

  // Opened through a symlink: TypeScript reports packages by their real path.
  repo = path.join(tmp, "repo");
  symlinkSync(real, repo, "dir");
  engine = Engine.open(repo, { dbPath: path.join(tmp, "index.db") });
  engine.refresh();
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("workspace packages linked through node_modules", () => {
  it("links calls into another package of the repo", () => {
    const out = engine.whoCalls({ name: "save" });
    expect(out).toContain("function fromRoot");
    expect(out).toContain("function fromNested");
    expect(out).not.toContain("~");
  });

  it("resolves methods of a class from another package", () => {
    expect(engine.whoCalls({ name: "Store.put" })).toContain("function fromRoot");
  });

  it("lists importers from other packages", () => {
    const out = engine.dependencies({ path: "packages/core/src/index.ts", direction: "in" });
    expect(out).toContain("packages/app/src/nested.ts");
    expect(out).toContain("scripts/root.ts");
  });

  it("keeps the links when a file on either side is edited", () => {
    write(repo, {
      "packages/core/src/save.ts": `// moved down\n\nexport function save(id: string) { return id + "!"; }\nexport class Store { put(x: string) { return x; } }\n`,
    });
    expect(engine.refresh().changed).toBe(1);
    write(repo, {
      "packages/app/src/nested.ts": `import { save } from "@acme/core";\nexport function renamed() { return save("a"); }\n`,
    });
    engine.refresh();
    const out = engine.whoCalls({ name: "save" });
    expect(out).toContain("function fromRoot");
    expect(out).toContain("function renamed");
  });

  it("still treats a package linked from outside the repo as external", () => {
    expect(engine.dependencies({ path: "scripts/other.ts", direction: "out" })).toMatch(/external:.*outside/);
  });
});
