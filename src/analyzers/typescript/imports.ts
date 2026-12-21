import path from "node:path";
import type { Node, SourceFile } from "ts-morph";
import type { EdgeRec } from "../../types.js";
import { isIgnoredPath } from "../../indexer/scan.js";
import { startLine } from "./lines.js";

function toRel(repoRoot: string, absPath: string): string {
  return path.relative(repoRoot, absPath).split(path.sep).join("/");
}

/** Import/re-export edges from one file. src = the importing file's node id. */
export function extractImports(
  sf: SourceFile,
  relPath: string,
  repoRoot: string,
  fileId: string
): EdgeRec[] {
  const edges: EdgeRec[] = [];

  for (const imp of sf.getImportDeclarations()) {
    const names: string[] = [];
    const def = imp.getDefaultImport()?.getText();
    if (def) names.push(def);
    const ns = imp.getNamespaceImport()?.getText();
    if (ns) names.push(`* as ${ns}`);
    for (const n of imp.getNamedImports()) names.push(n.getName());
    edges.push(importEdge(sf, imp, "imports", names, relPath, repoRoot, fileId));
  }

  for (const exp of sf.getExportDeclarations()) {
    if (!exp.getModuleSpecifier()) continue;
    // Names as importers of this file see them; `export { a as b }` also
    // records b → a, so a use of the source's `a` can be followed here.
    const names: string[] = [];
    const renames: Record<string, string> = {};
    for (const n of exp.getNamedExports()) {
      const alias = n.getAliasNode()?.getText();
      names.push(alias ?? n.getName());
      if (alias && alias !== n.getName()) renames[alias] = n.getName();
    }
    const edge = importEdge(sf, exp, "exports_from", names, relPath, repoRoot, fileId);
    if (Object.keys(renames).length > 0) edge.meta = { ...edge.meta, renames };
    edges.push(edge);
  }

  return edges;
}

function importEdge(
  sf: SourceFile,
  decl: Node & {
    getModuleSpecifierValue(): string | undefined;
    getModuleSpecifierSourceFile(): SourceFile | undefined;
  },
  kind: string,
  names: string[],
  relPath: string,
  repoRoot: string,
  fileId: string
): EdgeRec {
  const spec = decl.getModuleSpecifierValue() ?? "";
  const target = decl.getModuleSpecifierSourceFile();
  const targetRel = target ? toRel(repoRoot, target.getFilePath()) : undefined;
  const inRepo =
    target !== undefined &&
    targetRel !== undefined &&
    !target.isInNodeModules() &&
    target.getFilePath().startsWith(repoRoot.split(path.sep).join("/")) &&
    !isIgnoredPath(targetRel); // imports of excluded files (e.g. generated code) count as external
  const dstKey = inRepo ? `file:${targetRel}` : `pkg:${spec}`;
  return {
    src: fileId,
    dstKey,
    kind,
    filePath: relPath,
    line: startLine(decl),
    meta: names.length ? { names } : undefined,
  };
}
