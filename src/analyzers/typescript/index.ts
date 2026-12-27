import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import fg from "fast-glob";
import path from "node:path";
import { getHeapStatistics } from "node:v8";
import { Project, ScriptTarget, ts, type ResolutionHostFactory } from "ts-morph";
import type { Analyzer, FileAnalysis } from "../../types.js";
import { extractCalls } from "./calls.js";
import { findDynamicImports } from "./dynamic.js";
import { fileNodeId } from "./ids.js";
import { extractImports } from "./imports.js";
import { extractReferences } from "./refs.js";
import { SymbolResolver } from "./resolve.js";
import { extractSymbols } from "./symbols.js";
import { DEFAULT_IGNORES } from "../../indexer/scan.js";

const EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/**
 * Share of Node's heap limit above which loaded projects are dropped between
 * batches. The rest is headroom for one batch: its files, their imports and
 * the types they need.
 */
const MAX_HEAP_SHARE = 0.6;

/**
 * Packages whose typings are still loaded. React's types flow through nearly
 * every component (useRef<T>, useState<T>, JSX.Element); without them, method
 * calls on refs/state are untyped and drop out of the graph. They're small.
 */
const TYPED_PACKAGES = new Set(["react", "react-dom"]);

function packageName(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

/**
 * Bumped when files appear: a lookup that failed before (an import written
 * before its file) may now succeed, so every project drops its resolution
 * cache on its next lookup. A counter, not a registry of caches: holding a
 * cache would hold its host and so its whole Project alive.
 */
let resolutionEpoch = 0;

/**
 * Module resolution that only lands inside the repo (plus TYPED_PACKAGES).
 * Other imports that resolve into node_modules are reported as unresolved, so
 * the program never parses third-party typings. The graph discards external
 * targets anyway, and those typings were ~60% of the heap on a 250K LOC
 * Next.js app (stripe, csstype, @types/node, ...): enough to crash on Node's
 * default heap limit.
 *
 * A workspace package (`@acme/core` → node_modules/@acme/core, a symlink to
 * packages/core) is in the repo, though TypeScript calls anything it finds
 * through node_modules external.
 */
const repoOnlyResolution = (repoRoot: string): ResolutionHostFactory => (host, getCompilerOptions) => {
  // TypeScript gives a symlinked package's real path. Name its files the way
  // the rest of the project does, under the root as it was opened.
  const realRoot = realPath(repoRoot);
  const cache = ts.createModuleResolutionCache(
    host.getCurrentDirectory?.() ?? process.cwd(),
    (f) => (host.useCaseSensitiveFileNames ? f : f.toLowerCase()),
    getCompilerOptions()
  );
  let epoch = resolutionEpoch;
  return {
    resolveModuleNames(moduleNames, containingFile, _reused, redirectedReference, options) {
      if (epoch !== resolutionEpoch) {
        cache.clear();
        epoch = resolutionEpoch;
      }
      return moduleNames.map((name) => {
        const r = ts.resolveModuleName(
          name,
          containingFile,
          options,
          host,
          cache,
          redirectedReference
        ).resolvedModule;
        if (!r) return undefined;
        if (!r.isExternalLibraryImport && !r.resolvedFileName.includes("/node_modules/")) return r;
        const inRepo = workspaceFile(r.resolvedFileName, realRoot, repoRoot);
        if (inRepo) return { ...r, resolvedFileName: inRepo, isExternalLibraryImport: false };
        // Inside an allowed package, its own relative imports resolve too.
        const fromAllowedPackage =
          containingFile.includes("/node_modules/") && name.startsWith(".");
        return fromAllowedPackage || TYPED_PACKAGES.has(packageName(name)) ? r : undefined;
      });
    },
    // `/// <reference types>` and the implicit @types/* set: never needed.
    resolveTypeReferenceDirectives(names) {
      return names.map(() => undefined);
    },
  };
};

function realPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** The path under `repoRoot` of a file at `real`, unless it's outside the repo or installed in it. */
function workspaceFile(real: string, realRoot: string, repoRoot: string): string | undefined {
  const rel = path.relative(realRoot, real).split(path.sep).join("/");
  if (rel.startsWith("../") || path.isAbsolute(rel) || /(^|\/)node_modules\//.test(rel)) return undefined;
  return `${repoRoot.split(path.sep).join("/")}/${rel}`;
}

/** A project with a tsconfig's options and none of its files. */
function makeProject(repoRoot: string, tsconfig: string | undefined): Project {
  if (tsconfig) {
    try {
      return tsconfigProject(repoRoot, tsconfig);
    } catch (err) {
      // e.g. `extends: "expo/tsconfig.base"` before npm install. Index with
      // defaults rather than fail the whole refresh.
      process.stderr.write(
        `pinpoint: can't load ${tsconfig} (${err instanceof Error ? err.message : String(err)}); using default compiler options\n`
      );
    }
  }
  return new Project({
    compilerOptions: {
      allowJs: true,
      jsx: ts.JsxEmit.Preserve,
      target: ScriptTarget.ES2022,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: false,
      types: [],
    },
    resolutionHost: repoOnlyResolution(repoRoot),
  });
}

function tsconfigProject(repoRoot: string, tsconfig: string): Project {
  const project = new Project({
    tsConfigFilePath: tsconfig,
    skipAddingFilesFromTsConfig: true,
    resolutionHost: repoOnlyResolution(repoRoot),
    // allowJs: .js/.mjs files are indexed whatever the tsconfig says, and the
    // checker only binds them when JS is allowed.
    compilerOptions: { types: [], allowJs: true },
  });
  // Without `jsx` (not set, or set by an `extends` that isn't installed),
  // TypeScript doesn't follow imports into .tsx files: they'd resolve only
  // when the target happens to be analyzed in the same batch.
  if (project.compilerOptions.get().jsx === undefined) {
    project.compilerOptions.set({ jsx: ts.JsxEmit.Preserve });
  }
  return project;
}

/**
 * The tsconfig's files that can declare globals: .d.ts, `declare global`, and
 * scripts (no top-level import/export). Nothing imports these, so they must be
 * loaded up front; every other file is reached through imports.
 */
function globalFiles(tsconfig: string): string[] {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    tsconfig,
    { allowJs: true },
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} }
  );
  return (parsed?.fileNames ?? []).filter((f) => {
    if (f.includes("/node_modules/")) return false;
    if (f.endsWith(".d.ts")) return true;
    if (!EXT.test(f)) return false;
    try {
      const text = readFileSync(f, "utf8");
      return /\bdeclare\s+global\b/.test(text) || !/^\s*(import|export)\b/m.test(text);
    } catch {
      return false; // raced with deletion
    }
  });
}

