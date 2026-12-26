import { Node, SyntaxKind, type SourceFile } from "ts-morph";
import type { EdgeRec } from "../../types.js";
import { dynamicTarget, isLoaderImport, moduleMemberOf, type DynamicImport } from "./dynamic.js";
import type { Resolution, SymbolResolver } from "./resolve.js";
import { startLine } from "./lines.js";

/**
 * Usage edges beyond plain calls (which extract-calls owns):
 *   renders      <Foo /> / <ns.Foo>        → component Foo
 *   instantiates new Foo()                 → class Foo
 *   references   any other mention of a repo symbol: type annotations, values
 *                passed around (onClick={save}, arr.map(format)), extends,
 *                satisfies, typeof, …
 *
 * src is the innermost extracted declaration containing the usage (so a type
 * used inside an interface is attributed to that interface), else the file.
 * Exports used through a dynamic import count too: `m.foo` and `{ foo }` from
 * the module, `import("./x").T`, and the default export a lazy loader takes.
 *
 * One edge per (src, target, kind), at its first line: the graph answers
 * "who uses X", and the file:line points at the first use.
 */
export function extractReferences(
  sf: SourceFile,
  relPath: string,
  declIds: Map<Node, string>,
  fileId: string,
  resolver: SymbolResolver,
  dynamic: DynamicImport[] = []
): EdgeRec[] {
  const edges: EdgeRec[] = [];
  const seen = new Set<string>();
  // Only names bound at the top of this file (imports and top-level
  // declarations) can point at a graph node. Checking the name first skips
  // the checker for the vast majority of identifiers (locals, params, props).
  const candidates = topLevelNames(sf);
  if (dynamic.length > 0) {
    for (const b of sf.getDescendantsOfKind(SyntaxKind.BindingElement)) {
      if (moduleMemberOf(b)) candidates.add(b.getName());
    }
  }

  const enclosing = (node: Node): string => {
    let cur: Node | undefined = node.getParent();
    while (cur) {
      const id = declIds.get(cur);
      if (id) return id;
      cur = cur.getParent();
    }
    return fileId;
  };

  const add = (nameNode: Node, at: Node, kind: string): void => {
    if (!candidates.has(nameNode.getText()) && kind === "references") return;
    addResolved(resolver.resolve(nameNode), at, kind);
  };

  const addResolved = (res: Resolution, at: Node, kind: string): void => {
    if (res.kind !== "repo") return;
    const src = enclosing(at);
    if (res.dst !== undefined && res.dst === src) return; // self-reference
    const dedupe = `${src}|${res.dst ?? res.dstKey}|${kind}`;
    if (seen.has(dedupe)) return;
    seen.add(dedupe);
    edges.push({
      src,
      dst: res.dst,
      dstKey: res.dstKey,
      kind,
      filePath: relPath,
      line: startLine(at),
      confidence: "high",
    });
  };

  sf.forEachDescendant((node) => {
    if (Node.isJsxOpeningElement(node) || Node.isJsxSelfClosingElement(node)) {
      const tag = node.getTagNameNode();
      // Lowercase tags are intrinsic HTML elements.
      if (Node.isIdentifier(tag) && /^[A-Z]/.test(tag.getText())) add(tag, node, "renders");
      else if (Node.isPropertyAccessExpression(tag)) add(tag.getNameNode(), node, "renders");
      return;
    }
    if (Node.isNewExpression(node)) {
      const expr = node.getExpression();
      if (Node.isIdentifier(expr)) add(expr, node, "instantiates");
      else if (Node.isPropertyAccessExpression(expr)) add(expr.getNameNode(), node, "instantiates");
      return;
    }
    if (Node.isIdentifier(node) && isPlainReference(node)) add(node, node, "references");
    else if (dynamic.length > 0 && Node.isPropertyAccessExpression(node) && isPlainReference(node)) {
      // `m.foo` as a value. Only a module's member can be a top-level symbol;
      // members of objects and classes have a container (`file#svc.save`).
      const res = resolver.resolve(node.getNameNode());
      if (res.kind === "repo" && !res.dstKey.slice(res.dstKey.indexOf("#")).includes(".")) {
        addResolved(res, node, "references");
      }
    }
  });

  for (const imp of dynamic) {
    if (Node.isImportTypeNode(imp.node)) {
      let name: Node | undefined = imp.node.getQualifier();
      while (name && Node.isQualifiedName(name)) name = name.getLeft();
      if (name) addResolved(resolver.resolve(name), imp.node, "references");
    } else if (isLoaderImport(imp)) {
      const def = dynamicTarget(sf, imp)?.getDefaultExportSymbol();
      if (def) addResolved(resolver.resolveSymbol(def), imp.node, "references");
    }
  }

  return edges;
}

/** Names that can refer to a repo-level symbol from inside this file. */
function topLevelNames(sf: SourceFile): Set<string> {
  const names = new Set<string>();
  for (const imp of sf.getImportDeclarations()) {
    const def = imp.getDefaultImport();
    if (def) names.add(def.getText());
    for (const n of imp.getNamedImports()) names.add((n.getAliasNode() ?? n.getNameNode()).getText());
  }
  for (const f of sf.getFunctions()) if (f.getName()) names.add(f.getName()!);
  for (const c of sf.getClasses()) if (c.getName()) names.add(c.getName()!);
  for (const i of sf.getInterfaces()) names.add(i.getName());
  for (const t of sf.getTypeAliases()) names.add(t.getName());
  for (const e of sf.getEnums()) names.add(e.getName());
  for (const v of sf.getVariableDeclarations()) names.add(v.getName());
  return names;
}

/**
 * An identifier that is a use of some binding, and not one of: a call's
 * callee (extract-calls owns those), a JSX tag or `new` target (handled
 * above), a declaration's own name, a property/member name, or part of an
 * import/export clause.
 */
function isPlainReference(id: Node): boolean {
  const parent = id.getParent();
  if (!parent) return false;
  if (Node.isCallExpression(parent) && parent.getExpression() === id) return false;
  if (Node.isNewExpression(parent) && parent.getExpression() === id) return false;
  if (Node.isPropertyAccessExpression(parent) && parent.getNameNode() === id) return false;
  if (Node.isQualifiedName(parent) && parent.getRight() === id) return false;
  if (
    Node.isJsxOpeningElement(parent) ||
    Node.isJsxSelfClosingElement(parent) ||
    Node.isJsxClosingElement(parent) ||
    Node.isJsxAttribute(parent)
  ) {
    return false;
  }
  // `{ foo }` is a use of foo; any other named node owns its name.
  if (Node.isShorthandPropertyAssignment(parent)) return true;
  if ((parent as { getNameNode?(): Node | undefined }).getNameNode?.() === id) return false;
  const k = parent.getKind();
  if (
    k === SyntaxKind.ImportSpecifier ||
    k === SyntaxKind.ImportClause ||
    k === SyntaxKind.NamespaceImport ||
    k === SyntaxKind.ExportSpecifier ||
    k === SyntaxKind.ExportAssignment ||
    k === SyntaxKind.LabeledStatement ||
    k === SyntaxKind.BreakStatement ||
    k === SyntaxKind.ContinueStatement
  ) {
    return false;
  }
  return true;
}
