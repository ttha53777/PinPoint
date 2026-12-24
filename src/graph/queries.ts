import type { Db } from "./db.js";
import { getMeta, stmt } from "./db.js";

export interface NodeRow {
  id: string;
  kind: string;
  name: string;
  path: string;
  container: string | null;
  start_line: number | null;
  end_line: number | null;
  exported: number;
  signature: string | null;
  doc: string | null;
  meta: string | null;
}

export interface EdgeRow {
  src: string;
  dst: string | null;
  dst_key: string | null;
  kind: string;
  line: number | null;
  confidence: string;
  meta: string | null;
}

/**
 * Edge kinds that mean "src invokes dst": the call graph that who_calls and
 * what_calls walk. JSX rendering and `new` are calls in every way that
 * matters for blast radius.
 */
export const CALL_KINDS = ["calls", "renders", "instantiates"] as const;

/** Every edge kind that means "src uses dst" (find_references). */
export const USAGE_KINDS = [...CALL_KINDS, "references"] as const;

const NODE_SELECT = `SELECT n.id, n.kind, n.name, f.path AS path, n.container,
  n.start_line, n.end_line, n.exported, n.signature, n.doc, n.meta
  FROM nodes n JOIN files f ON n.file_id = f.id`;

/**
 * Search ranking: a hit on the whole name beats one on a part of it, and both
 * beat a mention. Columns: node_id, name, signature, doc, path, words.
 */
const SEARCH_RANK = "bm25(0, 10, 1, 1, 1, 5)";

export class Queries {
  constructor(readonly db: Db) {}

  searchSymbols(opts: {
    query: string;
    kind?: string;
    file?: string;
    exportedOnly?: boolean;
    limit: number;
  }): { rows: NodeRow[]; total: number } {
    const conditions = ["node_fts MATCH ?"];
    const params: unknown[] = [opts.query];
    if (opts.kind) {
      conditions.push("n.kind = ?");
      params.push(opts.kind);
    }
    if (opts.file) {
      conditions.push("f.path GLOB ?");
      params.push(opts.file.includes("*") ? opts.file : `*${opts.file}*`);
    }
    if (opts.exportedOnly) conditions.push("n.exported = 1");
    const where = `WHERE ${conditions.join(" AND ")}`;
    // FTS rows share their node's rowid. Rank first and load only the rows
    // shown: a broad query matches most of the index.
    const joins =
      conditions.length > 1 ? "JOIN nodes n ON n.rowid = ft.rowid JOIN files f ON n.file_id = f.id" : "";
    const top = stmt(this.db, `SELECT ft.rowid AS id FROM node_fts ft ${joins} ${where} AND ft.rank MATCH '${SEARCH_RANK}' ORDER BY ft.rank, ft.rowid LIMIT ?`)
      .all(...params, opts.limit) as { id: number }[];
    const row = stmt(this.db, `${NODE_SELECT} WHERE n.rowid = ?`);
    const rows = top.map((t) => row.get(t.id) as NodeRow);
    if (rows.length < opts.limit) return { rows, total: rows.length };
    const { c } = stmt(this.db, `SELECT COUNT(*) AS c FROM node_fts ft ${joins} ${where}`).get(...params) as { c: number };
    return { rows, total: c };
  }

  /**
   * Exact-name lookup (fallback when FTS query syntax isn't wanted). With
   * `container`, only members of that class/object (`Engine.refresh`).
   */
  findByName(
    name: string,
    file?: string,
    opts: { container?: string; kind?: string; exportedOnly?: boolean } = {}
  ): NodeRow[] {
    let sql = `${NODE_SELECT} WHERE n.name = ? AND n.kind != 'file'`;
    const params: unknown[] = [name];
    if (file) {
      sql += " AND f.path GLOB ?";
      params.push(file.includes("*") ? file : `*${file}*`);
    }
    if (opts.container !== undefined) {
      sql += " AND n.container = ?";
      params.push(opts.container);
    }
    if (opts.kind) {
      sql += " AND n.kind = ?";
      params.push(opts.kind);
    }
    if (opts.exportedOnly) sql += " AND n.exported = 1";
    sql += " ORDER BY n.exported DESC LIMIT 20";
    return stmt(this.db, sql).all(...params) as NodeRow[];
  }

