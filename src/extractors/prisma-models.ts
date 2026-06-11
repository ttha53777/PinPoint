import type { NodeRec } from "../types.js";
import { nodeId } from "../analyzers/typescript/ids.js";

/** Parse `model X { … }` declarations from a Prisma schema (regex, no Prisma dep). */
export function extractPrismaModels(schemaRelPath: string, content: string): NodeRec[] {
  const nodes: NodeRec[] = [];
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*model\s+(\w+)\s*\{/.exec(lines[i]!);
    if (!m) continue;
    const name = m[1]!;
    let end = i;
    for (let j = i + 1; j < lines.length; j++) {
      if (/^\s*\}/.test(lines[j]!)) {
        end = j;
        break;
      }
    }
    const fields = lines
      .slice(i + 1, end)
      .map((l) => /^\s*(\w+)\s+\S+/.exec(l)?.[1])
      .filter((f): f is string => !!f && !f.startsWith("@"));
    nodes.push({
      id: nodeId("prisma_model", schemaRelPath, undefined, name),
      kind: "prisma_model",
      name,
      filePath: schemaRelPath,
      startLine: i + 1,
      endLine: end + 1,
      exported: true,
      signature: fields.length ? `{ ${fields.slice(0, 12).join(", ")}${fields.length > 12 ? ", …" : ""} }` : undefined,
    });
  }
  return nodes;
}
