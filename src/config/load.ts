import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import type { AnalysisAugmenter } from "../indexer/incremental.js";
import { ConventionRunner, type SourceFileProvider } from "./run-extractors.js";
import type { ConventionConfig } from "./types.js";
import { validateConfig } from "./validate.js";

const CONFIG_NAMES = ["pinpoint.config.ts", "pinpoint.config.mts", "pinpoint.config.js", "pinpoint.config.mjs"];

export interface LoadedConventions {
  hash: string;
  configPath?: string;
  /**
   * Set when a config was named or found but couldn't be used (missing,
   * throws on load, invalid shape). The repo is then indexed without
   * conventions, and the tools report this instead of "no config".
   */
  error?: string;
  extraFiles: string[];
  exclude: string[];
  boundaries: ConventionConfig["boundaries"];
  augmenter(provider: SourceFileProvider): AnalysisAugmenter | undefined;
  matchCounts(): string | undefined;
}

const NONE: Omit<LoadedConventions, "hash"> = {
  extraFiles: [],
  exclude: [],
  boundaries: undefined,
  augmenter: () => undefined,
  matchCounts: () => undefined,
};

export function loadConventions(repoRoot: string): LoadedConventions {
  // PINPOINT_CONFIG overrides discovery — lets a config live outside the
  // target repo (e.g. trying PinPoint on a repo you can't write to).
  const override = process.env.PINPOINT_CONFIG;
  const configPath = override
    ? path.resolve(override)
    : CONFIG_NAMES.map((n) => path.join(repoRoot, n)).find(existsSync);
  if (!configPath) return { ...NONE, hash: "none" };
  if (!existsSync(configPath)) {
    return failed(configPath, "none", `PINPOINT_CONFIG points at a file that doesn't exist`);
  }

  const hash = createHash("sha1").update(readFileSync(configPath)).digest("hex").slice(0, 12);
  // Running from source (tsx/vitest) this file is load.ts and the sibling is
  // types.ts; from the built package it's types.js.
  const typesPath =
    [fileURLToPath(new URL("./types.ts", import.meta.url))].find(existsSync) ??
    fileURLToPath(new URL("./types.js", import.meta.url));
  const jiti = createJiti(import.meta.url, {
    interopDefault: true,
    alias: {
      "pinpoint/config": typesPath,
      "pinpoint-mcp/config": typesPath,
    },
  });
  let config: ConventionConfig;
  try {
    const mod = jiti(configPath) as { default?: ConventionConfig } | ConventionConfig;
    config = ((mod as { default?: ConventionConfig }).default ?? mod) as ConventionConfig;
  } catch (err) {
    return failed(configPath, `error-${hash}`, err instanceof Error ? err.message : String(err));
  }
  const problems = validateConfig(config);
  if (problems.length > 0) {
    return failed(configPath, `error-${hash}`, `invalid config:\n  ${problems.join("\n  ")}`);
  }

  const extraFiles = (config.nodes ?? [])
    .filter((n): n is Extract<typeof n, { type: "prisma-models" }> => n.type === "prisma-models")
    .map((n) => n.schema);

  let runner: ConventionRunner | undefined;
  return {
    hash,
    configPath,
    extraFiles,
    exclude: config.exclude ?? [],
    boundaries: config.boundaries,
    augmenter(provider: SourceFileProvider): AnalysisAugmenter {
      runner = new ConventionRunner(repoRoot, config, provider);
      return (relPath, analysis) => runner!.augment(relPath, analysis);
    },
    matchCounts: () => runner?.matchCounts(),
  };
}

function failed(configPath: string, hash: string, error: string): LoadedConventions {
  process.stderr.write(`pinpoint: convention config ${configPath} not loaded: ${error}\n`);
  return { ...NONE, hash, configPath, error };
}
