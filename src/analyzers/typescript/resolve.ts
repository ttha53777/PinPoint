import path from "node:path";
import { Node, SyntaxKind, type Symbol as MorphSymbol } from "ts-morph";
import { isIgnoredPath } from "../../indexer/scan.js";
import { moduleMemberOf } from "./dynamic.js";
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

  resolveSymbol(sym: MorphSymbol): Resolution {
    // A name destructured from a module is a use of that module's export.
    const local = sym.getDeclarations()[0];
    let target = (local && moduleMemberOf(local)) ?? sym;
    if (target.isAlias()) {
      const aliased = target.getAliasedSymbol();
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
    const container = containerOf(decl);
    const dstKey = symbolDstKey(declRel, declName, container);
    const dst = declRel === this.relPath ? this.declIds.get(decl) : undefined;
    return { kind: "repo", dst, dstKey };
  }
}

/** Top-level `const x = { … }` whose literal directly holds this member, if any. */
function objectOwner(member: Node): Node | undefined {
  let obj = member.getParent();
  if (!obj || !Node.isObjectLiteralExpression(obj)) return undefined;
  let cur: Node | undefined = obj.getParent();
  while (cur && (Node.isAsExpression(cur) || Node.isSatisfiesExpression(cur) || Node.isParenthesizedExpression(cur))) {
    cur = cur.getParent();
  }
  if (!cur || !Node.isVariableDeclaration(cur) || !isExtractedDeclaration(cur)) return undefined;
  return cur;
}

function isFunctionValued(member: Node): boolean {
  if (Node.isMethodDeclaration(member)) return true;
  if (Node.isPropertyAssignment(member) || Node.isPropertyDeclaration(member)) {
    const init = member.getInitializer();
    return !!init && (Node.isArrowFunction(init) || Node.isFunctionExpression(init));
  }
  return false;
}

/** The container name extract-symbols gives a method-like node. */
function containerOf(decl: Node): string | undefined {
  if (Node.isMethodDeclaration(decl) || Node.isPropertyAssignment(decl)) {
    const owner = objectOwner(decl);
    if (owner) return (owner as unknown as { getName(): string }).getName();
  }
  if (Node.isMethodDeclaration(decl) || Node.isConstructorDeclaration(decl) || Node.isPropertyDeclaration(decl)) {
    return decl.getFirstAncestorByKind(SyntaxKind.ClassDeclaration)?.getName();
  }
  return undefined;
}

/** Mirrors what extract-symbols actually turns into nodes. */
export function isExtractedDeclaration(decl: Node): boolean {
  // Function-valued members of a top-level object literal (`svc.create`).
  if ((Node.isMethodDeclaration(decl) || Node.isPropertyAssignment(decl)) && objectOwner(decl)) {
    return isFunctionValued(decl);
  }
  // Arrow-function class properties (`save = () => …`).
  if (Node.isPropertyDeclaration(decl)) {
    const cls = decl.getParent();
    return isFunctionValued(decl) && Node.isClassDeclaration(cls) && Node.isSourceFile(cls.getParent());
  }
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