/**
 * A directory below the repo root with its own tsconfig.json (an Expo app, a
 * design sandbox, a monorepo package). Its files are analyzed with its own
 * compiler options and path aliases, not the root's.
 */
interface SubProject {
  /** Repo-relative dir with trailing slash, e.g. "mobile/". */
  dir: string;
  tsconfig: string;
}

export class TypeScriptAnalyzer implements Analyzer {
  name = "typescript";
  /**
   * Root project: stays warm across refreshes for fast incremental updates.
   * Built on first use, and holds only the files analyzed so far plus what
   * they import (and files declaring globals), not everything the tsconfig
   * includes: loading it all cost ~2s and ~350MB on the first edit of a session.
   */
  private _root?: Project;
  private _subProjects?: SubProject[];
  /**
   * At most one sub-project is held at a time, and it is dropped at the end of
   * each refresh. Sub-projects load only the files being analyzed (plus their
   * in-repo imports), so peak memory is root + one sub-project, never the sum.
   */
  private active?: { sub: SubProject; project: Project };

  constructor(
    private repoRoot: string,
    private maxHeapBytes = getHeapStatistics().heap_size_limit * MAX_HEAP_SHARE
  ) {}

  private get root(): Project {
    if (!this._root) {
      const tsconfig = path.join(this.repoRoot, "tsconfig.json");
      const hasConfig = existsSync(tsconfig);
      const root = makeProject(this.repoRoot, hasConfig ? tsconfig : undefined);
      for (const f of hasConfig ? globalFiles(tsconfig) : []) {
        // A sub-project's files belong to it even if the root tsconfig includes them.
        if (!this.subProjectOf(this.rel(f))) root.addSourceFileAtPathIfExists(f);
      }
      this._root = root;
    }
    return this._root;
  }

  private get subProjects(): SubProject[] {
    this._subProjects ??= fg
      .sync("**/tsconfig.json", {
        cwd: this.repoRoot,
        ignore: ["**/node_modules/**", ...DEFAULT_IGNORES],
        followSymbolicLinks: false,
      })
      .filter((p) => p !== "tsconfig.json")
      .map((p) => ({
        dir: p.slice(0, -"tsconfig.json".length),
        tsconfig: path.join(this.repoRoot, p),
      }))
      // deepest first, so the nearest tsconfig wins
      .sort((a, b) => b.dir.length - a.dir.length);
    return this._subProjects;
  }

  handles(relPath: string): boolean {
    return EXT.test(relPath);
  }

  private abs(relPath: string): string {
    return path.join(this.repoRoot, relPath);
  }

  private rel(absPath: string): string {
    return path.relative(this.repoRoot, absPath).split(path.sep).join("/");
  }

  private subProjectOf(relPath: string): SubProject | undefined {
    return this.subProjects.find((s) => relPath.startsWith(s.dir));
  }

