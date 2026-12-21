import { ts, type Node } from "ts-morph";

/**
 * 1-based line of a node's start (leading trivia and JSDoc excluded), via the
 * source file's cached line map: O(log n). ts-morph's getStartLineNumber()
 * re-counts newlines from the top of the file on every call, which made line
 * lookups the single largest cost of a full index.
 */
export function startLine(node: Node): number {
  return lineAt(node, node.getStart());
}

/** 1-based line of a node's end. Same as ts-morph's getEndLineNumber(). */
export function endLine(node: Node): number {
  return lineAt(node, node.getEnd());
}

function lineAt(node: Node, pos: number): number {
  return ts.getLineAndCharacterOfPosition(node.getSourceFile().compilerNode, pos).line + 1;
}
