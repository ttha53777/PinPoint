import path from "node:path";
import { Node, SyntaxKind, type SourceFile } from "ts-morph";
import type { EdgeRec } from "../../types.js";
import { isIgnoredPath } from "../../indexer/scan.js";
import { symbolDstKey } from "./ids.js";

/** Callee prefixes that are never interesting in-repo call edges. */
const NOISE = [
  "console.",
  "JSON.",
  "Math.",
  "Object.",
  "Array.",
  "Promise.",
  "Number.",
  "String.",
  "Boolean.",
  "Date.",
  "RegExp.",
  "Symbol.",
  "Reflect.",
  "Buffer.",
  "process.",
  "performance.",
  "crypto.",
  "structuredClone",
  "setTimeout",
  "setInterval",
  "clearTimeout",
  "clearInterval",
  "parseInt",
  "parseFloat",
  "isNaN",
  "fetch(",
  "require(",
];

const MAX_RESOLUTIONS_PER_FILE = 500;

function isNoise(text: string): boolean {
  return NOISE.some((n) => text.startsWith(n));
}

/**
 * Call edges. src = the enclosing extracted function/method node (or the file
 * node at top level). Targets resolve through the TypeChecker when possible
 * (confidence 'high'); otherwise fall back to a name-match key resolved later
 * only if the name is unique in the index (confidence 'name').
 */
export function extractCalls(
  sf: SourceFile,
  relPath: string,
  repoRoot: string,
  fnIds: Map<Node, string>,
  fileId: string
): EdgeRec[] {
  const edges: EdgeRec[] = [];
  const repoPrefix = repoRoot.split(path.sep).join("/");
  let resolutions = 0;

  const enclosing = (node: Node): string => {
    let cur: Node | undefined = node.getParent();
    while (cur) {
      const id = fnIds.get(cur);
      if (id) return id;
      cur = cur.getParent();
    }
    return fileId;
  };

  for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const callee = call.getExpression();
    const calleeText = callee.getText();
    if (isNoise(calleeText) || calleeText.length > 120) continue;

    let nameNode: Node | undefined;
    if (Node.isIdentifier(callee)) nameNode = callee;
    else if (Node.isPropertyAccessExpression(callee)) nameNode = callee.getNameNode();
    else continue;

    const calleeName = nameNode.getText();
    const src = enclosing(call);
    const line = call.getStartLineNumber();

    if (resolutions >= MAX_RESOLUTIONS_PER_FILE) {
      edges.push(nameFallback(src, calleeName, relPath, line));
      continue;
    }
    resolutions++;

    try {
      const sym = nameNode.getSymbol();
      const aliased = sym?.getAliasedSymbol() ?? sym;
      const decl = aliased?.getDeclarations()[0];
      const declSf = decl?.getSourceFile();
      if (
        decl &&
        declSf &&
        !declSf.isInNodeModules() &&
        !declSf.isDeclarationFile() &&
        declSf.getFilePath().startsWith(repoPrefix)
      ) {
        const declRel = path
          .relative(repoRoot, declSf.getFilePath())
          .split(path.sep)
          .join("/");
        // Only emit edges to declarations the indexer actually extracts as
        // nodes: top-level functions/consts/classes and class methods. Calls
        // resolving to object-literal members, interface signatures, nested
        // functions, or excluded files would only create dangling keys.
        if (isIgnoredPath(declRel) || !isExtractedDeclaration(decl)) continue;
        if (declRel === relPath && fnIds.has(decl)) {
          // same-file call, direct id
          edges.push({
            src,
            dst: fnIds.get(decl),
            dstKey: symbolDstKey(declRel, aliased!.getName()),
            kind: "calls",
            filePath: relPath,
            line,
            confidence: "high",
          });
          continue;
        }
        const container = Node.isMethodDeclaration(decl)
          ? decl.getFirstAncestorByKind(SyntaxKind.ClassDeclaration)?.getName()
          : undefined;
        edges.push({
          src,
          dstKey: symbolDstKey(declRel, aliased!.getName(), container),
          kind: "calls",
          filePath: relPath,
          line,
          confidence: "high",
        });
        continue;
      }
      if (declSf && (declSf.isInNodeModules() || declSf.isDeclarationFile())) {
        continue; // external call, not graph-worthy
      }
    } catch {
      // checker failure → fall through to name match
    }
    edges.push(nameFallback(src, calleeName, relPath, line));
  }

  return edges;
}

/** Mirrors what extract-symbols actually turns into nodes. */
function isExtractedDeclaration(decl: Node): boolean {
  if (Node.isFunctionDeclaration(decl)) {
    return Node.isSourceFile(decl.getParent());
  }
  if (Node.isVariableDeclaration(decl)) {
    // top-level `const x = …` (VariableDeclaration → list → statement → SourceFile)
    return Node.isSourceFile(decl.getParent()?.getParent()?.getParent() ?? decl);
  }
  if (Node.isMethodDeclaration(decl) || Node.isClassDeclaration(decl)) {
    const cls = Node.isClassDeclaration(decl)
      ? decl
      : decl.getFirstAncestorByKind(SyntaxKind.ClassDeclaration);
    return cls !== undefined && Node.isSourceFile(cls.getParent());
  }
  return false;
}

function nameFallback(src: string, calleeName: string, relPath: string, line: number): EdgeRec {
  return {
    src,
    dstKey: `name:${calleeName}`,
    kind: "calls",
    filePath: relPath,
    line,
    confidence: "name",
  };
}
