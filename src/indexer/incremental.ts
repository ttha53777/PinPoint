import type { Store } from "../graph/store.js";
import type { Analyzer, FileAnalysis } from "../types.js";
import { diffAgainstIndex, hashFile, scanRepo, type ScanOptions } from "./scan.js";
import { fileNodeId } from "../analyzers/typescript/ids.js";
import { setMeta } from "../graph/db.js";

/** Files analyzed (and augmented) per batch. */
const ANALYZE_BATCH = 100;

export interface RefreshSummary {
  added: number;
  changed: number;
  deleted: number;
  resolvedEdges: number;
  danglingEdges: number;
  ms: number;
}

/** Hook for the convention layer (M3): augment a file's analysis in the same pass. */
export type AnalysisAugmenter = (relPath: string, analysis: FileAnalysis) => void;

export class Indexer {
  constructor(
    private repoRoot: string,
    private store: Store,
    private analyzers: Analyzer[],
    private scanOptions: ScanOptions = {},
    private augment?: AnalysisAugmenter
  ) {}

  /**
   * Lazy incremental refresh: detect changed files (mtime/size fast path,
   * content hash to confirm), reindex only those, repair cross-file edges.
   * Called at the start of every MCP tool invocation.
   */
  refresh(): RefreshSummary {
    const t0 = performance.now();
    const scanned = scanRepo(this.repoRoot, this.scanOptions);
    const indexed = this.store.allFiles();
    const diff = diffAgainstIndex(this.repoRoot, scanned, indexed);
    // Sorted so files sharing a directory (and so a sub-project) are batched together.
    const toAnalyze = [...diff.added, ...diff.changed].sort();

    if (toAnalyze.length === 0 && diff.deleted.length === 0) {
      for (const f of diff.touched) this.store.touchFile(f.path, f.mtimeMs, f.size);
      return {
        added: 0,
        changed: 0,
        deleted: 0,
        resolvedEdges: 0,
        danglingEdges: 0,
        ms: performance.now() - t0,
      };
    }

    for (const a of this.analyzers) a.onFilesChanged(diff.changed, diff.added, diff.deleted);

    // Analyze outside the write transaction (checker work dominates), write
    // inside. Batches run convention extractors while the files' project is
    // still loaded: analyzers hold one nested tsconfig project at a time.
    const results = new Map<string, FileAnalysis>();
    for (let i = 0; i < toAnalyze.length; i += ANALYZE_BATCH) {
      const batch = toAnalyze.slice(i, i + ANALYZE_BATCH);
      const batchResults = new Map<string, FileAnalysis>();
      for (const a of this.analyzers) {
        const mine = batch.filter((p) => a.handles(p) && !batchResults.has(p));
        if (mine.length === 0) continue;
        for (const [p, analysis] of a.analyze(mine)) batchResults.set(p, analysis);
      }
      for (const p of batch) {
        if (!batchResults.has(p)) {
          // No analyzer claims it: bare file node so it's still searchable by path.
          batchResults.set(p, {
            nodes: [{ id: fileNodeId(p), kind: "file", name: p, filePath: p }],
            edges: [],
          });
        }
      }
      if (this.augment) {
        for (const [p, analysis] of batchResults) this.augment(p, analysis);
      }
      for (const [p, analysis] of batchResults) results.set(p, analysis);
    }

    let repair = { resolved: 0, dangling: 0 };
    this.store.transaction(() => {
      for (const p of diff.deleted) this.store.deleteFile(p);
      for (const f of diff.touched) this.store.touchFile(f.path, f.mtimeMs, f.size);
      for (const [p, analysis] of results) {
        const scannedFile = diff.scanned.get(p);
        if (!scannedFile) continue;
        const hash = diff.hashes.get(p) ?? hashFile(this.repoRoot, p);
        const fileId = this.store.upsertFile(p, hash, scannedFile.mtimeMs, scannedFile.size);
        this.store.clearFileContent(fileId, p);
        this.store.insertAnalysis(fileId, analysis);
      }
      repair = this.store.repairEdges();
      setMeta(this.store.db, "last_index", String(Date.now()));
    });
    for (const a of this.analyzers) a.finishRefresh?.();

    return {
      added: diff.added.length,
      changed: diff.changed.length,
      deleted: diff.deleted.length,
      resolvedEdges: repair.resolved,
      danglingEdges: repair.dangling,
      ms: performance.now() - t0,
    };
  }
}
