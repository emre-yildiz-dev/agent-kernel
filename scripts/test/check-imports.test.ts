import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkImports,
  checkRepository,
  type Env,
  GATEWAY_EXEMPT,
  mask,
  parseImports,
  TEST_UTILS_IMPORTS_RECEIPTS,
  type Workspace,
} from "../check-imports.js";

// The suite runs inside the pre-commit hook, where git exports these; a temp repository must not inherit them.
const env: Env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_PREFIX"].includes(key),
  ),
);
Object.assign(env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });

const PACKAGES = [
  "agents",
  "auth",
  "config",
  "db",
  "domain",
  "durable",
  "kernel",
  "observability",
  "sim",
  "test-utils",
];
const APPS = ["cli", "server", "web", "worker"];

/** The workspaces on disk today (receipts is not among them: the check knows it by name). */
const workspaces = (devImports: Readonly<Record<string, ReadonlyArray<string>>> = {}): ReadonlyArray<Workspace> => [
  ...PACKAGES.map((name) => ({ kind: "package" as const, name, devImports: devImports[name] ?? ["test-utils"] })),
  ...APPS.map((name) => ({ kind: "app" as const, name, devImports: [] })),
];

const check = (
  files: Readonly<Record<string, string>>,
  devImports: Readonly<Record<string, ReadonlyArray<string>>> = {},
): ReadonlyArray<string> =>
  checkImports(
    Object.entries(files).map(([path, source]) => ({ path, source })),
    workspaces(devImports),
  );

/** Asserts exactly `count` problems, each naming `file` with a line number. */
const fails = (problems: ReadonlyArray<string>, file: string, count = 1) => {
  expect(problems, problems.join("\n")).toHaveLength(count);
  for (const problem of problems) expect(problem).toMatch(new RegExp(`^${file.replace(/[.]/g, "\\.")}:\\d+: `));
};

describe("mask", () => {
  it("blanks comments, strings, templates and regexes and keeps line numbers", () => {
    const source = [
      `// import x from "@kernel/db";`,
      `/* import y from "@kernel/db";`,
      `*/ const s = "import z from '@kernel/db'";`,
      'const t = `line\nimport w from "@kernel/db"`;',
      `const r = /import v from "@kernel\\/db"/g;`,
      `import ok from "@kernel/domain";`,
    ].join("\n");
    const { code, tokens } = mask(source);
    expect(code).toHaveLength(source.length);
    expect(code.split("\n")).toHaveLength(source.split("\n").length);
    expect(code).not.toContain("kernel/db");
    const imports = parseImports(tokens);
    expect(imports).toHaveLength(1);
    expect(imports[0]).toMatchObject({ specifier: "@kernel/domain", line: 7 });
  });

  it("keeps string values by position", () => {
    const source = `import a from "x";\nconst b = 'y';`;
    const { strings } = mask(source);
    expect(strings.get(source.indexOf('"x"'))).toBe("x");
    expect(strings.get(source.indexOf("'y'"))).toBe("y");
  });

  it("tells a regex from a division", () => {
    const division = mask(`const a = b / 2; import x from "m1"; const c = d / e;`);
    expect(parseImports(division.tokens).map((i) => i.specifier)).toEqual(["m1"]);
    const afterKeyword = mask(`function f() { return /"/.test(s); }\nimport x from "m2";`);
    expect(parseImports(afterKeyword.tokens).map((i) => i.specifier)).toEqual(["m2"]);
    const withClass = mask(`const r = /[/"]/;\nimport x from "m3";`);
    expect(parseImports(withClass.tokens).map((i) => i.specifier)).toEqual(["m3"]);
  });

  it("follows template substitutions, nested braces and templates", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: fixture source text
    const source = 'const t = `a ${ { k: `b ${ "c" } d` }.k } " e`;\nimport x from "m";';
    const { tokens } = mask(source);
    expect(parseImports(tokens)).toEqual([expect.objectContaining({ specifier: "m", line: 2 })]);
  });

  it("ends an unterminated string at the newline", () => {
    const { tokens } = mask(`const s = "open\nimport x from "m";`);
    expect(parseImports(tokens).map((i) => i.specifier)).toEqual(["m"]);
  });

  it("skips a hashbang, import.meta and a dynamic import with no literal", () => {
    const { tokens } = mask(`#!/usr/bin/env bun\nconst u = import.meta.url;\nawait import(name);\nimport "m";`);
    expect(parseImports(tokens)).toEqual([expect.objectContaining({ form: "side-effect", specifier: "m", line: 4 })]);
  });
});

