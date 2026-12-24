import type { NodeRow } from "../graph/queries.js";

export function nodeLine(n: NodeRow): string {
  const loc = n.start_line ? `${n.path}:${n.start_line}` : n.path;
  const name = n.container ? `${n.container}.${n.name}` : n.name;
  const parts = [loc, n.kind, name];
  if (n.signature) parts.push(n.signature);
  if (n.exported) parts.push("exported");
  return parts.join(" ");
}

export function truncate<T>(items: T[], limit: number, hint: string): {
  shown: T[];
  footer?: string;
} {
  if (items.length <= limit) return { shown: items };
  return {
    shown: items.slice(0, limit),
    footer: `… +${items.length - limit} more (${hint})`,
  };
}

/** What to do about a cut-off list: raise limit while that still helps. */
export function limitHint(limit: number, max: number, atMax: string): string {
  return limit < max ? `raise limit, max ${max}` : atMax;
}

export function indent(lines: string[], depth: number): string[] {
  return lines.map((l) => "  ".repeat(depth) + l);
}

export function metaOf(n: NodeRow): Record<string, unknown> {
  if (!n.meta) return {};
  try {
    return JSON.parse(n.meta) as Record<string, unknown>;
  } catch {
    return {};
  }
}
