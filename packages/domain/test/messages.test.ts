import { describe, expect, it } from "@effect/vitest";
import {
  AdvanceWorkingDay,
  Confirm,
  financeVerdictOf,
  humanVerdictOf,
  inMessageOf,
  jobOf,
  Override,
  operatorChangeOf,
  Propose,
  policyVersionOf,
  publishBundleOf,
  Question,
  RequestPromotion,
  Review,
} from "../src/messages/in/index.js";
import { otherPack, testPack } from "./fixtures/testPack.js";
import { decode, decodes, UUID7 } from "./helpers.js";

const bundle = {
  model: { provider: "scripted", modelId: "weak-1" },
  memoryVersionId: UUID7,
  instructions: { reader: "Read.", chooser: "Rule." },
  examples: [{ jobId: UUID7, answer: "yes" }],
  values: { limit: 100, threshold: 0.9 },
};

/** One valid and one invalid value per in message and variant, built from the test pack. */
const cases = [
  {
    name: "Job",
    schema: jobOf(testPack),
    valid: { _tag: "Job", item: { image: new Uint8Array([1, 2, 3]) } },
    invalid: { _tag: "Job", item: { image: "AQID" } },
  },
  {
    name: "FinanceVerdict",
    schema: financeVerdictOf(testPack),
    valid: { _tag: "FinanceVerdict", jobId: UUID7, verdict: "no", form: { kindSeen: "travel", note: "Too much." } },
    invalid: { _tag: "FinanceVerdict", jobId: UUID7, verdict: "maybe", form: { kindSeen: "travel", note: "x" } },
  },
  {
    name: "Review",
    schema: Review,
    valid: { _tag: "Review", subject: { _tag: "Merge", distillationId: UUID7 }, approve: true, note: "Fine." },
    invalid: { _tag: "Review", subject: { _tag: "Bundle", bundleVersionId: UUID7 }, approve: true },
  },
  {
    name: "Override",
    schema: Override,
    valid: { _tag: "Override", kind: "travel/small", earned: false, reason: "Alarm in review." },
    invalid: { _tag: "Override", kind: "travel/small", earned: false },
  },
  {
    name: "PolicyVersion",
    schema: policyVersionOf(testPack),
    valid: { _tag: "PolicyVersion", policy: { rules: [{ id: "r1" }] } },
    invalid: { _tag: "PolicyVersion", policy: { rules: [] } },
  },
  {
    name: "Question",
    schema: Question,
    valid: { _tag: "Question", text: "How many of my jobs were decided this week?" },
    invalid: { _tag: "Question", text: "x".repeat(2001) },
  },
  {
    name: "Propose",
    schema: Propose,
    valid: { _tag: "Propose", setting: "queueCapacity", value: { perDay: 90 }, why: "Finance has more time." },
    invalid: { _tag: "Propose", setting: "queueCapacity", value: 90 },
  },
  {
    name: "Confirm",
    schema: Confirm,
    valid: { _tag: "Confirm", changeId: UUID7, why: "Agreed." },
    invalid: { _tag: "Confirm", changeId: "change-1", why: "Agreed." },
  },
  {
    name: "PublishBundle",
    schema: publishBundleOf(testPack),
    valid: { _tag: "PublishBundle", bundle, why: "Weaker student for the drill." },
    invalid: { _tag: "PublishBundle", bundle: { ...bundle, values: { limit: 100 } }, why: "x" },
  },
  {
    name: "RequestPromotion",
    schema: RequestPromotion,
    valid: { _tag: "RequestPromotion", bundleVersionId: UUID7, why: "Ready." },
    invalid: { _tag: "RequestPromotion", why: "Ready." },
  },
  {
    name: "AdvanceWorkingDay",
    schema: AdvanceWorkingDay,
    valid: { _tag: "AdvanceWorkingDay", why: "Next simulated day." },
    invalid: { _tag: "AdvanceWorkingDay", why: "" },
  },
] as const;

describe("in messages (REQ-019, REQ-365)", () => {
  for (const { name, schema, valid, invalid } of cases) {
    it(`${name}: the valid value decodes unchanged, the invalid one fails`, () => {
      expect(decode(schema, valid)).toEqual(valid);
      expect(decodes(schema, invalid)).toBe(false);
    });
  }

  it("decodes every variant through its message union and through inMessageOf", () => {
    const humanVerdict = humanVerdictOf(testPack);
    const operatorChange = operatorChangeOf(testPack);
    const inMessage = inMessageOf(testPack);
    for (const { name, valid, invalid } of cases) {
      if (["FinanceVerdict", "Review", "Override"].includes(name))
        expect(decodes(humanVerdict, valid), name).toBe(true);
      if (["Propose", "Confirm", "PublishBundle", "RequestPromotion", "AdvanceWorkingDay"].includes(name)) {
        expect(decodes(operatorChange, valid), name).toBe(true);
      }
      expect(decode(inMessage, valid), name).toEqual(valid);
      expect(decodes(inMessage, invalid), name).toBe(false);
    }
  });

  it("refuses a bundle example whose answer is not one of the pack's outcomes", () => {
    const wrong = { ...bundle, examples: [{ jobId: UUID7, answer: "grant" }] };
    expect(decodes(publishBundleOf(testPack), { _tag: "PublishBundle", bundle: wrong, why: "x" })).toBe(false);
  });

  it("builds from another pack's Schemas", () => {
    const job = jobOf(otherPack);
    expect(decodes(job, { _tag: "Job", item: { text: "A refund, please." } })).toBe(true);
    expect(decodes(job, { _tag: "Job", item: { image: new Uint8Array([1]) } })).toBe(false);
    const verdict = financeVerdictOf(otherPack);
    expect(decodes(verdict, { _tag: "FinanceVerdict", jobId: UUID7, verdict: "defer", form: {} })).toBe(true);
    expect(decodes(verdict, { _tag: "FinanceVerdict", jobId: UUID7, verdict: "yes", form: {} })).toBe(false);
  });
});

describe("identity keys a caller adds are dropped (REQ-019b)", () => {
  it("drops submitter from a Question", () => {
    const decoded = decode(Question, { _tag: "Question", text: "Why?", submitter: UUID7 });
    expect(decoded).toEqual({ _tag: "Question", text: "Why?" });
    expect("submitter" in decoded).toBe(false);
  });

  it("drops judge and who from a FinanceVerdict", () => {
    const valid = { _tag: "FinanceVerdict", jobId: UUID7, verdict: "yes", form: { kindSeen: "a", note: "b" } };
    const decoded = decode(inMessageOf(testPack), { ...valid, judge: UUID7, who: UUID7 });
    expect(decoded).toEqual(valid);
  });

  it("drops reviewer from a Review and submitter from a Job", () => {
    const review = { _tag: "Review", subject: { _tag: "Precedent", proposalId: UUID7 }, approve: false };
    expect(decode(Review, { ...review, reviewer: UUID7 })).toEqual(review);
    const job = decode(jobOf(testPack), { _tag: "Job", item: { image: new Uint8Array([1]) }, submitter: UUID7 });
    expect("submitter" in job).toBe(false);
  });
});