describe("parseImports", () => {
  const parse = (source: string) => parseImports(mask(source).tokens);

  it("reads every form with its bindings and type-only flags", () => {
    const imports = parse(
      [
        `import d, { a, type b, c as e, "s" as f } from "m1";`,
        `import type { T } from "m2";`,
        `import * as NS from "m3";`,
        `import "m4";`,
        `export { x as y } from "m5";`,
        `export * from "m6";`,
        `export * as Z from "m7";`,
        `export type * from "m8";`,
        `const l = await import("m9");`,
        `const r = require("m10");`,
        "const t = await import(`m11`);",
        `export { local };`,
        `obj.require("no");`,
      ].join("\n"),
    );
    expect(imports.map((i) => [i.form, i.specifier, i.line])).toEqual([
      ["import", "m1", 1],
      ["import", "m2", 2],
      ["import", "m3", 3],
      ["side-effect", "m4", 4],
      ["re-export", "m5", 5],
      ["re-export", "m6", 6],
      ["re-export", "m7", 7],
      ["re-export", "m8", 8],
      ["dynamic", "m9", 9],
      ["require", "m10", 10],
      ["dynamic", "m11", 11],
    ]);
    expect(imports[0]?.bindings).toEqual([
      { imported: "default", local: "d", typeOnly: false },
      { imported: "a", local: "a", typeOnly: false },
      { imported: "b", local: "b", typeOnly: true },
      { imported: "c", local: "e", typeOnly: false },
      { imported: "s", local: "f", typeOnly: false },
    ]);
    expect(imports[1]?.typeOnly).toBe(true);
    expect(imports[2]?.bindings).toEqual([{ imported: "*", local: "NS", typeOnly: false }]);
    expect(imports[5]?.star).toBe(true);
    expect(imports[7]?.typeOnly).toBe(true);
  });

  it("reads a multi-line import at the line of its keyword", () => {
    expect(parse(`\nimport {\n  a,\n  b,\n} from "m";`)).toEqual([
      expect.objectContaining({ specifier: "m", line: 2 }),
    ]);
  });
});

