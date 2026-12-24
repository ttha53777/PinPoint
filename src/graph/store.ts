import { stmt, type Db } from "./db.js";
import type { EdgeRec, FileAnalysis, NodeRec } from "../types.js";

export interface FileRow {
  id: number;
  path: string;
  hash: string;
  mtime_ms: number;
  size: number;
}

/**
 * The words in a compound name, so search finds `recordAttendance` by
 * "attendance": camelCase, acronyms (parseHTTPResponse) and snake_case. Empty
 * for a one-word name, which the name column already covers.
 */
export function nameWords(name: string): string {
  const words = name
    .replace(/(\p{Ll}|\d)(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  if (words.length < 2) return words[0] === name ? "" : words.join(" ");
  // "OAuthClient" splits to O + Auth + Client; people search "oauth" too.
  const joined = name.match(/(?<!\p{Lu})\p{Lu}{2}[\p{Ll}\d]+/gu) ?? [];
  return [...words, ...joined].join(" ");
}

export class Store {
  constructor(readonly db: Db) {}

  allFiles(): Map<string, FileRow> {
    const rows = stmt(this.db, "SELECT * FROM files").all() as FileRow[];
    return new Map(rows.map((r) => [r.path, r]));
  }

  fileId(path: string): number | undefined {
    const row = stmt(this.db, "SELECT id FROM files WHERE path=?").get(path) as
      | { id: number }
      | undefined;
    return row?.id;
  }

  upsertFile(path: string, hash: string, mtimeMs: number, size: number): number {
    const row = stmt(this.db,
        `INSERT INTO files (path, hash, mtime_ms, size, indexed_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET hash=excluded.hash, mtime_ms=excluded.mtime_ms,
           size=excluded.size, indexed_at=excluded.indexed_at
         RETURNING id`
      )
      .get(path, hash, mtimeMs, size, Date.now()) as { id: number };
    return row.id;
  }

  /** Update mtime/size without touching index content (mtime drift, same hash). */
  touchFile(path: string, mtimeMs: number, size: number): void {
    stmt(this.db, "UPDATE files SET mtime_ms=?, size=? WHERE path=?")
      .run(mtimeMs, size, path);
  }

  deleteFile(path: string): void {
    const id = this.fileId(path);
    if (id === undefined) return;
    this.deleteFts(id);
    stmt(this.db, "DELETE FROM files WHERE id=?").run(id); // CASCADE → nodes, edges
  }

  /**
   * FTS rows share their node's rowid (see insertAnalysis), so a file's rows
   * are found through the nodes(file_id) index. Matching on the FTS `path`
   * column instead scans the whole FTS table once per file. Must run before
   * the nodes themselves are deleted.
   */
  private deleteFts(fileId: number): void {
    stmt(this.db, "DELETE FROM node_fts WHERE rowid IN (SELECT rowid FROM nodes WHERE file_id=?)")
      .run(fileId);
  }

  /** Remove a file's previous nodes/edges/FTS rows before re-inserting fresh extraction. */
  clearFileContent(fileId: number): void {
    this.deleteFts(fileId);
    stmt(this.db, "DELETE FROM nodes WHERE file_id=?").run(fileId);
    stmt(this.db, "DELETE FROM edges WHERE src_file_id=?").run(fileId);
  }

  insertAnalysis(fileId: number, analysis: FileAnalysis): void {
    const insNode = stmt(this.db,
      `INSERT INTO nodes (id, kind, name, file_id, container, start_line, end_line, exported, signature, doc, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, name=excluded.name, file_id=excluded.file_id,
         container=excluded.container, start_line=excluded.start_line, end_line=excluded.end_line,
         exported=excluded.exported, signature=excluded.signature, doc=excluded.doc, meta=excluded.meta
       RETURNING rowid`
    );
    const insFts = stmt(this.db,
      // OR REPLACE: an upsert that moved a node here from another file keeps its rowid.
      "INSERT OR REPLACE INTO node_fts (rowid, node_id, name, signature, doc, path, words) VALUES (?, ?, ?, ?, ?, ?, ?)"
    );
    const insEdge = stmt(this.db,
      `INSERT INTO edges (src, dst, dst_key, kind, src_file_id, line, confidence, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const seen = new Set<string>();
    for (const n of analysis.nodes) {
      if (seen.has(n.id)) continue; // overloads / duplicate names collapse to one node
      seen.add(n.id);
      const { rowid } = insNode.get(
        n.id,
        n.kind,
        n.name,
        fileId,
        n.container ?? null,
        n.startLine ?? null,
        n.endLine ?? null,
        n.exported ? 1 : 0,
        n.signature ?? null,
        n.doc ?? null,
        n.meta ? JSON.stringify(n.meta) : null
      ) as { rowid: number };
      if (n.kind === "file") {
        // A file's name is its path, already a column. Indexing it as a name
        // too would rank files above the symbols a search is for.
        insFts.run(rowid, n.id, "", "", nameWords(n.name), n.filePath, "");
        continue;
      }
      // FTS name field: include container-qualified form so "Class.method" tokens match.
      const ftsName = n.container ? `${n.container}.${n.name} ${n.name}` : n.name;
      insFts.run(rowid, n.id, ftsName, n.signature ?? "", n.doc ?? "", n.filePath, nameWords(n.name));
    }
    for (const e of analysis.edges) {
      insEdge.run(
        e.src,
        e.dst ?? null,
        e.dstKey ?? null,
        e.kind,
        fileId,
        e.line ?? null,
        e.confidence ?? "high",
        e.meta ? JSON.stringify(e.meta) : null
      );
    }
  }

  /**
   * Edge repair: (1) null out dst pointers to nodes that no longer exist,
   * (2) re-resolve every unresolved edge with a resolvable dst_key.
   * Runs after each index batch; cheap at this scale thanks to indexes.
   */
  repairEdges(): { resolved: number; dangling: number } {
    stmt(this.db,
        "UPDATE edges SET dst=NULL WHERE dst IS NOT NULL AND dst NOT IN (SELECT id FROM nodes)"
      )
      .run();

    const unresolved = stmt(this.db,
        "SELECT DISTINCT dst_key AS key FROM edges WHERE dst IS NULL AND dst_key IS NOT NULL AND dst_key NOT LIKE 'pkg:%'"
      )
      .all() as { key: string }[];

    const setDst = stmt(this.db, "UPDATE edges SET dst=? WHERE dst IS NULL AND dst_key=?");
    let resolved = 0;
    for (const { key } of unresolved) {
      const id = this.resolveDstKey(key);
      if (id) {
        setDst.run(id, key);
        resolved++;
      }
    }
    // Name-fallback edges that still didn't resolve are ambiguous or external —
    // drop them rather than pollute the graph with guesses.
    stmt(this.db, "DELETE FROM edges WHERE dst IS NULL AND confidence='name' AND dst_key LIKE 'name:%'")
      .run();
    const dangling = (
      stmt(this.db,
          "SELECT COUNT(*) AS c FROM edges WHERE dst IS NULL AND dst_key IS NOT NULL AND dst_key NOT LIKE 'pkg:%'"
        )
        .get() as { c: number }
    ).c;
    return { resolved, dangling };
  }

  /** Resolve a symbolic dst_key (see EdgeRec doc) to a node id. */
  resolveDstKey(key: string): string | undefined {
    if (key.startsWith("pkg:")) return undefined;
    if (key.startsWith("file:")) {
      const row = stmt(this.db,
          `SELECT n.id FROM nodes n JOIN files f ON n.file_id=f.id
           WHERE n.kind='file' AND f.path=?`
        )
        .get(key.slice(5)) as { id: string } | undefined;
      return row?.id;
    }
    const hashIdx = key.indexOf("#");
    if (hashIdx > 0) {
      const file = key.slice(0, hashIdx);
      const qualified = key.slice(hashIdx + 1);
      const dot = qualified.lastIndexOf(".");
      const name = dot >= 0 ? qualified.slice(dot + 1) : qualified;
      const container = dot >= 0 ? qualified.slice(0, dot) : undefined;
      const row = stmt(this.db,
          `SELECT n.id FROM nodes n JOIN files f ON n.file_id=f.id
           WHERE f.path=? AND n.name=? AND (? IS NULL OR n.container=?) AND n.kind != 'file'
           ORDER BY n.exported DESC LIMIT 1`
        )
        .get(file, name, container ?? null, container ?? null) as { id: string } | undefined;
      return row?.id;
    }
    if (key.startsWith("name:")) {
      // Fallback by bare name: resolve only when unambiguous among exported symbols.
      const rows = stmt(this.db,
          "SELECT id FROM nodes WHERE name=? AND exported=1 AND kind NOT IN ('file') LIMIT 2"
        )
        .all(key.slice(5)) as { id: string }[];
      return rows.length === 1 ? rows[0]!.id : undefined;
    }
    const colonIdx = key.indexOf(":");
    if (colonIdx > 0) {
      const kind = key.slice(0, colonIdx);
      const name = key.slice(colonIdx + 1);
      const row = stmt(this.db, "SELECT id FROM nodes WHERE kind=? AND name=? LIMIT 1")
        .get(kind, name) as { id: string } | undefined;
      return row?.id;
    }
    return undefined;
  }

  /**
   * What other files can see of a file, by exported name: each exported
   * symbol's kind/container, and each name it re-exports with its source.
   * `export * from` entries are keyed "*". A change here can change how
   * importers' references resolve.
   */
  exportSurface(fileId: number): Map<string, string> {
    const out = new Map<string, string[]>();
    const add = (name: string, entry: string) => out.set(name, [...(out.get(name) ?? []), entry]);
    const syms = stmt(this.db,
      "SELECT kind, container, name FROM nodes WHERE file_id=? AND exported=1 AND kind != 'file'"
    ).all(fileId) as { kind: string; container: string | null; name: string }[];
    for (const s of syms) add(s.container ?? s.name, `${s.kind}:${s.container ?? ""}.${s.name}`);
    const reexports = stmt(this.db,
      "SELECT dst_key, meta FROM edges WHERE src_file_id=? AND kind='exports_from'"
    ).all(fileId) as { dst_key: string | null; meta: string | null }[];
    for (const r of reexports) {
      const names = importNames(r.meta);
      if (names.length === 0) add("*", `from ${r.dst_key}`);
      for (const n of names) add(n, `from ${r.dst_key}`);
    }
    return new Map([...out].map(([k, v]) => [k, v.sort().join("|")]));
  }

  /** Files with an import or re-export edge to `path`, and the names each pulls in. */
  importersOfFile(path: string): { path: string; kind: string; names: string[]; renames: Record<string, string> }[] {
    const rows = stmt(this.db,
      `SELECT f.path AS path, e.kind AS kind, e.meta AS meta FROM edges e JOIN files f ON e.src_file_id = f.id
       WHERE e.dst_key = ? AND e.kind IN ('imports', 'exports_from')`
    ).all(`file:${path}`) as { path: string; kind: string; meta: string | null }[];
    return rows.map((r) => ({
      path: r.path,
      kind: r.kind,
      names: importNames(r.meta),
      renames: r.meta ? ((JSON.parse(r.meta) as { renames?: Record<string, string> }).renames ?? {}) : {},
    }));
  }

  /** `path` and every file it re-exports from, directly or through others. */
  reexportSources(path: string): string[] {
    const query = stmt(this.db,
      `SELECT e.dst_key AS key FROM edges e JOIN files f ON e.src_file_id = f.id
       WHERE f.path = ? AND e.kind = 'exports_from' AND e.dst_key LIKE 'file:%'`
    );
    const out = new Set([path]);
    // A Set visits entries added while iterating, so this walks whole chains.
    for (const p of out) {
      for (const r of query.all(p) as { key: string }[]) out.add(r.key.slice(5));
    }
    return [...out];
  }

  /**
   * Whether a file's edges for any of `names`, exported by `changed`, may be
   * stale: it has dangling edges, or no resolved use of that export (its
   * imports of the name resolved nowhere when it was analyzed). A use only
   * counts if it lands in `changed` or a file it re-exports from: a same-named
   * symbol elsewhere says nothing about this one.
   */
  needsRelink(path: string, names: string[], changed: string): boolean {
    const fileId = this.fileId(path);
    if (fileId === undefined) return false;
    const dangling = stmt(this.db,
      "SELECT 1 FROM edges WHERE src_file_id=? AND dst IS NULL AND dst_key IS NOT NULL AND dst_key NOT LIKE 'pkg:%' AND kind != 'imports' AND kind != 'exports_from' LIMIT 1"
    ).get(fileId);
    if (dangling) return true;
    const used = stmt(this.db,
      `SELECT 1 FROM edges e JOIN nodes n ON e.dst = n.id JOIN files f ON n.file_id = f.id
       WHERE e.src_file_id=? AND COALESCE(n.container, n.name)=? AND f.path IN (SELECT value FROM json_each(?))
         AND e.kind IN ('calls','renders','instantiates','references') LIMIT 1`
    );
    const sources = JSON.stringify(this.reexportSources(changed));
    return names.some((n) => n.startsWith("* as ") || !used.get(fileId, n, sources));
  }

  /**
   * Files with a relative import that resolved nowhere (stored as pkg:./x)
   * but would now resolve to one of `paths` (e.g. the file was just created).
   */
  unresolvedRelativeImportersOf(paths: string[]): string[] {
    if (paths.length === 0) return [];
    const stripExt = (p: string) => p.replace(/\.(d\.)?[mc]?[jt]sx?$/, "");
    const targets = new Set<string>();
    for (const p of paths) {
      const stem = stripExt(p);
      targets.add(stem);
      if (stem.endsWith("/index")) targets.add(stem.slice(0, -"/index".length));
    }
    const rows = stmt(this.db,
      `SELECT DISTINCT f.path AS path, e.dst_key AS key FROM edges e JOIN files f ON e.src_file_id = f.id
       WHERE e.kind IN ('imports', 'exports_from') AND e.dst_key LIKE 'pkg:.%'`
    ).all() as { path: string; key: string }[];
    return rows
      .filter((r) => {
        const dir = r.path.includes("/") ? r.path.slice(0, r.path.lastIndexOf("/")) : "";
        return targets.has(posixJoin(dir, stripExt(r.key.slice(4))));
      })
      .map((r) => r.path);
  }

  /**
   * Takes the write lock up front. A transaction that starts by reading and
   * then writes fails at once (no busy timeout) if another server wrote in
   * between.
   */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }
}

function importNames(meta: string | null): string[] {
  return meta ? ((JSON.parse(meta) as { names?: string[] }).names ?? []) : [];
}

/**
 * Export names that importers may now resolve differently: names that are
 * new, or now come from a different place (moved and re-exported). Not
 * removed names (importers' edges dangle, which check_boundaries reports as
 * broken refs) nor kind changes (edges target "path#name", so edge repair
 * re-links them).
 */
export function changedExports(before: Map<string, string>, after: Map<string, string>): string[] {
  const sources = (entry: string | undefined) =>
    (entry ?? "").split("|").filter((x) => x.startsWith("from ")).join("|");
  return [...after.keys()].filter(
    (n) => !before.has(n) || sources(before.get(n)) !== sources(after.get(n))
  );
}

function posixJoin(dir: string, spec: string): string {
  const parts = dir ? dir.split("/") : [];
  for (const seg of spec.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.join("/");
}

export type { NodeRec, EdgeRec };
