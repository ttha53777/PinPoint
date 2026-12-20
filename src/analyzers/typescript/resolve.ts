import path from "node:path";
import { Node, SyntaxKind, type Symbol as MorphSymbol } from "ts-morph";
import { isIgnoredPath } from "../../indexer/scan.js";
import { symbolDstKey } from "./ids.js";

/**
 * Where an identifier points:
 * - repo:     an extracted top-level declaration in this repo (graph-worthy)
 * - external: a package import, a node_modules/.d.ts declaration, or an
 *             import whose module doesn't resolve to a repo file
 * - local:    a repo declaration that isn't a graph node (locals, params,
 *             object-literal members, excluded files)
 * - unknown:  the checker found no symbol (untyped receiver, `any`)
 */
export type Resolution =
  | { kind: "repo"; dst?: string; dstKey: string }
  | { kind: "external" }
  | { kind: "local" }
  | { kind: "unknown" };

/**
 * Resolves identifiers to graph targets through the TypeChecker, caching per
 * symbol: a file mentions the same few imports hundreds of times.
 */
export class SymbolResolver {
  private cache = new Map<unknown, Resolution>();
  private repoPrefix: string;

  constructor(
    private repoRoot: string,
    private relPath: string,
    /** Same-file declaration node → node id, for direct (pre-resolved) edges. */
    private declIds: Map<Node, string>
  ) {
    this.repoPrefix = repoRoot.split(path.sep).join("/");
  }

  resolve(nameNode: Node): Resolution {
    let sym: MorphSymbol | undefined;
    try {
      const parent = nameNode.getParent();
      if (parent && Node.isShorthandPropertyAssignment(parent) && parent.getNameNode() === nameNode) {
        // `{ foo }`: the identifier's own symbol is the property, not the value.
        sym = nameNode.getProject().getTypeChecker().getShorthandAssignmentValueSymbol(parent);
      } else {
        sym = nameNode.getSymbol();
      }
    } catch {
      return { kind: "unknown" };
    }
    if (!sym) return { kind: "unknown" };
    const key = sym.compilerSymbol;
    const hit = this.cache.get(key);
    if (hit) return hit;
    const res = this.resolveSymbol(sym);
    this.cache.set(key, res);
    return res;
  }

  private resolveSymbol(sym: MorphSymbol): Resolution {
    let target = sym;
    if (sym.isAlias()) {
      const aliased = sym.getAliasedSymbol();
      // An import that resolves nowhere: third-party (we don't load their
      // typings) or broken. Either way, not a repo edge.
      if (!aliased || aliased.getDeclarations().length === 0) return { kind: "external" };
      target = aliased;
    }
    const decl = target.getDeclarations()[0];
    if (!decl) return { kind: "unknown" };
    const declSf = decl.getSourceFile();
    if (
      declSf.isInNodeModules() ||
      declSf.isDeclarationFile() ||
      !declSf.getFilePath().startsWith(this.repoPrefix)
    ) {
      return { kind: "external" };
    }
    const declRel = path.relative(this.repoRoot, declSf.getFilePath()).split(path.sep).join("/");
    if (isIgnoredPath(declRel) || !isExtractedDeclaration(decl)) return { kind: "local" };

    // Name the target the way extract-symbols names nodes: by declaration name,
    // so `export default function Foo` resolves to "Foo", not "default".
    const declName =
      (Node.isConstructorDeclaration(decl) ? "constructor" : undefined) ??
      (decl as { getName?(): string | undefined }).getName?.() ??
      target.getName();
    const container =
      Node.isMethodDeclaration(decl) || Node.isConstructorDeclaration(decl)
        ? decl.getFirstAncestorByKind(SyntaxKind.ClassDeclaration)?.getName()
        : undefined;
    const dstKey = symbolDstKey(declRel, declName, container);
    const dst = declRel === this.relPath ? this.declIds.get(decl) : undefined;
    return { kind: "repo", dst, dstKey };
  }
}

/** Mirrors what extract-symbols actually turns into nodes. */
export function isExtractedDeclaration(decl: Node): boolean {
  if (
    Node.isFunctionDeclaration(decl) ||
    Node.isInterfaceDeclaration(decl) ||
    Node.isTypeAliasDeclaration(decl) ||
    Node.isEnumDeclaration(decl)
  ) {
    return Node.isSourceFile(decl.getParent());
  }
  if (Node.isVariableDeclaration(decl)) {
    // top-level `const x = …` (VariableDeclaration → list → statement → SourceFile)
    return Node.isSourceFile(decl.getParent()?.getParent()?.getParent() ?? decl);
  }
  if (
    Node.isMethodDeclaration(decl) ||
    Node.isConstructorDeclaration(decl) ||
    Node.isClassDeclaration(decl)
  ) {
    const cls = Node.isClassDeclaration(decl)
      ? decl
      : decl.getFirstAncestorByKind(SyntaxKind.ClassDeclaration);
    return cls !== undefined && Node.isSourceFile(cls.getParent());
  }
  return false;
}
