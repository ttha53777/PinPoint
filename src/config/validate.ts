/**
 * Shape check for a loaded pinpoint.config. The extractor set is closed, so a
 * typo'd `type` or a missing field would otherwise just match nothing — this
 * turns it into a message naming the entry.
 */

type FieldType = "string" | "number" | "function" | "object";

const NODE_FIELDS: Record<string, Record<string, FieldType>> = {
  file: { glob: "string", kind: "string", derive: "function" },
  "export-literal-union": { glob: "string", kind: "string", typeName: "string" },
  "prisma-models": { schema: "string" },
};

const EDGE_FIELDS: Record<string, Record<string, FieldType>> = {
  call: { callee: "string", edgeKind: "string", dst: "object" },
  "member-access": { root: "string", edgeKind: "string", toNodeKind: "string" },
  "call-options-literal": { callee: "string", prop: "string", edgeKind: "string", toNodeKind: "string" },
  "identifier-ref": { glob: "string", importFromGlob: "string", edgeKind: "string" },
};

const OPTIONAL_FIELDS: Record<string, FieldType> = { glob: "string", mapName: "function" };

const BOUNDARY_FIELDS: Record<string, FieldType> = {
  name: "string",
  fromGlob: "string",
  toGlob: "string",
};

/** Problems with the config, one line each; empty when it's valid. */
export function validateConfig(config: unknown): string[] {
  if (!isObject(config)) return ["config must export an object (export default defineConfig({ … }))"];
  const problems: string[] = [];
  const list = (key: string): unknown[] => {
    const v = config[key];
    if (v === undefined) return [];
    if (!Array.isArray(v)) {
      problems.push(`${key} must be an array`);
      return [];
    }
    return v;
  };

  const extractors = (key: "nodes" | "edges", spec: Record<string, Record<string, FieldType>>) => {
    list(key).forEach((entry, i) => {
      const at = `${key}[${i}]`;
      if (!isObject(entry)) return problems.push(`${at} must be an object`);
      const fields = typeof entry.type === "string" ? spec[entry.type] : undefined;
      if (!fields) {
        return problems.push(
          `${at}: unknown type ${JSON.stringify(entry.type)} (expected one of: ${Object.keys(spec).join(", ")})`
        );
      }
      problems.push(...checkFields(`${at} (${entry.type})`, entry, fields));
      for (const [k, t] of Object.entries(OPTIONAL_FIELDS)) {
        if (entry[k] !== undefined && !fields[k] && !isType(entry[k], t)) {
          problems.push(`${at} (${entry.type}): ${k} must be a ${t}`);
        }
      }
      if (entry.type === "call" && isObject(entry.dst)) {
        problems.push(
          ...checkFields(`${at} (call).dst`, entry.dst, { argIndex: "number", toNodeKind: "string" })
        );
      }
    });
  };
  extractors("nodes", NODE_FIELDS);
  extractors("edges", EDGE_FIELDS);

  list("boundaries").forEach((rule, i) => {
    const at = `boundaries[${i}]`;
    if (!isObject(rule)) return problems.push(`${at} must be an object`);
    problems.push(...checkFields(at, rule, BOUNDARY_FIELDS));
  });
  list("exclude").forEach((g, i) => {
    if (typeof g !== "string") problems.push(`exclude[${i}] must be a string`);
  });
  return problems;
}

function checkFields(at: string, obj: Record<string, unknown>, fields: Record<string, FieldType>): string[] {
  const out: string[] = [];
  for (const [k, t] of Object.entries(fields)) {
    if (obj[k] === undefined) out.push(`${at}: missing ${k}`);
    else if (!isType(obj[k], t)) out.push(`${at}: ${k} must be a ${t}`);
  }
  return out;
}

function isType(v: unknown, t: FieldType): boolean {
  return t === "object" ? isObject(v) : typeof v === t;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
