/**
 * REQ-157 (story 72, INV-3): the simulation reaches the kernel through the server only. No file under `packages/sim`
 * (src and tests) and no simulation command of the CLI (`apps/cli/src/commands/receipts.ts` and any command that
 * imports `@kernel/sim`) imports `@kernel/kernel` or `@kernel/agents`, statically, dynamically or by `require`, by
 * package name or by a path into those packages. And no file under `packages/sim/src` calls `fetch(` directly: the
 * typed client is the one way out.
 *
 * Each finding names its file. The scanner is first shown to find what it must find, on planted text.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "@effect/vitest";

const REPO_ROOT = join(import.meta.dirname, "../../../..");
const SIM = join(REPO_ROOT, "packages/sim");
const COMMANDS = join(REPO_ROOT, "apps/cli/src/commands");

const filesUnder = (dir: string): ReadonlyArray<string> =>
  readdirSync(dir).flatMap((name) => {
    if (name === "node_modules" || name === "build" || name.startsWith(".")) return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return filesUnder(path);
    return /\.(ts|tsx|js|mjs|cjs)$/.test(name) ? [path] : [];
  });

/** The text with block and line comments blanked, so a comment that names a package is not an import. */
const withoutComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");

const FORBIDDEN = String.raw`(?:@kernel\/(?:kernel|agents)(?:\/[^"'\x60]*)?|[^"'\x60]*packages\/(?:kernel|agents)(?:\/[^"'\x60]*)?)`;

/** Every import form with a literal specifier into the kernel or the agents. */
const FORBIDDEN_IMPORT = new RegExp(
  [
    String.raw`\bfrom\s*["'\x60]${FORBIDDEN}["'\x60]`,
    String.raw`\bimport\s*["'\x60]${FORBIDDEN}["'\x60]`,
    String.raw`\bimport\s*\(\s*["'\x60]${FORBIDDEN}["'\x60]`,
    String.raw`\brequire\s*\(\s*["'\x60]${FORBIDDEN}["'\x60]`,
  ].join("|"),
);

