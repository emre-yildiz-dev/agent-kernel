import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@effect/vitest";
import * as Barrel from "@kernel/durable";
import {
  CONSTRUCTOR_HOMES,
  DURABLE_SRC,
  EXEMPT,
  type Rule,
  scanSource,
  scanTree,
  stripComments,
  type Violation,
  workspaceMembers,
  workspaceSources,
} from "./support/durableScan.js";

/**
 * REQ-053 (INV-4, AD-4), structurally: no file outside `packages/durable` reaches `effect/workflow` or
 * `effect/cluster` with a value, durable work is defined only through `@kernel/durable`'s helpers, no engine layer
 * reads the ambient environment, and no workflow takes a standalone compensation. `support/durableScan.ts` holds the
 * rules and what the scan cannot see.
 *
 * Scans `src/` and `test/` of every workspace member, derived from the root manifest's `workspaces`, through the
 * filesystem.
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SOURCES = workspaceSources(ROOT);
const VIOLATIONS = scanTree(SOURCES);

const ofRule = (rule: Rule, violations: ReadonlyArray<Violation> = VIOLATIONS) =>
  violations.filter((violation) => violation.rule === rule).map(({ file, detail }) => `${file}: ${detail}`);

/** The two places the plan plants a file: an app's source and the kernel's. */
const PLANTED_FILES = ["apps/server/src/planted.ts", "packages/kernel/src/planted.ts"] as const;

