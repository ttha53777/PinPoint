import type { Store } from "../graph/store.js";
import type { Analyzer, FileAnalysis } from "../types.js";
import { diffAgainstIndex, hashFile, scanRepo, type ScanOptions } from "./scan.js";
import { fileNodeId } from "../analyzers/typescript/ids.js";
import { deleteMeta, getMeta, setMeta } from "../graph/db.js";

/** Files analyzed (and augmented), then written, per batch. */
const ANALYZE_BATCH = 100;

/** Set while batch writes are committed but the final edge repair isn't. */
const REPAIR_PENDING = "repair_pending";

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
      // A previous refresh that died between its batch writes and the final
      // edge repair left edges unresolved; finish that repair now.
      const repair = getMeta(this.store.db, REPAIR_PENDING)
        ? this.store.transaction(() => this.repair())
        : { resolved: 0, dangling: 0 };
      return {
        added: 0,
        changed: 0,
        deleted: 0,
        resolvedEdges: repair.resolved,
        danglingEdges: repair.dangling,
        ms: performance.now() - t0,
      };
    }

    for (const a of this.analyzers) a.onFilesChanged(diff.changed, diff.added, diff.deleted);

    this.store.transaction(() => {
      setMeta(this.store.db, REPAIR_PENDING, "1");
      for (const p of diff.deleted) this.store.deleteFile(p);
      for (const f of diff.touched) this.store.touchFile(f.path, f.mtimeMs, f.size);
    });

    // Analyze outside the write transaction (checker work dominates), then
    // write each batch in its own transaction so its analyses can be freed
    // instead of all being held until the end. A refresh that dies midway
    // keeps the batches it finished: they're stored with their new hashes, so
    // the next refresh only redoes the rest. Batches run convention extractors
    // while the files' project is still loaded: analyzers hold one nested
    // tsconfig project at a time.
    let repair = { resolved: 0, dangling: 0 };
    try {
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
        this.store.transaction(() => {
          for (const [p, analysis] of batchResults) {
            const scannedFile = diff.scanned.get(p);
            if (!scannedFile) continue;
            const hash = diff.hashes.get(p) ?? hashFile(this.repoRoot, p);
            const fileId = this.store.upsertFile(p, hash, scannedFile.mtimeMs, scannedFile.size);
            this.store.clearFileContent(fileId);
            this.store.insertAnalysis(fileId, analysis);
          }
        });
      }

      // Cross-file edges resolve only once every batch is in.
      repair = this.store.transaction(() => this.repair());
    } finally {
      for (const a of this.analyzers) a.finishRefresh?.();
    }

    return {
      added: diff.added.length,
      changed: diff.changed.length,
      deleted: diff.deleted.length,
      resolvedEdges: repair.resolved,
      danglingEdges: repair.dangling,
      ms: performance.now() - t0,
    };
  }

  private repair(): { resolved: number; dangling: number } {
    const result = this.store.repairEdges();
    setMeta(this.store.db, "last_index", String(Date.now()));
    deleteMeta(this.store.db, REPAIR_PENDING);
    return result;
  }
}
