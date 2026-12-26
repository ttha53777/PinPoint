import path from "node:path";
import { Minimatch } from "minimatch";
import { TypeScriptAnalyzer } from "./analyzers/typescript/index.js";
import { getMeta, indexDbPath, openDb, setMeta, wipe, type Db } from "./graph/db.js";
import { CALL_KINDS, Queries, USAGE_KINDS, type EdgeRow, type NodeRow } from "./graph/queries.js";
import { Store } from "./graph/store.js";
import { Indexer, type RefreshSummary } from "./indexer/incremental.js";
import { limitHint, metaOf, nodeLine, truncate } from "./mcp/format.js";
import { loadConventions, type LoadedConventions } from "./config/load.js";

export interface EngineOptions {
  dbPath?: string;
  /**
   * Skip the per-tool-call freshness check when the last refresh finished
   * less than this many ms ago. A no-op check costs ~40ms (repo scan), and
   * agents often fire several tool calls back to back. 0 (default) checks
   * every call; the MCP server turns it on.
   */
  refreshDebounceMs?: number;
  /** Called during a refresh as files are analyzed. */
  onProgress?: (done: number, total: number) => void;
}

/**
 * One Engine per served repo: owns the DB, the warm analyzer, and the
 * incremental indexer. Every public query method starts with a freshness
 * check so answers always reflect the current state of the repo.
 */
export class Engine {
  readonly queries: Queries;
  private indexer: Indexer;
  lastRefresh?: RefreshSummary;
  /** performance.now() when the last refresh finished. */
  private lastRefreshAt = -Infinity;

  private constructor(
    readonly repoRoot: string,
    readonly db: Db,
    private store: Store,
    private analyzer: TypeScriptAnalyzer,
    readonly conventions: LoadedConventions,
    private refreshDebounceMs: number,
    onProgress?: (done: number, total: number) => void
  ) {
    this.queries = new Queries(db);
    this.indexer = new Indexer(
      repoRoot,
      store,
      [analyzer],
      { extraFiles: conventions.extraFiles, exclude: conventions.exclude },
      conventions.augmenter(analyzer),
      onProgress
    );
  }

  static open(repoRoot: string, opts: EngineOptions = {}): Engine {
    const root = path.resolve(repoRoot);
    const db = openDb(opts.dbPath ?? indexDbPath(root), root);
    const conventions = loadConventions(root);
    // Convention config changed → previous extraction is stale → full rebuild.
    if (getMeta(db, "config_hash") !== conventions.hash) {
      wipe(db);
      setMeta(db, "config_hash", conventions.hash);
    }
    const store = new Store(db);
    const analyzer = new TypeScriptAnalyzer(root);
    return new Engine(root, db, store, analyzer, conventions, opts.refreshDebounceMs ?? 0, opts.onProgress);
  }

  /** Always rescans. Tool methods go through ensureFresh() instead. */
  refresh(): RefreshSummary {
    this.lastRefresh = this.indexer.refresh();
    this.lastRefreshAt = performance.now();
    return this.lastRefresh;
  }

  private ensureFresh(): void {
    if (performance.now() - this.lastRefreshAt < this.refreshDebounceMs) return;
    this.refresh();
  }

  fullReindex(): RefreshSummary {
    wipe(this.db);
    setMeta(this.db, "config_hash", this.conventions.hash);
    return this.refresh();
  }

  // ---- tools (all return compact text) ----

