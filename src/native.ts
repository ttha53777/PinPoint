import Database from "better-sqlite3";
import { PACKAGE_ROOT } from "./version.js";

/** Node.js major version for each native-module ABI (process.versions.modules). */
const ABI_TO_NODE: Record<string, string> = {
  "108": "18",
  "115": "20",
  "127": "22",
  "131": "23",
  "137": "24",
  "141": "25",
  "147": "26",
};

const nodeFor = (abi: string) => (ABI_TO_NODE[abi] ? `Node.js ${ABI_TO_NODE[abi]}` : `ABI ${abi}`);

/**
 * A startup error as the user should see it. better-sqlite3 is a native
 * module built for one Node.js version; running PinPoint under another (a
 * different `node` first on PATH) fails with a raw dlopen error that doesn't
 * say what to do.
 */
export function explainStartupError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const abi = /NODE_MODULE_VERSION (\d+)[\s\S]*NODE_MODULE_VERSION (\d+)/.exec(msg);
  if (abi) {
    const [, builtFor, running] = abi;
    return [
      `can't load the SQLite module: it was built for ${nodeFor(builtFor!)}, ` +
        `but PinPoint is running on Node.js ${process.versions.node} (${nodeFor(running!)}) at ${process.execPath}.`,
      "Fix either way:",
      `  - rebuild it for this Node: cd ${PACKAGE_ROOT} && npm rebuild better-sqlite3`,
      `  - or run PinPoint with the ${nodeFor(builtFor!)} binary: put its absolute path in the MCP server entry's ` +
        `"command" (running \`pinpoint init\` with that Node does this)`,
    ].join("\n");
  }
  if (/Could not locate the bindings file|better_sqlite3\.node/.test(msg)) {
    return [
      `can't load the SQLite module (better-sqlite3 isn't built): ${msg.split("\n")[0]}`,
      `Fix: cd ${PACKAGE_ROOT} && npm rebuild better-sqlite3`,
    ].join("\n");
  }
  return msg;
}

/**
 * Opens on first use and keeps the result. A failure is thrown (with the
 * reason) but not kept, so the next call tries again.
 */
export function openOnDemand<T>(open: () => T): () => T {
  let opened: { value: T } | undefined;
  return () => {
    try {
      opened ??= { value: open() };
    } catch (err) {
      throw new Error(`PinPoint failed to start: ${explainStartupError(err)}`);
    }
    return opened.value;
  };
}

/** Throws (with the explained message) if the SQLite module can't load. */
export function checkNativeModule(): void {
  try {
    new Database(":memory:").close();
  } catch (err) {
    throw new Error(explainStartupError(err));
  }
}
