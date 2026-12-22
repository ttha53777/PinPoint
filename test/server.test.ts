import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EngineClient, type EngineClientOptions } from "../src/engine-client.js";
import { PACKAGE_ROOT } from "../src/version.js";

let tmp: string;
let repo: string;
let home: string | undefined;
let logs: string[];
const clients: { close(): Promise<void> }[] = [];

const write = (rel: string, text: string) => {
  mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  writeFileSync(path.join(repo, rel), text);
};
const engine = (opts: Partial<EngineClientOptions> = {}) => {
  const c = new EngineClient({ repoPath: repo, refreshDebounceMs: 0, log: (m) => logs.push(m), ...opts });
  clients.push(c);
  return c;
};

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "pinpoint-server-"));
  repo = path.join(tmp, "repo");
  logs = [];
  home = process.env.PINPOINT_HOME;
  process.env.PINPOINT_HOME = path.join(tmp, "home");
  write("tsconfig.json", "{}");
  write("src/a.ts", "export function foo() { return 1; }\nexport function bar() { return foo(); }\n");
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  if (home === undefined) delete process.env.PINPOINT_HOME;
  else process.env.PINPOINT_HOME = home;
  rmSync(tmp, { recursive: true, force: true });
});

describe("engine worker", () => {
  it("answers calls, and passes errors through", async () => {
    const c = engine();
    expect(await c.call("whoCalls", { name: "foo" })).toContain("bar");
    await expect(c.call("whoCalls", {})).rejects.toThrow();
    expect(await c.call("getSymbol", { name: "bar" })).toContain("function bar");
  });

  it("reports progress when indexing outlasts the wait, then answers", async () => {
    for (let i = 0; i < 1500; i++) write(`src/f${i}.ts`, `export function fn${i}(x: number) { return x + ${i}; }\n`);
    const c = engine({ maxWaitMs: 100 });
    const t0 = performance.now();
    const first = await c.call("getSymbol", { name: "fn7" });
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(first).toContain("No answer yet");
    let answer = first;
    const seen = new Set<string>();
    while (answer.includes("No answer yet")) {
      seen.add(answer);
      answer = await c.call("getSymbol", { name: "fn7" });
    }
    expect(answer).toContain("function fn7");
    expect([...seen].join("\n")).toMatch(/indexing this repo: \d+ of 1502 files done/);
  });

  it("survives the worker running out of memory, and starts a new one", async () => {
    const opts: Partial<EngineClientOptions> = { maxHeapMb: 12 };
    const c = engine(opts);
    await expect(c.call("getSymbol", { name: "foo" })).rejects.toThrow(/ran out of memory/);
    (c as unknown as { opts: Partial<EngineClientOptions> }).opts.maxHeapMb = undefined;
    expect(await c.call("getSymbol", { name: "foo" })).toContain("function foo");
  });
});

it("serves MCP over stdio and exits when the client goes away", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", path.join(PACKAGE_ROOT, "src", "cli.ts"), "serve", repo],
    cwd: PACKAGE_ROOT,
    env: { ...(process.env as Record<string, string>) },
    stderr: "ignore",
  });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
  expect((await client.listTools()).tools).toHaveLength(11);
  const res = await client.callTool({ name: "who_calls", arguments: { name: "foo" } });
  expect(JSON.stringify(res.content)).toContain("bar");
  const { pid } = transport;
  await client.close();
  expect(() => process.kill(pid!, 0)).toThrow(); // gone
});