  searchSymbols(args: {
    query: string;
    kind?: string;
    file?: string;
    exported_only?: boolean;
    limit?: number;
  }): string {
    this.ensureFresh();
    const limit = clamp(args.limit, 20, 100);
    let result;
    try {
      result = this.queries.searchSymbols({
        query: args.query,
        kind: args.kind,
        file: args.file,
        exportedOnly: args.exported_only,
        limit,
      });
    } catch {
      // FTS syntax error (e.g. unquoted dots) → retry as quoted literal
      result = this.queries.searchSymbols({
        query: `"${args.query.replace(/"/g, "")}"`,
        kind: args.kind,
        file: args.file,
        exportedOnly: args.exported_only,
        limit,
      });
    }
    if (result.rows.length === 0) {
      const exact = this.queries.findByQualifiedName(args.query, args.file, {
        kind: args.kind,
        exportedOnly: args.exported_only,
      });
      if (exact.length > 0) return exact.map(nodeLine).join("\n");
      const filters = [
        args.kind && `kind=${args.kind}`,
        args.file && `file=${args.file}`,
        args.exported_only && "exported_only",
      ].filter(Boolean);
      return this.withSuggestions(
        `no symbols match ${JSON.stringify(args.query)}${filters.length ? ` (${filters.join(" ")})` : ""}`,
        args.query
      );
    }
    const lines = result.rows.map(nodeLine);
    if (result.total > limit) lines.push(`… +${result.total - limit} more (refine query)`);
    return lines.join("\n");
  }

  private resolveSymbol(name: string, file?: string): NodeRow[] {
    const byId = this.queries.byId(name);
    if (byId) return [byId];
    return this.queries.findByQualifiedName(name, file);
  }

  private symbolNotFound(name: string, file?: string): string {
    const scope = file ? ` in files matching ${JSON.stringify(file)}` : "";
    return this.withSuggestions(`symbol not found: ${name}${scope}`, name);
  }

  /** Appends up to 5 close symbol names (typos, case, partial names). */
  private withSuggestions(message: string, input: string): string {
    const rows = this.suggest(input, 5);
    if (rows.length === 0) return message;
    return [message, "did you mean:", ...rows.map((r) => `  ${nodeLine(r)}`)].join("\n");
  }

  private suggest(input: string, max: number): NodeRow[] {
    const want = input.toLowerCase();
    const best = new Map<string, number>();
    for (const { name, container } of this.queries.symbolNames()) {
      const qualified = container ? `${container}.${name}` : name;
      let score = nameDistance(want, name.toLowerCase());
      if (container) score = Math.min(score, nameDistance(want, qualified.toLowerCase()));
      if (score < Infinity && score < (best.get(qualified) ?? Infinity)) best.set(qualified, score);
    }
    const ranked = [...best].sort((a, b) => a[1] - b[1] || a[0].length - b[0].length);
    const rows: NodeRow[] = [];
    const seen = new Set<string>();
    for (const [qualified] of ranked) {
      for (const r of this.queries.findByQualifiedName(qualified)) {
        if (rows.length >= max) return rows;
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        rows.push(r);
      }
    }
    return rows;
  }

  /** Repo-relative, `/`-separated, with `./` and `..` resolved. */
  private relPath(p: string): string {
    const abs = path.isAbsolute(p) ? p : path.resolve(this.repoRoot, p);
    return path.relative(this.repoRoot, abs).split(path.sep).join("/");
  }

  /** Not-found message with up to 5 files whose basename is close. */
  private fileNotIndexed(rel: string): string {
    const want = path.posix.basename(rel).toLowerCase();
    const hint = this.queries
      .filePaths()
      .map((p) => ({ p, d: nameDistance(want, path.posix.basename(p).toLowerCase()) }))
      .filter((c) => c.d < Infinity)
      // Same distance: prefer the path sharing more of the requested directory.
      .sort((a, b) => a.d - b.d || sharedPrefix(b.p, rel) - sharedPrefix(a.p, rel) || a.p.localeCompare(b.p))
      .slice(0, 5)
      .map((c) => c.p)
      .join(", ");
    return `file not indexed: ${rel}${hint ? ` — did you mean: ${hint}` : ""}`;
  }

  /** Why convention tools can't answer, or undefined if a config is loaded. */
  private conventionsUnavailable(): string | undefined {
    const c = this.conventions;
    if (c.error) return `convention config ${c.configPath} failed to load: ${c.error}`;
    if (!c.configPath) return "no convention config for this repo (add pinpoint.config.ts)";
    return undefined;
  }

