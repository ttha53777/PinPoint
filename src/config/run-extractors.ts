import { readFileSync } from "node:fs";
import path from "node:path";
import { minimatch } from "minimatch";
import { Node, SyntaxKind, type SourceFile } from "ts-morph";
import { nodeId } from "../analyzers/typescript/ids.js";
import { startLine } from "../analyzers/typescript/lines.js";
import { extractPrismaModels } from "../extractors/prisma-models.js";
import type { EdgeRec, FileAnalysis, NodeRec } from "../types.js";
import type { ConventionConfig, DerivedNode, FileFacts } from "./types.js";

export interface SourceFileProvider {
  getSourceFile(relPath: string): SourceFile | undefined;
}

/** Runs the declarative convention extractors during the per-file index pass. */
export class ConventionRunner {
  private counts = new Map<string, number>();

  constructor(
    private repoRoot: string,
    private config: ConventionConfig,
    private sfProvider: SourceFileProvider
  ) {}

  matchCounts(): string {
    if (this.counts.size === 0) return "(no matches yet)";
    return [...this.counts.entries()].map(([k, v]) => `${k}=${v}`).join(" ");
  }

  private bump(key: string, n = 1): void {
    this.counts.set(key, (this.counts.get(key) ?? 0) + n);
  }

  augment(relPath: string, analysis: FileAnalysis): void {
    const fileNode = analysis.nodes.find((n) => n.kind === "file");
    const fileNodeIdStr = fileNode?.id ?? "";

    for (const ex of this.config.nodes ?? []) {
      if (ex.type === "file") {
        if (!minimatch(relPath, ex.glob)) continue;
        const facts: FileFacts = {
          path: relPath,
          exportedFunctions: analysis.nodes
            .filter((n) => n.exported && (n.kind === "function" || n.kind === "component"))
            .map((n) => ({ name: n.name, startLine: n.startLine ?? 1 })),
        };
        const derived = ex.derive(relPath, facts);
        if (!derived) continue;
        const list = Array.isArray(derived) ? derived : [derived];
        for (const d of list) {
          analysis.nodes.push(makeNode(ex.kind, relPath, d));
          this.bump(`node/${ex.kind}`);
        }
      } else if (ex.type === "export-literal-union") {
        if (!minimatch(relPath, ex.glob)) continue;
        const sf = this.sfProvider.getSourceFile(relPath);
        if (!sf) continue;
        for (const entry of registryEntries(sf, ex.typeName)) {
          analysis.nodes.push(makeNode(ex.kind, relPath, entry));
          this.bump(`node/${ex.kind}`);
        }
      } else if (ex.type === "prisma-models") {
        if (relPath !== ex.schema) continue;
        const content = readFileSync(path.join(this.repoRoot, relPath), "utf8");
        const models = extractPrismaModels(relPath, content);
        analysis.nodes.push(...models);
        this.bump("node/prisma_model", models.length);
      }
    }

    const edgeExtractors = (this.config.edges ?? []).filter(
      (ex) => !("glob" in ex && ex.glob) || minimatch(relPath, (ex as { glob: string }).glob)
    );
    if (edgeExtractors.length === 0) return;

    // identifier-ref works off already-extracted import edges; the rest need the AST.
    for (const ex of edgeExtractors) {
      if (ex.type !== "identifier-ref") continue;
      for (const e of analysis.edges) {
        if (e.kind !== "imports" || !e.dstKey?.startsWith("file:")) continue;
        const target = e.dstKey.slice(5);
        if (!minimatch(target, ex.importFromGlob)) continue;
        const names = (e.meta?.names as string[] | undefined) ?? [];
        for (const name of names) {
          analysis.edges.push({
            src: fileNodeIdStr,
            dstKey: `${target}#${name}`,
            kind: ex.edgeKind,
            filePath: relPath,
            line: e.line,
          });
          this.bump(`edge/${ex.edgeKind}`);
        }
      }
    }

    const astExtractors = edgeExtractors.filter((ex) => ex.type !== "identifier-ref");
    if (astExtractors.length === 0) return;
    const sf = this.sfProvider.getSourceFile(relPath);
    if (!sf) return;

    // One symbol node lookup table for src attribution: narrowest enclosing symbol.
    const symbolNodes = analysis.nodes.filter(
      (n) => n.kind !== "file" && n.startLine !== undefined && n.endLine !== undefined
    );
    const enclosing = (line: number): string => {
      let best: NodeRec | undefined;
      for (const n of symbolNodes) {
        if (n.startLine! <= line && line <= n.endLine!) {
          if (!best || n.endLine! - n.startLine! < best.endLine! - best.startLine!) best = n;
        }
      }
      return best?.id ?? fileNodeIdStr;
    };

    for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const calleeText = call.getExpression().getText();
      const line = startLine(call);
      for (const ex of astExtractors) {
        if (ex.type === "call") {
          if (calleeText !== ex.callee && !calleeText.endsWith(`.${ex.callee}`)) continue;
          const arg = call.getArguments()[ex.dst.argIndex];
          const value = literalValue(arg);
          if (value === undefined) continue;
          analysis.edges.push({
            src: enclosing(line),
            dstKey: `${ex.dst.toNodeKind}:${value}`,
            kind: ex.edgeKind,
            filePath: relPath,
            line,
            meta: { value },
          });
          this.bump(`edge/${ex.edgeKind}`);
        } else if (ex.type === "call-options-literal") {
          if (calleeText !== ex.callee && !calleeText.endsWith(`.${ex.callee}`)) continue;
          for (const arg of call.getArguments()) {
            if (!Node.isObjectLiteralExpression(arg)) continue;
            const prop = arg.getProperty(ex.prop);
            if (!prop || !Node.isPropertyAssignment(prop)) continue;
            const value = literalValue(prop.getInitializer());
            if (value === undefined) continue;
            analysis.edges.push({
              src: enclosing(line),
              dstKey: `${ex.toNodeKind}:${value}`,
              kind: ex.edgeKind,
              filePath: relPath,
              line,
              meta: { value },
            });
            this.bump(`edge/${ex.edgeKind}`);
          }
        }
      }
    }

