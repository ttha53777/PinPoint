import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DDL, SCHEMA_VERSION } from "./schema.js";

export type Db = Database.Database;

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
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");

  const hasMeta = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'")
    .get();
  const version = hasMeta
    ? (db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as
        | { value: string }
        | undefined)?.value
    : undefined;

  if (version !== undefined && version !== SCHEMA_VERSION) {
    wipe(db);
  }
  db.exec(DDL);
  const setMeta = db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
  );
  setMeta.run("schema_version", SCHEMA_VERSION);
  setMeta.run("repo_root", repoRoot);
  return db;
}

export function getMeta(db: Db, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key=?").get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

export function setMeta(db: Db, key: string, value: string): void {
  db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
  ).run(key, value);
}

/** Drop all index content (schema migration or forced full rebuild). */
export function wipe(db: Db): void {
  db.exec(`
    DROP TABLE IF EXISTS node_fts;
    DROP TABLE IF EXISTS edges;
    DROP TABLE IF EXISTS nodes;
    DROP TABLE IF EXISTS files;
    DROP TABLE IF EXISTS meta;
  `);
  db.exec(DDL);
}