  getSymbol(args: { name: string; file?: string }): string {
    this.ensureFresh();
    const matches = this.resolveSymbol(args.name, args.file);
    if (matches.length === 0) return this.symbolNotFound(args.name, args.file);
    if (matches.length > 1) {
      return [
        `${matches.length} matches for "${args.name}" — pass file (or Container.name) to disambiguate:`,
        ...matches.map(nodeLine),
      ].join("\n");
    }
    const n = matches[0]!;
    const { callers, callees, refs } = this.queries.counts(n.id);
    const lines = [nodeLine(n)];
    if (n.doc) lines.push(`  doc: ${n.doc}`);
    const meta = metaOf(n);
    for (const [k, v] of Object.entries(meta)) lines.push(`  ${k}: ${JSON.stringify(v)}`);
    lines.push(`  callers: ${callers}   callees: ${callees}   references: ${refs}`);
    // Convention edges out of this symbol (emits, touches_model, …)
    const convEdges = this.queries
      .edgesFrom(n.id)
      .filter((e) => ![...USAGE_KINDS, "imports", "exports_from"].includes(e.kind));
    for (const e of convEdges.slice(0, 15)) {
      const target = e.dstNode?.name ?? e.dst_key ?? "?";
      lines.push(`  ${e.kind}: ${target}${e.line ? ` (line ${e.line})` : ""}`);
    }
    const callerEdges = this.queries.edgesToKinds(n.id, CALL_KINDS).slice(0, 8);
    for (const e of callerEdges) {
      if (!e.srcNode) continue;
      lines.push(`  ${USED_BY[e.kind] ?? "used by"}: ${nodeLine(e.srcNode)}`);
    }
    if (callers > callerEdges.length || refs > 0) {
      lines.push(`  (find_references for all ${callers + refs} uses)`);
    }
    return lines.join("\n");
  }

  private callTraversal(args: { name: string; file?: string; depth?: number; limit?: number },
    direction: "in" | "out"
  ): string {
    this.ensureFresh();
    const matches = this.resolveSymbol(args.name, args.file);
    if (matches.length === 0) return this.symbolNotFound(args.name, args.file);
    if (matches.length > 1) {
      return [
        `${matches.length} matches for "${args.name}" — pass file (or Container.name) to disambiguate:`,
        ...matches.map(nodeLine),
      ].join("\n");
    }
    const n = matches[0]!;
    const depth = clamp(args.depth, 1, 4);
    const limit = clamp(args.limit, 20, 100);
    const { rows, total } = this.queries.callGraph(n.id, direction, depth, limit);
    const label = direction === "in" ? "callers of" : "callees of";
    if (rows.length === 0) {
      // "none" alone would read as unused, e.g. for a type or a callback.
      const { refs } = this.queries.counts(n.id);
      const other =
        direction === "in" && refs > 0
          ? `, but ${refs} other reference${refs === 1 ? "" : "s"} (as a type or value) — see find_references`
          : "";
      return `${label} ${n.name}: none${other}`;
    }
    const lines = [`${label} ${n.name} (depth ${depth}):`];
    for (const r of rows) {
      const conf = r.confidence === "name" ? "~" : "";
      const via = r.kind === "calls" ? "" : ` [${r.kind}]`;
      lines.push(`${"  ".repeat(r.depth)}${conf}${nodeLine(r.node)}${via}`);
    }
    if (total > rows.length) {
      const atMax =
        depth > 1 ? "lower depth" : direction === "in" ? "find_references lists up to 300" : "limit is at its max";
      lines.push(`… +${total - rows.length} more (${limitHint(limit, 100, atMax)})`);
    }
    return lines.join("\n");
  }

  whoCalls(args: { name: string; file?: string; depth?: number; limit?: number }): string {
    return this.callTraversal(args, "in");
  }

  whatCalls(args: { name: string; file?: string; depth?: number; limit?: number }): string {
    return this.callTraversal(args, "out");
  }

