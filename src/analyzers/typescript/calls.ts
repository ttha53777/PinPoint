import { Node, SyntaxKind, type SourceFile } from "ts-morph";
import type { EdgeRec } from "../../types.js";
import type { SymbolResolver } from "./resolve.js";
import { startLine } from "./lines.js";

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

function isNoise(text: string): boolean {
  return NOISE.some((n) => text.startsWith(n));
}

/**
 * Call edges. src = the enclosing extracted function/method node (or the file
 * node at top level). Targets resolve through the TypeChecker (confidence
 * 'high'). A bare `foo()` the checker can't resolve falls back to a name-match
 * key, resolved later only if the name is unique in the index (confidence
 * 'name'). An unresolved `x.foo()` is dropped: its receiver is untyped or
 * third-party, and a name guess there is almost always wrong.
 */
export function extractCalls(
  sf: SourceFile,
  relPath: string,
  fnIds: Map<Node, string>,
  fileId: string,
  resolver: SymbolResolver
): EdgeRec[] {
  const edges: EdgeRec[] = [];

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

    const src = enclosing(call);
    const line = startLine(call);
    const res = resolver.resolve(nameNode);
    if (res.kind === "repo") {
      edges.push({ src, dst: res.dst, dstKey: res.dstKey, kind: "calls", filePath: relPath, line, confidence: "high" });
    } else if (res.kind === "unknown" && Node.isIdentifier(callee)) {
      edges.push(nameFallback(src, nameNode.getText(), relPath, line));
    }
  }

  return edges;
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
