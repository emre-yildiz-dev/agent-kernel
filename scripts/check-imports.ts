/**
 * Import scans for four design rules (INV-7, INV-14, INV-23):
 *
 * 1. The dependency rule (REQ-013, AD-23): each package imports only the packages its edge table names; apps import
 *    packages and no other app; nothing imports an app; only `apps/worker`, `apps/cli` and `packages/test-utils` (and
 *    `sim` itself) import `sim`; `sim` never imports `kernel` or `agents`; `kernel` and `agents` never import `receipts`.
 * 2. The gateway is the only caller of a model (REQ-014, AD-7): `LanguageModel` and `DecisionModel` values are imported
 *    only under `packages/kernel/src/gateway/`, `packages/kernel/test/gateway/` and `packages/sim/`.
 * 3. Rules are pure (REQ-015, AD-14): `packages/kernel/src/rules/` imports no service.
 * 4. The `sim` schema is private (REQ-016): outside `packages/sim/` and `packages/db/`, nothing imports `db`'s sim tables.
 *
 * Imports are read by a small lexer that blanks comments, strings, templates and regular expressions, so text that
 * only looks like an import is never read as one. `repos/` is check-vendor's and is not scanned.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

// ── Lexer ────────────────────────────────────────────────────────────

export type TokenKind = "name" | "punct" | "string" | "template" | "regex" | "number";

export interface Token {
  readonly kind: TokenKind;
  /** The text of a name, punctuator or number; the value of a string or of a template without substitutions. */
  readonly value: string;
  /** Offset in the source. */
  readonly start: number;
  /** 1-based line of `start`. */
  readonly line: number;
}

export interface Masked {
  /** The source with comments blanked and the contents of strings, templates and regexes blanked; same length. */
  readonly code: string;
  /** The value of each string, and of each template without substitutions, by the offset of its opening quote. */
  readonly strings: ReadonlyMap<number, string>;
  /** The significant tokens of the code, in order. A template with substitutions yields no value token. */
  readonly tokens: ReadonlyArray<Token>;
}

const REGEX_AFTER = new Set("(,=:[!&|?{};+-*%<>~^".split(""));
const REGEX_KEYWORDS = new Set([
  "return",
  "typeof",
  "case",
  "do",
  "else",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "yield",
  "await",
]);
const ESCAPES: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0" };

