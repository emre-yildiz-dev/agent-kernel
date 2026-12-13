import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { listChecks, runChecks } from "../run-checks.js";

const dir = mkdtempSync(join(tmpdir(), "run-checks-"));
writeFileSync(join(dir, "check-b-fails.ts"), "process.exit(1);\n");
writeFileSync(join(dir, "check-a-passes.ts"), "process.exit(0);\n");
writeFileSync(join(dir, "check-c-passes.ts"), "process.exit(0);\n");
writeFileSync(join(dir, "helper.ts"), "process.exit(1);\n");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("run-checks", () => {
  it("lists only check-*.ts files, sorted", () => {
    expect(listChecks(dir)).toEqual(["check-a-passes.ts", "check-b-fails.ts", "check-c-passes.ts"]);
  });

  it("runs every check with bun after a failure and names the failed file", () => {
    const { ran, failed } = runChecks(dir, undefined, () => {});
    expect(ran).toEqual(["check-a-passes.ts", "check-b-fails.ts", "check-c-passes.ts"]);
    expect(failed).toEqual(["check-b-fails.ts"]);
  });

  it("finds the repository's own checks", () => {
    const own = listChecks(join(import.meta.dirname, ".."));
    expect(own).toContain("check-env.ts");
    expect(own).toContain("check-pins.ts");
  });
});