describe("REQ-013 the dependency rule", () => {
  it("fails agents importing db and names the file", () => {
    fails(check({ "packages/agents/src/x.ts": `import { a } from "@kernel/db";` }), "packages/agents/src/x.ts");
  });

  it("fails sim importing kernel by subpath", () => {
    fails(
      check({ "packages/sim/src/x.ts": `import { Record } from "@kernel/kernel/record/Record";` }),
      "packages/sim/src/x.ts",
    );
  });

  it("fails a relative path that escapes into another package", () => {
    fails(check({ "packages/agents/src/x.ts": `import { a } from "../../db/src/a.js";` }), "packages/agents/src/x.ts");
  });

  it("fails an app importing an app and server importing sim, once each", () => {
    const problems = check({
      "apps/server/src/x.ts": `import { w } from "@kernel/worker";\nimport { s } from "@kernel/sim";`,
    });
    fails(problems, "apps/server/src/x.ts", 2);
    expect(problems[0]).toMatch(/:1: .*apps\/worker/);
    expect(problems[1]).toMatch(/:2: .*packages\/sim/);
  });

  it("passes the exempt aliases test, which imports every app and sim", () => {
    const source = APPS.concat(PACKAGES)
      .map((name, k) => `import * as M${k} from "@kernel/${name}";`)
      .join("\n");
    expect(check({ "scripts/test/aliases.test.ts": source })).toEqual([]);
    fails(check({ "scripts/test/other.test.ts": source }), "scripts/test/other.test.ts", APPS.length + 1);
  });

  it("lets a package test import test-utils, and fails the same import in src", () => {
    expect(check({ "packages/agents/test/x.test.ts": `import { f } from "@kernel/test-utils";` })).toEqual([]);
    fails(check({ "packages/agents/src/x.ts": `import { f } from "@kernel/test-utils";` }), "packages/agents/src/x.ts");
  });

  it("lets a test import a devDependency, and fails the same import in src", () => {
    const dev = { observability: ["test-utils", "db"] };
    expect(check({ "packages/observability/test/x.test.ts": `import { a } from "@kernel/db";` }, dev)).toEqual([]);
    fails(
      check({ "packages/observability/src/x.ts": `import { a } from "@kernel/db";` }, dev),
      "packages/observability/src/x.ts",
    );
  });

  it("fails a package test importing sim even when its manifest lists sim", () => {
    const problems = check(
      { "packages/kernel/test/x.test.ts": `import { s } from "@kernel/sim";` },
      { kernel: ["test-utils", "sim"] },
    );
    fails(problems, "packages/kernel/test/x.test.ts");
    expect(problems[0]).toContain("only apps/worker, apps/cli and packages/test-utils import sim");
  });

  it("fails a sim test importing kernel or agents, even as a devDependency", () => {
    const dev = { sim: ["test-utils", "kernel", "agents"] };
    const problems = check(
      {
        "packages/sim/test/x.test.ts": `import { k } from "@kernel/kernel";`,
        "packages/sim/test/y.test.ts": `import { a } from "../../agents/src/index.js";`,
      },
      dev,
    );
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/^packages\/sim\/test\/x\.test\.ts:1: .*never imports kernel/);
    expect(problems[1]).toMatch(/^packages\/sim\/test\/y\.test\.ts:1: .*never imports agents/);
  });

  it("lets worker, cli and test-utils import sim", () => {
    expect(
      check({
        "apps/worker/src/x.ts": `import { s } from "@kernel/sim";`,
        "apps/cli/src/x.ts": `import { s } from "@kernel/sim";`,
        "packages/test-utils/src/x.ts": `import { s } from "@kernel/sim";`,
      }),
    ).toEqual([]);
  });

  it("knows receipts by name and path before it exists on disk", () => {
    expect(
      check({
        "packages/sim/src/x.ts": `import { r } from "@kernel/receipts";\nimport { q } from "../../receipts/src/q.js";`,
        "apps/worker/src/x.ts": `import { r } from "@kernel/receipts/pack";`,
      }),
    ).toEqual([]);
  });

  it("fails kernel src and kernel test importing receipts, whatever the manifest lists", () => {
    const problems = check(
      {
        "packages/kernel/src/x.ts": `import { r } from "@kernel/receipts";`,
        "packages/kernel/test/x.test.ts": `import { r } from "@kernel/receipts";`,
      },
      { kernel: ["test-utils", "receipts"] },
    );
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/^packages\/kernel\/src\/x\.ts:1: .*never imports receipts/);
    expect(problems[1]).toMatch(/^packages\/kernel\/test\/x\.test\.ts:1: .*never imports receipts/);
  });

  it("lets test-utils import receipts while TEST_UTILS_IMPORTS_RECEIPTS holds, and fails it when flipped", () => {
    expect(TEST_UTILS_IMPORTS_RECEIPTS).toBe(true);
    const files = [{ path: "packages/test-utils/src/x.ts", source: `import { r } from "@kernel/receipts";` }];
    expect(checkImports(files, workspaces())).toEqual([]);
    fails(checkImports(files, workspaces(), { testUtilsImportsReceipts: false }), "packages/test-utils/src/x.ts");
  });

  it("lets every app import receipts", () => {
    const source = `import { r } from "@kernel/receipts";`;
    expect(check(Object.fromEntries(APPS.map((app) => [`apps/${app}/src/x.ts`, source])))).toEqual([]);
  });

  it("fails agents importing receipts", () => {
    fails(check({ "packages/agents/src/x.ts": `import { r } from "@kernel/receipts";` }), "packages/agents/src/x.ts");
  });

  it("fails receipts importing db, and passes receipts importing domain", () => {
    fails(check({ "packages/receipts/src/x.ts": `import { a } from "@kernel/db";` }), "packages/receipts/src/x.ts");
    expect(check({ "packages/receipts/src/x.ts": `import { a } from "@kernel/domain";` })).toEqual([]);
  });

  it("fails a package or a script importing an app, and an unknown alias", () => {
    fails(check({ "packages/kernel/src/x.ts": `import { a } from "@kernel/server";` }), "packages/kernel/src/x.ts");
    fails(check({ "scripts/x.ts": `import { a } from "../apps/cli/src/index.js";` }), "scripts/x.ts");
    fails(check({ "packages/kernel/src/x.ts": `import { a } from "@kernel/nothing";` }), "packages/kernel/src/x.ts");
  });

  it("counts type-only imports, and passes self, relative and external imports", () => {
    fails(check({ "packages/agents/src/x.ts": `import type { A } from "@kernel/db";` }), "packages/agents/src/x.ts");
    expect(
      check({
        "packages/kernel/src/x.ts": [
          `import { a } from "./a.js";`,
          `import { b } from "@kernel/kernel/b";`,
          `import { c } from "@kernel/domain";`,
          `import { Effect } from "effect";`,
          `import { join } from "node:path";`,
        ].join("\n"),
      }),
    ).toEqual([]);
  });
});