  /**
   * Exact name, or `Container.member` as the tools print it. A name with
   * dots that matches as-is (event actions like `excuse.approved`) wins.
   */
  findByQualifiedName(
    name: string,
    file?: string,
    opts: { kind?: string; exportedOnly?: boolean } = {}
  ): NodeRow[] {
    const exact = this.findByName(name, file, opts);
    if (exact.length > 0) return exact;
    const dot = name.lastIndexOf(".");
    if (dot <= 0 || dot === name.length - 1) return [];
    return this.findByName(name.slice(dot + 1), file, { ...opts, container: name.slice(0, dot) });
  }

  /** Every distinct symbol name with its container (for "did you mean"). */
  symbolNames(): { name: string; container: string | null }[] {
    return stmt(this.db, "SELECT DISTINCT name, container FROM nodes WHERE kind != 'file'")
      .all() as { name: string; container: string | null }[];
  }

  /** Every indexed file path. */
  filePaths(): string[] {
    return (stmt(this.db, "SELECT path FROM files").all() as { path: string }[]).map((r) => r.path);
  }

  /** True if the path is an indexed file. */
  hasFile(path: string): boolean {
    return stmt(this.db, "SELECT 1 FROM files WHERE path = ?").get(path) !== undefined;
  }

  byId(id: string): NodeRow | undefined {
    return stmt(this.db, `${NODE_SELECT} WHERE n.id = ?`).get(id) as NodeRow | undefined;
  }

  fileNodes(path: string): NodeRow[] {
    return stmt(this.db, `${NODE_SELECT} WHERE f.path = ? ORDER BY n.start_line`)
      .all(path) as NodeRow[];
  }

  /** Edges out of a node (optionally by kind). */
  edgesFrom(src: string, kind?: string): (EdgeRow & { dstNode?: NodeRow })[] {
    const sql = kind
      ? "SELECT * FROM edges WHERE src = ? AND kind = ?"
      : "SELECT * FROM edges WHERE src = ?";
    const rows = (kind
      ? stmt(this.db, sql).all(src, kind)
      : stmt(this.db, sql).all(src)) as EdgeRow[];
    return this.attachDst(rows);
  }

  /** Edges into a node (optionally by kind). */
  edgesTo(dst: string, kind?: string): (EdgeRow & { srcNode?: NodeRow })[] {
    const sql = kind
      ? "SELECT * FROM edges WHERE dst = ? AND kind = ?"
      : "SELECT * FROM edges WHERE dst = ?";
    const rows = (kind
      ? stmt(this.db, sql).all(dst, kind)
      : stmt(this.db, sql).all(dst)) as EdgeRow[];
    return rows.map((r) => ({ ...r, srcNode: this.byId(r.src) }));
  }

  private attachDst(rows: EdgeRow[]): (EdgeRow & { dstNode?: NodeRow })[] {
    return rows.map((r) => ({ ...r, dstNode: r.dst ? this.byId(r.dst) : undefined }));
  }

  counts(nodeId: string): { callers: number; callees: number; refs: number } {
    const kinds = CALL_KINDS.map(() => "?").join(",");
    const count = (sql: string, ...params: unknown[]) =>
      (stmt(this.db, sql).get(...params) as { c: number }).c;
    return {
      callers: count(`SELECT COUNT(*) c FROM edges WHERE dst = ? AND kind IN (${kinds})`, nodeId, ...CALL_KINDS),
      callees: count(`SELECT COUNT(*) c FROM edges WHERE src = ? AND kind IN (${kinds})`, nodeId, ...CALL_KINDS),
      refs: count("SELECT COUNT(*) c FROM edges WHERE dst = ? AND kind = 'references'", nodeId),
    };
  }

  /** Edges of the given kinds into a node, with their source node. */
  edgesToKinds(dst: string, kinds: readonly string[]): (EdgeRow & { srcNode?: NodeRow })[] {
    const placeholders = kinds.map(() => "?").join(",");
    const rows = stmt(this.db, `SELECT * FROM edges WHERE dst = ? AND kind IN (${placeholders}) ORDER BY kind, line`)
      .all(dst, ...kinds) as EdgeRow[];
    return rows.map((r) => ({ ...r, srcNode: this.byId(r.src) }));
  }

