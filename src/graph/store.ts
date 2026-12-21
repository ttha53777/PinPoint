import type { Db } from "./db.js";
import type { EdgeRec, FileAnalysis, NodeRec } from "../types.js";

export interface FileRow {
  id: number;
  path: string;
  hash: string;
  mtime_ms: number;
  size: number;
}

export class Store {
  constructor(readonly db: Db) {}

  allFiles(): Map<string, FileRow> {
    const rows = this.db.prepare("SELECT * FROM files").all() as FileRow[];
    return new Map(rows.map((r) => [r.path, r]));
  }

  fileId(path: string): number | undefined {
    const row = this.db.prepare("SELECT id FROM files WHERE path=?").get(path) as
      | { id: number }
      | undefined;
    return row?.id;
  }

  upsertFile(path: string, hash: string, mtimeMs: number, size: number): number {
    const row = this.db
      .prepare(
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
    this.db
      .prepare("UPDATE files SET mtime_ms=?, size=? WHERE path=?")
      .run(mtimeMs, size, path);
  }

  deleteFile(path: string): void {
    const id = this.fileId(path);
    if (id === undefined) return;
    this.deleteFts(id);
    this.db.prepare("DELETE FROM files WHERE id=?").run(id); // CASCADE → nodes, edges
  }

  /**
   * FTS rows share their node's rowid (see insertAnalysis), so a file's rows
   * are found through the nodes(file_id) index. Matching on the FTS `path`
   * column instead scans the whole FTS table once per file. Must run before
   * the nodes themselves are deleted.
   */
  private deleteFts(fileId: number): void {
    this.db
      .prepare("DELETE FROM node_fts WHERE rowid IN (SELECT rowid FROM nodes WHERE file_id=?)")
      .run(fileId);
  }

  /** Remove a file's previous nodes/edges/FTS rows before re-inserting fresh extraction. */
  clearFileContent(fileId: number): void {
    this.deleteFts(fileId);
    this.db.prepare("DELETE FROM nodes WHERE file_id=?").run(fileId);
    this.db.prepare("DELETE FROM edges WHERE src_file_id=?").run(fileId);
  }

  insertAnalysis(fileId: number, analysis: FileAnalysis): void {
    const insNode = this.db.prepare(
      `INSERT INTO nodes (id, kind, name, file_id, container, start_line, end_line, exported, signature, doc, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, name=excluded.name, file_id=excluded.file_id,
         container=excluded.container, start_line=excluded.start_line, end_line=excluded.end_line,
         exported=excluded.exported, signature=excluded.signature, doc=excluded.doc, meta=excluded.meta
       RETURNING rowid`
    );
    const insFts = this.db.prepare(
      // OR REPLACE: an upsert that moved a node here from another file keeps its rowid.
      "INSERT OR REPLACE INTO node_fts (rowid, node_id, name, signature, doc, path) VALUES (?, ?, ?, ?, ?, ?)"
    );
    const insEdge = this.db.prepare(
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
      // FTS name field: include container-qualified form so "Class.method" tokens match.
      const ftsName = n.container ? `${n.container}.${n.name} ${n.name}` : n.name;
      insFts.run(rowid, n.id, ftsName, n.signature ?? "", n.doc ?? "", n.filePath);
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
    this.db
      .prepare(
        "UPDATE edges SET dst=NULL WHERE dst IS NOT NULL AND dst NOT IN (SELECT id FROM nodes)"
      )
      .run();

    const unresolved = this.db
      .prepare(
        "SELECT DISTINCT dst_key AS key FROM edges WHERE dst IS NULL AND dst_key IS NOT NULL AND dst_key NOT LIKE 'pkg:%'"
      )
      .all() as { key: string }[];

    const setDst = this.db.prepare("UPDATE edges SET dst=? WHERE dst IS NULL AND dst_key=?");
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
    this.db
      .prepare("DELETE FROM edges WHERE dst IS NULL AND confidence='name' AND dst_key LIKE 'name:%'")
      .run();
    const dangling = (
      this.db
        .prepare(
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
      const row = this.db
        .prepare(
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
      const row = this.db
        .prepare(
          `SELECT n.id FROM nodes n JOIN files f ON n.file_id=f.id
           WHERE f.path=? AND n.name=? AND (? IS NULL OR n.container=?) AND n.kind != 'file'
           ORDER BY n.exported DESC LIMIT 1`
        )
        .get(file, name, container ?? null, container ?? null) as { id: string } | undefined;
      return row?.id;
    }
    if (key.startsWith("name:")) {
      // Fallback by bare name: resolve only when unambiguous among exported symbols.
      const rows = this.db
        .prepare(
          "SELECT id FROM nodes WHERE name=? AND exported=1 AND kind NOT IN ('file') LIMIT 2"
        )
        .all(key.slice(5)) as { id: string }[];
      return rows.length === 1 ? rows[0]!.id : undefined;
    }
    const colonIdx = key.indexOf(":");
    if (colonIdx > 0) {
      const kind = key.slice(0, colonIdx);
      const name = key.slice(colonIdx + 1);
      const row = this.db
        .prepare("SELECT id FROM nodes WHERE kind=? AND name=? LIMIT 1")
        .get(kind, name) as { id: string } | undefined;
      return row?.id;
    }
    return undefined;
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }
}

export type { NodeRec, EdgeRec };
