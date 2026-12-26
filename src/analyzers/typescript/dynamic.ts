import { Node, SyntaxKind, SymbolFlags, ts, type SourceFile } from "ts-morph";

/** One `import("./x")` expression or `import("./x").T` type. */
export interface DynamicImport {
  node: Node;
  /** The module specifier's string literal. */
  literal: Node;
  spec: string;
  /** False for an import type, which is erased like `import type`. */
  runtime: boolean;
}

/** Every import() in a file whose module is a literal; a computed one can't be followed. */
export function findDynamicImports(sf: SourceFile): DynamicImport[] {
  // Most files have none: skip walking them.
  if (!/\bimport\s*\(/.test(sf.getFullText())) return [];
  const out: DynamicImport[] = [];
  const add = (node: Node, literal: Node | undefined, runtime: boolean) => {
    if (literal && (Node.isStringLiteral(literal) || Node.isNoSubstitutionTemplateLiteral(literal))) {
      out.push({ node, literal, spec: literal.getLiteralValue(), runtime });
    }
  };
  sf.forEachDescendant((node) => {
    if (Node.isCallExpression(node) && node.getExpression().getKind() === SyntaxKind.ImportKeyword) {
      add(node, node.getArguments()[0], true);
    } else if (Node.isImportTypeNode(node)) {
      const arg = node.getArgument();
      if (Node.isLiteralTypeNode(arg)) add(node, arg.getLiteral(), false);
    }
  });
  return out;
}

/** The loaded file an import() points at, if it resolves to one. */
export function dynamicTarget(sf: SourceFile, imp: DynamicImport): SourceFile | undefined {
  const decl = imp.literal.getSymbol()?.getDeclarations()[0];
  if (decl && Node.isSourceFile(decl)) return decl;
  // A file with no imports or exports isn't a module, so it has no symbol.
  const project = sf.getProject();
  const resolved = ts.resolveModuleName(
    imp.spec,
    sf.getFilePath(),
    project.getCompilerOptions(),
    project.getModuleResolutionHost()
  ).resolvedModule;
  return resolved && project.getSourceFile(resolved.resolvedFileName);
}

/**
 * Whether a function returning this import() is handed to a call, as in
 * `lazy(() => import("./x"))` or `dynamic({ loader: () => import("./x") })`.
 * Such loaders use the module's default export without naming it.
 */
export function isLoaderImport(imp: DynamicImport): boolean {
  if (!imp.runtime) return false;
  let cur = imp.node.getParent();
  while (cur && (Node.isParenthesizedExpression(cur) || Node.isAwaitExpression(cur))) cur = cur.getParent();
  if (cur && Node.isReturnStatement(cur)) cur = cur.getParent()?.getParent();
  if (!cur || !(Node.isArrowFunction(cur) || Node.isFunctionExpression(cur) || Node.isMethodDeclaration(cur))) {
    return false;
  }
  let holder: Node | undefined = Node.isMethodDeclaration(cur) ? cur : cur.getParent();
  if (holder && (Node.isPropertyAssignment(holder) || Node.isMethodDeclaration(holder))) {
    holder = holder.getParent()?.getParent();
  }
  return Node.isCallExpression(holder);
}

/**
 * For `{ foo }` or `{ foo: bar }` destructured from a module (`const { foo } =
 * await import("./x")`), the module's own `foo` symbol.
 */
export function moduleMemberOf(decl: Node) {
  if (!Node.isBindingElement(decl) || decl.getDotDotDotToken()) return undefined;
  const pattern = decl.getParent();
  if (!Node.isObjectBindingPattern(pattern)) return undefined;
  const type = pattern.getType();
  if (!type.getSymbol()?.hasFlags(SymbolFlags.ValueModule)) return undefined;
  const prop = decl.getPropertyNameNode();
  return type.getProperty(prop && Node.isStringLiteral(prop) ? prop.getLiteralValue() : (prop ?? decl.getNameNode()).getText());
}
