import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ALLOWED_IMPORTS, checkAgentsPure, checkRepository, checkSource } from "../check-agents-pure.js";
import type { Env } from "../check-imports.js";

// The suite runs inside the pre-commit hook, where git exports these; git must read this repository, not the hook's.
const env: Env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_PREFIX"].includes(key),
  ),
);

describe("REQ-017 agents are pure", () => {
  const uses = {
    Effect: `export const f = Effect.succeed(1);`,
    Layer: `export const l = Layer.empty;`,
    Context: `export class S extends Context.Service<S>()("S") {}`,
    fetch: `export const g = () => fetch("https://example.invalid");`,
    Bun: `export const v = Bun.version;`,
    process: `export const e = process.env;`,
  };

  it.each(["agents", "receipts"])("fails each of the six names in packages/%s, one file each, naming it", (pkg) => {
    const files = Object.entries(uses).map(([name, source]) => ({ path: `packages/${pkg}/src/${name}.ts`, source }));
    const problems = checkAgentsPure(files);
    expect(problems, problems.join("\n")).toHaveLength(6);
    for (const name of Object.keys(uses)) {
      expect(problems.some((p) => p.startsWith(`packages/${pkg}/src/${name}.ts:1: uses ${name};`))).toBe(true);
    }
  });

  it("fails twelve across the two packages", () => {
    const files = ["agents", "receipts"].flatMap((pkg) =>
      Object.entries(uses).map(([name, source]) => ({ path: `packages/${pkg}/src/${name}.ts`, source })),
    );
    expect(checkAgentsPure(files)).toHaveLength(12);
  });

  it("fails a name reached through a namespace or default import", () => {
    const problems = checkSource(
      "packages/agents/src/x.ts",
      [
        `import * as Fx from "effect";`,
        `import Lib from "lib";`,
        `const a = Fx.Effect.succeed(1);`,
        `const b = Fx.Layer.empty;`,
        `const c = Lib.fetch;`,
        `const d = Fx.Schema;`,
      ].join("\n"),
    );
    expect(problems.map((p) => p.split(": ")[0])).toEqual([
      "packages/agents/src/x.ts:1",
      "packages/agents/src/x.ts:2",
      "packages/agents/src/x.ts:3",
      "packages/agents/src/x.ts:4",
      "packages/agents/src/x.ts:5",
    ]);
    expect(problems[0]).toMatch(/:1: imports "effect";/);
    expect(problems[1]).toMatch(/:2: imports "lib";/);
  });

  it("fails members of window and self like globalThis", () => {
    const problems = checkSource("packages/agents/src/x.ts", `const a = window.fetch;\nconst b = self.process;`);
    expect(problems).toHaveLength(2);
  });

  it("fails the same names under packages/receipts", () => {
    const problems = checkAgentsPure([
      { path: "packages/receipts/src/kind.ts", source: `import { Effect } from "effect";\nconst p = process.env;` },
    ]);
    expect(problems).toEqual([
      expect.stringMatching(/^packages\/receipts\/src\/kind\.ts:1: uses Effect;/),
      expect.stringMatching(/^packages\/receipts\/src\/kind\.ts:1: imports Effect from "effect";/),
      expect.stringMatching(/^packages\/receipts\/src\/kind\.ts:2: uses process;/),
    ]);
  });

  it("fails a module path ending in /Effect, /Layer or /Context", () => {
    for (const module of ["effect/Effect", "effect/Layer", "effect/Context"]) {
      const problems = checkSource("packages/agents/src/x.ts", `import * as M from "${module}";`);
      expect(problems, module).toEqual([
        expect.stringMatching(new RegExp(`^packages/agents/src/x\\.ts:1: imports "${module}"; `)),
      ]);
    }
  });

  it("passes the names in comments, strings and as member names", () => {
    const source = [
      `// Effect, Layer, Context, fetch, Bun, process`,
      `/* process */`,
      `const a = "process";`,
      // biome-ignore lint/suspicious/noTemplateCurlyInString: fixture source text
      "const b = `Effect ${1}`;",
      `const c = x.process;`,
      `const d = x?.fetch;`,
      `import { Schema } from "effect";`,
    ].join("\n");
    expect(checkSource("packages/agents/src/x.ts", source)).toEqual([]);
  });

  it("fails globalThis access, a spread and an object key", () => {
    const problems = checkSource(
      "packages/agents/src/x.ts",
      `const a = globalThis.process;\nconst b = { ...process };\nconst c = { fetch: 1 };`,
    );
    expect(problems.map((p) => p.split(": ")[0])).toEqual([
      "packages/agents/src/x.ts:1",
      "packages/agents/src/x.ts:2",
      "packages/agents/src/x.ts:3",
    ]);
  });

  it("ignores files outside packages/agents and packages/receipts", () => {
    expect(checkAgentsPure([{ path: "packages/kernel/src/x.ts", source: `const e = process.env;` }])).toEqual([]);
  });

  // Scans the whole repository while other builders load the machine, so the 5 s default flakes.
  it("passes the real repository", () => {
    expect(checkRepository(join(import.meta.dirname, "..", ".."), env)).toEqual([]);
  }, 60_000);
});