describe("REQ-014 the gateway is the only model caller", () => {
  const file = "packages/kernel/src/workflows/x.ts";

  it("fails a value import of LanguageModel in workflows", () => {
    fails(check({ [file]: `import { LanguageModel } from "effect/ai";` }), file);
  });

  it("exempts exactly the model span redaction test, and no other path", () => {
    const source = `import { LanguageModel } from "effect/ai";`;
    expect(GATEWAY_EXEMPT).toEqual(["packages/observability/test/modelSpanRedaction.test.ts"]);
    expect(check({ "packages/observability/test/modelSpanRedaction.test.ts": source })).toEqual([]);
    for (const other of [
      "packages/observability/test/other.test.ts",
      "packages/observability/src/modelSpanRedaction.test.ts",
      "packages/observability/test/modelSpanRedaction.test.ts.bak.ts",
      "x/packages/observability/test/modelSpanRedaction.test.ts",
      "packages/kernel/test/modelSpanRedaction.test.ts",
    ]) {
      fails(check({ [other]: source }), other);
    }
  });

  it("passes type-only imports", () => {
    expect(check({ [file]: `import type { LanguageModel } from "effect/ai";` })).toEqual([]);
    expect(check({ [file]: `import { type DecisionModel } from "effect/ai";` })).toEqual([]);
    expect(check({ [file]: `import type * as LM from "effect/ai/LanguageModel";` })).toEqual([]);
  });

  it("fails namespace, re-export and dynamic forms", () => {
    const forms = [
      `import * as LM from "effect/ai/LanguageModel";`,
      `import DM from "effect/ai/DecisionModel";`,
      `export * from "effect/ai/LanguageModel";`,
      `export { DecisionModel } from "effect/ai";`,
      `const m = await import("effect/ai/DecisionModel");`,
      `import * as Ai from "effect/ai";\nconst f = Ai.LanguageModel.generateText;`,
    ];
    for (const source of forms) fails(check({ [file]: source }), file);
  });

  it("fails Chat as a value and passes it as a type", () => {
    fails(check({ [file]: `import { Chat } from "effect/ai";` }), file);
    fails(check({ [file]: `import * as C from "effect/ai/Chat";` }), file);
    expect(check({ [file]: `import { type Chat } from "effect/ai";` })).toEqual([]);
  });

  it("fails re-exporting the effect/ai namespace", () => {
    fails(check({ [file]: `export * as Ai from "effect/ai";` }), file);
    fails(check({ [file]: `import * as Ai from "effect/ai";\nexport { Ai };` }), file);
    fails(check({ [file]: `import * as Ai from "effect/ai";\nexport { Ai as Models };` }), file);
    fails(check({ [file]: `import * as Ai from "effect/ai";\nexport default Ai;` }), file);
    expect(check({ [file]: `export type * as Ai from "effect/ai";` })).toEqual([]);
  });

  it("passes import() in a type position, and still counts it for the dependency rule", () => {
    const forms = [
      `type S = import("effect/ai/LanguageModel").Service;`,
      `type T = typeof import("effect/ai/DecisionModel");`,
      `type U = A | import("effect/ai/Chat").Chat;`,
    ];
    for (const source of forms) expect(check({ [file]: source }), source).toEqual([]);
    fails(check({ "packages/agents/src/x.ts": `type D = import("@kernel/db").Db;` }), "packages/agents/src/x.ts");
    fails(check({ [file]: `const m = { lm: import("effect/ai/LanguageModel") };` }), file);
  });

  it("reads import type x = require() as one type-only import", () => {
    const imports = parseImports(mask(`import type LM = require("effect/ai/LanguageModel");`).tokens);
    expect(imports).toEqual([expect.objectContaining({ form: "require", typeOnly: true })]);
    expect(check({ [file]: `import type LM = require("effect/ai/LanguageModel");` })).toEqual([]);
    fails(check({ [file]: `import LM = require("effect/ai/LanguageModel");` }), file);
  });

  it("passes a namespace of effect/ai that uses neither model", () => {
    expect(check({ [file]: `import * as Ai from "effect/ai";\nconst p = Ai.Prompt.make;` })).toEqual([]);
  });

  it("passes value imports in the gateway, its tests and sim", () => {
    const source = `import { LanguageModel, DecisionModel } from "effect/ai";`;
    expect(
      check({
        "packages/kernel/src/gateway/Gateway.ts": source,
        "packages/kernel/test/gateway/Gateway.test.ts": source,
        "packages/sim/src/Scripted.ts": source,
      }),
    ).toEqual([]);
  });
});

