/**
 * `packages/agents` and `packages/receipts` hold Schemas and pure functions only (REQ-017, REQ-387, AD-6, AD-23, INV-6):
 *
 * 1. A file there may not use `Effect`, `Layer`, `Context`, `fetch`, `Bun` or `process`.
 * 2. A file there imports only what `ALLOWED_IMPORTS` lists, and its own package's files. Every other import is
 *    refused, a type-only one included, and so is an `import(…)` whose argument is not a literal. `require` passes
 *    only as a plain call on one literal, `require("m")`, which is checked like an import; every other use of the name
 *    is refused (`require(name)`, `require?.(…)`, `const r = require`, `module.require`, `import.meta.require`), and so
 *    is a function or method named `require`: strict on purpose. A member `x.require` of any other owner passes.
 *
 * A name is a use wherever it stands as a token in the code, unless it follows `.` or `?.` (a member name such as
 * `x.process`); a member of `globalThis`, `window`, `self` or of the file's namespace or default import is a use all
 * the same. Comments and strings do not count. An object key named like one of them is flagged too: the check is
 * strict on purpose.
 */
import { join, posix } from "node:path";
import {
  type Env,
  type Import,
  mask,
  parseImports,
  readSourceFiles,
  SCANNED,
  type SourceFile,
  type Token,
} from "./check-imports.js";

export const FORBIDDEN: ReadonlySet<string> = new Set(["Effect", "Layer", "Context", "fetch", "Bun", "process"]);

/** The folders whose files must be pure. */
export const PURE_DIRS: ReadonlyArray<string> = ["packages/agents/", "packages/receipts/"];

/** A member of these is a global, so `globalThis.process` is a use. */
const GLOBALS: ReadonlySet<string> = new Set(["globalThis", "window", "self"]);

/** One module a pure file may import, and why. */
export interface Allowed {
  readonly specifier: string;
  /** Also allows `<specifier>/<anything>`. */
  readonly subpaths?: boolean;
  /** Allows only a named import or re-export whose every binding is listed here; any other form of it fails. */
  readonly bindings?: ReadonlyArray<string>;
  /** Only for a file under `packages/<p>/test/`. */
  readonly testOnly?: boolean;
  readonly reason: string;
}

// One entry a line. A file under packages/<p>/test/ may also use the testOnly entries. Own-package files always pass.
export const ALLOWED_IMPORTS: ReadonlyArray<Allowed> = [
  { specifier: "@kernel/domain", subpaths: true, reason: "the shared contracts and the DomainPack interface" },
  { specifier: "effect", bindings: ["Schema"], reason: "Schema, named from the effect barrel" },
  { specifier: "effect/Schema", reason: "the Schema module" },
  { specifier: "effect/ai", bindings: ["Prompt"], reason: "the prompt constructors, named from the AI barrel" },
  { specifier: "effect/ai/Prompt", reason: "the prompt constructors" },
  { specifier: "vitest", testOnly: true, reason: "the test runner" },
  { specifier: "@effect/vitest", testOnly: true, reason: "the test runner's Effect flavour; the six names apply" },
  { specifier: "@kernel/test-utils", subpaths: true, testOnly: true, reason: "the stub pack; check-imports allows it" },
];

const RULE =
  "packages/agents and packages/receipts import only @kernel/domain, Schema, the prompt constructors and their own files";
const TEST_RULE = `${RULE}; their tests may also import vitest, @effect/vitest and @kernel/test-utils`;

/** `specifier` is `base` or a path below it; a `.` or `..` segment never is. */
const under = (specifier: string, base: string) =>
  (specifier === base || specifier.startsWith(`${base}/`)) &&
  !specifier.split("/").some((segment) => segment === "." || segment === "..");

/** Whether a named import or re-export that names no namespace or default. */
const named = (imp: Import) =>
  (imp.form === "import" || imp.form === "re-export") &&
  !imp.star &&
  imp.bindings.length > 0 &&
  imp.bindings.every((b) => b.imported !== "*" && b.imported !== "default");

const covers = (entry: Allowed, specifier: string) =>
  entry.subpaths === true ? under(specifier, entry.specifier) : specifier === entry.specifier;

/** The names the entries for `specifier` allow from it, gathered over every line, or undefined if none lists any. */
const barrelNames = (allowed: ReadonlyArray<Allowed>, specifier: string): ReadonlySet<string> | undefined => {
  const lists = allowed
    .filter((e) => e.bindings !== undefined && covers(e, specifier))
    .flatMap((e) => e.bindings ?? []);
  return lists.length > 0 ? new Set(lists) : undefined;
};

/** Whether some entry allows the whole module, or the entries' names together allow every binding. */
const isAllowed = (allowed: ReadonlyArray<Allowed>, imp: Import): boolean => {
  if (allowed.some((e) => e.bindings === undefined && covers(e, imp.specifier))) return true;
  const names = barrelNames(allowed, imp.specifier);
  return names !== undefined && named(imp) && imp.bindings.every((b) => names.has(b.imported));
};

/** Whether `specifier`, imported by `file`, is a file of `file`'s own package. */
const ownPackage = (file: string, specifier: string): boolean => {
  const [top, name] = file.split("/");
  if (top !== "packages" || name === undefined || name === "") return false;
  if (under(specifier, `@kernel/${name}`)) return true;
  const relative = specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../");
  if (!relative) return false;
  const path = posix.normalize(posix.join(posix.dirname(file), specifier));
  return path.startsWith(`packages/${name}/`) && !path.split("/").includes("node_modules");
};

/** Whether `file` lies under `packages/<p>/test/`. */
const isTest = (file: string) => {
  const [top, , area] = file.split("/");
  return top === "packages" && area === "test";
};

