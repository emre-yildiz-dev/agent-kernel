import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The scanner behind REQ-051: which source files import `@kernel/durable/testing`, the in-memory engine.
 *
 * Pure over source text (`importsTestingEntry`), so a positive control can feed it a planted import as a string,
 * and a thin walker over the repository (`scanSources`). Comments are blanked before imports are read, because the
 * engine's own docblocks name the path in prose.
 */

/** The source with every comment replaced by spaces; strings and templates are kept. */
const withoutComments = (source: string): string => {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const c = source[i] as string;
    const next = source[i + 1];
    if (c === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") {
        out += " ";
        i++;
      }
    } else if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += source.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else if (c === '"' || c === "'" || c === "`") {
      const start = i;
      i++;
      while (i < source.length && source[i] !== c) i += source[i] === "\\" ? 2 : 1;
      i++;
      out += source.slice(start, i);
    } else {
      out += c;
      i++;
    }
  }
  return out;
};

/** Every module specifier of a static import, a re-export, a side-effect import or a dynamic import. */
const specifiers = (source: string): ReadonlyArray<string> => {
  const code = withoutComments(source);
  const found: Array<string> = [];
  for (const pattern of [
    /\b(?:import|export)\b[^;"'`]*?\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
  ]) {
    for (const match of code.matchAll(pattern)) found.push(match[1] as string);
  }
  return found;
};

const TESTING_FILE = "packages/durable/src/testing";

/**
 * Whether `source`, the text of the file at `path` (relative to the repository root, `/`-separated), imports the
 * testing entry: by its alias, or, inside `packages/durable/src`, by a relative path to `testing.ts`.
 */
export const importsTestingEntry = (path: string, source: string): boolean =>
  specifiers(source).some((specifier) => {
    if (/^@kernel\/durable\/testing(\.js|\.ts)?$/.test(specifier)) return true;
    if (!specifier.startsWith(".")) return false;
    const resolved = posix.normalize(posix.join(posix.dirname(path), specifier)).replace(/\.(js|ts)$/, "");
    return resolved === TESTING_FILE;
  });

const sourceFilesUnder = (dir: string): ReadonlyArray<string> => {
  const files: Array<string> = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current)) {
      if (entry === "node_modules") continue;
      const full = join(current, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx|mts|cts)$/.test(entry)) files.push(full);
    }
  };
  walk(dir);
  return files;
};

/** The repository root, found from this file: `packages/durable/test/support`. */
export const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

/**
 * The files in the `src` folder of every package and app that import the testing entry, as `/`-separated paths
 * relative to the root, with the number of files scanned. `testing.ts` itself is not a file that imports it.
 */
export const scanSources = (root: string): { readonly offenders: ReadonlyArray<string>; readonly scanned: number } => {
  const offenders: Array<string> = [];
  let scanned = 0;
  for (const group of ["packages", "apps"]) {
    for (const name of readdirSync(join(root, group))) {
      const src = join(root, group, name, "src");
      let isDir = false;
      try {
        isDir = statSync(src).isDirectory();
      } catch {
        isDir = false;
      }
      if (!isDir) continue;
      for (const file of sourceFilesUnder(src)) {
        const path = relative(root, file).split(sep).join("/");
        if (path === `${TESTING_FILE}.ts`) continue;
        scanned++;
        if (importsTestingEntry(path, readFileSync(file, "utf8"))) offenders.push(path);
      }
    }
  }
  return { offenders, scanned };
};