/** A dynamic import or `require` whose specifier is not a literal: it could name anything, so it is refused too. */
const COMPUTED_IMPORT = /\bimport\s*\(\s*[^"'`\s)]|\brequire\s*\(\s*[^"'`\s)]/;

/** Any call of an identifier `fetch`: bare, or a member (`globalThis.fetch(`, `window.fetch(`, `Bun.fetch(`). */
const FETCH_CALL = /\bfetch\s*\(/;

/** Every literal specifier of an import, re-export, dynamic import or `require`. */
const SPECIFIER = /\b(?:from|import|require)\s*\(?\s*["'\x60]([^"'\x60]+)["'\x60]/g;

const KERNEL_DIRS = ["packages/kernel", "packages/agents"].map((path) => join(REPO_ROOT, path));

/** Whether a relative specifier, resolved against the importing file's folder, lies under the kernel or the agents. */
const resolvesIntoKernel = (dir: string, specifier: string): boolean => {
  if (!specifier.startsWith(".")) return false;
  const target = resolve(dir, specifier);
  return KERNEL_DIRS.some((root) => target === root || target.startsWith(`${root}${sep}`));
};

/**
 * The findings in one text, read as a file in `dir`: what it imports from the kernel or the agents (by package name,
 * by a path that names them, or by a relative path that resolves into them), and whether it calls `fetch(`.
 */
const scan = (text: string, options: { readonly fetch: boolean; readonly dir: string }): ReadonlyArray<string> => {
  const code = withoutComments(text);
  const relativeHit = [...code.matchAll(SPECIFIER)].some((match) => resolvesIntoKernel(options.dir, match[1] ?? ""));
  return [
    ...(FORBIDDEN_IMPORT.test(code) || relativeHit ? ["imports @kernel/kernel or @kernel/agents"] : []),
    ...(COMPUTED_IMPORT.test(code) ? ["imports a computed specifier"] : []),
    ...(options.fetch && FETCH_CALL.test(code) ? ["calls fetch("] : []),
  ];
};

/** The simulation commands: `receipts.ts`, and every later command that imports `@kernel/sim`. */
const simulationCommands = (): ReadonlyArray<string> =>
  readdirSync(COMMANDS)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => join(COMMANDS, name))
    .filter(
      (path) => path.endsWith("/receipts.ts") || /["'`]@kernel\/sim(?:\/|["'`])/.test(readFileSync(path, "utf8")),
    );

const findings = (paths: ReadonlyArray<string>, fetch: (path: string) => boolean) =>
  paths.flatMap((path) =>
    scan(readFileSync(path, "utf8"), { fetch: fetch(path), dir: dirname(path) }).map(
      (finding) => `${relative(REPO_ROOT, path)}: ${finding}`,
    ),
  );

describe("REQ-157: the simulation imports no kernel and calls no fetch", () => {
  it("the scanner finds every planted form", () => {
    const dir = join(SIM, "src/sender");
    const planted = [
      `import { Inbox } from "@kernel/kernel/inbox/Inbox";`,
      `import type { X } from '@kernel/agents/analyst';`,
      `export { y } from "@kernel/kernel";`,
      `import "@kernel/kernel/pack";`,
      `const m = await import("@kernel/agents/distiller");`,
      `const m = require("../../../packages/kernel/src/inbox/Inbox.js");`,
      // Relative paths that never write `packages/`: resolved against the file's folder.
      `import { Inbox } from "../../../kernel/src/inbox/Inbox.js";`,
      `export * from "../../../agents/src/analyst.js";`,
    ];
    for (const text of planted)
      expect(scan(text, { fetch: false, dir }), text).toEqual(["imports @kernel/kernel or @kernel/agents"]);
    // From packages/sim/test, three levels up is the repository root: no trailing slash after the package.
    expect(scan(`import k from "../../../packages/kernel";`, { fetch: false, dir: join(SIM, "test") })).toEqual([
      "imports @kernel/kernel or @kernel/agents",
    ]);
    expect(scan(`import { x } from "../receipts/generate.js";`, { fetch: false, dir })).toEqual([]);
    expect(scan(`const m = await import(name);`, { fetch: false, dir })).toEqual(["imports a computed specifier"]);
    for (const call of [`await fetch("http://x")`, `globalThis.fetch ("http://x")`, `window.fetch(u)`, `Bun.fetch(u)`])
      expect(scan(call, { fetch: true, dir }), call).toEqual(["calls fetch("]);
    // Comments and other packages are not findings.
    expect(
      scan(
        `// from "@kernel/kernel"\n/* import("@kernel/agents") fetch( */\nimport { a } from "@kernel/receipts/api";`,
        { fetch: true, dir },
      ),
    ).toEqual([]);
  });

  it("finds the files it must scan", () => {
    const sim = filesUnder(SIM);
    expect(sim.map((path) => relative(SIM, path))).toEqual(
      expect.arrayContaining([
        "src/sender/client.ts",
        "src/sender/send.ts",
        "src/sender/golden.ts",
        "src/finance/judge.ts",
        "src/finance/day.ts",
        "test/sender/scan.test.ts",
        "test/finance/judge.test.ts",
      ]),
    );
    expect(simulationCommands().map((path) => relative(COMMANDS, path))).toEqual(
      expect.arrayContaining(["receipts.ts", "day.ts"]),
    );
  });

  it("no file under packages/sim and no simulation command imports the kernel or the agents; sim src calls no fetch", () => {
    // This file is left out: it holds the planted text above. It imports nothing from the kernel either.
    const sim = filesUnder(SIM).filter((path) => path !== import.meta.filename);
    const src = join(SIM, "src");
    const found = [...findings(sim, (path) => path.startsWith(src)), ...findings(simulationCommands(), () => false)];
    expect(found).toEqual([]);
  });
});
