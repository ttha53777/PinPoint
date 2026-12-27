/**
 * Bump when the table layout OR what the analyzers extract changes: a
 * mismatch wipes the index, so unchanged files are re-analyzed too.
 * 2: repo-only module resolution, nested tsconfig projects,
 *    renders/instantiates/references edges.
 * 3: node_fts rowid = nodes rowid (FTS rows deleted by file through nodes).
 * 4: object-literal and arrow-property methods; aliased re-exports record
 *    the exported name (+ renames).
 * 5: imports of .tsx files resolve in projects whose tsconfig has no `jsx`.
 * 6: node_fts.words, the parts of camelCase and snake_case names;
 *    files no longer fill node_fts.name.
 * 7: import() expressions and types, and the exports used through them.
 * 9: imports of workspace packages linked through node_modules resolve.
 */
export const SCHEMA_VERSION = "9";

export const DDL = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS files (
  id         INTEGER PRIMARY KEY,
  path       TEXT NOT NULL UNIQUE,
  hash       TEXT NOT NULL,
  mtime_ms   INTEGER NOT NULL,
  size       INTEGER NOT NULL,
  indexed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS nodes (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  name       TEXT NOT NULL,
  file_id    INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  container  TEXT,
  start_line INTEGER,
  end_line   INTEGER,
  exported   INTEGER NOT NULL DEFAULT 0,
  signature  TEXT,
  doc        TEXT,
  meta       TEXT
);
CREATE INDEX IF NOT EXISTS idx_nodes_file ON nodes(file_id);
CREATE INDEX IF NOT EXISTS idx_nodes_kind_name ON nodes(kind, name);
CREATE INDEX IF NOT EXISTS idx_nodes_name ON nodes(name);

CREATE TABLE IF NOT EXISTS edges (
  id          INTEGER PRIMARY KEY,
  src         TEXT NOT NULL,
  dst         TEXT,
  dst_key     TEXT,
  kind        TEXT NOT NULL,
  src_file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  line        INTEGER,
  confidence  TEXT NOT NULL DEFAULT 'high',
  meta        TEXT
);
CREATE INDEX IF NOT EXISTS idx_edges_src ON edges(src, kind);
CREATE INDEX IF NOT EXISTS idx_edges_dst ON edges(dst, kind);
CREATE INDEX IF NOT EXISTS idx_edges_dstkey ON edges(dst_key);
CREATE INDEX IF NOT EXISTS idx_edges_file ON edges(src_file_id);

CREATE VIRTUAL TABLE IF NOT EXISTS node_fts USING fts5(
  node_id UNINDEXED,
  name,
  signature,
  doc,
  path,
  words,
  tokenize = "unicode61 tokenchars '_$'"
);
`;
