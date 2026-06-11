import { createHash } from "node:crypto";

/**
 * Deterministic node id. Stable across reindexes as long as the symbol keeps
 * its kind, file, container, and name — so editing a function body never
 * changes its id and inbound edges survive untouched.
 */
export function nodeId(kind: string, relPath: string, container: string | undefined, name: string): string {
  return createHash("sha1")
    .update(`${kind}|${relPath}|${container ?? ""}|${name}`)
    .digest("hex")
    .slice(0, 16);
}

export function fileNodeId(relPath: string): string {
  return nodeId("file", relPath, undefined, relPath);
}

export function symbolDstKey(relPath: string, name: string, container?: string): string {
  return `${relPath}#${container ? `${container}.` : ""}${name}`;
}

/** Strip `import("/abs/path").X` qualifiers and collapse whitespace; cap length. */
export function cleanTypeText(text: string, max = 120): string {
  let t = text.replace(/import\("[^"]*"\)\./g, "").replace(/\s+/g, " ").trim();
  if (t.length > max) t = t.slice(0, max - 1) + "…";
  return t;
}