  /** The project that owns a file, creating (and swapping in) its sub-project if needed. */
  private projectFor(relPath: string): Project {
    const sub = this.subProjectOf(relPath);
    if (!sub) return this.root;
    if (this.active?.sub !== sub) {
      this.active = { sub, project: makeProject(this.repoRoot, sub.tsconfig) };
    }
    return this.active.project;
  }

  private sourceFile(relPath: string) {
    const project = this.projectFor(relPath);
    return (
      project.getSourceFile(this.abs(relPath)) ??
      project.addSourceFileAtPathIfExists(this.abs(relPath))
    );
  }

  onFilesChanged(changed: string[], added: string[], deleted: string[]): void {
    // Sub-projects are rebuilt from disk on demand; only the warm root needs
    // syncing, and an unloaded root will read current files when it's built.
    const root = this._root;
    if (!root) return;
    if (added.length > 0) resolutionEpoch++;
    const inRoot = (p: string) => this.handles(p) && !this.subProjectOf(p);
    for (const p of deleted.filter(inRoot)) {
      root.getSourceFile(this.abs(p))?.forget();
    }
    for (const p of changed.filter(inRoot)) {
      const sf = root.getSourceFile(this.abs(p));
      if (sf) sf.refreshFromFileSystemSync();
      else root.addSourceFileAtPathIfExists(this.abs(p));
    }
    for (const p of added.filter(inRoot)) {
      if (!root.getSourceFile(this.abs(p))) {
        root.addSourceFileAtPathIfExists(this.abs(p));
      }
    }
  }

  analyze(relPaths: string[]): Map<string, FileAnalysis> {
    const out = new Map<string, FileAnalysis>();
    // Group by owning project so a sub-project is built once per batch, and add
    // the whole group before analyzing so the program is created only once.
    const groups = new Map<SubProject | undefined, string[]>();
    for (const rel of relPaths) {
      const sub = this.subProjectOf(rel);
      groups.set(sub, [...(groups.get(sub) ?? []), rel]);
    }
    for (const group of groups.values()) {
      for (const rel of group) this.sourceFile(rel);
      for (const rel of group) out.set(rel, this.analyzeOne(rel));
    }
    return out;
  }

  private analyzeOne(rel: string): FileAnalysis {
    const sf = this.sourceFile(rel);
    if (!sf) {
      return { nodes: [{ id: fileNodeId(rel), kind: "file", name: rel, filePath: rel }], edges: [] };
    }
    const fid = fileNodeId(rel);
    const { nodes, fnIds, declIds } = extractSymbols(sf, rel);
    const resolver = new SymbolResolver(this.repoRoot, rel, declIds);
    const dynamic = findDynamicImports(sf);
    const edges = [
      ...extractImports(sf, rel, this.repoRoot, fid, dynamic),
      ...extractCalls(sf, rel, fnIds, fid, resolver),
      ...extractReferences(sf, rel, declIds, fid, resolver, dynamic),
    ];
    return { nodes, edges };
  }

  configFingerprint(relPath: string): string {
    const abs = this.abs(relPath);
    if (!existsSync(abs)) return "missing";
    // A bare base config (tsconfig.base.json) still fingerprints by its own
    // options; a config that extends it picks up its changes through parsing.
    let diagnostic = "";
    const parsed = ts.getParsedCommandLineOfConfigFile(abs, {}, {
      ...ts.sys,
      // Options only: don't walk the tree to expand `include`.
      readDirectory: () => [],
      onUnRecoverableConfigFileDiagnostic: (d) => {
        diagnostic = ts.flattenDiagnosticMessageText(d.messageText, "\n");
      },
    });
    if (!parsed) return `error:${diagnostic}`;
    const { configFilePath: _, pathsBasePath: __, ...options } = parsed.options as Record<string, unknown>;
    return createHash("sha1")
      .update(JSON.stringify([options, parsed.raw?.include, parsed.raw?.exclude, parsed.raw?.files]))
      .digest("hex")
      .slice(0, 16);
  }

  reset(): void {
    this._root = undefined;
    this._subProjects = undefined;
    this.active = undefined;
  }

  /**
   * A project only grows as files are analyzed, so indexing a large repo ran
   * out of memory. Dropping it costs re-parsing the imports the remaining
   * batches share; a repo that fits never pays that.
   */
  releaseIfLarge(): void {
    if (process.memoryUsage().heapUsed <= this.maxHeapBytes) return;
    this._root = undefined;
    this.active = undefined;
  }

  finishRefresh(): void {
    this.active = undefined;
  }

  /** Exposed for convention extractors that need AST access (M3). */
  getSourceFile(relPath: string) {
    return this.sourceFile(relPath);
  }
}