  /**
   * Every use of a symbol, grouped by how it's used: calls, JSX renders,
   * `new`, and plain references (types, values passed around), plus the
   * files that import it by name.
   */
  findReferences(args: { name: string; file?: string; limit?: number }): string {
    this.ensureFresh();
    const matches = this.resolveSymbol(args.name, args.file);
    if (matches.length === 0) return this.symbolNotFound(args.name, args.file);
    if (matches.length > 1) {
      return [
        `${matches.length} matches for "${args.name}" — pass file (or Container.name) to disambiguate:`,
        ...matches.map(nodeLine),
      ].join("\n");
    }
    const n = matches[0]!;
    const limit = clamp(args.limit, 50, 300);
    const edges = this.queries.edgesToKinds(n.id, USAGE_KINDS);
    const importers = this.queries.importersOf(n.path, n.name);
    const lines = [`references to ${nodeLine(n)}`];
    if (edges.length === 0) {
      lines.push(importers.length ? "  no uses found beyond imports" : "  no uses found");
    }
    let shown = 0;
    for (const kind of USAGE_KINDS) {
      const ofKind = edges.filter((e) => e.kind === kind);
      if (ofKind.length === 0) continue;
      lines.push(`  ${kind} (${ofKind.length}):${shown >= limit ? " not shown" : ""}`);
      for (const e of ofKind) {
        if (shown >= limit) break;
        shown++;
        const conf = e.confidence === "name" ? "~" : "";
        const where = e.srcNode ? `${e.srcNode.path}:${e.line ?? "?"}` : "?";
        const who = !e.srcNode
          ? ""
          : e.srcNode.kind === "file"
            ? " (top level)"
            : ` in ${e.srcNode.container ? `${e.srcNode.container}.` : ""}${e.srcNode.name}`;
        lines.push(`    ${conf}${where}${who}`);
      }
    }
    const hint = limitHint(limit, 300, "limit is at its max");
    if (edges.length > shown) lines.push(`  … +${edges.length - shown} more (${hint})`);
    if (importers.length) {
      // Grouped by the barrel they came through, so the barrel is named once.
      const groups = new Map<string, string[]>();
      for (const i of importers) {
        const key = i.via ? `via ${i.via}` : "directly";
        groups.set(key, [...(groups.get(key) ?? []), i.path]);
      }
      let budget = args.limit === undefined ? 30 : limit;
      const show = (paths: string[]) => {
        if (budget <= 0) return `… ${paths.length} files`;
        const { shown, footer } = truncate(paths, budget, hint);
        budget -= shown.length;
        return `${shown.join(" ")}${footer ? ` ${footer}` : ""}`;
      };
      if (groups.size === 1 && groups.has("directly")) {
        lines.push(`  imported by (${importers.length}): ${show(groups.get("directly")!)}`);
      } else {
        lines.push(`  imported by (${importers.length}):`);
        for (const [key, paths] of groups) {
          lines.push(`    ${key === "directly" ? key : `${key} (${paths.length})`}: ${show(paths)}`);
        }
      }
    }
    return lines.join("\n");
  }

  fileOutline(args: { path: string }): string {
    this.ensureFresh();
    const rel = this.relPath(args.path);
    const nodes = this.queries.fileNodes(rel);
    if (nodes.length === 0) return this.fileNotIndexed(rel);
    const fileNode = nodes.find((n) => n.kind === "file");
    const symbols = nodes.filter((n) => n.kind !== "file");
    const header: string[] = [rel];
    if (fileNode) {
      const meta = metaOf(fileNode);
      const extras = Object.entries(meta)
        .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
        .join(", ");
      if (extras) header[0] += ` (${extras})`;
    }
    const lines = [...header];
    for (const s of symbols) {
      const exp = s.exported ? " exported" : "";
      const name = s.container ? `${s.container}.${s.name}` : s.name;
      lines.push(`  ${s.start_line ?? "?"} ${s.kind} ${name}${s.signature ? ` ${s.signature}` : ""}${exp}`);
    }
    if (fileNode) {
      const imports = this.queries.edgesFrom(fileNode.id, "imports");
      if (imports.length > 0) {
        const specs = withoutRepeats(imports, (e) => e.dst_key).map((e) => {
          const names = (e.meta ? (JSON.parse(e.meta) as { names?: string[] }).names : []) ?? [];
          const target = e.dstNode?.path ?? e.dst_key?.replace(/^(file|pkg):/, "") ?? "?";
          return names.length ? `${target}#${names.join(",")}` : `${target}${dynamicMark(e)}`;
        });
        lines.push(`  imports: ${specs.join("  ")}`);
      }
    }
    return lines.join("\n");
  }