    const memberExtractors = astExtractors.filter((ex) => ex.type === "member-access");
    if (memberExtractors.length > 0) {
      const seen = new Set<string>();
      for (const pa of sf.getDescendantsOfKind(SyntaxKind.PropertyAccessExpression)) {
        for (const ex of memberExtractors) {
          if (pa.getExpression().getText() !== ex.root) continue;
          const member = pa.getName();
          const mapped = ex.mapName ? ex.mapName(member) : member;
          if (mapped === null || mapped === undefined) continue; // config opted out of this member
          const line = startLine(pa);
          const srcId = enclosing(line);
          const dedup = `${ex.edgeKind}|${srcId}|${mapped}`;
          if (seen.has(dedup)) continue; // one edge per (symbol, model), not per usage
          seen.add(dedup);
          analysis.edges.push({
            src: srcId,
            dstKey: `${ex.toNodeKind}:${mapped}`,
            kind: ex.edgeKind,
            filePath: relPath,
            line,
          });
          this.bump(`edge/${ex.edgeKind}`);
        }
      }
    }
  }
}

/**
 * Names declared by an exported "registry": a type alias of string-literal
 * union, an interface (its property names — quoted keys like "excuse.approved"
 * included), or a const whose initializer is an object literal (its keys) or
 * an array/Set of string literals.
 */
function registryEntries(sf: SourceFile, exportName: string): DerivedNode[] {
  const out: DerivedNode[] = [];

  const iface = sf.getInterface(exportName);
  if (iface) {
    for (const p of iface.getProperties()) {
      out.push({ name: p.getName().replace(/^["']|["']$/g, ""), line: startLine(p) });
    }
    return out;
  }

  const alias = sf.getTypeAlias(exportName);
  if (alias) {
    for (const lit of alias.getDescendantsOfKind(SyntaxKind.StringLiteral)) {
      out.push({ name: lit.getLiteralValue(), line: startLine(lit) });
    }
    return out;
  }

  const variable = sf.getVariableDeclaration(exportName);
  let init = variable?.getInitializer();
  // unwrap `… as const`, `… satisfies T`, parens
  while (
    init &&
    (Node.isAsExpression(init) || Node.isSatisfiesExpression(init) || Node.isParenthesizedExpression(init))
  ) {
    init = init.getExpression();
  }
  if (init) {
    if (Node.isObjectLiteralExpression(init)) {
      for (const p of init.getProperties()) {
        if (Node.isPropertyAssignment(p) || Node.isShorthandPropertyAssignment(p)) {
          out.push({ name: p.getName().replace(/^["']|["']$/g, ""), line: startLine(p) });
        }
      }
    } else {
      for (const lit of init.getDescendantsOfKind(SyntaxKind.StringLiteral)) {
        out.push({ name: lit.getLiteralValue(), line: startLine(lit) });
      }
    }
  }
  return out;
}

function makeNode(kind: string, relPath: string, d: DerivedNode): NodeRec {
  return {
    id: nodeId(kind, relPath, undefined, d.name),
    kind,
    name: d.name,
    filePath: relPath,
    startLine: d.line ?? 1,
    exported: true,
    meta: d.meta,
  };
}

function literalValue(node: Node | undefined): string | undefined {
  if (!node) return undefined;
  if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) {
    return node.getLiteralValue();
  }
  return undefined;
}

export type { EdgeRec };
