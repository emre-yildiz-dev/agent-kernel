import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * The structural half of INV-4 (AD-4): durable work is defined only through `@kernel/durable`, nothing outside it
 * reaches `effect/workflow` or `effect/cluster` with a value, no engine layer reads the ambient environment, and no
 * workflow is given a compensation that runs outside the seal.
 *
 * A text scan, comments stripped first, of every workspace member's `src/` and `test/` (`.ts`, `.js`, `.mjs`, `.cjs`
 * and their `x` forms; Bun runs a `.js` as readily as a `.ts`). `packages/durable/test/` is not scanned: its raw
 * upstream controls and fixtures belong to the package. The walk reads the filesystem only, never git, and skips
 * `node_modules`, `repos`, `dist`, `build`, `.turbo` and every dot folder.
 *
 * | Rule | Where | Fails on |
 * |---|---|---|
 * | `durable-import` | `src/` and `test/` outside `packages/durable`; inside `packages/durable/src`, the re-export clause | ANY value import, re-export, dynamic import, `require` or other string mention of `effect/workflow` or `effect/cluster` (any subpath): default, namespace, named, aliased. Only TYPE-ONLY imports are legal. ANY import, type-only included, of `effect/unstable/*`, `@effect/workflow` or `@effect/cluster`. Inside the package, a value RE-EXPORT of a durable module |
 * | `constructor-call` | `src/` outside `packages/durable` | `Activity.make`, `Workflow.make`, `ClusterCron.make`, and a `make` imported by name from a `…/Activity`, `…/Workflow` or `…/ClusterCron` subpath |
 * | `constructor-home` | `packages/durable/src` | a constructor outside its own file (`defineStep.ts`, `defineWorkflow.ts`, `defineCron.ts`): its `.make`, a `make` imported from its subpath, a value import of it under any name, or a namespace/default import of a durable module |
 * | `ambient-env` | every `src/`, `packages/durable/src` included | `ShardingConfig.layerFromEnv` / `.configFromEnv` / `.config`, a bare `layerFromEnv` / `configFromEnv`, `SingleRunner`, a `Bun`/`Node`/`Deno` cluster socket or HTTP runner |
 * | `compensation` | every scanned file, `packages/durable/src` included | `Workflow.withCompensation`, or `withCompensation` imported by name from a durable module. A compensation runs when the workflow's scope closes, after the seal, so one that dies would be stored beside `WorkflowFailed`. `defineWorkflow` refuses its own; this closes the standalone one |
 *
 * EXEMPT, BY EXACT PATH, from every rule but `compensation`: the two files in {@link EXEMPT}. Any other file with the
 * same import fails.
 *
 * The rules trust what `@kernel/durable` itself exports; `durableGuard.test.ts` pins the runtime names of the
 * engine's modules, so a convenience re-export the scan does not recognise still fails there.
 *
 * WHAT IT CANNOT SEE, stated rather than implied: a module name assembled at run time (`import("effect/" + x)`), and a
 * constructor reached through a prototype. Each takes deliberate effort; `durableGuard.test.ts` plants the rewrites
 * that take none.
 */

export const DURABLE_SRC = "packages/durable/src/";
/** Not scanned: the package's own tests hold its raw upstream controls and fixtures. */
export const DURABLE_TEST = "packages/durable/test/";

/**
 * The only files outside `packages/durable` that may value-import `effect/workflow` or `effect/cluster`, each with
 * its reason. AD-4 names both.
 */
export const EXEMPT: Readonly<Record<string, string>> = {
  "packages/observability/test/redactingSpanProcessor.test.ts":
    "a raw upstream control: builds the library's own cluster and workflow spans to prove the span redaction (AD-18); observability cannot import durable",
  "packages/observability/test/loggerCauseRedaction.test.ts":
    "a raw upstream control: builds the library's own cluster log lines to prove the log redaction (AD-18); observability cannot import durable",
};

/** Where each constructor may be called inside `packages/durable/src`, by file name. */
export const CONSTRUCTOR_HOMES: Readonly<Record<string, string>> = {
  Activity: "defineStep.ts",
  Workflow: "defineWorkflow.ts",
  ClusterCron: "defineCron.ts",
};

export type Rule = "constructor-call" | "constructor-home" | "durable-import" | "ambient-env" | "compensation";

export interface Violation {
  readonly file: string;
  readonly rule: Rule;
  readonly detail: string;
}

/** What a file is to the scan: the package's own source, another member's source, or another member's test. */
export type Place = "durable-src" | "src" | "test";

/**
 * Comments removed, everything else kept verbatim. Strings are copied whole, and a backslash outside a string escapes
 * the next character, so a regex literal like `/^\/\//` keeps its slashes and `"src/*.ts"` is not a comment opener.
 */
