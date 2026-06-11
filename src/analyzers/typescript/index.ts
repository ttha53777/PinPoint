import { existsSync } from "node:fs";
import path from "node:path";
import { Project, ScriptTarget, ts } from "ts-morph";
import type { Analyzer, FileAnalysis } from "../../types.js";
import { extractCalls } from "./calls.js";
import { fileNodeId } from "./ids.js";
import { extractImports } from "./imports.js";
import { extractSymbols } from "./symbols.js";

const EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

export class TypeScriptAnalyzer implements Analyzer {
  name = "typescript";
  private project: Project;

  constructor(private repoRoot: string) {
    const tsconfig = path.join(repoRoot, "tsconfig.json");
    if (existsSync(tsconfig)) {
      this.project = new Project({
        tsConfigFilePath: tsconfig,
        skipAddingFilesFromTsConfig: false,
      });
    } else {
      this.project = new Project({
        compilerOptions: {
          allowJs: true,
          jsx: ts.JsxEmit.Preserve,
          target: ScriptTarget.ES2022,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          strict: false,
        },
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
