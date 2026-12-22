import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DDL, SCHEMA_VERSION } from "./schema.js";

export type Db = Database.Database;

const STMT_CACHE_MAX = 256;
const stmtCache = new WeakMap<Db, Map<string, Database.Statement>>();

/**
 * Prepared statement for `sql`, compiled once per connection. Hot paths
 * (edge repair, per-file inserts, every tool query) would otherwise re-parse
 * the same SQL thousands of times per refresh. Safe to share because nothing
 * here leaves a statement mid-iteration, and SQLite re-prepares a cached
 * statement by itself after wipe() recreates the tables.
 */
export function stmt(db: Db, sql: string): Database.Statement {
  let cache = stmtCache.get(db);
  if (!cache) stmtCache.set(db, (cache = new Map()));
  let s = cache.get(sql);
  if (!s) {
    // SQL variants are bounded (filter combinations, IN-list sizes); the cap
    // only guards against a future caller interpolating values into SQL.
    if (cache.size >= STMT_CACHE_MAX) cache.clear();
    s = db.prepare(sql);
    cache.set(sql, s);
  }
  return s;
}

/** Per-repo index location: ~/.pinpoint/<sha1(realpath)>-<basename>/index.db */
export function indexDbPath(repoRoot: string): string {
  const real = realpathSync(repoRoot);
  const hash = createHash("sha1").update(real).digest("hex").slice(0, 12);
  const home = process.env.PINPOINT_HOME ?? path.join(homedir(), ".pinpoint");
  return path.join(home, `${hash}-${path.basename(real)}`, "index.db");
}

export function openDb(dbPath: string, repoRoot: string): Db {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  enableWal(db);
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");

  // One transaction, so two servers starting together can't both see the old
  // version and have the second wipe what the first already wrote.
  db.transaction(() => {
    const hasMeta = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'")
      .get();
    const version = hasMeta
      ? (db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as
          | { value: string }
          | undefined)?.value
      : undefined;

    if (version !== undefined && version !== SCHEMA_VERSION) wipe(db);
    db.exec(DDL);
    setMeta(db, "schema_version", SCHEMA_VERSION);
    setMeta(db, "repo_root", repoRoot);
  }).immediate();
  return db;
}

const WAL_TIMEOUT_MS = 5000;

/**
 * Switching a new database to WAL fails at once with SQLITE_BUSY if another
 * process has it open: SQLite's busy timeout doesn't cover it. Retry instead,
 * so several servers can start on the same repo together.
 */
function enableWal(db: Db): void {
  const deadline = performance.now() + WAL_TIMEOUT_MS;
  for (;;) {
    try {
      db.pragma("journal_mode = WAL");
      return;
    } catch (err) {
      const code = (err as { code?: string }).code ?? "";
      if (!code.startsWith("SQLITE_BUSY") || performance.now() > deadline) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); // synchronous sleep
    }
  }
}

export function getMeta(db: Db, key: string): string | undefined {
  const row = stmt(db, "SELECT value FROM meta WHERE key=?").get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

export function setMeta(db: Db, key: string, value: string): void {
  stmt(
    db,
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
  ).run(key, value);
}

export function deleteMeta(db: Db, key: string): void {
  stmt(db, "DELETE FROM meta WHERE key=?").run(key);
}

/** Drop all index content (schema migration or forced full rebuild). */
export function wipe(db: Db): void {
  // Atomic: another server on the same index never sees missing tables.
  db.transaction(() => {
    db.exec(`
      DROP TABLE IF EXISTS node_fts;
      DROP TABLE IF EXISTS edges;
      DROP TABLE IF EXISTS nodes;
      DROP TABLE IF EXISTS files;
      DROP TABLE IF EXISTS meta;
    `);
    db.exec(DDL);
  }).immediate();
}