export const stripComments = (source: string): string => {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const c = source[i] as string;
    const next = source[i + 1];
    if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
    } else if (c === "/" && next === "/") {
      const end = source.indexOf("\n", i);
      i = end === -1 ? source.length : end;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < source.length && source[j] !== c) {
        j += source[j] === "\\" ? 2 : 1;
      }
      out += source.slice(i, j + 1);
      i = j + 1;
    } else if (c === "\\") {
      out += source.slice(i, i + 2);
      i += 2;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
};

/** `effect/workflow`, `effect/cluster`, any subpath of either, and the paths that must never be imported. */
const DURABLE_MODULE = /^(?:effect\/(?:unstable\/)?(?:workflow|cluster)|@effect\/(?:workflow|cluster))(?:\/.*)?$/;
/** Never importable from anywhere, type-only included. */
const FORBIDDEN_PATH = /^(?:effect\/unstable\/|@effect\/(?:workflow|cluster)(?:\/|$))/;
/** A durable module named in a string literal anywhere in the code. */
const DURABLE_LITERAL =
  /(["'`])((?:effect\/(?:unstable\/)?(?:workflow|cluster)|@effect\/(?:workflow|cluster))(?:\/[^"'`]*)?)\1/g;

const IMPORT_DECLARATION = /\bimport\s+(type\s+)?([^;'"`]*?)\s*\bfrom\s*(["'])([^"']+)\3/g;
const SIDE_EFFECT_IMPORT = /\bimport\s*(["'])([^"']+)\1/g;
const EXPORT_FROM = /\bexport\s+(type\s+)?(\*(?:\s+as\s+\w+)?|\{[^}]*\})\s*from\s*(["'])([^"']+)\3/g;

const CONSTRUCTOR_CALL = /\b(Activity|Workflow|ClusterCron)\s*\.\s*make\b/g;
/** A specifier whose last segment names a constructor's module: `effect/workflow/Activity`, `…/ClusterCron`. */
const CONSTRUCTOR_SUBPATH = /\/(Activity|Workflow|ClusterCron)$/;
const CONSTRUCTORS = new Set(["Activity", "Workflow", "ClusterCron"]);

const COMPENSATION_CALL = /\bWorkflow\s*\.\s*withCompensation\b/g;

const AMBIENT_ENV: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /\bShardingConfig\s*\.\s*(?:layerFromEnv|configFromEnv|config)\b/g,
    "reads SHARD_GROUPS, HOST, PORT, LISTEN_HOST and more from the environment",
  ],
  // BARE, i.e. not a member of something: imported by name or destructured. A member of anything else
  // (OpenTelemetry's `Resource.layerFromEnv`) is not the engine's and is left alone.
  [/(?<!\.\s*)\b(?:layerFromEnv|configFromEnv)\b/g, "ShardingConfig's environment reader, taken by name"],
  [/\bSingleRunner\b/g, "SingleRunner.layer builds its ShardingConfig from the environment"],
  [
    /\b(?:Bun|Node|Deno)Cluster(?:Socket|Http)\b/g,
    "a socket or HTTP runner: reads its ShardingConfig from the environment and listens",
  ],
];

interface Binding {
  readonly imported: string;
  readonly local: string;
  readonly typeOnly: boolean;
}

/** `{ a, type b, c as d }` → bindings. */
const namedBindings = (braced: string, wholeTypeOnly: boolean): ReadonlyArray<Binding> =>
  braced
    .replace(/^\{|\}$/g, "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .map((part) => {
      const typeOnly = wholeTypeOnly || /^type\s+/.test(part);
      const [imported, local] = part.replace(/^type\s+/, "").split(/\s+as\s+/);
      return { imported: (imported as string).trim(), local: (local ?? imported ?? "").trim(), typeOnly };
    });

type Match4 = [string, string | undefined, string, string, string];

/** Every violation in one file's text. `place` says which rules apply. */
export const scanSource = (file: string, source: string, place: Place): ReadonlyArray<Violation> => {
  const exempt = EXEMPT[file] !== undefined;
  const code = stripComments(source);
  const violations: Array<Violation> = [];
  const report = (rule: Rule, detail: string) => violations.push({ file, rule, detail });
  const inDurable = place === "durable-src";

  // `compensation`: everywhere.
  for (const _ of code.matchAll(COMPENSATION_CALL)) {
    report("compensation", "Workflow.withCompensation: a compensation runs after the seal");
  }
  for (const match of code.matchAll(IMPORT_DECLARATION)) {
    const [, typeKeyword, clause, , specifier] = match as unknown as Match4;
    if (typeKeyword !== undefined || !DURABLE_MODULE.test(specifier)) continue;
    const braceStart = clause.indexOf("{");
    if (braceStart === -1) continue;
    for (const binding of namedBindings(clause.slice(braceStart), false)) {
      if (!binding.typeOnly && binding.imported === "withCompensation") {
        report("compensation", `withCompensation imported from ${specifier}: a compensation runs after the seal`);
      }
    }
  }

  // The exempt files skip every rule but `compensation`.
  if (exempt) return violations;

  if (place !== "test") {
    for (const [pattern, why] of AMBIENT_ENV) {
      for (const match of code.matchAll(pattern)) report("ambient-env", `${match[0]}: ${why}`);
    }

    const isHomeOf = (maker: string) => file.endsWith(`/${CONSTRUCTOR_HOMES[maker]}`);
    /** Outside the package a reference to a constructor is a call site; inside, it must be in the constructor's home. */
    const constructorReference = (maker: string, what: string) => {
      if (!inDurable) report("constructor-call", `${what}: use ${CONSTRUCTOR_HOMES[maker]?.replace(".ts", "")}`);
      else if (!isHomeOf(maker)) report("constructor-home", `${what} outside ${CONSTRUCTOR_HOMES[maker]}`);
    };

    for (const match of code.matchAll(CONSTRUCTOR_CALL)) {
      const maker = match[1] as string;
      constructorReference(maker, `${maker}.make`);
    }

    for (const match of code.matchAll(IMPORT_DECLARATION)) {
      const [, typeKeyword, clause, , specifier] = match as unknown as Match4;
      if (typeKeyword !== undefined || !DURABLE_MODULE.test(specifier)) continue;
      const braceStart = clause.indexOf("{");
      const head = (braceStart === -1 ? clause : clause.slice(0, braceStart)).replace(/,\s*$/, "").trim();
      const bindings =
        braceStart === -1 ? [] : namedBindings(clause.slice(braceStart), false).filter((b) => !b.typeOnly);
      const subpath = CONSTRUCTOR_SUBPATH.exec(specifier)?.[1];
      // `import { make } from "…/Activity"`: the constructor itself, under its module's name.
      if (subpath !== undefined && bindings.some((binding) => binding.imported === "make")) {
        constructorReference(subpath, `make from ${specifier}`);
      }
      if (!inDurable) continue;
      // Inside the package the import rules do not run, so the constructors' other doors are closed here: a value
      // import of a constructor under any name only in its home, and a namespace or default import nowhere.
      for (const binding of bindings) {
        if (CONSTRUCTORS.has(binding.imported) && !isHomeOf(binding.imported)) {
          report(
            "constructor-home",
            `value import of ${binding.imported} from ${specifier} outside ${CONSTRUCTOR_HOMES[binding.imported]}`,
          );
        }
      }
      if (head !== "") report("constructor-home", `namespace/default import of ${specifier}: \`${head}\``);
    }
  }

  if (inDurable) {
    // The one import rule that holds inside the package too: it must not RE-EXPORT a durable value. Everything this
    // package exports is trusted by the rules outside it.
    for (const match of code.matchAll(EXPORT_FROM)) {
      const [, typeKeyword, clause, , specifier] = match as unknown as Match4;
      if (typeKeyword !== undefined || !DURABLE_MODULE.test(specifier)) continue;
      if (clause.startsWith("*")) report("durable-import", `re-export of ${clause} from ${specifier}`);
      else if (namedBindings(clause, false).some((binding) => !binding.typeOnly)) {
        report("durable-import", `re-export of a value from ${specifier}`);
      }
    }
    return violations;
  }

  // Outside the package: import and export declarations that name a durable module, judged binding by binding.
  // Their spans are remembered, so the literal sweep below can tell an accepted import from any other mention.
  const accepted: Array<readonly [number, number]> = [];

  for (const match of code.matchAll(IMPORT_DECLARATION)) {
    const [whole, typeKeyword, clause, , specifier] = match as unknown as Match4;
    if (!DURABLE_MODULE.test(specifier)) continue;
    accepted.push([match.index, match.index + whole.length]);
    if (FORBIDDEN_PATH.test(specifier)) {
      report("durable-import", `import from ${specifier}: never importable, even type-only`);
      continue;
    }
    if (typeKeyword !== undefined) continue;
    const braceStart = clause.indexOf("{");
    const head = (braceStart === -1 ? clause : clause.slice(0, braceStart)).replace(/,\s*$/, "").trim();
    if (head !== "") {
      report("durable-import", `${head.startsWith("*") ? "namespace" : "default"} import of ${specifier}: \`${head}\``);
    }
    if (braceStart === -1) continue;
    // No allowlist: every VALUE binding is a violation. Use `@kernel/durable`'s sealed helpers instead.
    for (const binding of namedBindings(clause.slice(braceStart), false)) {
      if (binding.typeOnly) continue;
      report(
        "durable-import",
        `value import of ${binding.imported} from ${specifier}${binding.local !== binding.imported ? ` as ${binding.local}` : ""}`,
      );
    }
  }

  for (const match of code.matchAll(EXPORT_FROM)) {
    const [whole, typeKeyword, clause, , specifier] = match as unknown as Match4;
    if (!DURABLE_MODULE.test(specifier)) continue;
    accepted.push([match.index, match.index + whole.length]);
    if (FORBIDDEN_PATH.test(specifier)) {
      report("durable-import", `re-export from ${specifier}: never importable`);
      continue;
    }
    if (typeKeyword !== undefined) continue;
    if (clause.startsWith("*")) {
      report("durable-import", `re-export of ${clause} from ${specifier}`);
      continue;
    }
    for (const binding of namedBindings(clause, false)) {
      if (!binding.typeOnly) report("durable-import", `re-export of ${binding.imported} from ${specifier}`);
    }
  }

  for (const match of code.matchAll(SIDE_EFFECT_IMPORT)) {
    const specifier = match[2] as string;
    if (!DURABLE_MODULE.test(specifier)) continue;
    accepted.push([match.index, match.index + match[0].length]);
    report("durable-import", `side-effect import of ${specifier}`);
  }

  // Any other mention of a durable module in code: `import(…)`, `require(…)`, or a module name kept in a string.
  for (const match of code.matchAll(DURABLE_LITERAL)) {
    if (accepted.some(([start, end]) => match.index >= start && match.index < end)) continue;
    report("durable-import", `${match[2]} named outside an import declaration (dynamic import, require, or a string)`);
  }

  return violations;
};

/** The workspace member directories, expanded from the root manifest's `workspaces` (`packages/*`, `apps/*`). */
export const workspaceMembers = (root: string): ReadonlyArray<string> => {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { readonly workspaces?: unknown };
  const patterns = manifest.workspaces;
  if (!Array.isArray(patterns) || patterns.length === 0) {
    throw new Error("durableScan: the root package.json declares no workspaces");
  }
  return patterns.flatMap((pattern: string) => {
    if (!pattern.endsWith("/*"))
      throw new Error(`durableScan: workspace pattern ${pattern} is not of the form <dir>/*`);
    const dir = pattern.slice(0, -2);
    const members = readdirSync(join(root, dir))
      .map((name) => `${dir}/${name}`)
      .filter((member) => existsSync(join(root, member, "package.json")));
    if (members.length === 0) throw new Error(`durableScan: workspace pattern ${pattern} matched no package`);
    return members;
  });
};

/** Folders the walk never enters. Dot folders (`.turbo`, `.tsbuildinfo`, `.git`) are skipped by their dot. */
const SKIPPED = new Set(["node_modules", "repos", "dist", "build"]);
const MODULE_FILE = /\.(?:[cm]?[jt]sx?)$/;

/** Every module file under `dir`, through the filesystem only. */
export const sourceFiles = (dir: string): ReadonlyArray<string> =>
  existsSync(dir)
    ? readdirSync(dir).flatMap((name) => {
        if (name.startsWith(".") || SKIPPED.has(name)) return [];
        const path = join(dir, name);
        if (statSync(path).isDirectory()) return sourceFiles(path);
        return MODULE_FILE.test(name) && !name.endsWith(".d.ts") ? [path] : [];
      })
    : [];

const toPosix = (path: string) => path.split(sep).join("/");

/**
 * Every scanned file of every workspace member, keyed by its path from the repository root: `src/` and `test/`,
 * except `packages/durable/test/`.
 */
export const workspaceSources = (root: string): ReadonlyMap<string, string> =>
  new Map(
    workspaceMembers(root).flatMap((member) =>
      ["src", "test"].flatMap((folder) =>
        sourceFiles(join(root, member, folder))
          .map((path) => toPosix(relative(root, path)))
          .filter((file) => !file.startsWith(DURABLE_TEST))
          .map((file) => [file, readFileSync(join(root, file), "utf8")] as const),
      ),
    ),
  );

/** Where a repository-relative path sits, for the rules: `/test/` anywhere in a member, else source. */
export const placeOf = (file: string): Place =>
  file.startsWith(DURABLE_SRC) ? "durable-src" : /^(?:packages|apps)\/[^/]+\/test\//.test(file) ? "test" : "src";

export const scanTree = (sources: ReadonlyMap<string, string>): ReadonlyArray<Violation> =>
  [...sources].flatMap(([file, text]) => scanSource(file, text, placeOf(file)));
