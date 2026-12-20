import { existsSync } from "node:fs";
import path from "node:path";
import { Project, ScriptTarget, ts, type ResolutionHostFactory } from "ts-morph";
import type { Analyzer, FileAnalysis } from "../../types.js";
import { extractCalls } from "./calls.js";
import { fileNodeId } from "./ids.js";
import { extractImports } from "./imports.js";
import { extractSymbols } from "./symbols.js";

const EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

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
 * Module resolution that only lands inside the repo (plus TYPED_PACKAGES).
 * Other imports that resolve into node_modules are reported as unresolved, so
 * the program never parses third-party typings. The graph discards external
 * targets anyway, and those typings were ~60% of the heap on a 250K LOC
 * Next.js app (stripe, csstype, @types/node, ...): enough to crash on Node's
 * default heap limit.
 */
const repoOnlyResolution: ResolutionHostFactory = (host, getCompilerOptions) => {
  const cache = ts.createModuleResolutionCache(
    host.getCurrentDirectory?.() ?? process.cwd(),
    (f) => (host.useCaseSensitiveFileNames ? f : f.toLowerCase()),
    getCompilerOptions()
  );
  return {
    resolveModuleNames(moduleNames, containingFile, _reused, redirectedReference, options) {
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

export class TypeScriptAnalyzer implements Analyzer {
  name = "typescript";
  private project: Project;

  constructor(private repoRoot: string) {
    const tsconfig = path.join(repoRoot, "tsconfig.json");
    if (existsSync(tsconfig)) {
      this.project = new Project({
        tsConfigFilePath: tsconfig,
        skipAddingFilesFromTsConfig: false,
        resolutionHost: repoOnlyResolution,
        // allowJs: .js/.mjs files are indexed whatever the tsconfig says, and
        // the checker only binds them when JS is allowed.
        compilerOptions: { types: [], allowJs: true },
      });
    } else {
      this.project = new Project({
        compilerOptions: {
          allowJs: true,
          jsx: ts.JsxEmit.Preserve,
          target: ScriptTarget.ES2022,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          strict: false,
          types: [],
        },
        resolutionHost: repoOnlyResolution,
      });
    }
  }

  handles(relPath: string): boolean {
    return EXT.test(relPath);
  }

  private abs(relPath: string): string {
    return path.join(this.repoRoot, relPath);
  }

  onFilesChanged(changed: string[], added: string[], deleted: string[]): void {
    for (const p of deleted) {
      if (!this.handles(p)) continue;
      this.project.getSourceFile(this.abs(p))?.forget();
    }
    for (const p of changed) {
      if (!this.handles(p)) continue;
      const sf = this.project.getSourceFile(this.abs(p));
      if (sf) sf.refreshFromFileSystemSync();
      else this.project.addSourceFileAtPathIfExists(this.abs(p));
    }
    for (const p of added) {
      if (!this.handles(p)) continue;
      if (!this.project.getSourceFile(this.abs(p))) {
        this.project.addSourceFileAtPathIfExists(this.abs(p));
      }
    }
  }

  analyze(relPaths: string[]): Map<string, FileAnalysis> {
    const out = new Map<string, FileAnalysis>();
    for (const rel of relPaths) {
      const sf =
        this.project.getSourceFile(this.abs(rel)) ??
        this.project.addSourceFileAtPathIfExists(this.abs(rel));
      if (!sf) {
        out.set(rel, {
          nodes: [{ id: fileNodeId(rel), kind: "file", name: rel, filePath: rel }],
          edges: [],
        });
        continue;
      }
      const fid = fileNodeId(rel);
      const { nodes, fnIds } = extractSymbols(sf, rel);
      const edges = [
        ...extractImports(sf, rel, this.repoRoot, fid),
        ...extractCalls(sf, rel, this.repoRoot, fnIds, fid),
      ];
      out.set(rel, { nodes, edges });
    }
    return out;
  }

  /** Exposed for convention extractors that need AST access (M3). */
  getSourceFile(relPath: string) {
    return (
      this.project.getSourceFile(this.abs(relPath)) ??
      this.project.addSourceFileAtPathIfExists(this.abs(relPath))
    );
  }
}