  /** Edges of the given kinds out of a node, with their target node. */
  edgesFromKinds(src: string, kinds: readonly string[]): (EdgeRow & { dstNode?: NodeRow })[] {
    const placeholders = kinds.map(() => "?").join(",");
    const rows = stmt(this.db, `SELECT * FROM edges WHERE src = ? AND kind IN (${placeholders}) ORDER BY kind, line`)
      .all(src, ...kinds) as EdgeRow[];
    return this.attachDst(rows);
  }

  /**
   * Files that import `name` from the file at `path` by import-clause name,
   * including through barrels that re-export it (`export { name } from`,
   * `export *`, aliased re-exports), however deep. `via` is the barrel a
   * file imported it from; barrels themselves are listed as importers.
   */
  importersOf(path: string, name: string): { path: string; via?: string }[] {
    const q = stmt(this.db,
      `SELECT DISTINCT sf.path AS path, e.kind AS kind, e.meta AS meta FROM edges e
       JOIN nodes fn ON e.dst = fn.id AND fn.kind = 'file'
       JOIN files df ON fn.file_id = df.id
       JOIN files sf ON e.src_file_id = sf.id
       WHERE df.path = ? AND e.kind IN ('imports', 'exports_from')`
    );
    const out = new Map<string, string | undefined>();
    const seen = new Set<string>();
    const frontier: { file: string; name: string }[] = [{ file: path, name }];
    while (frontier.length > 0) {
      const { file, name: n } = frontier.shift()!;
      if (seen.has(`${file}#${n}`)) continue;
      seen.add(`${file}#${n}`);
      const via = file === path ? undefined : file;
      for (const r of q.all(file) as { path: string; kind: string; meta: string | null }[]) {
        const meta = r.meta ? (JSON.parse(r.meta) as { names?: string[]; renames?: Record<string, string> }) : {};
        const names = meta.names ?? [];
        if (r.kind === "imports") {
          if (names.includes(n) && !out.has(r.path)) out.set(r.path, via);
          continue;
        }
        // Re-export: `export *` forwards every name; a named one forwards
        // `n` under its exported name (b for `export { n as b }`).
        const forwarded =
          names.length === 0 ? [n] : names.filter((x) => (meta.renames?.[x] ?? x) === n);
        if (forwarded.length === 0) continue;
        if (!out.has(r.path)) out.set(r.path, via);
        for (const x of forwarded) frontier.push({ file: r.path, name: x });
      }
    }
    return [...out].map(([p, v]) => (v ? { path: p, via: v } : { path: p }));
  }

  /**
   * BFS over call-like edges (calls, renders, instantiates).
   * direction 'in' = callers, 'out' = callees. Returns the first `limit`
   * nodes, and `total` for how many there are within `depth`.
   */
  callGraph(
    rootId: string,
    direction: "in" | "out",
    depth: number,
    limit: number
  ): {
    rows: { node: NodeRow; viaLine: number | null; depth: number; confidence: string; kind: string }[];
    total: number;
  } {
    const results: {
      node: NodeRow;
      viaLine: number | null;
      depth: number;
      confidence: string;
      kind: string;
    }[] = [];
    let total = 0;
    const visited = new Set<string>([rootId]);
    let frontier = [rootId];
    for (let d = 1; d <= depth && frontier.length > 0; d++) {
      const next: string[] = [];
      for (const id of frontier) {
        const edges =
          direction === "in" ? this.edgesToKinds(id, CALL_KINDS) : this.edgesFromKinds(id, CALL_KINDS);
        for (const e of edges) {
          const other = direction === "in" ? e.src : e.dst;
          if (!other || visited.has(other)) continue;
          visited.add(other);
          const node = this.byId(other);
          if (!node) continue;
          total++;
          if (results.length < limit) {
            results.push({ node, viaLine: e.line, depth: d, confidence: e.confidence, kind: e.kind });
          }
          next.push(other);
        }
      }
      frontier = next;
    }
    return { rows: results, total };
  }

