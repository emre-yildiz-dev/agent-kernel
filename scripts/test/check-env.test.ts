import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findEnvReads, isSkipped, readSources } from "../check-env.js";

// The reads are assembled from parts so that this file holds no literal read of its own.
const processEnv = ["process", "env"].join(".");
const bunEnv = ["Bun", "env"].join(".");
const metaEnv = ["import", "meta", "env"].join(".");

describe("check-env", () => {
  it("names a file outside packages/config that reads the environment", () => {
    const hits = findEnvReads([
      { path: "packages/kernel/src/a.ts", text: `const x = 1;\nconst port = ${processEnv}.PORT;\n` },
      { path: "apps/server/src/b.ts", text: `const k = ${bunEnv}.KEY;` },
      { path: "apps/web/src/c.tsx", text: `const m = ${metaEnv}.MODE;` },
    ]);
    expect(hits).toEqual(["packages/kernel/src/a.ts:2", "apps/server/src/b.ts:1", "apps/web/src/c.tsx:1"]);
  });

  it("catches every form of an environment read", () => {
    // Assembled from parts, like the reads above, so this file holds none of its own.
    const p = "process";
    const forms = [
      `import { env } from "node:${p}";`,
      `import { argv, env } from '${p}';`,
      `import ${p}, { env } from "${p}";`,
      `import {\n  argv,\n  env,\n} from "node:${p}";`,
      `const { env } = ${p};`,
      `const { env: e, argv } = ${p};`,
      `const { env } = Bun;`,
      `const k = ${p}["env"].KEY;`,
      `const k = ${p}['env'].KEY;`,
      `const k = Bun["env"].KEY;`,
      `const k = ${p}?.env?.KEY;`,
      `const k = ${p} .env.KEY;`,
    ];
    for (const text of forms) {
      expect(findEnvReads([{ path: "packages/kernel/src/a.ts", text }]), text).toEqual(["packages/kernel/src/a.ts:1"]);
    }
  });

  it("does not flag look-alikes", () => {
    const text = [
      'import { argv } from "node:process";',
      "const environment = 1;",
      "const { envelope } = message;",
      "const x = config.env;",
      'const y = settings["env"];',
    ].join("\n");
    expect(findEnvReads([{ path: "packages/kernel/src/a.ts", text }])).toEqual([]);
  });

  it("ignores packages/config, repos, node_modules and build output", () => {
    const text = `${processEnv}.X`;
    expect(
      findEnvReads([
        { path: "packages/config/src/DbConfig.ts", text },
        { path: "packages/kernel/node_modules/pkg/index.ts", text },
        { path: "packages/kernel/repos/effect/x.ts", text },
        { path: "apps/server/build/esm/main.ts", text },
      ]),
    ).toEqual([]);
    expect(isSkipped("packages/configx/src/a.ts")).toBe(false);
  });

  it("passes a clean file", () => {
    expect(findEnvReads([{ path: "apps/cli/src/bin.ts", text: "const name = process.argv[2];" }])).toEqual([]);
  });

  // Scans the whole repository while other builders load the machine, so the 5 s default flakes.
  it("passes on the committed tree", () => {
    const sources = readSources(join(import.meta.dirname, "..", ".."));
    expect(sources.some((file) => file.path === "apps/cli/src/bin.ts")).toBe(true);
    expect(sources.some((file) => file.path.startsWith("packages/config/"))).toBe(false);
    expect(findEnvReads(sources)).toEqual([]);
  }, 60_000);
});