  dependencies(args: { path: string; direction?: "in" | "out" | "both"; limit?: number }): string {
    this.ensureFresh();
    const rel = this.relPath(args.path);
    if (!this.queries.hasFile(rel)) return this.fileNotIndexed(rel);
    const dir = args.direction ?? "both";
    const limit = clamp(args.limit, 30, 300);
    const { out, inn } = this.queries.fileDependencies(rel);
    const lines: string[] = [`dependencies of ${rel}:`];
    if (dir !== "in") {
      const internal = out.filter((e) => !e.dst_key?.startsWith("pkg:"));
      const external = out.filter((e) => e.dst_key?.startsWith("pkg:"));
      if (internal.length) {
        lines.push("  imports:");
        for (const e of withoutRepeats(internal, (e) => e.dst_key))
          lines.push(`    ${e.dstNode?.path ?? e.dst_key?.slice(5) ?? "?"}${dynamicMark(e)}`);
      }
      if (external.length) {
        lines.push(
          `  external: ${[...new Set(external.map((e) => e.dst_key!.slice(4)))].join(" ")}`
        );
      }
    }
    if (dir !== "out") {
      if (inn.length) {
        lines.push("  imported by:");
        const { shown, footer } = truncate(withoutRepeats(inn, (e) => e.src), limit, limitHint(limit, 300, "limit is at its max"));
        for (const e of shown) lines.push(`    ${e.srcNode?.path ?? "?"}${dynamicMark(e)}`);
        if (footer) lines.push(`    ${footer}`);
      } else {
        lines.push("  imported by: nothing");
      }
    }
    if (lines.length === 1) lines.push("  imports: nothing");
    return lines.join("\n");
  }

  /**
   * Convention view of one domain: every convention node and edge whose file
   * path or name mentions the domain, grouped by kind. Replaces reading the
   * 5–8 files an agent would otherwise open to orient itself.
   */
  domainOverview(args: { domain: string }): string {
    this.ensureFresh();
    const unavailable = this.conventionsUnavailable();
    if (unavailable) return `${unavailable} — try search_symbols or get_dependencies instead`;
    const d = args.domain.toLowerCase();
    const lines: string[] = [`domain ${args.domain}:`];

    const matches = (n: { name: string; path: string }) =>
      n.name.toLowerCase().includes(d) || n.path.toLowerCase().includes(d);

    const routes = this.queries.nodesByKind("route").filter(matches);
    if (routes.length) {
      lines.push("routes:");
      for (const r of routes) {
        const perms = this.queries
          .edgesFromFile(r.path, ["requires_perm"])
          .map((e) => (e.meta ? (JSON.parse(e.meta) as { value?: string }).value : undefined))
          .filter(Boolean);
        const permStr = perms.length ? ` (${[...new Set(perms)].join(", ")})` : "";
        lines.push(`  ${r.name}${permStr}  ${r.path}`);
      }
    }

    const services = this.queries.nodesByKind("service").filter(matches);
    for (const s of services) {
      const fns = this.queries
        .fileNodes(s.path)
        .filter((n) => n.exported && (n.kind === "function" || n.kind === "component"));
      lines.push(`service: ${s.path} — ${fns.map((f) => f.name).join(", ") || "(no exported fns)"}`);
    }

    const domainFiles = [...routes.map((r) => r.path), ...services.map((s) => s.path)];
    const emits = new Set<string>();
    const listens = new Set<string>();
    const models = new Set<string>();
    const validations = new Set<string>();
    for (const p of domainFiles) {
      for (const e of this.queries.edgesFromFile(p, ["emits"]))
        emits.add(e.dstNode?.name ?? e.dst_key?.split(":")[1] ?? "?");
      for (const e of this.queries.edgesFromFile(p, ["touches_model"]))
        models.add(e.dstNode?.name ?? e.dst_key?.split(":")[1] ?? "?");
      for (const e of this.queries.edgesFromFile(p, ["validates"])) {
        if (e.dstNode) validations.add(`${e.dstNode.path}#${e.dstNode.name}`);
        else if (e.dst_key) validations.add(e.dst_key);
      }
    }
    // Events of this domain handled anywhere (by action-name prefix).
    for (const ev of this.queries.nodesByKind("event_action")) {
      if (!ev.name.toLowerCase().startsWith(d)) continue;
      for (const h of this.queries.edgesTo(ev.id, "listens_to")) {
        listens.add(`${ev.name} → ${h.srcNode ? `${h.srcNode.path}:${h.line ?? "?"}` : "?"}`);
      }
    }
    if (emits.size) lines.push(`events emitted: ${[...emits].join(" ")}`);
    if (listens.size) {
      lines.push("events handled:");
      for (const l of listens) lines.push(`  ${l}`);
    }
    if (models.size) lines.push(`models: ${[...models].join(" ")}`);
    if (validations.size) lines.push(`validation: ${[...validations].join(" ")}`);
    if (lines.length === 1) lines.push("  nothing found — try search_symbols");
    return lines.join("\n");
  }