describe("the scan covers the tree", () => {
  it("reads src and test of every workspace member, both packages and apps", () => {
    const members = workspaceMembers(ROOT);
    expect(members).toEqual(
      expect.arrayContaining(["packages/durable", "packages/kernel", "packages/observability", "apps/server"]),
    );
    const files = [...SOURCES.keys()];
    for (const group of ["packages/", "apps/"]) {
      expect(
        files.some((file) => file.startsWith(group) && file.includes("/src/")),
        `${group} src`,
      ).toBe(true);
      expect(
        files.some((file) => file.startsWith(group) && file.includes("/test/")),
        `${group} test`,
      ).toBe(true);
    }
    expect(files).toEqual(
      expect.arrayContaining([
        "apps/server/src/index.ts",
        "packages/kernel/src/index.ts",
        `${DURABLE_SRC}Client.ts`,
        `${DURABLE_SRC}Runner.ts`,
        ...Object.keys(EXEMPT),
      ]),
    );
    // The package's own tests are not scanned; nothing under a skipped folder is either.
    expect(files.filter((file) => file.startsWith("packages/durable/test/"))).toEqual([]);
    expect(files.filter((file) => /(?:^|\/)(?:node_modules|repos|dist|build|\.[^/]+)\//.test(file))).toEqual([]);
  });

  it("control: it sees the package's own constructor calls, each in its own file", () => {
    const calls = [...SOURCES]
      .filter(([file]) => file.startsWith(DURABLE_SRC))
      .flatMap(([file, text]) =>
        [...stripComments(text).matchAll(/\b(Activity|Workflow|ClusterCron)\s*\.\s*make\b/g)].map(
          (match) => `${match[1]} ${file.slice(DURABLE_SRC.length)}`,
        ),
      );
    expect(calls.sort()).toEqual(
      Object.entries(CONSTRUCTOR_HOMES)
        .map(([maker, home]) => `${maker} ${home}`)
        .sort(),
    );
  });

  it("control: the two exempt files do value-import a durable module, so their exemption is not idle", () => {
    for (const file of Object.keys(EXEMPT)) {
      expect(scanSource("packages/observability/test/x.test.ts", SOURCES.get(file) ?? "", "test"), file).not.toEqual(
        [],
      );
    }
  });
});

describe("the real tree", () => {
  for (const rule of [
    "durable-import",
    "constructor-call",
    "constructor-home",
    "ambient-env",
    "compensation",
  ] as const) {
    it(`has no ${rule} violation`, () => {
      expect(ofRule(rule)).toEqual([]);
    });
  }
});

describe("REQ-053: a planted value import outside packages/durable fails and names the file", () => {
  const planted: ReadonlyArray<readonly [string, Rule, string]> = [
    ["a named value import", "durable-import", `import { Workflow } from "effect/workflow";`],
    ["an aliased import", "durable-import", `import { Activity as Step } from "effect/workflow";`],
    ["a namespace import", "durable-import", `import * as W from "effect/workflow";`],
    ["a default import", "durable-import", `import W from "effect/workflow";`],
    ["a re-export", "durable-import", `export { Workflow } from "effect/workflow";`],
    ["a star re-export", "durable-import", `export * from "effect/cluster";`],
    ["a dynamic import", "durable-import", `export const load = () => import("effect/workflow");`],
    ["a require", "durable-import", `const W = require("effect/workflow");`],
    ["a deep subpath", "durable-import", `import { make } from "effect/cluster/internal/entityManager";`],
    ["effect/cluster", "durable-import", `import { ClusterCron } from "effect/cluster";`],
    ["a side-effect import", "durable-import", `import "effect/cluster";`],
    ["the engine, which registers raw bodies", "durable-import", `import { WorkflowEngine } from "effect/workflow";`],
    [
      "a value beside type specifiers",
      "durable-import",
      `import { type Workflow, DurableDeferred } from "effect/workflow";`,
    ],
    ["@effect/workflow, even type-only", "durable-import", `import type { Workflow } from "@effect/workflow";`],
    [
      "effect/unstable/cluster, even type-only",
      "durable-import",
      `import type { Sharding } from "effect/unstable/cluster";`,
    ],
    [
      "the engine's service key, rebuilt from its string",
      "durable-import",
      `const Engine = Context.Service("effect/workflow/WorkflowEngine");`,
    ],
    [
      "the standalone Workflow.withCompensation",
      "compensation",
      `import { Workflow } from "effect/workflow";\nconst c = Workflow.withCompensation(effect, () => undo);`,
    ],
    [
      "withCompensation imported by name",
      "compensation",
      `import { withCompensation } from "effect/workflow/Workflow";\nconst c = withCompensation(effect, () => undo);`,
    ],
    [
      "Workflow.make",
      "constructor-call",
      `export const w = Workflow.make("x", { payload: {}, idempotencyKey: () => "" });`,
    ],
    [
      "Activity.make across lines",
      "constructor-call",
      "export const s = Activity\n  .make({ name: 'x', execute: e });",
    ],
    ["ClusterCron.make", "constructor-call", `export const c = ClusterCron.make({ name: "x", cron, execute: e });`],
    [
      "an aliased make from a subpath",
      "constructor-call",
      `import { make as cron } from "effect/cluster/ClusterCron";`,
    ],
    ["ShardingConfig.layerFromEnv", "ambient-env", `const l = ShardingConfig.layerFromEnv({});`],
    ["a bare configFromEnv, destructured", "ambient-env", `const { configFromEnv } = ShardingConfig;`],
    ["SingleRunner.layer", "ambient-env", `const l = SingleRunner.layer({});`],
    ["a socket runner", "ambient-env", `import { BunClusterSocket } from "@effect/platform-bun";`],
  ];

  for (const file of PLANTED_FILES) {
    for (const [label, rule, source] of planted) {
      it(`${file}, ${label} → ${rule}`, () => {
        const withPlant = new Map([...SOURCES, [file, source]]);
        const found = scanTree(withPlant).filter((violation) => violation.file === file);
        expect(
          found.map((violation) => violation.rule),
          source,
        ).toContain(rule);
        // Nothing else in the tree is reported: the failure names the planted file only.
        expect(new Set(scanTree(withPlant).map((violation) => violation.file))).toEqual(new Set([file]));
      });
    }
  }

  it("a test file outside packages/durable fails on a value import and on a compensation", () => {
    expect(
      ofRule("durable-import", scanSource("packages/kernel/test/planted.test.ts", planted[0]?.[2] ?? "", "test")),
    ).not.toEqual([]);
    expect(
      ofRule(
        "compensation",
        scanSource("apps/worker/test/planted.test.ts", `const c = Workflow.withCompensation(e, () => u);`, "test"),
      ),
    ).not.toEqual([]);
  });
});

describe("REQ-053: allowed forms produce no violation", () => {
  const allowed: ReadonlyArray<readonly [string, string]> = [
    [
      "type-only imports",
      `import type { Workflow, WorkflowEngine, Activity } from "effect/workflow";\nimport type { Sharding } from "effect/cluster";`,
    ],
    ["inline type specifiers only", `import { type Workflow, type DurableDeferred } from "effect/workflow";`],
    ["a type-only namespace", `import type * as W from "effect/workflow";`],
    [
      "the package's helpers and engine layers",
      `import { defineWorkflow, durableSleep } from "@kernel/durable";\nimport { WorkflowClientLive } from "@kernel/durable/Client";\nimport { WorkflowRunnerLive } from "@kernel/durable/Runner";`,
    ],
    [
      "a defined workflow's own methods",
      `yield* ReceiptJob.execute({ jobId }, { discard: true });\nyield* ReceiptJob.poll(executionId);`,
    ],
    [
      "mentions in comments",
      '// never Workflow.make( here, never Workflow.withCompensation, never ShardingConfig.layerFromEnv\n/* import * as W from "effect/workflow"; */',
    ],
    ["OpenTelemetry's own Resource.layerFromEnv", `const r = Resource.layerFromEnv();`],
  ];
  for (const file of PLANTED_FILES) {
    for (const [label, source] of allowed) {
      it(`${file}: ${label}`, () => {
        expect(scanSource(file, source, "src")).toEqual([]);
      });
    }
  }

  it("the package's own constructor calls, in their home files", () => {
    expect(
      scanSource(
        `${DURABLE_SRC}defineStep.ts`,
        `import { Activity, type WorkflowEngine } from "effect/workflow";\nActivity.make({});`,
        "durable-src",
      ),
    ).toEqual([]);
    expect(
      scanSource(
        `${DURABLE_SRC}defineWorkflow.ts`,
        `import { Workflow } from "effect/workflow";\nconst w = Workflow.make("x", {});\nObject.defineProperties(w, { withCompensation: { value: refuse } });`,
        "durable-src",
      ),
    ).toEqual([]);
    expect(
      scanSource(
        `${DURABLE_SRC}Client.ts`,
        `import { ClusterWorkflowEngine } from "effect/cluster";\nimport { WorkflowEngine } from "effect/workflow";`,
        "durable-src",
      ),
    ).toEqual([]);
  });
});

describe("REQ-053: the exemptions are two exact paths", () => {
  const VALUE_IMPORT = `import { Workflow } from "effect/workflow";\nimport { Sharding } from "effect/cluster";`;

  it("the two exempt files pass with a value import", () => {
    expect(Object.keys(EXEMPT).sort()).toEqual([
      "packages/observability/test/loggerCauseRedaction.test.ts",
      "packages/observability/test/redactingSpanProcessor.test.ts",
    ]);
    for (const file of Object.keys(EXEMPT)) expect(scanSource(file, VALUE_IMPORT, "test"), file).toEqual([]);
  });

  it("the exemption does not cover a compensation", () => {
    for (const file of Object.keys(EXEMPT)) {
      expect(
        ofRule("compensation", scanSource(file, `const c = Workflow.withCompensation(e, () => u);`, "test")),
        file,
      ).not.toEqual([]);
    }
  });

  it("a third file beside them with the same value import fails", () => {
    const third = "packages/observability/test/third.test.ts";
    const found = scanTree(new Map([...SOURCES, [third, VALUE_IMPORT]]));
    expect(ofRule("durable-import", found).filter((line) => line.startsWith(`${third}:`)).length).toBeGreaterThan(0);
  });
});

describe("inside packages/durable/src, which the import rules otherwise trust", () => {
  const inside: ReadonlyArray<readonly [string, string, Rule, string]> = [
    [
      "a durable re-export from the barrel",
      "index.ts",
      "durable-import",
      `export { DurableDeferred, WorkflowEngine } from "effect/workflow";`,
    ],
    ["a star re-export", "index.ts", "durable-import", `export * from "effect/cluster";`],
    [
      "an aliased re-export",
      "Client.ts",
      "durable-import",
      `export { ClusterWorkflowEngine as Engine } from "effect/cluster";`,
    ],
    ["a constructor outside its home", "Runner.ts", "constructor-home", `const s = Activity.make({ name: "x" });`],
    [
      "an aliased constructor outside its home",
      "helpers.ts",
      "constructor-home",
      `import { Activity as A } from "effect/workflow";`,
    ],
    ["a namespace import", "helpers.ts", "constructor-home", `import * as W from "effect/workflow";`],
    [
      "a named make from a subpath outside its home",
      "defineStep.ts",
      "constructor-home",
      `import { make as mk } from "effect/workflow/Workflow";`,
    ],
    ["the environment reader", "Sharding.ts", "ambient-env", "const l = ShardingConfig.layerFromEnv();"],
    [
      "a bare layerFromEnv",
      "Sharding.ts",
      "ambient-env",
      `import { layerFromEnv } from "effect/cluster/ShardingConfig";`,
    ],
    [
      "the standalone compensation, even here",
      "defineWorkflow.ts",
      "compensation",
      "const c = Workflow.withCompensation(effect, undo);",
    ],
  ];
  for (const [label, file, rule, source] of inside) {
    it(`${label} → ${rule}`, () => {
      expect(ofRule(rule, scanSource(`${DURABLE_SRC}${file}`, source, "durable-src")).length, source).toBeGreaterThan(
        0,
      );
    });
  }
});

describe("the walk", () => {
  it("reads .js, .mjs and .cjs under src and test, and skips node_modules, build output and dot folders", () => {
    const root = mkdtempSync(join(tmpdir(), "durable-scan-"));
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    write("package.json", JSON.stringify({ workspaces: ["apps/*"] }));
    write("apps/a/package.json", "{}");
    write("apps/a/src/one.js", `import { Activity } from "effect/workflow";`);
    write("apps/a/src/two.mjs", `const W = await import("effect/workflow");`);
    write("apps/a/test/three.cjs", `const S = require("effect/cluster");`);
    for (const skipped of ["node_modules", "repos", "dist", "build", ".turbo", ".cache"]) {
      write(`apps/a/src/${skipped}/hidden.ts`, `import { Workflow } from "effect/workflow";`);
    }

    const sources = workspaceSources(root);

    expect([...sources.keys()].sort()).toEqual(["apps/a/src/one.js", "apps/a/src/two.mjs", "apps/a/test/three.cjs"]);
    expect(new Set(scanTree(sources).map((violation) => violation.file)).size).toBe(3);
  });
});

/**
 * THE EXPORT SURFACE IS PART OF THE GUARD. The rules trust whatever `@kernel/durable` exports, so a convenience
 * re-export (`export { WorkflowEngine } from "effect/workflow"`) would hand an app `engine.register(def, rawBody)`
 * with every rule green. Each engine module is an entry point (`tsconfig.base.json` maps `@kernel/durable/*` onto
 * `src/*`), so its runtime names are pinned here; the barrel's six are pinned in `exports.test.ts`. Adding an export
 * means editing this table, in review, with the reason.
 */
const ENGINE_MODULES: Readonly<Record<string, ReadonlyArray<string>>> = {
  "Client.ts": ["WorkflowClientLive"],
  // Not in the barrel: composed beside `DbLive` it would shadow the kernel's `SqlClient` with one whose
  // `search_path` is `cluster` and whose statements have no timeout.
  "ClusterSql.ts": ["CLUSTER_SCHEMA", "ClusterSqlLive"],
  "Runner.ts": ["WorkflowRunnerLive"],
  "Sharding.ts": ["clientShardingConfig", "runnerShardingConfig", "shardingOverStorage"],
};

describe("the engine modules' export surface is pinned", () => {
  for (const [module, names] of Object.entries(ENGINE_MODULES)) {
    it(`${module} exports exactly ${names.join(", ")} at run time`, async () => {
      const loaded = (await import(join(ROOT, DURABLE_SRC, module.replace(/\.ts$/, ".js")))) as Record<string, unknown>;
      expect(Object.keys(loaded).sort()).toEqual([...names].sort());
    });
  }

  it("none of them is in the barrel", () => {
    const all = Object.values(ENGINE_MODULES).flat();
    expect(Object.keys(Barrel).filter((name) => all.includes(name))).toEqual([]);
  });
});

describe("stripComments reads strings as code, not as comment openers", () => {
  it("a comment opener inside a string is not a comment", () => {
    expect(stripComments('const glob = "src/*.ts"; Activity.make(x); // trailing')).toBe(
      'const glob = "src/*.ts"; Activity.make(x); ',
    );
  });

  it("a URL's // inside a string is not a line comment", () => {
    expect(stripComments('const u = "https://example.com"; ClusterCron.make(z);')).toBe(
      'const u = "https://example.com"; ClusterCron.make(z);',
    );
  });
});