/** What a refused import is called in its problem: the unlisted names of a barrel, else the module. */
const refused = (allowed: ReadonlyArray<Allowed>, imp: Import): string => {
  const names = barrelNames(allowed, imp.specifier);
  const unlisted = named(imp) ? [...new Set(imp.bindings.map((b) => b.imported).filter((n) => !names?.has(n)))] : [];
  return names !== undefined && unlisted.length > 0
    ? `imports ${unlisted.join(", ")} from "${imp.specifier}"`
    : `imports "${imp.specifier}"`;
};

interface NonLiteral {
  readonly line: number;
  readonly callee: string;
  /** The literal the argument starts with, as `parseImports` read it, if any: `import("./x" + name)`. */
  readonly prefix: string | undefined;
}

/**
 * Each `import(…)` whose argument is not one literal, and each `require` that is not a plain `require("m")` call.
 * `parseImports` skips them, or reads only the literal that starts the argument.
 */
const nonLiteralImports = (tokens: ReadonlyArray<Token>): ReadonlyArray<NonLiteral> => {
  const found: Array<NonLiteral> = [];
  for (let k = 0; k < tokens.length; k++) {
    const token = tokens[k];
    if (token === undefined || token.kind !== "name" || (token.value !== "import" && token.value !== "require")) {
      continue;
    }
    const before = tokens[k - 1];
    if (before?.kind === "punct" && (before.value === "." || before.value === "?.")) {
      // `x.require` is some object's method; `module.require` and `import.meta.require` load a module.
      const owner = tokens[k - 2];
      const loader =
        token.value === "require" &&
        owner?.kind === "name" &&
        (owner.value === "module" ||
          (owner.value === "meta" && tokens[k - 3]?.value === "." && tokens[k - 4]?.value === "import"));
      if (loader) found.push({ line: token.line, callee: token.value, prefix: undefined });
      continue;
    }
    const open = tokens[k + 1];
    if (open?.kind !== "punct" || open.value !== "(") {
      if (token.value === "require") found.push({ line: token.line, callee: token.value, prefix: undefined });
      continue;
    }
    const argument = tokens[k + 2];
    const literal = argument !== undefined && (argument.kind === "string" || argument.kind === "template");
    const after = tokens[k + 3];
    if (literal && after?.kind === "punct" && (after.value === ")" || after.value === ",")) continue;
    found.push({ line: token.line, callee: token.value, prefix: literal ? argument.value : undefined });
  }
  return found;
};

/** The problems of one file, whatever its path. Each starts with `<file>:<line>: `. */
export const checkSource = (
  file: string,
  source: string,
  allowedImports: ReadonlyArray<Allowed> = ALLOWED_IMPORTS,
): ReadonlyArray<string> => {
  const { tokens } = mask(source);
  const imports = parseImports(tokens);
  // `import * as Fx from "effect"` then `Fx.Effect`: a member of an imported namespace or default is a use.
  const namespaces = new Set(
    imports.flatMap((imp) =>
      imp.bindings.filter((b) => b.imported === "*" || b.imported === "default").map((b) => b.local),
    ),
  );
  const problems: Array<{ line: number; text: string }> = [];
  for (let k = 0; k < tokens.length; k++) {
    const token = tokens[k];
    if (token === undefined || token.kind !== "name" || !FORBIDDEN.has(token.value)) continue;
    const before = tokens[k - 1];
    const member = before?.kind === "punct" && (before.value === "." || before.value === "?.");
    const owner = tokens[k - 2];
    if (member && !(owner?.kind === "name" && (GLOBALS.has(owner.value) || namespaces.has(owner.value)))) continue;
    problems.push({
      line: token.line,
      text: `${file}:${token.line}: uses ${token.value}; this package holds Schemas and pure functions only`,
    });
  }
  const test = isTest(file);
  const allowed = allowedImports.filter((entry) => entry.testOnly !== true || test);
  const nonLiteral = nonLiteralImports(tokens);
  const rule = test ? TEST_RULE : RULE;
  for (const { line, callee } of nonLiteral) {
    const what = callee === "import" ? "imports a module named at run time" : `uses require other than as require("m")`;
    problems.push({ line, text: `${file}:${line}: ${what}; ${rule}` });
  }
  for (const imp of imports) {
    // `import("./x" + name)` is one problem, already counted above.
    const partial = nonLiteral.some(
      (n) => n.line === imp.line && n.prefix === imp.specifier && (imp.form === "dynamic" || imp.form === "require"),
    );
    if (partial || ownPackage(file, imp.specifier) || isAllowed(allowed, imp)) continue;
    problems.push({ line: imp.line, text: `${file}:${imp.line}: ${refused(allowed, imp)}; ${rule}` });
  }
  return problems.sort((a, b) => a.line - b.line).map((p) => p.text);
};

/** The problems of every scanned file under `packages/agents/` or `packages/receipts/`. */
export const checkAgentsPure = (files: ReadonlyArray<SourceFile>): ReadonlyArray<string> =>
  files
    .filter((f) => SCANNED.test(f.path) && PURE_DIRS.some((dir) => f.path.startsWith(dir)))
    .flatMap((f) => checkSource(f.path, f.source));

/** Every problem of the repository at `root`. Git runs with `env`, so tests can strip the hook's `GIT_*`. */
export const checkRepository = (root: string, env: Env = process.env): ReadonlyArray<string> => {
  const { files, problems } = readSourceFiles(root, env);
  return [...problems, ...checkAgentsPure(files)];
};

if (import.meta.main) {
  const problems = checkRepository(join(import.meta.dirname, ".."));
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  console.log(
    "check-agents-pure: packages/agents and packages/receipts use no Effect, Layer, Context, fetch, Bun or process, " +
      "and import only the modules ALLOWED_IMPORTS lists and their own files.",
  );
}