const isSpace = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v";
const isNameStart = (c: string) => /[A-Za-z_$#]/.test(c) || c.charCodeAt(0) > 127;
const isNamePart = (c: string) => /[A-Za-z0-9_$]/.test(c) || c.charCodeAt(0) > 127;
const isDigit = (c: string) => c >= "0" && c <= "9";

/** Lexes `source`: comments blanked, string, template and regex contents blanked, line numbers preserved. */
export const mask = (source: string): Masked => {
  const out = source.split("");
  const strings = new Map<number, string>();
  const tokens: Array<Token> = [];
  const n = source.length;

  const newlines: Array<number> = [];
  for (let k = 0; k < n; k++) if (source[k] === "\n") newlines.push(k);
  const lineAt = (offset: number) => {
    let lo = 0;
    let hi = newlines.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((newlines[mid] ?? 0) < offset) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  const push = (kind: TokenKind, value: string, start: number) => {
    tokens.push({ kind, value, start, line: lineAt(start) });
  };

  // Braces in code, and `${` openings of template substitutions, innermost last.
  const stack: Array<"brace" | "template"> = [];
  let regexOk = true;

  /** Scans template text from `from` (after a backtick or a substitution's `}`); returns the offset after it. */
  const templateBody = (from: number, quote: number | undefined): number => {
    let value = "";
    let j = from;
    while (j < n) {
      const c = source[j] ?? "";
      if (c === "\\") {
        const next = source[j + 1] ?? "";
        value += ESCAPES[next] ?? next;
        j += 2;
        continue;
      }
      if (c === "`") {
        blank(from, j);
        if (quote !== undefined) {
          strings.set(quote, value);
          push("template", value, quote);
        }
        regexOk = false;
        return j + 1;
      }
      if (c === "$" && source[j + 1] === "{") {
        blank(from, j);
        // A template with substitutions has no static value; it shows as a bare backtick.
        if (quote !== undefined) push("punct", "`", quote);
        stack.push("template");
        regexOk = true;
        return j + 2;
      }
      value += c;
      j++;
    }
    blank(from, n);
    return n;
  };

  let i = 0;
  if (source.startsWith("#!")) {
    const end = source.indexOf("\n");
    i = end < 0 ? n : end;
    blank(0, i);
  }
  while (i < n) {
    const c = source[i] ?? "";
    const next = source[i + 1] ?? "";
    if (isSpace(c)) {
      i++;
      continue;
    }
    if (c === "/" && next === "/") {
      const end = source.indexOf("\n", i);
      const stop = end < 0 ? n : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end < 0 ? n : end + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === '"' || c === "'") {
      let value = "";
      let j = i + 1;
      let closed = false;
      while (j < n) {
        const d = source[j] ?? "";
        if (d === "\\") {
          const e = source[j + 1] ?? "";
          if (e === "\n") j += 2;
          else if (e === "\r" && source[j + 2] === "\n") j += 3;
          else {
            value += ESCAPES[e] ?? e;
            j += 2;
          }
          continue;
        }
        if (d === c) {
          closed = true;
          break;
        }
        // An unterminated string ends at the newline.
        if (d === "\n") break;
        value += d;
        j++;
      }
      blank(i + 1, Math.min(j, n));
      strings.set(i, value);
      push("string", value, i);
      regexOk = false;
      i = closed ? j + 1 : j;
      continue;
    }
    if (c === "`") {
      i = templateBody(i + 1, i);
      continue;
    }
    if (c === "/" && regexOk) {
      let j = i + 1;
      let inClass = false;
      while (j < n) {
        const d = source[j] ?? "";
        if (d === "\n") break;
        if (d === "\\") {
          if (source[j + 1] === "\n") break;
          j += 2;
          continue;
        }
        if (d === "[") inClass = true;
        else if (d === "]") inClass = false;
        else if (d === "/" && !inClass) break;
        j++;
      }
      const closed = source[j] === "/";
      blank(i + 1, Math.min(j, n));
      let end = closed ? j + 1 : j;
      while (end < n && isNamePart(source[end] ?? "")) end++;
      push("regex", source.slice(i, end), i);
      regexOk = false;
      i = end;
      continue;
    }
    if (c === "}" && stack[stack.length - 1] === "template") {
      stack.pop();
      i = templateBody(i + 1, undefined);
      continue;
    }
    if (isNameStart(c)) {
      let j = i + 1;
      while (j < n && isNamePart(source[j] ?? "")) j++;
      const word = source.slice(i, j);
      push("name", word, i);
      regexOk = REGEX_KEYWORDS.has(word);
      i = j;
      continue;
    }
    if (isDigit(c) || (c === "." && isDigit(next))) {
      let j = i + 1;
      while (j < n && /[0-9A-Za-z_.]/.test(source[j] ?? "")) j++;
      push("number", source.slice(i, j), i);
      regexOk = false;
      i = j;
      continue;
    }
    let punct = c;
    if (c === "." && next === "." && source[i + 2] === ".") punct = "...";
    else if (c === "?" && next === "." && !isDigit(source[i + 2] ?? "")) punct = "?.";
    else if (c === "=" && next === ">") punct = "=>";
    if (c === "{") stack.push("brace");
    else if (c === "}") stack.pop();
    push("punct", punct, i);
    regexOk = REGEX_AFTER.has(punct[punct.length - 1] ?? "");
    i += punct.length;
  }
  return { code: out.join(""), strings, tokens };
};

// ── Imports ──────────────────────────────────────────────────────────

export interface Binding {
  /** The exported name: an identifier, `default`, or `*` for a namespace. */
  readonly imported: string;
  readonly local: string;
  readonly typeOnly: boolean;
}

export type ImportForm = "import" | "side-effect" | "re-export" | "dynamic" | "require";

export interface Import {
  readonly form: ImportForm;
  readonly specifier: string;
  readonly line: number;
  /** `import type …` or `export type … from`. */
  readonly typeOnly: boolean;
  readonly bindings: ReadonlyArray<Binding>;
  /** `export * from` without `as`. */
  readonly star: boolean;
}

const isPunct = (token: Token | undefined, value: string) => token?.kind === "punct" && token.value === value;
const isName = (token: Token | undefined, value?: string) =>
  token?.kind === "name" && (value === undefined || token.value === value);
const isMember = (tokens: ReadonlyArray<Token>, k: number) =>
  isPunct(tokens[k - 1], ".") || isPunct(tokens[k - 1], "?.");
const staticString = (token: Token | undefined) =>
  token !== undefined && (token.kind === "string" || token.kind === "template") ? token.value : undefined;

/** Parses `{ a, type b, c as d, "e" as f }` from the `{` at `k`; returns the bindings and the offset after `}`. */
const specs = (tokens: ReadonlyArray<Token>, k: number, declTypeOnly: boolean) => {
  const bindings: Array<Binding> = [];
  let p = k + 1;
  while (p < tokens.length && !isPunct(tokens[p], "}")) {
    let typeOnly = declTypeOnly;
    const after = tokens[p + 1];
    if (
      isName(tokens[p], "type") &&
      (after?.kind === "string" ||
        (isName(after) && after?.value !== "as") ||
        (isName(after, "as") && isName(tokens[p + 2], "as")))
    ) {
      typeOnly = true;
      p++;
    }
    const name = tokens[p];
    if (name === undefined || (name.kind !== "name" && name.kind !== "string")) {
      p++;
      continue;
    }
    let local = name.value;
    p++;
    if (isName(tokens[p], "as") && tokens[p + 1] !== undefined) {
      local = tokens[p + 1]?.value ?? local;
      p += 2;
    }
    bindings.push({ imported: name.value, local, typeOnly });
    if (isPunct(tokens[p], ",")) p++;
  }
  return { bindings, end: p + 1 };
};

// `:` is left out: `{ m: import("m") }` and `c ? a : import("m")` are run-time imports. Write `import type` instead.
const TYPE_BEFORE_PUNCT = new Set(["<", "|", "&"]);
const TYPE_BEFORE_NAME = new Set(["typeof", "extends", "keyof"]);

/** Whether the `import(` at `k` stands in a type: `typeof import("m")`, `type T = import("m")`. */
const typePosition = (tokens: ReadonlyArray<Token>, k: number): boolean => {
  const before = tokens[k - 1];
  if (before === undefined) return false;
  if (before.kind === "punct" && TYPE_BEFORE_PUNCT.has(before.value)) return true;
  if (before.kind === "name" && TYPE_BEFORE_NAME.has(before.value)) return true;
  return isPunct(before, "=") && isName(tokens[k - 2]) && isName(tokens[k - 3], "type");
};

/** Every import, re-export, dynamic import and `require` with a literal specifier, in order. */
export const parseImports = (tokens: ReadonlyArray<Token>): ReadonlyArray<Import> => {
  const imports: Array<Import> = [];
  for (let k = 0; k < tokens.length; k++) {
    const token = tokens[k];
    if (token === undefined || token.kind !== "name" || isMember(tokens, k)) continue;
    const line = token.line;

    if (token.value === "require" && isPunct(tokens[k + 1], "(") && !isName(tokens[k - 1], "function")) {
      const specifier = staticString(tokens[k + 2]);
      if (specifier !== undefined) {
        imports.push({ form: "require", specifier, line, typeOnly: false, bindings: [], star: false });
      }
      continue;
    }

    if (token.value === "import") {
      const next = tokens[k + 1];
      if (isPunct(next, "(")) {
        const specifier = staticString(tokens[k + 2]);
        if (specifier !== undefined) {
          imports.push({
            form: "dynamic",
            specifier,
            line,
            typeOnly: typePosition(tokens, k),
            bindings: [],
            star: false,
          });
        }
        continue;
      }
      if (isPunct(next, ".")) continue;
      const bare = staticString(next);
      if (bare !== undefined) {
        imports.push({ form: "side-effect", specifier: bare, line, typeOnly: false, bindings: [], star: false });
        continue;
      }
      let p = k + 1;
      let typeOnly = false;
      const afterType = tokens[p + 1];
      if (
        isName(tokens[p], "type") &&
        (isPunct(afterType, "{") || isPunct(afterType, "*") || (isName(afterType) && afterType?.value !== "from"))
      ) {
        typeOnly = true;
        p++;
      }
      // `import x = require("m")` is read as the require; `import type x = require("m")` is one type-only import.
      if (isName(tokens[p]) && isPunct(tokens[p + 1], "=")) {
        const specifier = staticString(tokens[p + 4]);
        if (typeOnly && isName(tokens[p + 2], "require") && isPunct(tokens[p + 3], "(") && specifier !== undefined) {
          imports.push({ form: "require", specifier, line, typeOnly: true, bindings: [], star: false });
          k = p + 2;
        }
        continue;
      }
      const bindings: Array<Binding> = [];
      const first = tokens[p];
      if (isName(first) && !(first?.value === "from" && staticString(tokens[p + 1]) !== undefined)) {
        bindings.push({ imported: "default", local: first?.value ?? "", typeOnly });
        p++;
        if (isPunct(tokens[p], ",")) p++;
      }
      if (isPunct(tokens[p], "*") && isName(tokens[p + 1], "as")) {
        bindings.push({ imported: "*", local: tokens[p + 2]?.value ?? "", typeOnly });
        p += 3;
      } else if (isPunct(tokens[p], "{")) {
        const parsed = specs(tokens, p, typeOnly);
        bindings.push(...parsed.bindings);
        p = parsed.end;
      }
      if (!isName(tokens[p], "from")) continue;
      const specifier = staticString(tokens[p + 1]);
      if (specifier === undefined) continue;
      imports.push({ form: "import", specifier, line, typeOnly, bindings, star: false });
      k = p + 1;
      continue;
    }

    if (token.value === "export") {
      let p = k + 1;
      let typeOnly = false;
      if (isName(tokens[p], "type") && (isPunct(tokens[p + 1], "{") || isPunct(tokens[p + 1], "*"))) {
        typeOnly = true;
        p++;
      }
      let bindings: ReadonlyArray<Binding> = [];
      let star = false;
      if (isPunct(tokens[p], "*")) {
        if (isName(tokens[p + 1], "as")) {
          bindings = [{ imported: "*", local: tokens[p + 2]?.value ?? "", typeOnly }];
          p += 3;
        } else {
          star = true;
          p++;
        }
      } else if (isPunct(tokens[p], "{")) {
        const parsed = specs(tokens, p, typeOnly);
        bindings = parsed.bindings;
        p = parsed.end;
      } else {
        continue;
      }
      if (!isName(tokens[p], "from")) continue;
      const specifier = staticString(tokens[p + 1]);
      if (specifier === undefined) continue;
      imports.push({ form: "re-export", specifier, line, typeOnly, bindings, star });
      k = p + 1;
    }
  }
  return imports;
};

// ── Workspaces and targets ───────────────────────────────────────────

export interface Workspace {
  readonly kind: "package" | "app";
  readonly name: string;
  /** The `@kernel/*` workspaces the package's manifest lists under `devDependencies`; its test files may import them. */
  readonly devImports: ReadonlyArray<string>;
}

export interface SourceFile {
  /** Repository-relative, with `/`. */
  readonly path: string;
  readonly source: string;
}

/**
 * Whether `packages/test-utils` may import `receipts`: kernel tests get the receipt pack through test-utils, as they get
 * the scripted provider. The architecture 1.3.2 dependency rule now states this edge; flipping it changes this one
 * constant.
 */
export const TEST_UTILS_IMPORTS_RECEIPTS = true;

/** The packages each package may import (the architecture's dependency rule, AD-23 included). */
export const PACKAGE_IMPORTS: Readonly<Record<string, ReadonlyArray<string>>> = {
  domain: [],
  config: [],
  db: ["config"],
  observability: ["config"],
  durable: ["config", "db", "observability"],
  auth: ["config", "db"],
  agents: ["domain"],
  receipts: ["domain"],
  sim: ["domain", "db", "receipts"],
  kernel: ["domain", "agents", "db", "durable", "config", "observability"],
  "test-utils": ["config", "db", "sim", "domain"],
};

export interface CheckOptions {
  /** Defaults to `TEST_UTILS_IMPORTS_RECEIPTS`. */
  readonly testUtilsImportsReceipts?: boolean;
}

/** The edge table with the test-utils to receipts edge added when it is allowed. */
const edges = (options: CheckOptions): Readonly<Record<string, ReadonlyArray<string>>> =>
  (options.testUtilsImportsReceipts ?? TEST_UTILS_IMPORTS_RECEIPTS)
    ? { ...PACKAGE_IMPORTS, "test-utils": [...(PACKAGE_IMPORTS["test-utils"] ?? []), "receipts"] }
    : PACKAGE_IMPORTS;

/** Who may import `sim`, tests included, whatever a manifest lists. */
const SIM_IMPORTERS = new Set(["package:sim", "package:test-utils", "app:worker", "app:cli"]);

/** Edges refused for every file of the package, tests included, whatever a manifest lists. */
const NEVER: Readonly<Record<string, ReadonlyArray<string>>> = {
  sim: ["kernel", "agents"],
  kernel: ["receipts"],
  agents: ["receipts"],
};

/** Skips the dependency rule only: it imports every app and `sim` on purpose. */
export const EXEMPT: ReadonlyArray<string> = ["scripts/test/aliases.test.ts"];

/**
 * Skips the gateway scan only, for this one file: it drives upstream's own `LanguageModel` spans to prove the
 * span processor scrubs provider text (REQ-044), which no other model caller can show.
 */
export const GATEWAY_EXEMPT: ReadonlyArray<string> = ["packages/observability/test/modelSpanRedaction.test.ts"];

export const SCANNED = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

const ALIAS = "@kernel/";

type Target =
  | { readonly kind: "workspace"; readonly workspace: Workspace; readonly sub: string }
  | { readonly kind: "unknown"; readonly name: string }
  | { readonly kind: "external" };

/** Workspaces on disk plus every package of the edge table, which the checks know by name before it exists. */
const known = (workspaces: ReadonlyArray<Workspace>): ReadonlyArray<Workspace> => {
  const all = [...workspaces];
  for (const name of Object.keys(PACKAGE_IMPORTS)) {
    if (!all.some((ws) => ws.kind === "package" && ws.name === name)) {
      all.push({ kind: "package", name, devImports: [] });
    }
  }
  return all;
};

const isRelative = (specifier: string) =>
  specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../");

/** `specifier` resolved against the repository-relative `file`, or undefined if it is not relative. */
const resolvePath = (file: string, specifier: string) =>
  isRelative(specifier) ? posix.normalize(posix.join(posix.dirname(file), specifier)) : undefined;

const target = (file: string, specifier: string, workspaces: ReadonlyArray<Workspace>): Target => {
  if (specifier.startsWith(ALIAS)) {
    const [name = "", ...rest] = specifier.slice(ALIAS.length).split("/");
    const workspace = workspaces.find((ws) => ws.name === name);
    return workspace === undefined ? { kind: "unknown", name } : { kind: "workspace", workspace, sub: rest.join("/") };
  }
  const path = resolvePath(file, specifier);
  if (path === undefined) return { kind: "external" };
  const [top, name, ...rest] = path.split("/");
  const kind = top === "packages" ? "package" : top === "apps" ? "app" : undefined;
  const workspace = workspaces.find((ws) => ws.kind === kind && ws.name === name);
  return workspace === undefined ? { kind: "external" } : { kind: "workspace", workspace, sub: rest.join("/") };
};

interface Owner {
  readonly kind: "package" | "app" | "outside";
  readonly name: string;
  readonly test: boolean;
}

const ownerOf = (path: string): Owner => {
  const [top, name = "", area] = path.split("/");
  if (top === "packages" && area !== undefined) return { kind: "package", name, test: area === "test" };
  if (top === "apps" && area !== undefined) return { kind: "app", name, test: area === "test" };
  return { kind: "outside", name: "", test: false };
};

const stripExtension = (segment: string) => segment.replace(/\.[cm]?[jt]sx?$/, "");
const lastSegment = (specifier: string) => stripExtension(specifier.split("/").pop() ?? "");

// ── 1. Dependency rule ───────────────────────────────────────────────

const describeOwner = (owner: Owner) =>
  owner.kind === "outside"
    ? "a file outside packages/ and apps/"
    : `${owner.kind === "package" ? "packages" : "apps"}/${owner.name}`;

/** Why `owner` may not import `to`, or undefined when it may. */
const refusal = (
  owner: Owner,
  to: Workspace,
  devImports: ReadonlyArray<string>,
  table: Readonly<Record<string, ReadonlyArray<string>>>,
): string | undefined => {
  if (owner.kind === to.kind && owner.name === to.name) return undefined;
  if (to.kind === "app") return "nothing imports an app";
  if (to.name === "sim" && !SIM_IMPORTERS.has(`${owner.kind}:${owner.name}`)) {
    return "only apps/worker, apps/cli and packages/test-utils import sim, tests included";
  }
  if (owner.kind !== "package") return undefined;
  if (NEVER[owner.name]?.includes(to.name)) {
    return `packages/${owner.name} never imports ${to.name}, tests included`;
  }
  const allowed = table[owner.name] ?? [];
  if (allowed.includes(to.name)) return undefined;
  if (owner.test && (to.name === "test-utils" || devImports.includes(to.name))) return undefined;
  return `packages/${owner.name} may import only ${allowed.length === 0 ? "nothing" : allowed.join(", ")}`;
};

// ── 2. Gateway ───────────────────────────────────────────────────────

/** `Chat` calls `LanguageModel` itself, so it is a model caller too. */
const MODEL_NAMES = new Set(["LanguageModel", "DecisionModel", "Chat"]);
const GATEWAY_HOMES = ["packages/kernel/src/gateway/", "packages/kernel/test/gateway/", "packages/sim/"];
const EFFECT_AI = "effect/ai";

const gatewayProblems = (file: string, imports: ReadonlyArray<Import>, tokens: ReadonlyArray<Token>) => {
  if (GATEWAY_HOMES.some((home) => file.startsWith(home)) || GATEWAY_EXEMPT.includes(file)) return [];
  const problems: Array<string> = [];
  const flag = (line: number, what: string) =>
    problems.push(
      `${file}:${line}: imports ${what}; only the model gateway (packages/kernel/src/gateway) calls a model`,
    );
  const namespaces: Array<string> = [];
  for (const imp of imports) {
    if (imp.typeOnly) continue;
    const modelModule = MODEL_NAMES.has(lastSegment(imp.specifier));
    if (imp.form === "dynamic" || imp.form === "require") {
      if (modelModule || imp.specifier === EFFECT_AI) flag(imp.line, `"${imp.specifier}" at run time`);
      continue;
    }
    if (imp.star) {
      if (modelModule || imp.specifier === EFFECT_AI) flag(imp.line, `everything of "${imp.specifier}"`);
      continue;
    }
    for (const binding of imp.bindings) {
      if (binding.typeOnly) continue;
      if (MODEL_NAMES.has(binding.imported)) flag(imp.line, `the value ${binding.imported} from "${imp.specifier}"`);
      else if (modelModule) flag(imp.line, `the value ${binding.imported} of "${imp.specifier}"`);
      else if (binding.imported === "*" && imp.specifier === EFFECT_AI) {
        if (imp.form === "re-export") flag(imp.line, `the namespace of "${EFFECT_AI}" to re-export it`);
        else namespaces.push(binding.local);
      }
    }
  }
  // `export { Ai }` or `export default Ai` hands the effect/ai namespace on.
  for (let k = 0; k < tokens.length; k++) {
    if (!isName(tokens[k], "export") || isMember(tokens, k)) continue;
    const next = tokens[k + 1];
    if (isName(next, "default") && namespaces.includes(tokens[k + 2]?.value ?? "") && isName(tokens[k + 2])) {
      flag(next?.line ?? 0, `the namespace of "${EFFECT_AI}" to re-export it`);
      continue;
    }
    if (!isPunct(next, "{")) continue;
    let p = k + 2;
    const names: Array<Token> = [];
    while (p < tokens.length && !isPunct(tokens[p], "}")) {
      const t = tokens[p];
      if (t !== undefined && isName(t) && namespaces.includes(t.value) && !isName(tokens[p - 1], "as")) names.push(t);
      p++;
    }
    if (isName(tokens[p + 1], "from")) continue;
    for (const t of names) flag(t.line, `the namespace ${t.value} of "${EFFECT_AI}" to re-export it`);
  }
  if (namespaces.length > 0) {
    for (let k = 0; k + 2 < tokens.length; k++) {
      const ns = tokens[k];
      const member = tokens[k + 2];
      if (
        ns !== undefined &&
        member !== undefined &&
        ns.kind === "name" &&
        namespaces.includes(ns.value) &&
        !isMember(tokens, k) &&
        (isPunct(tokens[k + 1], ".") || isPunct(tokens[k + 1], "?.")) &&
        member.kind === "name" &&
        MODEL_NAMES.has(member.value)
      ) {
        flag(member.line, `the value ${ns.value}.${member.value} from "${EFFECT_AI}"`);
      }
    }
  }
  return problems;
};

// ── 3. Pure rules ────────────────────────────────────────────────────

export const SERVICE_MODULES: ReadonlySet<string> = new Set([
  "Effect",
  "Layer",
  "Context",
  "Clock",
  "Random",
  "Console",
  "Config",
  "ConfigProvider",
  "FileSystem",
  "Path",
  "Terminal",
  "Stdio",
  "Logger",
  "Tracer",
  "Metric",
  "Scope",
  "References",
  "Runtime",
  "ManagedRuntime",
  "Scheduler",
  "Ref",
  "SynchronizedRef",
  "SubscriptionRef",
  "Stream",
  "Queue",
  "PubSub",
  "Fiber",
  "Deferred",
  "Semaphore",
  "Latch",
  "Schedule",
  "Cache",
  "ScopedCache",
  "Request",
  "RequestResolver",
  "Pool",
  "Resource",
  "Channel",
  "Sink",
]);

const RULES = "packages/kernel/src/rules/";

/** Why a rules file may not import `imp`, or undefined when it may. */
const rulesRefusal = (file: string, imp: Import): string | undefined => {
  const spec = imp.specifier;
  const path = resolvePath(file, spec);
  if (path !== undefined) {
    return path.startsWith(RULES) || `${path}/` === RULES ? undefined : "a file outside rules/";
  }
  if (spec === "@kernel/domain" || spec.startsWith("@kernel/domain/")) return undefined;
  if (spec.startsWith("@kernel/kernel/")) {
    const sub = posix.normalize(spec.slice("@kernel/kernel/".length));
    return sub === "rules" || sub.startsWith("rules/") ? undefined : "a kernel module outside rules/";
  }
  if (spec === "effect") {
    if (imp.form === "side-effect") return undefined;
    if (imp.form !== "import" && imp.form !== "re-export") return "all of effect";
    if (imp.star) return "all of effect";
    const bad = imp.bindings.filter(
      (b) => b.imported === "*" || b.imported === "default" || SERVICE_MODULES.has(b.imported),
    );
    if (bad.length === 0) return undefined;
    return bad.map((b) => (b.imported === "*" || b.imported === "default" ? "all of effect" : b.imported)).join(", ");
  }
  if (spec.startsWith("effect/")) {
    const module = spec.slice("effect/".length);
    // A pure module is capitalised (`effect/Array`); lowercase barrels such as `effect/sql` hold services.
    return /^[A-Z][A-Za-z0-9]*$/.test(module) && !SERVICE_MODULES.has(module) ? undefined : `the module ${spec}`;
  }
  return "a module that is not domain, rules or a pure effect module";
};

const rulesProblems = (file: string, imports: ReadonlyArray<Import>) => {
  if (!file.startsWith(RULES)) return [];
  const problems: Array<string> = [];
  for (const imp of imports) {
    const why = rulesRefusal(file, imp);
    if (why !== undefined) {
      problems.push(
        `${file}:${imp.line}: rules import "${imp.specifier}" (${why}), which is a service; rules are pure`,
      );
    }
  }
  return problems;
};

// ── 4. The sim schema ────────────────────────────────────────────────

const SIM_BINDING = /^sim($|[A-Z_])/;

const simSchemaProblem = (file: string, imp: Import, to: Target): string | undefined => {
  if (file.startsWith("packages/sim/") || file.startsWith("packages/db/")) return undefined;
  if (to.kind !== "workspace" || to.workspace.kind !== "package" || to.workspace.name !== "db") return undefined;
  const subSim = to.sub.split("/").some((segment) => stripExtension(segment) === "sim");
  const names = imp.bindings.filter((b) => SIM_BINDING.test(b.imported)).map((b) => b.imported);
  if (!subSim && names.length === 0) return undefined;
  const what = subSim ? `"${imp.specifier}"` : `${names.join(", ")} from "${imp.specifier}"`;
  return `${file}:${imp.line}: imports ${what}; the sim schema is read by packages/sim only`;
};

// ── All four ─────────────────────────────────────────────────────────

const lineOf = (problem: string) => Number(/:(\d+):/.exec(problem)?.[1] ?? 0);

/** Every problem of `files`, sorted by file and line. Each starts with `<file>:<line>: `. */
export const checkImports = (
  files: ReadonlyArray<SourceFile>,
  workspaces: ReadonlyArray<Workspace>,
  options: CheckOptions = {},
): ReadonlyArray<string> => {
  const all = known(workspaces);
  const table = edges(options);
  const problems: Array<{ file: string; text: string }> = [];
  for (const { path: file, source } of files) {
    const { tokens } = mask(source);
    const imports = parseImports(tokens);
    const owner = ownerOf(file);
    const devImports = all.find((ws) => ws.kind === owner.kind && ws.name === owner.name)?.devImports ?? [];
    const own: Array<string> = [];
    for (const imp of imports) {
      const to = target(file, imp.specifier, all);
      if (!EXEMPT.includes(file)) {
        if (to.kind === "unknown") {
          own.push(`${file}:${imp.line}: imports "${imp.specifier}"; ${ALIAS}${to.name} is no workspace`);
        } else if (to.kind === "workspace") {
          const why = refusal(owner, to.workspace, devImports, table);
          if (why !== undefined) {
            own.push(
              `${file}:${imp.line}: ${describeOwner(owner)} imports ${to.workspace.kind === "package" ? "packages" : "apps"}/${to.workspace.name} ("${imp.specifier}"); ${why}`,
            );
          }
        }
      }
      const sim = simSchemaProblem(file, imp, to);
      if (sim !== undefined) own.push(sim);
    }
    own.push(...gatewayProblems(file, imports, tokens), ...rulesProblems(file, imports));
    for (const text of own) problems.push({ file, text });
  }
  return problems
    .sort((a, b) => (a.file === b.file ? lineOf(a.text) - lineOf(b.text) : a.file < b.file ? -1 : 1))
    .map((p) => p.text);
};

// ── Reading the repository ───────────────────────────────────────────

export type Env = NodeJS.ProcessEnv;

/** The scanned files git knows of (tracked or untracked, not ignored), outside `repos/`, that exist on disk. */
export const readSourceFiles = (
  root: string,
  env: Env,
): { readonly files: ReadonlyArray<SourceFile>; readonly problems: ReadonlyArray<string> } => {
  const result = spawnSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ":!:repos/**"],
    { cwd: root, env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  if (result.status !== 0) return { files: [], problems: [`git ls-files failed: ${(result.stderr ?? "").trim()}`] };
  const paths = [...new Set((result.stdout ?? "").split("\0").filter((file) => SCANNED.test(file)))].sort();
  const files: Array<SourceFile> = [];
  for (const path of paths) {
    const full = join(root, path);
    if (existsSync(full)) files.push({ path, source: readFileSync(full, "utf8") });
  }
  return { files, problems: [] };
};

/** The workspaces under `packages/` and `apps/`, with the `@kernel/*` devDependencies of each manifest. */
export const readWorkspaces = (
  root: string,
): { readonly workspaces: ReadonlyArray<Workspace>; readonly problems: ReadonlyArray<string> } => {
  const workspaces: Array<Workspace> = [];
  const problems: Array<string> = [];
  for (const [dir, kind] of [
    ["packages", "package"],
    ["apps", "app"],
  ] as const) {
    const base = join(root, dir);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      const manifest = join(base, entry.name, "package.json");
      if (!entry.isDirectory() || !existsSync(manifest)) continue;
      let devImports: Array<string> = [];
      try {
        const json = JSON.parse(readFileSync(manifest, "utf8")) as { devDependencies?: Record<string, unknown> };
        devImports = Object.keys(json.devDependencies ?? {})
          .filter((name) => name.startsWith(ALIAS))
          .map((name) => name.slice(ALIAS.length));
      } catch {
        problems.push(`${dir}/${entry.name}/package.json:1: not valid JSON`);
      }
      workspaces.push({ kind, name: entry.name, devImports });
    }
  }
  return { workspaces, problems };
};

/** Every import problem of the repository at `root`. Git runs with `env`, so tests can strip the hook's `GIT_*`. */
export const checkRepository = (root: string, env: Env = process.env): ReadonlyArray<string> => {
  const source = readSourceFiles(root, env);
  const ws = readWorkspaces(root);
  return [...source.problems, ...ws.problems, ...checkImports(source.files, ws.workspaces)];
};

if (import.meta.main) {
  const problems = checkRepository(join(import.meta.dirname, ".."));
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  console.log("check-imports: the dependency rule, the gateway, pure rules and the sim schema hold.");
}
