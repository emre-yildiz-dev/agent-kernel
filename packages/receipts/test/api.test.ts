import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import type { humanVerdictOf, operatorChangeOf, policyVersionOf } from "@kernel/domain/messages/in/index";
import { ReceiptApi } from "../src/api.js";
import type { receiptPack } from "../src/pack.js";

type Inbox = ReceiptApi["groups"]["inbox"]["endpoints"];

describe("the concrete API (REQ-377)", () => {
  it("is one value with five in endpoints, all POST", () => {
    expect(ReceiptApi.identifier).toBe("kernel");
    const inbox = Object.values(ReceiptApi.groups.inbox.endpoints);
    expect(inbox.map((endpoint) => endpoint.identifier).sort()).toEqual([
      "humanVerdict",
      "job",
      "operatorChange",
      "policyVersion",
      "question",
    ]);
    expect(inbox.every((endpoint) => endpoint.method === "POST")).toBe(true);
  });

  it("types the in endpoints by the receipt Schemas", () => {
    expectTypeOf<Inbox["policyVersion"]["~Payload"]["Type"]>().toEqualTypeOf<
      ReturnType<typeof policyVersionOf<typeof receiptPack>>["Type"]
    >();
    expectTypeOf<Inbox["humanVerdict"]["~Payload"]["Type"]>().toEqualTypeOf<
      ReturnType<typeof humanVerdictOf<typeof receiptPack>>["Type"]
    >();
    expectTypeOf<Inbox["operatorChange"]["~Payload"]["Type"]>().toEqualTypeOf<
      ReturnType<typeof operatorChangeOf<typeof receiptPack>>["Type"]
    >();
  });
});
