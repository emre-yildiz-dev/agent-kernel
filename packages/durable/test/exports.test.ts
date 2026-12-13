import { describe, expect, it } from "@effect/vitest";
import * as D from "@kernel/durable";
import * as Errors from "@kernel/durable/errors";

/**
 * REQ-047: the barrel's runtime surface is exactly the six helpers. The tags, `cronTick`, the counter and the span
 * attribute's name are imported by their own paths, so adding one to the barrel fails here.
 */
describe("@kernel/durable", () => {
  it("exposes exactly the six helpers at run time", () => {
    expect(Object.keys(D).sort()).toEqual([
      "defineApproval",
      "defineCron",
      "defineStep",
      "defineWorkflow",
      "durableSleep",
      "seal",
    ]);
  });

  it("the failure tags resolve from @kernel/durable/errors", () => {
    expect(Object.keys(Errors).sort()).toEqual(["ClusterCallFailed", "CronFailed", "StepFailed", "WorkflowFailed"]);
    for (const [name, Class] of Object.entries(Errors)) expect(new Class()._tag).toBe(name);
  });
});
