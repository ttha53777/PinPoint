import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PACKAGE_ROOT } from "../src/version.js";

/**
 * What an MCP client sees: the real CLI over stdio. Read-only tests share one
 * server; a test that breaks the engine starts its own.
 */

let tmp: string;
let repo: string;
let client: Client;
const clients: Client[] = [];

const write = (rel: string, text: string) => {
  mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  writeFileSync(path.join(repo, rel), text);
};

async function connect(home: string): Promise<Client> {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), PINPOINT_HOME: home };
  delete env.PINPOINT_CONFIG; // would replace the fixture's config
  const c = new Client({ name: "test", version: "1" });
  clients.push(c);
  await c.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", path.join(PACKAGE_ROOT, "src", "cli.ts"), "serve", repo],
      cwd: PACKAGE_ROOT,
      env,
      stderr: "ignore",
    })
  );
  return c;
}

/** Calls a tool and checks the reply is a single text block. */
async function call(name: string, args: Record<string, unknown> = {}, c = client) {
  const res = await c.callTool({ name, arguments: args });
  expect(res.content).toEqual([{ type: "text", text: expect.any(String) }]);
  const [block] = res.content as { text: string }[];
  return { text: block!.text, isError: res.isError === true };
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "pinpoint-protocol-"));
  repo = path.join(tmp, "repo");
  write("tsconfig.json", "{}");
  write("src/a.ts", "export function foo() { return 1; }\nexport function bar() { return foo(); }\n");
  write("src/b.ts", 'import { foo } from "./a";\nexport function baz() { return foo(); }\n');
  write("src/events.ts", 'export type Action = "order.paid";\nexport function emit(action: Action) { return action; }\n');
  write("src/services/order.ts", 'import { emit } from "../events";\nexport function pay() { emit("order.paid"); }\n');
  write(
    "pinpoint.config.ts",
    `export default {
  nodes: [
    { type: "export-literal-union", glob: "src/events.ts", kind: "event_action", typeName: "Action" },
    { type: "file", glob: "src/services/*.ts", kind: "service", derive: () => ({ name: "order" }) },
  ],
  edges: [
    { type: "call", callee: "emit", edgeKind: "emits", dst: { argIndex: 0, literal: true, toNodeKind: "event_action" } },
  ],
  boundaries: [{ name: "b must not import a", fromGlob: "src/b.ts", toGlob: "src/a.ts" }],
};
`
  );
  client = await connect(path.join(tmp, "home"));
});

