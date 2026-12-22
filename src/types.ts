/** A graph node produced by an analyzer or convention extractor for one file. */
export interface NodeRec {
  id: string;
  kind: string;
  name: string;
  /** Repo-relative posix path of the file this node was extracted from. */
  filePath: string;
  container?: string;
  startLine?: number;
  endLine?: number;
  exported?: boolean;
  signature?: string;
  doc?: string;
  meta?: Record<string, unknown>;
}

/** A graph edge. `dst` is filled by the resolver; analyzers set `dstKey`. */
export interface EdgeRec {
  src: string;
  dst?: string;
  /**
   * Symbolic target key, resolvable after all files are indexed:
   *   "<relpath>#<name>" or "<relpath>#<Container>.<name>"  — symbol in a repo file
   *   "file:<relpath>"                                       — a repo file
   *   "pkg:<package-name>"                                   — external package (never resolves)
   *   "<kind>:<name>"                                        — convention node (e.g. "event_action:excuse.approved")
   */
  dstKey?: string;
  kind: string;
  /** Repo-relative path of the file containing the reference (provenance). */
  filePath: string;
  line?: number;
  confidence?: "high" | "name";
  meta?: Record<string, unknown>;
}

export interface FileAnalysis {
  nodes: NodeRec[];
  edges: EdgeRec[];
}

/** A language analyzer. The indexer batches calls so analyzers can amortize parsing. */
export interface Analyzer {
  name: string;
  handles(relPath: string): boolean;
  /** Sync internal state with file changes before analyze() is called. */
  onFilesChanged(changed: string[], added: string[], deleted: string[]): void;
  /** Analyze the given files (all satisfy handles()). Keyed by relPath. */
  analyze(relPaths: string[]): Map<string, FileAnalysis>;
  /**
   * Fingerprint of the effective settings a config file (e.g. tsconfig.json)
   * gives this analyzer; files under it are re-analyzed when it changes.
   */
  configFingerprint?(relPath: string): string;
  /** Drop all cached project state (compiler options changed); rebuild lazily. */
  reset?(): void;
  /** Called once a refresh has been written; drop anything only that refresh needed. */
  finishRefresh?(): void;
  /** Called before each batch: free loaded projects if the process is short of heap. */
  releaseIfLarge?(): void;
}

export interface ScannedFile {
  path: string;
  mtimeMs: number;
  size: number;
}