  traceEvent(args: { action: string }): string {
    this.ensureFresh();
    const nodes = this.queries.findByName(args.action).filter((n) => n.kind === "event_action");
    if (nodes.length === 0) {
      const search = this.queries.searchSymbols({
        query: `"${args.action.replace(/"/g, "")}"`,
        kind: "event_action",
        limit: 10,
      });
      if (search.rows.length === 0) {
        const unavailable = this.conventionsUnavailable();
        return `event action not found: ${args.action}${unavailable ? ` (${unavailable})` : ""}`;
      }
      return [`no exact match; similar actions:`, ...search.rows.map((r) => `  ${r.name}`)].join(
        "\n"
      );
    }
    const ev = nodes[0]!;
    const lines = [`event ${ev.name}  (declared ${ev.path}:${ev.start_line ?? "?"})`];
    const emitters = this.queries.edgesTo(ev.id, "emits");
    const handlers = this.queries.edgesTo(ev.id, "listens_to");
    for (const e of emitters) {
      const who = e.srcNode
        ? `${e.srcNode.path}:${e.line ?? "?"} ${e.srcNode.kind === "file" ? "(top level)" : e.srcNode.name}`
        : "?";
      lines.push(`  emitted by: ${who}`);
    }
    if (emitters.length === 0) lines.push("  emitted by: nothing found");
    for (const h of handlers) {
      const who = h.srcNode ? `${h.srcNode.path}:${h.line ?? "?"}` : "?";
      lines.push(`  handled by: ${who}`);
    }
    if (handlers.length === 0) lines.push("  handled by: no handlers");
    return lines.join("\n");
  }

  checkBoundaries(): string {
    this.ensureFresh();
    const lines: string[] = [];
    const rules = this.conventions.boundaries ?? [];
    if (rules.length > 0) {
      const pairs = this.queries.importPairs();
      for (const rule of rules) {
        const from = new Minimatch(rule.fromGlob);
        const to = new Minimatch(rule.toGlob);
        const violations = pairs.filter(
          (p) =>
            p.srcPath !== p.dstPath &&
            from.match(p.srcPath) &&
            to.match(p.dstPath)
        );
        lines.push(`${rule.name}: ${violations.length === 0 ? "OK" : `${violations.length} violation(s)`}`);
        for (const v of violations.slice(0, 20)) {
          lines.push(`  ${v.srcPath}:${v.line ?? "?"} imports ${v.dstPath}`);
        }
      }
    } else {
      lines.push(
        this.conventions.error
          ? `boundary rules not checked: ${this.conventionsUnavailable()}`
          : "no boundary rules configured (add boundaries to pinpoint.config.ts)"
      );
    }
    const dangling = this.queries.danglingKeys(10);
    if (dangling.length > 0) {
      lines.push("broken refs (edges whose target no longer resolves):");
      for (const dk of dangling) lines.push(`  ${dk.key} ×${dk.c}`);
    }
    return lines.join("\n");
  }