  /** Import edges for a file (in/out). */
  fileDependencies(path: string): {
    out: (EdgeRow & { dstNode?: NodeRow })[];
    inn: (EdgeRow & { srcNode?: NodeRow })[];
  } {
    const fileNode = stmt(this.db,
        `SELECT n.id FROM nodes n JOIN files f ON n.file_id=f.id WHERE n.kind='file' AND f.path=?`
      )
      .get(path) as { id: string } | undefined;
    if (!fileNode) return { out: [], inn: [] };
    const out = this.attachDst(
      stmt(this.db, "SELECT * FROM edges WHERE src=? AND kind IN ('imports','exports_from')")
        .all(fileNode.id) as EdgeRow[]
    );
    const inn = (
      stmt(this.db, "SELECT * FROM edges WHERE dst=? AND kind IN ('imports','exports_from')")
        .all(fileNode.id) as EdgeRow[]
    ).map((r) => ({ ...r, srcNode: this.byId(r.src) }));
    return { out, inn };
  }

  /** All resolved import/re-export edges as (srcPath, dstPath, line) triples. */
  importPairs(): { srcPath: string; dstPath: string; line: number | null }[] {
    return stmt(this.db,
        `SELECT sf.path AS srcPath, df.path AS dstPath, e.line AS line
         FROM edges e
         JOIN files sf ON e.src_file_id = sf.id
         JOIN nodes dn ON e.dst = dn.id
         JOIN files df ON dn.file_id = df.id
         WHERE e.kind IN ('imports', 'exports_from')`
      )
      .all() as { srcPath: string; dstPath: string; line: number | null }[];
  }

  /** Edges of given kinds originating from the file at `path`. */
  edgesFromFile(
    path: string,
    kinds: string[]
  ): (EdgeRow & { srcPath: string; srcNode?: NodeRow; dstNode?: NodeRow })[] {
    const placeholders = kinds.map(() => "?").join(",");
    const rows = stmt(this.db,
        `SELECT e.*, f.path AS srcPath FROM edges e JOIN files f ON e.src_file_id = f.id
         WHERE f.path = ? AND e.kind IN (${placeholders})`
      )
      .all(path, ...kinds) as (EdgeRow & { srcPath: string })[];
    return rows.map((r) => ({
      ...r,
      srcNode: this.byId(r.src),
      dstNode: r.dst ? this.byId(r.dst) : undefined,
    }));
  }

  /** Top dangling dst_keys (broken refs), most frequent first. */
  danglingKeys(limit: number): { key: string; c: number }[] {
    return stmt(this.db,
        `SELECT dst_key AS key, COUNT(*) AS c FROM edges
         WHERE dst IS NULL AND dst_key IS NOT NULL AND dst_key NOT LIKE 'pkg:%'
         GROUP BY dst_key ORDER BY c DESC LIMIT ?`
      )
      .all(limit) as { key: string; c: number }[];
  }

  nodesByKind(kind: string, limit = 1000): NodeRow[] {
    return stmt(this.db, `${NODE_SELECT} WHERE n.kind = ? ORDER BY n.name LIMIT ?`)
      .all(kind, limit) as NodeRow[];
  }

  stats(): Record<string, unknown> {
    const one = (sql: string) => (stmt(this.db, sql).get() as { c: number }).c;
    const nodeKinds = stmt(this.db, "SELECT kind, COUNT(*) c FROM nodes GROUP BY kind ORDER BY c DESC")
      .all() as { kind: string; c: number }[];
    const edgeKinds = stmt(this.db, "SELECT kind, COUNT(*) c FROM edges GROUP BY kind ORDER BY c DESC")
      .all() as { kind: string; c: number }[];
    const lastIndex = getMeta(this.db, "last_index");
    return {
      files: one("SELECT COUNT(*) c FROM files"),
      nodes: one("SELECT COUNT(*) c FROM nodes"),
      edges: one("SELECT COUNT(*) c FROM edges"),
      danglingEdges: one(
        "SELECT COUNT(*) c FROM edges WHERE dst IS NULL AND dst_key IS NOT NULL AND dst_key NOT LIKE 'pkg:%'"
      ),
      lowConfidenceCalls: one(
        "SELECT COUNT(*) c FROM edges WHERE kind='calls' AND confidence='name'"
      ),
      nodeKinds: Object.fromEntries(nodeKinds.map((r) => [r.kind, r.c])),
      edgeKinds: Object.fromEntries(edgeKinds.map((r) => [r.kind, r.c])),
      lastIndex: lastIndex ? new Date(Number(lastIndex)).toISOString() : "never",
    };
  }
}