describe("REQ-387 agents import only Schema and the prompt constructors", () => {
  const problemsOf = (source: string, path = "packages/agents/src/x.ts") => checkSource(path, source);

  it.each(["agents", "receipts"])("fails a planted node:fs import in packages/%s, naming the file", (pkg) => {
    const problems = checkAgentsPure([
      { path: `packages/${pkg}/src/fs.ts`, source: `import { readFileSync } from "node:fs";` },
    ]);
    expect(problems).toEqual([
      expect.stringMatching(new RegExp(`^packages/${pkg}/src/fs\\.ts:1: imports "node:fs"; `)),
    ]);
  });

  it("fails six planted imports across the two packages, one problem a file", () => {
    const planted = {
      fs: `import { readFileSync } from "node:fs";`,
      http: `import { HttpClient } from "effect/http";`,
      db: `import { Db } from "@kernel/db";`,
    };
    const files = ["agents", "receipts"].flatMap((pkg) =>
      Object.entries(planted).map(([name, source]) => ({ path: `packages/${pkg}/src/${name}.ts`, source })),
    );
    const problems = checkAgentsPure(files);
    expect(problems, problems.join("\n")).toHaveLength(6);
    for (const file of files) {
      expect(problems.filter((p) => p.startsWith(`${file.path}:1: imports "`))).toHaveLength(1);
    }
  });

  it("passes the allowed imports", () => {
    const source = [
      `import { DomainPack } from "@kernel/domain";`,
      `import { x } from "@kernel/domain/x";`,
      `import { Schema } from "effect";`,
      `import { type Schema as S } from "effect";`,
      `import * as Schema2 from "effect/Schema";`,
      `import { Prompt } from "effect/ai";`,
      `import * as P from "effect/ai/Prompt";`,
      `import { y } from "./x.js";`,
      `import { z } from "../src/x.js";`,
      `import { w } from "@kernel/agents/x";`,
      `import { v } from "@kernel/agents";`,
      `export { Schema } from "effect";`,
    ].join("\n");
    expect(problemsOf(source)).toEqual([]);
    expect(problemsOf(`import { y } from "../src/y.js";`, "packages/receipts/test/y.test.ts")).toEqual([]);
  });

  it.each([
    [`import * as E from "effect";`, `imports "effect"`],
    [`import E from "effect";`, `imports "effect"`],
    [`export * from "effect";`, `imports "effect"`],
    [`import { Schema, Option } from "effect";`, `imports Option from "effect"`],
    [`import { Schema, Option, Array as A } from "effect";`, `imports Option, Array from "effect"`],
    [`import { Option as Schema } from "effect";`, `imports Option from "effect"`],
    [`import {} from "effect";`, `imports "effect"`],
    [`export {} from "effect";`, `imports "effect"`],
    [`import "effect";`, `imports "effect"`],
    [`const m = import("effect");`, `imports "effect"`],
    [`const m = require("effect");`, `imports "effect"`],
    [`import { LanguageModel } from "effect/ai";`, `imports LanguageModel from "effect/ai"`],
    [`import * as Ai from "effect/ai";`, `imports "effect/ai"`],
  ])("fails barrel misuse %s once", (source, text) => {
    expect(problemsOf(source)).toEqual([expect.stringContaining(`packages/agents/src/x.ts:1: ${text}; `)]);
  });

  it.each([
    [`import { M } from "effect/schema";`, "packages/agents/src/x.ts"],
    [`import { M } from "@kernel/domainx";`, "packages/agents/src/x.ts"],
    [`import { M } from "@kernel/receipts";`, "packages/agents/src/x.ts"],
    [`import { M } from "@kernel/agents";`, "packages/receipts/src/x.ts"],
    [`import { M } from "../../db/src/a.js";`, "packages/agents/src/x.ts"],
    [`import { M } from "../../agentsx/src/a.js";`, "packages/agents/src/x.ts"],
    [`import { M } from "effect/Schemax";`, "packages/agents/src/x.ts"],
    [`import { M } from "Effect/Schema";`, "packages/agents/src/x.ts"],
  ])("fails the look-alike %s", (source, path) => {
    expect(checkSource(path, source)).toEqual([expect.stringMatching(/^packages\/\w+\/src\/x\.ts:1: imports "/)]);
  });

  it.each([
    `const m = import(name);`,
    `const m = require(name);`,
    // biome-ignore lint/suspicious/noTemplateCurlyInString: fixture source text
    "const m = import(`./${name}.js`);",
  ])("fails the non-literal specifier %s", (source) => {
    expect(problemsOf(source)).toEqual([
      expect.stringMatching(
        /^packages\/agents\/src\/x\.ts:1: (imports a module named at run time|uses require other than as require\("m"\)); /,
      ),
    ]);
  });

  it.each([`const m = import("./x" + name);`, `const m = require("@kernel/domain/" + name);`])(
    "fails the concatenated specifier %s once",
    (source) => {
      expect(problemsOf(source)).toEqual([
        expect.stringMatching(/:1: (imports a module named at run time|uses require other than as require\("m"\)); /),
      ]);
    },
  );

  it.each([
    `const fs = import.meta.require("node:fs");`,
    `const fs = module.require("node:fs");`,
    `const fs = require?.("node:fs");`,
    `const fs = (0, require)("node:fs");`,
    `const r = require;`,
    `function require(m) {}`,
  ])("fails the indirect require %s once", (source) => {
    expect(problemsOf(source)).toEqual([expect.stringContaining(`:1: uses require other than as require("m"); `)]);
  });

  it("fails each require of an alias, one problem an occurrence", () => {
    expect(problemsOf(`const r = require;\nconst fs = r("node:fs");`).map((p) => p.split(": ")[0])).toEqual([
      "packages/agents/src/x.ts:1",
    ]);
  });

  it("passes a literal require of an allowed module", () => {
    expect(problemsOf(`const S = require("effect/Schema");`)).toEqual([]);
  });

  it("fails a relative path through node_modules", () => {
    expect(problemsOf(`import { pack } from "../node_modules/@kernel/test-utils/src/index.js";`)).toEqual([
      expect.stringContaining(`:1: imports "../node_modules/@kernel/test-utils/src/index.js"; `),
    ]);
  });

  it.each([
    [`import { M } from "@kernel/domain/../db";`, "packages/agents/src/x.ts"],
    [`import { M } from "@kernel/agents/../db/src/a.js";`, "packages/agents/src/x.ts"],
    [`import { M } from "@kernel/test-utils/../receipts";`, "packages/agents/test/x.test.ts"],
    [`import { M } from "@kernel/domain/./x";`, "packages/agents/src/x.ts"],
  ])("fails the dot segment in %s", (source, path) => {
    expect(checkSource(path, source)).toEqual([
      expect.stringMatching(/^packages\/agents\/\w+\/x(\.test)?\.ts:1: imports "/),
    ]);
  });

  it("names the test-only modules in a test file's problem, and only there", () => {
    const tail = "their tests may also import vitest, @effect/vitest and @kernel/test-utils";
    expect(problemsOf(`import "node:fs";`, "packages/agents/test/x.test.ts")).toEqual([
      expect.stringMatching(new RegExp(`imports "node:fs"; .*; ${tail}$`)),
    ]);
    expect(problemsOf(`import "node:fs";`)[0]).not.toContain(tail);
  });

  it("passes import.meta and a member named require", () => {
    expect(problemsOf(`const u = import.meta.url;\nconst r = x.require(name);`)).toEqual([]);
  });

  it("refuses a type-only import like a value import", () => {
    expect(problemsOf(`import type { Layer as L } from "effect/Layer";`)).toEqual([
      expect.stringMatching(/^packages\/agents\/src\/x\.ts:1: uses Layer; /),
      expect.stringMatching(/^packages\/agents\/src\/x\.ts:1: imports "effect\/Layer"; /),
    ]);
    expect(problemsOf(`type T = import("node:fs");`)).toEqual([
      expect.stringContaining(`packages/agents/src/x.ts:1: imports "node:fs"; `),
    ]);
    expect(problemsOf(`import type { M } from "node:fs";`)).toHaveLength(1);
  });

  const testImports = [
    `import { describe } from "vitest";`,
    `import { it } from "@effect/vitest";`,
    `import { pack } from "@kernel/test-utils";`,
    `import { stub } from "@kernel/test-utils/x";`,
  ];

  it("passes the test-only imports in a test file", () => {
    expect(problemsOf(testImports.join("\n"), "packages/agents/test/x.test.ts")).toEqual([]);
    expect(problemsOf(testImports.join("\n"), "packages/receipts/test/sub/x.test.ts")).toEqual([]);
  });

  it("fails each test-only import under src", () => {
    const problems = problemsOf(testImports.join("\n"));
    expect(problems.map((p) => p.split(": ")[0])).toEqual([
      "packages/agents/src/x.ts:1",
      "packages/agents/src/x.ts:2",
      "packages/agents/src/x.ts:3",
      "packages/agents/src/x.ts:4",
    ]);
  });

  it("fails effect/Effect exactly once", () => {
    expect(problemsOf(`import * as M from "effect/Effect";`)).toEqual([
      expect.stringContaining(`packages/agents/src/x.ts:1: imports "effect/Effect"; `),
    ]);
  });

  it("allows a later module by adding one line, together with the lines before it", () => {
    const source = `import { Option, Schema } from "effect";`;
    expect(problemsOf(source)).toEqual([expect.stringContaining(`:1: imports Option from "effect"; `)]);
    const more = [...ALLOWED_IMPORTS, { specifier: "effect", bindings: ["Option"], reason: "a later story's line" }];
    expect(checkSource("packages/agents/src/x.ts", source, more)).toEqual([]);
    expect(checkSource("packages/agents/src/x.ts", `import { Option, Array } from "effect";`, more)).toEqual([
      expect.stringContaining(`:1: imports Array from "effect"; `),
    ]);
  });

  it("gives every allowed module a reason", () => {
    for (const entry of ALLOWED_IMPORTS) expect(entry.reason, entry.specifier).not.toBe("");
  });
});