  stats(): string {
    this.ensureFresh();
    const s = this.queries.stats() as Record<string, any>;
    const r = this.lastRefresh;
    const lines = [
      `files: ${s.files}   nodes: ${s.nodes}   edges: ${s.edges}`,
      `node kinds: ${Object.entries(s.nodeKinds).map(([k, v]) => `${k}=${v}`).join(" ")}`,
      `edge kinds: ${Object.entries(s.edgeKinds).map(([k, v]) => `${k}=${v}`).join(" ")}`,
      `dangling edges: ${s.danglingEdges}   low-confidence calls: ${s.lowConfidenceCalls}`,
      `last index: ${s.lastIndex}${r ? `   last refresh: ${r.ms.toFixed(0)}ms (+${r.added} ~${r.changed} -${r.deleted})` : ""}`,
    ];
    if (this.conventions.error) {
      lines.push(`convention config: ${this.conventions.configPath} — FAILED to load, indexed without conventions:`);
      lines.push(`  ${this.conventions.error.split("\n").join("\n  ")}`);
    } else if (this.conventions.configPath) {
      lines.push(`convention config: ${this.conventions.configPath}`);
      const matchCounts = this.conventions.matchCounts();
      if (matchCounts) lines.push(`extractor matches: ${matchCounts}`);
    } else {
      lines.push("convention config: none (generic graph only)");
    }
    return lines.join("\n");
  }
}

/** "dynamic" for an `import("x")` edge, "type" for `import("x").T`, else undefined. */
function inlineImport(e: EdgeRow): string | undefined {
  return e.meta ? (JSON.parse(e.meta) as { inline?: string }).inline : undefined;
}

function dynamicMark(e: EdgeRow): string {
  return inlineImport(e) === "dynamic" ? " (dynamic)" : "";
}

/** Drops an inline import() of a file that also has an import declaration for it. */
function withoutRepeats<T extends EdgeRow>(edges: T[], key: (e: T) => string | null): T[] {
  const declared = new Set(edges.filter((e) => !inlineImport(e)).map(key));
  return edges.filter((e) => !inlineImport(e) || !declared.has(key(e)));
}

const USED_BY: Record<string, string> = {
  calls: "called by",
  renders: "rendered by",
  instantiates: "constructed by",
};

function clamp(v: number | undefined, def: number, max: number): number {
  if (v === undefined || Number.isNaN(v)) return def;
  return Math.max(1, Math.min(max, Math.floor(v)));
}

/**
 * How close `want` is to a symbol name, both lowercased: 0 for a case-only
 * difference, then edit distance for typos (up to ~1 per 4 chars), then
 * substring matches. Infinity when unrelated.
 */
function nameDistance(want: string, name: string): number {
  if (want === name) return 0;
  const maxEdits = Math.max(1, Math.floor(want.length / 4));
  if (Math.abs(want.length - name.length) <= maxEdits) {
    const d = levenshtein(want, name, maxEdits);
    if (d <= maxEdits) return d;
  }
  const shorter = want.length < name.length ? want : name;
  if (shorter.length >= 4 && (name.includes(want) || want.includes(name))) {
    return maxEdits + 1 + Math.abs(want.length - name.length) / 100;
  }
  return Infinity;
}

/** Edit distance, giving up (returning > max) once every row exceeds max. */
function levenshtein(a: string, b: string, max: number): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      cur.push(v);
      rowMin = Math.min(rowMin, v);
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length]!;
}

function sharedPrefix(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}
