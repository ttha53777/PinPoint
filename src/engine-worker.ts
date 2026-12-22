import { parentPort, workerData } from "node:worker_threads";
import { Engine } from "./engine.js";
import { openOnDemand } from "./native.js";

/** Engine methods that answer an MCP tool call. */
export type ToolMethod =
  | "searchSymbols"
  | "getSymbol"
  | "whoCalls"
  | "whatCalls"
  | "findReferences"
  | "fileOutline"
  | "dependencies"
  | "domainOverview"
  | "traceEvent"
  | "checkBoundaries"
  | "stats";

export interface WorkerOptions {
  repoPath: string;
  refreshDebounceMs: number;
}

export interface ToolRequest {
  id: number;
  method: ToolMethod;
  args: object;
}

export type WorkerMessage =
  | { type: "result"; id: number; text: string }
  | { type: "error"; id: number; message: string }
  /** Files analyzed so far in the running refresh; undefined once it's over. */
  | { type: "progress"; progress?: { done: number; total: number } }
  | { type: "log"; message: string };

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Runs the engine off the main thread. Indexing is synchronous and takes
 * tens of seconds on a large repo; on the main thread it would block every
 * MCP message, down to ping and tools/list.
 */
if (parentPort) {
  const port = parentPort;
  const { repoPath, refreshDebounceMs } = workerData as WorkerOptions;
  const send = (m: WorkerMessage) => port.postMessage(m);
  const log = (message: string) => send({ type: "log", message });

  // If the engine can't open (most often: the native SQLite module was built
  // for another Node.js), calls are answered with the reason, and each one
  // retries in case it was temporary (a locked database).
  const engine = openOnDemand(() =>
    Engine.open(repoPath, {
      refreshDebounceMs,
      onProgress: (done, total) => send({ type: "progress", progress: done < total ? { done, total } : undefined }),
    })
  );

  port.on("message", ({ id, method, args }: ToolRequest) => {
    try {
      const e = engine() as unknown as Record<ToolMethod, (args: object) => string>;
      send({ type: "result", id, text: e[method](args) });
    } catch (err) {
      send({ type: "progress" });
      send({ type: "error", id, message: errorText(err) });
    }
  });

  // Warm the index right away so the first tool call is fast.
  let opened: Engine | undefined;
  try {
    opened = engine();
    log(`serving ${opened.repoRoot}`);
  } catch (err) {
    log(errorText(err));
  }
  if (opened) {
    try {
      const s = opened.refresh();
      log(`index warm (+${s.added} ~${s.changed} -${s.deleted}) in ${s.ms.toFixed(0)}ms`);
    } catch (err) {
      send({ type: "progress" });
      log(`warm index failed: ${errorText(err)}`);
    }
  }
}
