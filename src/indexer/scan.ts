import fg from "fast-glob";
import { createHash } from "node:crypto";
import { readFileSync, statSync, existsSync } from "node:fs";
import path from "node:path";
import type { ScannedFile } from "../types.js";

const DEFAULT_GLOBS = [
  "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
  // Indexed as bare file nodes so an edit is noticed: it changes how every
  // file under it resolves.
  "**/{tsconfig,jsconfig}*.json",
];

export const DEFAULT_IGNORES = [
  "**/node_modules/**",
  "**/.git/**",
  "**/.next/**",
  "**/dist/**",
  "**/build/**",
  "**/out/**",
  "**/coverage/**",
  "**/.turbo/**",
  "**/.vercel/**",
  "**/*.d.ts",
  "**/generated/**",
];

/** True when a repo-relative path falls in a directory the index never covers. */
export function isIgnoredPath(relPath: string): boolean {
  return /(^|\/)(node_modules|\.git|\.next|dist|build|out|coverage|\.turbo|\.vercel|generated)\//.test(
    relPath
  ) || relPath.endsWith(".d.ts");
}

/** Convert simple .gitignore lines to fast-glob ignore patterns (best-effort). */
function gitignorePatterns(repoRoot: string): string[] {
  const file = path.join(repoRoot, ".gitignore");
  if (!existsSync(file)) return [];
  const patterns: string[] = [];
  for (let line of readFileSync(file, "utf8").split("\n")) {
    line = line.trim();
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    line = line.replace(/^\//, "").replace(/\/$/, "");
    if (!line) continue;
    patterns.push(line.includes("/") ? `${line}/**` : `**/${line}/**`);
    patterns.push(line.includes("/") ? line : `**/${line}`);
  }
  return patterns;
}

export interface ScanOptions {
  /** Extra files to index beyond the default source globs (e.g. "prisma/schema.prisma"). */
  extraFiles?: string[];
  exclude?: string[];
}

export function scanRepo(repoRoot: string, opts: ScanOptions = {}): ScannedFile[] {
  const ignore = [...DEFAULT_IGNORES, ...gitignorePatterns(repoRoot), ...(opts.exclude ?? [])];
  const paths = fg.sync(DEFAULT_GLOBS, {
    cwd: repoRoot,
    ignore,
    dot: false,
    followSymbolicLinks: false,
  });
  for (const extra of opts.extraFiles ?? []) {
    if (existsSync(path.join(repoRoot, extra)) && !paths.includes(extra)) paths.push(extra);
  }
  const out: ScannedFile[] = [];
  for (const p of paths) {
    try {
      const st = statSync(path.join(repoRoot, p));
      out.push({ path: p, mtimeMs: Math.floor(st.mtimeMs), size: st.size });
    } catch {
      // raced with deletion; skip
    }
  }
  return out;
}

export function hashFile(repoRoot: string, relPath: string): string {
  const buf = readFileSync(path.join(repoRoot, relPath));
  return createHash("sha1").update(buf).digest("hex");
}

export interface DiffResult {
  added: string[];
  changed: string[];
  deleted: string[];
  /** mtime/size drifted but content identical — metadata refresh only. */
  touched: ScannedFile[];
  /** hash for every added/changed file, avoids re-hashing later. */
  hashes: Map<string, string>;
  scanned: Map<string, ScannedFile>;
}

export function diffAgainstIndex(
  repoRoot: string,
  scanned: ScannedFile[],
  indexed: Map<string, { hash: string; mtime_ms: number; size: number }>
): DiffResult {
  const added: string[] = [];
  const changed: string[] = [];
  const touched: ScannedFile[] = [];
  const hashes = new Map<string, string>();
  const scannedMap = new Map(scanned.map((s) => [s.path, s]));

  for (const f of scanned) {
    const row = indexed.get(f.path);
    if (!row) {
      added.push(f.path);
      hashes.set(f.path, hashFile(repoRoot, f.path));
      continue;
    }
    if (row.mtime_ms === f.mtimeMs && row.size === f.size) continue; // fast path
    const h = hashFile(repoRoot, f.path);
    if (h === row.hash) {
      touched.push(f);
    } else {
      changed.push(f.path);
      hashes.set(f.path, h);
    }
  }
  const deleted = [...indexed.keys()].filter((p) => !scannedMap.has(p));
  return { added, changed, deleted, touched, hashes, scanned: scannedMap };
}
