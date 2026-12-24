import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { getHeapStatistics } from "node:v8";
import { Worker, type WorkerOptions as WorkerThreadOptions } from "node:worker_threads";
import type { ToolMethod, ToolRequest, WorkerMessage, WorkerOptions } from "./engine-worker.js";

/**
 * How long a tool call waits for its answer before reporting progress
 * instead. Long enough for any ordinary refresh, well short of the timeouts
 * MCP clients put on a call.
 */
const DEFAULT_MAX_WAIT_MS = 10_000;

export interface EngineClientOptions extends WorkerOptions {
  log: (message: string) => void;
  maxWaitMs?: number;
  /** Heap limit for the worker, in MB. Default: this process's own limit. */
  maxHeapMb?: number;
}

interface Pending {
  resolve: (text: string) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

function spawnWorker(options: WorkerThreadOptions): Worker {
  if (!import.meta.url.endsWith(".ts")) {
    return new Worker(new URL("./engine-worker.js", import.meta.url), options);
  }
  // Running from source (npm run dev, tests): tsx's loader isn't inherited by
  // worker threads, so register it there first.
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm/api")).href;
  const entry = new URL("./engine-worker.ts", import.meta.url).href;
  const code = `import(${JSON.stringify(tsx)}).then(({ register }) => { register(); return import(${JSON.stringify(entry)}); });`;
  return new Worker(code, { ...options, eval: true });
}

/** Runs tool calls on an Engine in a worker thread, restarting it if it dies. */
export class EngineClient {
  private worker?: Worker;
  private pending = new Map<number, Pending>();
  private nextId = 0;
  private progress?: { done: number; total: number };

  constructor(private opts: EngineClientOptions) {}

  /** Start the worker, which opens the engine and warms the index. */
  start(): void {
    this.current();
  }

  call(method: ToolMethod, args: object = {}): Promise<string> {
    const worker = this.current();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.settle(id)?.resolve(this.busyText());
      }, this.opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS);
      this.pending.set(id, { resolve, reject, timer });
      worker.ref(); // answer calls in flight even if the client closes stdin
      worker.postMessage({ id, method, args } satisfies ToolRequest);
    });
  }

  async close(): Promise<void> {
    await this.worker?.terminate();
  }

  private settle(id: number): Pending | undefined {
    const p = this.pending.get(id);
    if (!p) return undefined; // already answered with progress
    clearTimeout(p.timer);
    this.pending.delete(id);
    if (this.pending.size === 0) this.worker?.unref();
    return p;
  }

  private busyText(): string {
    const p = this.progress;
    const state = p
      ? `PinPoint is indexing this repo: ${p.done} of ${p.total} files done.`
      : "PinPoint is still working on this.";
    return `${state} No answer yet: try again shortly, or use Grep/Read meanwhile.`;
  }

  private current(): Worker {
    if (this.worker) return this.worker;
    const { repoPath, refreshDebounceMs } = this.opts;
    const worker = spawnWorker({
      workerData: { repoPath, refreshDebounceMs } satisfies WorkerOptions,
      resourceLimits: {
        maxOldGenerationSizeMb: this.opts.maxHeapMb ?? Math.floor(getHeapStatistics().heap_size_limit / 1024 / 1024),
      },
    });
    this.worker = worker;
    worker.on("message", (m: WorkerMessage) => {
      switch (m.type) {
        case "result":
          return this.settle(m.id)?.resolve(m.text);
        case "error":
          return this.settle(m.id)?.reject(new Error(m.message));
        case "progress":
          this.progress = m.progress;
          return;
        case "log":
          return this.opts.log(m.message);
      }
    });
    let reason: string | undefined;
    worker.on("error", (err: Error & { code?: string }) => {
      reason =
        err.code === "ERR_WORKER_OUT_OF_MEMORY"
          ? "ran out of memory. Files indexed so far are kept, and the next call carries on from there. " +
            "If it keeps happening, raise the limit: add --max-old-space-size=4096 before the cli.js path in the args of PinPoint's MCP server entry (`claude mcp get pinpoint` shows where it is)"
          : err.message;
    });
    // Always follows "error". The next call starts a new worker.
    worker.on("exit", (code) => {
      this.worker = undefined;
      this.progress = undefined;
      const message = `PinPoint's index worker stopped: ${reason ?? `exit code ${code}`}`;
      if (reason) this.opts.log(message);
      for (const id of [...this.pending.keys()]) this.settle(id)?.reject(new Error(message));
    });
    worker.unref(); // an idle or warming worker doesn't outlive the client
    return worker;
  }
}
