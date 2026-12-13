/**
 * The registration check (story 26, REQ-139): which kernel source files define a workflow or a cron, read from disk,
 * and what is wrong with a handler list against them. The expectation comes from the files, never from the list.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** The repository root, from this file's place in `apps/worker/test/support`. */
export const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

/** A call of a definition helper: `defineWorkflow(` or `defineCron(`, maybe with type arguments (`defineWorkflow<…>(`). */
const DEFINITION = /\bdefine(?:Workflow|Cron)\s*(?:<[^()]*>\s*)?\(/;

/** Blanks block and line comments, so a helper named in a comment is not read as a definition. */
export const withoutComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

/** Whether a source text defines a workflow or a cron. */
export const definesDurableWork = (text: string): boolean => DEFINITION.test(withoutComments(text));

const sourceFiles = (dir: string): ReadonlyArray<string> =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.isFile() && /\.tsx?$/.test(entry.name) ? [path] : [];
  });

/** Every file under `packages/kernel/src` that defines a workflow or a cron, repository-relative with `/`. */
export const definingFiles = (root: string = REPO_ROOT): ReadonlyArray<string> =>
  sourceFiles(join(root, "packages/kernel/src"))
    .filter((path) => definesDurableWork(readFileSync(path, "utf8")))
    .map((path) => relative(root, path).split(sep).join("/"))
    .sort();

/** What the check reads of a handler. */
export interface Registered {
  readonly definedIn: string;
  readonly name: string;
}

/**
 * Every problem of a handler list against the defining files: a file with no entry, a file with two or more, an
 * entry whose file defines nothing, and a name registered twice. Empty when the list is right.
 */
export const registrationProblems = (
  files: ReadonlyArray<string>,
  registered: ReadonlyArray<Registered>,
): ReadonlyArray<string> => {
  const problems: Array<string> = [];
  for (const file of files) {
    const count = registered.filter((handler) => handler.definedIn === file).length;
    if (count === 0) problems.push(`missing: ${file} defines durable work the worker does not register`);
    if (count > 1) problems.push(`doubled: ${file} is registered ${count} times`);
  }
  for (const handler of registered) {
    if (!files.includes(handler.definedIn)) {
      problems.push(`unknown: ${handler.name} names ${handler.definedIn}, which defines no workflow or cron`);
    }
  }
  const names = registered.map((handler) => handler.name);
  for (const name of new Set(names)) {
    if (names.filter((n) => n === name).length > 1) problems.push(`doubled name: ${name}`);
  }
  return problems;
};