afterAll(async () => {
  for (const c of clients) await c.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("tool discovery", () => {
  // Parameter → JSON Schema type; "!" marks it required.
  const TOOLS: Record<string, Record<string, string>> = {
    search_symbols: { query: "string!", kind: "string", file: "string", exported_only: "boolean", limit: "integer" },
    get_symbol: { name: "string!", file: "string" },
    who_calls: { name: "string!", file: "string", depth: "integer", limit: "integer" },
    what_calls: { name: "string!", file: "string", depth: "integer", limit: "integer" },
    find_references: { name: "string!", file: "string", limit: "integer" },
    get_file_outline: { path: "string!" },
    get_dependencies: { path: "string!", direction: "string", limit: "integer" },
    get_domain_overview: { domain: "string!" },
    trace_event: { action: "string!" },
    check_boundaries: {},
    get_stats: {},
  };

  it("identifies the server and lists every tool with its parameters", async () => {
    expect(client.getServerVersion()?.name).toBe("pinpoint");
    expect(client.getServerCapabilities()).toHaveProperty("tools");

    const { tools } = await client.listTools();
    const listed = tools.map(({ name, inputSchema }) => {
      const props = Object.entries((inputSchema.properties ?? {}) as Record<string, { type: string }>);
      return [name, Object.fromEntries(props.map(([k, p]) => [k, p.type + (inputSchema.required?.includes(k) ? "!" : "")]))];
    });
    expect(Object.fromEntries(listed)).toEqual(TOOLS);
    for (const t of tools) expect(t.description, t.name).toBeTruthy();
  });

  it("publishes the allowed values", async () => {
    const { tools } = await client.listTools();
    const props = (name: string) => tools.find((t) => t.name === name)!.inputSchema.properties;
    expect(props("get_dependencies")).toMatchObject({ direction: { enum: ["in", "out", "both"] } });
    expect(props("who_calls")).toMatchObject({ depth: { minimum: 1 }, limit: { minimum: 1 } });
  });
});

describe("tool invocation", () => {
  it.each<[string, Record<string, unknown>, string]>([
    ["search_symbols", { query: "foo" }, "src/a.ts:1"],
    ["get_symbol", { name: "foo" }, "callers: 2"],
    ["who_calls", { name: "foo", depth: 1, limit: 5 }, "baz"],
    ["what_calls", { name: "bar" }, "foo"],
    ["find_references", { name: "foo" }, "calls (2)"],
    ["get_file_outline", { path: "src/a.ts" }, "function bar"],
    ["get_dependencies", { path: "src/a.ts", direction: "in" }, "src/b.ts"],
    ["get_domain_overview", { domain: "order" }, "events emitted: order.paid"],
    ["trace_event", { action: "order.paid" }, "emitted by: src/services/order.ts:2 pay"],
    ["check_boundaries", {}, "b must not import a: 1 violation(s)"],
    ["get_stats", {}, "service=1"],
  ])("%s answers", async (name, args, expected) => {
    const res = await call(name, args);
    expect(res.text).toContain(expected);
    expect(res.isError).toBe(false);
  });

  it("answers calls made in parallel, each with its own result", async () => {
    const names = ["foo", "bar", "baz", "pay"];
    const answers = await Promise.all(names.map((name) => call("get_symbol", { name })));
    answers.forEach((a, i) => expect(a.text).toContain(`function ${names[i]}`));
  });

  it("lowers a limit or depth over the max instead of rejecting it", async () => {
    const res = await call("who_calls", { name: "foo", depth: 99, limit: 9999 });
    expect(res.isError).toBe(false);
    expect(res.text).toContain("(depth 4)");
  });
});

describe("invalid inputs", () => {
  it.each<[string, string, Record<string, unknown>, string]>([
    ["a missing argument", "who_calls", {}, "name"],
    ["a wrong type", "get_symbol", { name: 5 }, "name"],
    ["a number sent as a string", "search_symbols", { query: "foo", limit: "5" }, "limit"],
    ["a value outside the enum", "get_dependencies", { path: "src/a.ts", direction: "sideways" }, "direction"],
    ["search_symbols limit 0", "search_symbols", { query: "foo", limit: 0 }, "limit"],
    ["who_calls depth 0", "who_calls", { name: "foo", depth: 0 }, "depth"],
    ["who_calls limit -5", "who_calls", { name: "foo", limit: -5 }, "limit"],
    ["what_calls depth 1.5", "what_calls", { name: "bar", depth: 1.5 }, "depth"],
    ["what_calls limit 0", "what_calls", { name: "bar", limit: 0 }, "limit"],
    ["find_references limit -1", "find_references", { name: "foo", limit: -1 }, "limit"],
  ])("rejects %s, naming the parameter", async (_case, name, args, param) => {
    const res = await call(name, args);
    expect(res.isError).toBe(true);
    expect(res.text).toContain(`Invalid arguments for tool ${name}`);
    expect(res.text).toContain(`"${param}"`);
  });

  it("rejects an unknown tool", async () => {
    const res = await call("no_such_tool");
    expect(res.isError).toBe(true);
    expect(res.text).toContain("no_such_tool not found");
  });

  it("still answers after rejecting a call", async () => {
    expect((await call("who_calls")).isError).toBe(true);
    expect((await call("who_calls", { name: "foo" })).text).toContain("bar");
  });
});

describe("error responses", () => {
  // The query was valid and "there isn't one" is the answer, so not an error.
  it.each<[string, Record<string, unknown>, string]>([
    ["get_symbol", { name: "zzzzzz" }, "symbol not found: zzzzzz"],
    ["get_file_outline", { path: "src/zzzzzz.ts" }, "file not indexed: src/zzzzzz.ts"],
    ["search_symbols", { query: '"' }, "no symbols match"],
    ["trace_event", { action: "zzzzzz" }, "event action not found: zzzzzz"],
  ])("%s reports no match as a normal answer", async (name, args, expected) => {
    const res = await call(name, args);
    expect(res.text).toContain(expected);
    expect(res.isError).toBe(false);
  });

  it("returns an engine failure as isError, keeps serving, and recovers", async () => {
    // The index can't be created while its home directory is a plain file.
    const home = path.join(tmp, "blocked-home");
    writeFileSync(home, "");
    const c = await connect(home);

    const failed = await call("get_symbol", { name: "foo" }, c);
    expect(failed.isError).toBe(true);
    expect(failed.text).toMatch(/^error: PinPoint failed to start/);
    expect((await c.listTools()).tools.length).toBeGreaterThan(0);

    rmSync(home);
    const ok = await call("get_symbol", { name: "foo" }, c);
    expect(ok.text).toContain("function foo");
    expect(ok.isError).toBe(false);
  });
});
