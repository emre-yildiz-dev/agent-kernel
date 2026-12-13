/**
 * REQ-139: every workflow and cron that `packages/kernel/src` defines has exactly one handler in the worker's list,
 * and the names are unique. The defining files are found on disk; the list is compared with them.
 */
import { describe, expect, it } from "@effect/vitest";
import { handlers, walk } from "../src/handlers.js";
import { definesDurableWork, definingFiles, registrationProblems } from "./support/registration.js";

describe("the worker's handler list (REQ-139)", () => {
  it("holds every kernel definition exactly once, under unique names", () => {
    const files = definingFiles();
    // Positive control: the scan finds the walk's file, so an empty scan cannot pass.
    expect(files).toContain("packages/kernel/src/workflows/walk.ts");
    expect(registrationProblems(files, handlers)).toEqual([]);
  });

  it("registers the receipt walk under its workflow name", () => {
    expect(handlers.map((handler) => handler.name)).toContain("receipt-job@1");
    expect(handlers.find((handler) => handler.name === "receipt-job@1")?.layer).toBe(walk.layer);
  });

  it("names a missing, a doubled and an unknown entry, and a doubled name", () => {
    const files = ["packages/kernel/src/a.ts", "packages/kernel/src/b.ts"];
    expect(registrationProblems(files, [{ definedIn: files[0] as string, name: "a@1" }])).toEqual([
      "missing: packages/kernel/src/b.ts defines durable work the worker does not register",
    ]);
    expect(
      registrationProblems(files, [
        { definedIn: files[0] as string, name: "a@1" },
        { definedIn: files[1] as string, name: "b@1" },
        { definedIn: files[1] as string, name: "b2@1" },
      ]),
    ).toEqual(["doubled: packages/kernel/src/b.ts is registered 2 times"]);
    expect(
      registrationProblems(files, [
        { definedIn: files[0] as string, name: "a@1" },
        { definedIn: files[1] as string, name: "a@1" },
        { definedIn: "packages/kernel/src/c.ts", name: "c@1" },
      ]),
    ).toEqual(["unknown: c@1 names packages/kernel/src/c.ts, which defines no workflow or cron", "doubled name: a@1"]);
  });

  it("reads a definition in code, not in a comment", () => {
    expect(definesDurableWork("const w = defineWorkflow({ name: 'x@1' });")).toBe(true);
    expect(definesDurableWork("const c = defineCron ({ name: 'tick' });")).toBe(true);
    expect(definesDurableWork("const t = defineWorkflow<Name, Payload>({ name: 'x@1' });")).toBe(true);
    expect(definesDurableWork("// defineWorkflow(\n/* defineCron( */ const x = 1;")).toBe(false);
    expect(definesDurableWork("import { defineWorkflow } from '@kernel/durable';")).toBe(false);
  });
});
