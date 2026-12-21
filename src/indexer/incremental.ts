import { changedExports, type Store } from "../graph/store.js";
import type { Analyzer, FileAnalysis } from "../types.js";
import { diffAgainstIndex, hashFile, scanRepo, type DiffResult, type ScanOptions } from "./scan.js";
import { fileNodeId } from "../analyzers/typescript/ids.js";
import { deleteMeta, getMeta, setMeta, type Db } from "../graph/db.js";

/** Files analyzed (and augmented), then written, per batch. */
const ANALYZE_BATCH = 100;

/** Set while batch writes are committed but the final edge repair isn't. */
const REPAIR_PENDING = "repair_pending";

/**
 * {path: changed export names} for files written this refresh, kept until
 * their dependents are re-analyzed (so a refresh that dies midway resumes).
 */
const SURFACE_CHANGED = "surface_changed";

type ChangedExports = Record<string, string[]>;

function readChanged(db: Db): ChangedExports {
  const raw = getMeta(db, SURFACE_CHANGED);
  return raw ? (JSON.parse(raw) as ChangedExports) : {};
}

export interface RefreshSummary {
  added: number;
  changed: number;
  deleted: number;
  /** Unchanged files re-analyzed because something they import changed its exports. */
  dependents: number;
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
    const toAnalyze = new Set([...diff.added, ...diff.changed]);

    if (toAnalyze.size === 0 && diff.deleted.length === 0) {
      for (const f of diff.touched) this.store.touchFile(f.path, f.mtimeMs, f.size);
      // A previous refresh that died before re-analyzing dependents or
      // finishing the final edge repair left the graph stale; finish now.
      if (!getMeta(this.store.db, SURFACE_CHANGED) && !getMeta(this.store.db, REPAIR_PENDING)) {
        return { added: 0, changed: 0, deleted: 0, dependents: 0, resolvedEdges: 0, danglingEdges: 0, ms: performance.now() - t0 };
      }
    } else {
      for (const a of this.analyzers) a.onFilesChanged(diff.changed, diff.added, diff.deleted);
    }

    this.store.transaction(() => {
      setMeta(this.store.db, REPAIR_PENDING, "1");
      for (const p of diff.deleted) this.store.deleteFile(p);
      for (const f of diff.touched) this.store.touchFile(f.path, f.mtimeMs, f.size);
    });

    let repair = { resolved: 0, dangling: 0 };
    let dependents: string[] = [];
    try {
      // Sorted so files sharing a directory (and so a sub-project) are batched together.
      this.analyzeAndWrite([...toAnalyze].sort(), diff);
      repair = this.store.transaction(() => this.repair());

      // Files whose exports changed: an importer analyzed before a name it
      // imports existed (or before it moved behind a re-export) has no edge,
      // or a dangling one, for it. Edge repair can't fix that: re-analyze
      // those importers.
      dependents = this.dependentsOf(readChanged(this.store.db), diff.added, toAnalyze);
      if (dependents.length > 0) {
        this.analyzeAndWrite(dependents, diff);
        repair = this.store.transaction(() => this.repair());
      }
      deleteMeta(this.store.db, SURFACE_CHANGED);
    } finally {
      for (const a of this.analyzers) a.finishRefresh?.();
    }

    return {
      added: diff.added.length,
      changed: diff.changed.length,
      deleted: diff.deleted.length,
      dependents: dependents.length,
      resolvedEdges: repair.resolved,
      danglingEdges: repair.dangling,
      ms: performance.now() - t0,
    };
  }

  /**
   * Analyze outside the write transaction (checker work dominates), then
   * write each batch in its own transaction so its analyses can be freed
   * instead of all being held until the end. A refresh that dies midway
   * keeps the batches it finished: they're stored with their new hashes, so
   * the next refresh only redoes the rest (and the export-surface changes
   * they recorded). Batches run convention extractors while the files'
   * project is still loaded: analyzers hold one nested tsconfig project at a
   * time.
   */
  private analyzeAndWrite(paths: string[], diff: DiffResult): void {
    for (let i = 0; i < paths.length; i += ANALYZE_BATCH) {
      const batch = paths.slice(i, i + ANALYZE_BATCH);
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
        const changed: ChangedExports = {};
        for (const [p, analysis] of batchResults) {
          const scannedFile = diff.scanned.get(p);
          if (!scannedFile) continue;
          const hash = diff.hashes.get(p) ?? hashFile(this.repoRoot, p);
          const prevId = this.store.fileId(p);
          const before = prevId === undefined ? undefined : this.store.exportSurface(prevId);
          const fileId = this.store.upsertFile(p, hash, scannedFile.mtimeMs, scannedFile.size);
          this.store.clearFileContent(fileId);
          this.store.insertAnalysis(fileId, analysis);
          if (before === undefined) continue;
          const names = changedExports(before, this.store.exportSurface(fileId));
          if (names.length > 0) changed[p] = names;
        }
        if (Object.keys(changed).length > 0) {
          const merged = readChanged(this.store.db);
          for (const [p, names] of Object.entries(changed)) {
            merged[p] = [...new Set([...(merged[p] ?? []), ...names])];
          }
          setMeta(this.store.db, SURFACE_CHANGED, JSON.stringify(merged));
        }
      });
    }
  }

  /**
   * Files that import a changed export by name or namespace (directly, or
   * through re-exporting barrels) and don't already use it through a
   * resolved edge, minus files already analyzed this refresh.
   * For newly added files, also files whose relative import of them failed
   * to resolve before they existed.
   */
  private dependentsOf(changed: ChangedExports, added: string[], done: Set<string>): string[] {
    const out = new Set<string>();
    const seen = new Set<string>();
    const frontier = Object.entries(changed).map(([file, names]) => ({ file, names: new Set(names) }));
    while (frontier.length > 0) {
      const { file, names } = frontier.pop()!;
      const key = `${file}|${[...names].sort().join(",")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      for (const imp of this.store.importersOfFile(file)) {
        const star = imp.names.length === 0 || names.has("*");
        const hits = star
          ? names
          : new Set(imp.names.filter((n) => names.has(n) || n.startsWith("* as ")));
        if (hits.size === 0) continue;
        // A barrel re-exporting a changed name passes the change on to its
        // importers; its own file-level edge needs nothing.
        if (imp.kind === "exports_from") frontier.push({ file: imp.path, names: star ? names : hits });
        else if (!done.has(imp.path) && this.store.needsRelink(imp.path, [...hits])) out.add(imp.path);
      }
    }
    for (const importer of this.store.unresolvedRelativeImportersOf(added)) {
      if (!done.has(importer)) out.add(importer);
    }
    return [...out].sort();
  }

  private repair(): { resolved: number; dangling: number } {
    const result = this.store.repairEdges();
    setMeta(this.store.db, "last_index", String(Date.now()));
    deleteMeta(this.store.db, REPAIR_PENDING);
    return result;
  }
}
