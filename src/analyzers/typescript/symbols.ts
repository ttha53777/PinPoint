import {
  Node,
  SyntaxKind,
  type ClassDeclaration,
  type SourceFile,
  type VariableStatement,
} from "ts-morph";
import type { NodeRec } from "../../types.js";
import { cleanTypeText, fileNodeId, nodeId } from "./ids.js";
import { endLine, startLine } from "./lines.js";

type FunctionLike = Node & {
  getParameters(): { getName(): string; getTypeNode(): Node | undefined }[];
  getReturnTypeNode?(): Node | undefined;
};

export interface SymbolExtraction {
  nodes: NodeRec[];
  /** Function-like declaration node → its graph node id (used to attribute call edges). */
  fnIds: Map<Node, string>;
  /**
   * Every extracted declaration (functions, classes, methods, interfaces, types,
   * enums, top-level variables, plus function-valued initializers) → node id.
   * Used to attribute references to the declaration they appear in.
   */
  declIds: Map<Node, string>;
}

function fnSignature(fn: Node): string {
  const f = fn as unknown as FunctionLike;
  const params = f
    .getParameters()
    .map((p) => {
      const t = p.getTypeNode()?.getText();
      return t ? `${p.getName()}: ${t}` : p.getName();
    })
    .join(", ");
  let ret = f.getReturnTypeNode?.()?.getText();
  if (!ret) {
    try {
      ret = (fn as any).getReturnType?.().getText(fn);
    } catch {
      ret = undefined;
    }
    // Third-party typings aren't loaded, so inference through them (JSX,
    // framework return types) degrades to `any`: say nothing rather than
    // something wrong.
    if (ret === "any") ret = undefined;
  }
  return cleanTypeText(`(${params})${ret ? ` => ${ret}` : ""}`, 160);
}

function firstDocLine(node: Node): string | undefined {
  const docs = (node as any).getJsDocs?.();
  const desc: string | undefined = docs?.[0]?.getDescription?.()?.trim();
  if (!desc) return undefined;
  return desc.split("\n")[0]?.trim() || undefined;
}

function hasJsx(fn: Node): boolean {
  let found = false;
  fn.forEachDescendant((d, traversal) => {
    const k = d.getKind();
    if (
      k === SyntaxKind.JsxOpeningElement ||
      k === SyntaxKind.JsxSelfClosingElement ||
      k === SyntaxKind.JsxFragment
    ) {
      found = true;
      traversal.stop();
    }
  });
  return found;
}

function isComponentName(name: string): boolean {
  return /^[A-Z]/.test(name);
}

export function extractSymbols(sf: SourceFile, relPath: string): SymbolExtraction {
  const nodes: NodeRec[] = [];
  const fnIds = new Map<Node, string>();
  const declIds = new Map<Node, string>();
  const isTsx = relPath.endsWith(".tsx") || relPath.endsWith(".jsx");

  nodes.push({ id: fileNodeId(relPath), kind: "file", name: relPath, filePath: relPath });

  const push = (
    kind: string,
    name: string,
    decl: Node,
    opts: { container?: string; exported?: boolean; signature?: string; doc?: string } = {}
  ): string => {
    const id = nodeId(kind, relPath, opts.container, name);
    nodes.push({
      id,
      kind,
      name,
      filePath: relPath,
      container: opts.container,
      startLine: startLine(decl),
      endLine: endLine(decl),
      exported: opts.exported ?? false,
      signature: opts.signature,
      doc: opts.doc,
    });
    declIds.set(decl, id);
    return id;
  };

  for (const fn of sf.getFunctions()) {
    const name = fn.getName() ?? "default";
    const kind = isTsx && isComponentName(name) && hasJsx(fn) ? "component" : "function";
    const id = push(kind, name, fn, {
      exported: fn.isExported(),
      signature: fnSignature(fn),
      doc: firstDocLine(fn),
    });
    fnIds.set(fn, id);
  }

  for (const cls of sf.getClasses()) {
    const className = cls.getName() ?? "default";
    push("class", className, cls, {
      exported: cls.isExported(),
      doc: firstDocLine(cls),
      signature: classSignature(cls),
    });
    for (const m of [...cls.getMethods(), ...cls.getConstructors()]) {
      const mName = Node.isConstructorDeclaration(m) ? "constructor" : m.getName();
      const id = push("method", mName, m, {
        container: className,
        exported: cls.isExported(),
        signature: fnSignature(m),
        doc: firstDocLine(m),
      });
      fnIds.set(m, id);
    }
  }

  for (const i of sf.getInterfaces()) {
    push("interface", i.getName(), i, {
      exported: i.isExported(),
      doc: firstDocLine(i),
      signature: cleanTypeText(
        `{ ${i.getMembers().map((m) => m.getText().replace(/;$/, "")).join("; ")} }`,
        160
      ),
    });
  }

  for (const t of sf.getTypeAliases()) {
    push("type", t.getName(), t, {
      exported: t.isExported(),
      doc: firstDocLine(t),
      signature: cleanTypeText(`= ${t.getTypeNode()?.getText() ?? "?"}`, 160),
    });
  }

  for (const e of sf.getEnums()) {
    push("enum", e.getName(), e, {
      exported: e.isExported(),
      doc: firstDocLine(e),
      signature: cleanTypeText(`{ ${e.getMembers().map((m) => m.getName()).join(", ")} }`, 160),
    });
  }

  for (const stmt of sf.getVariableStatements()) {
    const exported = stmt.isExported();
    const doc = firstDocLine(stmt as VariableStatement);
    for (const decl of stmt.getDeclarations()) {
      const name = decl.getName();
      const init = decl.getInitializer();
      const isFn =
        init !== undefined &&
        (Node.isArrowFunction(init) || Node.isFunctionExpression(init));
      if (isFn) {
        const kind = isTsx && isComponentName(name) && hasJsx(init) ? "component" : "function";
        const id = push(kind, name, decl, { exported, signature: fnSignature(init), doc });
        fnIds.set(init, id);
        declIds.set(init, id);
      } else {
        const typeText = decl.getTypeNode()?.getText();
        const initText = init ? cleanTypeText(`= ${init.getText()}`, 60) : undefined;
        push("const", name, decl, {
          exported,
          signature: typeText ? cleanTypeText(`: ${typeText}`, 120) : initText,
          doc,
        });
      }
    }
  }

  return { nodes, fnIds, declIds };
}

function classSignature(cls: ClassDeclaration): string | undefined {
  const ext = cls.getExtends()?.getText();
  const impl = cls.getImplements().map((i) => i.getText());
  const parts: string[] = [];
  if (ext) parts.push(`extends ${ext}`);
  if (impl.length) parts.push(`implements ${impl.join(", ")}`);
  return parts.length ? cleanTypeText(parts.join(" "), 120) : undefined;
}
