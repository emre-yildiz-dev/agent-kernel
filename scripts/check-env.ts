/**
 * Only `packages/config` reads environment variables. Scans the `.ts` and `.tsx` files under `packages/` and `apps/`
 * for an environment read and names each file that has one. `packages/config`, `node_modules`, `repos` and build
 * output are skipped.
 */
import { type Dirent, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * The forms of an environment read: `process.env`, `process["env"]`, `Bun.env`, `Bun["env"]`, `import.meta.env`,
 * destructuring `env` from `process` or `Bun`, and importing `env` from `process` or `node:process`.
 */
export const ENV_READS: ReadonlyArray<RegExp> = [
  /\b(?:process|Bun)\s*\??\.\s*env\b/g,
  /\b(?:process|Bun)\s*(?:\?\.)?\s*\[\s*(["'`])env\1\s*\]/g,
  /\bimport\s*\.\s*meta\s*\.\s*env\b/g,
  /\{[^{}]*\benv\b[^{}]*\}\s*=\s*(?:process|Bun)\b/g,
  /\bimport\s*(?:type\s+)?(?:[\w$]+\s*,\s*)?\{[^{}]*\benv\b[^{}]*\}\s*from\s*(["'])(?:node:)?process\1/g,
];

const skippedDirs = new Set(["node_modules", "repos", "build", "dist", "coverage", ".tsbuildinfo"]);
const sourceFile = /\.tsx?$/;

export interface SourceFile {
  /** Repository-relative path with `/` separators. */
  readonly path: string;
  readonly text: string;
}

/** Whether a repository-relative path is outside the scan. */
export const isSkipped = (path: string): boolean => {
  const parts = path.split("/");
  return path.startsWith("packages/config/") || parts.some((part) => skippedDirs.has(part));
};

const lineOf = (text: string, index: number) => text.slice(0, index).split("\n").length;

/** Each environment read as `path:line`, in the files that are not skipped. A read may span lines. */
export const findEnvReads = (files: ReadonlyArray<SourceFile>): ReadonlyArray<string> =>
  files
    .filter((file) => !isSkipped(file.path))
    .flatMap((file) => {
      const lines = new Set<number>();
      for (const pattern of ENV_READS) {
        for (const match of file.text.matchAll(pattern)) lines.add(lineOf(file.text, match.index));
      }
      return [...lines].sort((a, b) => a - b).map((line) => `${file.path}:${line}`);
    });

const walk = (repo: string, dir: string): ReadonlyArray<string> => {
  let entries: Array<Dirent>;
  try {
    entries = readdirSync(join(repo, dir), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
    if (entry.isDirectory()) return skippedDirs.has(entry.name) || isSkipped(`${path}/`) ? [] : walk(repo, path);
    return entry.isFile() && sourceFile.test(entry.name) ? [path] : [];
  });
};

/** The `.ts` and `.tsx` files under `packages/` and `apps/` of a repository. */
export const readSources = (repo: string): ReadonlyArray<SourceFile> =>
  ["packages", "apps"]
    .flatMap((group) => walk(repo, group))
    .map((path) => ({
      path: relative(repo, join(repo, path)).split(sep).join("/"),
      text: readFileSync(join(repo, path), "utf8"),
    }));

if (import.meta.main) {
  const hits = findEnvReads(readSources(join(import.meta.dirname, "..")));
  if (hits.length > 0) {
    console.error("Environment read outside packages/config (read it through a config service instead):");
    for (const hit of hits) console.error(`  ${hit}`);
    process.exit(1);
  }
  console.log("check-env: only packages/config reads the environment.");
}
