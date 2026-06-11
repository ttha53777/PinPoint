/**
 * Public API for per-repo `pinpoint.config.ts` files.
 *
 * Extractor kinds are a closed set: configs compose these declaratively
 * (plus small pure `derive`/`mapName` functions) — the core never runs
 * arbitrary AST visitors from target repos.
 */

export interface FileFacts {
  path: string;
  /** Exported function-like symbols (functions, arrow consts) in the file. */
  exportedFunctions: { name: string; startLine: number }[];
}

export interface DerivedNode {
  name: string;
  meta?: Record<string, unknown>;
  line?: number;
}

export type NodeExtractor =
  | {
      /** One or more nodes per file matching a glob, named from the path/file facts. */
      type: "file";
      glob: string;
      kind: string;
      derive: (relPath: string, facts: FileFacts) => DerivedNode | DerivedNode[] | null;
    }
  | {
      /** One node per string-literal member of an exported union type (event registries). */
      type: "export-literal-union";
      glob: string;
      kind: string;
      typeName: string;
    }
  | {
      /** One node per `model X { … }` in a Prisma schema. Node kind: prisma_model. */
      type: "prisma-models";
      schema: string;
    };

export type EdgeExtractor =
  | {
      /** Calls like emit(ctx, "x.y", …): edge from the enclosing symbol to the node named by a string-literal arg. */
      type: "call";
      callee: string;
      glob?: string;
      edgeKind: string;
      dst: { argIndex: number; literal: true; toNodeKind: string };
    }
  | {
      /** Member chains like ctx.db.<model>: edge to the node named by the accessed member. */
      type: "member-access";
      root: string;
      glob?: string;
      edgeKind: string;
      toNodeKind: string;
      /** Map the captured member name to the target node name (e.g. lowerCamel → PascalCase). Return null to skip. */
      mapName?: (member: string) => string | null;
    }
  | {
      /** Calls like buildContext({ requirePerm: "X" }): edge keyed by a string prop of an options object arg. */
      type: "call-options-literal";
      callee: string;
      prop: string;
      glob?: string;
      edgeKind: string;
      toNodeKind: string;
    }
  | {
      /** Named imports from files matching importFromGlob become edges (e.g. route validates schema). */
      type: "identifier-ref";
      glob: string;
      importFromGlob: string;
      edgeKind: string;
    };

export interface BoundaryRule {
  /** Shown in check_boundaries output, e.g. "services must not import other services". */
  name: string;
  /** Files matching this glob… */
  fromGlob: string;
  /** …must not import files matching this glob (same-file imports are always allowed). */
  toGlob: string;
}

export interface ConventionConfig {
  nodes?: NodeExtractor[];
  edges?: EdgeExtractor[];
  /** Architecture rules evaluated by the check_boundaries tool over import edges. */
  boundaries?: BoundaryRule[];
  /** Extra scan excludes beyond the defaults + .gitignore. */
  exclude?: string[];
}

export function defineConfig(config: ConventionConfig): ConventionConfig {
  return config;
}