describe("REQ-015 rules are pure", () => {
  const file = "packages/kernel/src/rules/gate.ts";

  it("fails the kernel's Record module and names the file", () => {
    fails(check({ [file]: `import { Record } from "../record/Record.js";` }), file);
  });

  it("passes Effect's pure modules, domain and other rules", () => {
    expect(
      check({
        [file]: [
          `import { Record, Option } from "effect";`,
          `import * as Arr from "effect/Array";`,
          `import { DateTime } from "effect";`,
          `import { a } from "./alarm.js";`,
          `import { b } from "@kernel/kernel/rules/sampling";`,
          `import { c } from "@kernel/domain/events";`,
        ].join("\n"),
      }),
    ).toEqual([]);
  });

  it("passes an import of the rules folder itself", () => {
    expect(check({ [file]: `import { a } from ".";\nimport { b } from "./";` })).toEqual([]);
    fails(check({ [file]: `import { a } from "..";` }), file);
  });

  it("fails services, type-only included", () => {
    const forms = [
      `import { Effect } from "effect";`,
      `import type { Layer } from "effect";`,
      `import * as Clock from "effect/Clock";`,
      `import { SqlClient } from "effect/sql";`,
      `import * as Http from "effect/http";`,
      `import { Ref, Stream } from "effect";`,
      `import * as Q from "effect/Queue";`,
      `import * as E from "effect";`,
      `import { readFileSync } from "node:fs";`,
      `import { a } from "@kernel/kernel/record/Record";`,
      `import { a } from "@kernel/db";`,
    ];
    for (const source of forms) {
      const problems = check({ [file]: source }).filter((p) => p.includes("rules import"));
      expect(problems, source).toHaveLength(1);
    }
  });
});

describe("REQ-016 the sim schema is private", () => {
  it("fails the kernel importing sim tables and names the file", () => {
    fails(
      check({ "packages/kernel/src/x.ts": `import { t } from "@kernel/db/schema/sim";` }),
      "packages/kernel/src/x.ts",
    );
  });

  it("fails a sim binding from db, and a relative path into the sim tables", () => {
    fails(
      check({ "packages/kernel/src/x.ts": `import { simReceipts } from "@kernel/db";` }),
      "packages/kernel/src/x.ts",
    );
    fails(
      check({ "packages/kernel/src/x.ts": `import { t } from "../../db/src/sim/tables.js";` }),
      "packages/kernel/src/x.ts",
    );
  });

  it("passes sim and db themselves, and names that only start with sim", () => {
    expect(
      check({
        "packages/sim/src/x.ts": `import { t } from "@kernel/db/schema/sim";`,
        "packages/db/src/x.ts": `import { t } from "./schema/sim.js";`,
        "packages/kernel/src/x.ts": `import { similar } from "@kernel/db";`,
      }),
    ).toEqual([]);
  });
});

describe("checkRepository", () => {
  // Scans the whole repository while other builders load the machine, so the 5 s default flakes.
  it("passes the real repository", () => {
    expect(checkRepository(join(import.meta.dirname, "..", ".."), env)).toEqual([]);
  }, 60_000);

  it("reads devDependencies and untracked files from a temp repository", () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "check-imports-")));
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    };
    try {
      spawnSync("git", ["init", "--quiet"], { cwd: repo, env });
      write(
        "packages/observability/package.json",
        JSON.stringify({ devDependencies: { "@kernel/db": "workspace:*" } }),
      );
      write("packages/db/package.json", "{}");
      write("packages/observability/test/x.test.ts", `import { a } from "@kernel/db";\n`);
      write("packages/observability/src/x.ts", `\nimport { a } from "@kernel/db";\n`);
      const problems = checkRepository(repo, env);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/^packages\/observability\/src\/x\.ts:2: /);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
