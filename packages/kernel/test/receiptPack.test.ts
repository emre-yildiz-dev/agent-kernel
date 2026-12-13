/**
 * The receipt pack reaches kernel tests through test-utils (story 76, REQ-378). Nothing under packages/kernel imports
 * `@kernel/receipts`; check-imports refuses it, tests included.
 */
import { describe, expect, it } from "@effect/vitest";
import { jobOf } from "@kernel/domain/messages/in/index";
import { outcomeOf } from "@kernel/domain/pack";
import { receiptPack } from "@kernel/test-utils/receiptPack";
import { Exit, Schema } from "effect";

describe("the receipt pack through test-utils (REQ-378)", () => {
  it("resolves, with its outcome set and counted error", () => {
    expect(receiptPack.workflow).toBe("receipt-job@1");
    expect(receiptPack.outcomes).toEqual(["accept", "reject"]);
    expect(receiptPack.countedError).toEqual({ issued: "accept", judged: "reject" });
  });

  it("builds domain Schemas that decode receipt content", () => {
    const job = jobOf(receiptPack);
    expect(Exit.isSuccess(Schema.decodeUnknownExit(job)({ _tag: "Job", item: { image: new Uint8Array([1]) } }))).toBe(
      true,
    );
    expect(Exit.isSuccess(Schema.decodeUnknownExit(job)({ _tag: "Job", item: { image: "bytes" } }))).toBe(false);
    expect(Exit.isSuccess(Schema.decodeUnknownExit(outcomeOf(receiptPack))("reject"))).toBe(true);
    expect(Exit.isSuccess(Schema.decodeUnknownExit(outcomeOf(receiptPack))("maybe"))).toBe(false);
  });
});
