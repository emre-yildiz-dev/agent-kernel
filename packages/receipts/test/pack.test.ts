/**
 * The receipt pack (story 76): its members, outcome set, defaults, amount and policy Schemas, and the domain's generic
 * constructors built from it. Decode results are read by their tag: this package imports `Schema` only from effect.
 */
import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { eventOf } from "@kernel/domain/events/index";
import { ImageId, JobId, PolicyVersionId } from "@kernel/domain/ids";
import {
  humanVerdictOf,
  inMessageOf,
  jobOf,
  operatorChangeOf,
  policyVersionOf,
} from "@kernel/domain/messages/in/index";
import type { DomainPack, outcomeOf } from "@kernel/domain/pack";
import { Schema } from "effect";
import { Amount } from "../src/amount.js";
import { itemImages, ReceiptFields, recordImages, recordItem } from "../src/fields.js";
import { receiptPack } from "../src/pack.js";
import { Policy } from "../src/policy.js";
import { amountStatement } from "../src/rules.js";
import { VerdictForm } from "../src/verdictForm.js";

const decodes = (schema: Schema.ConstraintDecoder<unknown>, input: unknown): boolean =>
  Schema.decodeUnknownExit(schema)(input)._tag === "Success";

const UUID7 = "01890a5d-ac96-774b-bcce-b302099a8057";
const UUID7_B = "01890a5d-ac96-774b-bcce-b302099a8058";
const SHA256 = "ab".repeat(32);

const form = { band: "up-to-1000", clause: "4.4", category: "Parking", reason: "A parking fee paid in cash." };
const policy = receiptPack.defaults.policy;

describe("the receipt pack (REQ-373, REQ-374)", () => {
  it("is one DomainPack value with every member", () => {
    const pack: DomainPack = receiptPack;
    expect(pack.name).toBe("receipts");
    expect(pack.workflow).toBe("receipt-job@1");
    expect(Object.keys(receiptPack.schemas).sort()).toEqual(
      ["bundleValues", "decision", "extraction", "item", "itemRecord", "policy", "verdictForm"].sort(),
    );
    expect(receiptPack.schemas.extraction.name).toBe("extractor");
    expect(receiptPack.schemas.decision.name).toBe("decider");
    expect(receiptPack.triggers).toContain("other-currency");
    expect(receiptPack.checks).toEqual(["clause-exists", "amount-matches"]);
  });

  it("keeps its own types through makeDomainPack", () => {
    expectTypeOf<(typeof receiptPack.outcomes)[number]>().toEqualTypeOf<"accept" | "reject">();
    expectTypeOf<Schema.Schema.Type<ReturnType<typeof outcomeOf<typeof receiptPack>>>>().toEqualTypeOf<
      "accept" | "reject"
    >();
    expectTypeOf(receiptPack.schemas.verdictForm).toEqualTypeOf<typeof VerdictForm>();
    expectTypeOf(receiptPack.schemas.extraction.name).toEqualTypeOf<"extractor">();
  });

  it("annotates both proposals with a stable identifier", () => {
    const identifier = (schema: Schema.Top) => schema.ast.annotations?.identifier;
    expect(identifier(receiptPack.schemas.extraction.proposal)).toBe("ReceiptFields");
    expect(identifier(receiptPack.schemas.decision.proposal)).toBe("ReceiptDecision");
  });
});

describe("the outcome set and the counted error (REQ-375)", () => {
  it("is accept and reject, and counts a wrong acceptance", () => {
    expect(receiptPack.outcomes).toEqual(["accept", "reject"]);
    expect(receiptPack.countedError).toEqual({ issued: "accept", judged: "reject" });
  });
});

describe("the defaults (REQ-376)", () => {
  it("hold instructions for the extractor, the decider, the analyst and the distiller", () => {
    // The pack's two identities and the analyst (story 69); the distiller's text is story 59's.
    expect(Object.keys(receiptPack.defaults.instructions).sort()).toEqual([
      "analyst",
      "decider",
      "distiller",
      "extractor",
    ]);
    for (const text of Object.values(receiptPack.defaults.instructions)) expect(text.length).toBeGreaterThan(0);
  });

  it("hold a 5,000 TRY limit in minor units and a 0.90 threshold, which decode", () => {
    expect(receiptPack.defaults.bundleValues).toEqual({
      amountLimit: { minorUnits: 500_000, currency: "TRY" },
      fieldCheckThreshold: 0.9,
    });
    expect(decodes(receiptPack.schemas.bundleValues, receiptPack.defaults.bundleValues)).toBe(true);
  });

  it("hold a fixture policy that decodes and maps every class to an existing clause", () => {
    expect(decodes(receiptPack.schemas.policy, policy)).toBe(true);
    const clauses = new Set(policy.clauses.map((clause) => clause.id));
    expect([...clauses]).toEqual(["4.1", "4.2", "4.3", "4.4", "4.5", "4.6"]);
    expect(Object.keys(policy.classes).length).toBeGreaterThan(0);
    for (const clause of Object.values(policy.classes)) expect(clauses.has(clause)).toBe(true);
    expect(policy.bands.map((band) => band.upTo)).toEqual([100_000, 500_000, undefined]);
  });

  it("name the policy's currency: TRY in the fixture policy, required in any policy (REQ-444)", () => {
    expect(policy.currency).toBe("TRY");
    const { currency: _currency, ...withoutCurrency } = policy;
    expect(decodes(receiptPack.schemas.policy, withoutCurrency)).toBe(false);
  });
});

describe("a receipt's amount (REQ-025)", () => {
  it("decodes an integer count of minor units with its currency", () => {
    expect(decodes(Amount, { minorUnits: 125000, currency: "TRY" })).toBe(true);
  });

  it.each([
    ["a decimal amount", { minorUnits: 12.5, currency: "TRY" }],
    ["no currency", { minorUnits: 1250 }],
    ["a negative amount", { minorUnits: -1, currency: "TRY" }],
    ["a currency that is not a code", { minorUnits: 1250, currency: "lira" }],
    ["an amount as a string", { minorUnits: "1250", currency: "TRY" }],
  ])("fails %s", (_case, input) => {
    expect(decodes(Amount, input)).toBe(false);
  });

  it("is the amount of the fields", () => {
    const fields = {
      receiptNumber: "0412",
      merchant: { name: "Marmara Akaryakıt", taxNumber: "6120457731", merchantClass: "fuel-station" },
      date: "2026-12-11",
      amount: { minorUnits: 215_000, currency: "TRY" },
    };
    expect(decodes(ReceiptFields, fields)).toBe(true);
    expect(decodes(ReceiptFields, { ...fields, amount: { minorUnits: 2150.5, currency: "TRY" } })).toBe(false);
    expect(decodes(ReceiptFields, { ...fields, date: "11.12.2026" })).toBe(false);
    expect(decodes(ReceiptFields, { ...fields, date: "2026-02-31" })).toBe(false);
    expect(decodes(ReceiptFields, { ...fields, date: "2028-02-29" })).toBe(true);
  });
});

describe("the policy (REQ-374)", () => {
  it("fails a class that names an unknown clause", () => {
    expect(decodes(Policy, { ...policy, classes: { ...policy.classes, casino: "9.9" } })).toBe(false);
  });

  it("fails two clauses with one id", () => {
    expect(decodes(Policy, { ...policy, clauses: [...policy.clauses, policy.clauses[0]] })).toBe(false);
  });

  it.each([
    ["a last band with a bound", [{ id: "low", label: "Low", upTo: 100 }]],
    [
      "a middle band without a bound",
      [
        { id: "low", label: "Low" },
        { id: "high", label: "High" },
      ],
    ],
    [
      "bounds that fall",
      [
        { id: "low", label: "Low", upTo: 500 },
        { id: "mid", label: "Mid", upTo: 100 },
        { id: "high", label: "High" },
      ],
    ],
    [
      "a decimal bound",
      [
        { id: "low", label: "Low", upTo: 99.5 },
        { id: "high", label: "High" },
      ],
    ],
  ])("fails %s", (_case, bands) => {
    expect(decodes(Policy, { ...policy, bands })).toBe(false);
  });

  it("decodes one band with no bound", () => {
    expect(decodes(Policy, { ...policy, bands: [{ id: "any", label: "Any amount" }] })).toBe(true);
  });
});

describe("the blind form (AD-16)", () => {
  it("holds band, clause, category and reason, and no outcome", () => {
    expect(Object.keys(VerdictForm.fields).sort()).toEqual(["band", "category", "clause", "reason"]);
    expect(decodes(VerdictForm, form)).toBe(true);
    expect(decodes(VerdictForm, { ...form, reason: "" })).toBe(false);
  });
});

describe("domain's generic constructors over the receipt pack (REQ-373)", () => {
  const image = new Uint8Array([0xff, 0xd8, 0xff]);

  it.each([
    ["jobOf", jobOf(receiptPack), { _tag: "Job", item: { image } }, { _tag: "Job", item: { image: "not bytes" } }],
    [
      "policyVersionOf",
      policyVersionOf(receiptPack),
      { _tag: "PolicyVersion", policy },
      { _tag: "PolicyVersion", policy: { ...policy, classes: { taxi: "9.9" } } },
    ],
    [
      "humanVerdictOf",
      humanVerdictOf(receiptPack),
      { _tag: "FinanceVerdict", jobId: UUID7, verdict: "reject", form },
      { _tag: "FinanceVerdict", jobId: UUID7, verdict: "maybe", form },
    ],
    [
      "operatorChangeOf",
      operatorChangeOf(receiptPack),
      {
        _tag: "PublishBundle",
        bundle: {
          model: { provider: "scripted", modelId: "student-a" },
          memoryVersionId: UUID7,
          instructions: receiptPack.defaults.instructions,
          examples: [{ jobId: UUID7_B, answer: "accept" }],
          values: receiptPack.defaults.bundleValues,
        },
        why: "First bundle.",
      },
      {
        _tag: "PublishBundle",
        bundle: {
          model: { provider: "scripted", modelId: "student-a" },
          memoryVersionId: UUID7,
          instructions: receiptPack.defaults.instructions,
          examples: [],
          values: { amountLimit: { minorUnits: 5000.5, currency: "TRY" }, fieldCheckThreshold: 0.9 },
        },
        why: "First bundle.",
      },
    ],
    [
      "inMessageOf",
      inMessageOf(receiptPack),
      { _tag: "FinanceVerdict", jobId: UUID7, verdict: "accept", form },
      { _tag: "FinanceVerdict", jobId: UUID7, verdict: "accept", form: { ...form, clause: "" } },
    ],
    [
      "eventOf (JobReceived)",
      eventOf(receiptPack),
      { _tag: "JobReceived", jobId: UUID7, item: { imageId: SHA256 }, submitter: UUID7_B, policyVersionId: UUID7 },
      { _tag: "JobReceived", jobId: UUID7, item: { imageId: "nope" }, submitter: UUID7_B, policyVersionId: UUID7 },
    ],
    [
      "eventOf (RunEnded of the decider)",
      eventOf(receiptPack),
      {
        _tag: "RunEnded",
        runId: UUID7,
        level: "teacher",
        purpose: "live",
        identity: "decider",
        ending: {
          _tag: "Proposed",
          proposal: {
            outcome: "accept",
            reason: "A business meal.",
            confidence: 0.8,
            clause: "4.2",
            amount: { minorUnits: 85_000, currency: "TRY" },
          },
        },
      },
      {
        _tag: "RunEnded",
        runId: UUID7,
        level: "teacher",
        purpose: "live",
        identity: "decider",
        ending: {
          _tag: "Proposed",
          proposal: {
            outcome: "maybe",
            reason: "A business meal.",
            confidence: 0.8,
            clause: "4.2",
            amount: { minorUnits: 85_000, currency: "TRY" },
          },
        },
      },
    ],
  ])("%s decodes a valid value and fails an invalid one", (_name, schema, valid, invalid) => {
    expect(decodes(schema, valid)).toBe(true);
    expect(decodes(schema, invalid)).toBe(false);
  });
});

describe("the item's images (story 12's members 1 to 3)", () => {
  const image = new Uint8Array([0xff, 0xd8, 0xff]);
  const imageId = Schema.decodeUnknownSync(ImageId)(SHA256);

  it("hands the kernel the one image's bytes", () => {
    expect(itemImages({ image })).toEqual([image]);
  });

  it("records the item by its image id and reads the id back", () => {
    const record = recordItem({ image }, [imageId]);
    expect(record).toEqual({ imageId });
    expect(recordImages(record)).toEqual([imageId]);
  });

  it("refuses to record an item with no image id or with two", () => {
    expect(() => recordItem({ image }, [])).toThrow(RangeError);
    expect(() => recordItem({ image }, [imageId, imageId])).toThrow(RangeError);
  });
});

describe("the pack's function members (story 12's interface)", () => {
  const image = new Uint8Array([0xff, 0xd8, 0xff]);
  const imageId = Schema.decodeUnknownSync(ImageId)(SHA256);
  const policy = receiptPack.defaults.policy;
  const values = receiptPack.defaults.bundleValues;
  const receipt = {
    receiptNumber: "0042",
    merchant: { name: "Otopark A.Ş.", taxNumber: "1234567890", merchantClass: "parking" },
    date: "2026-12-11",
    amount: { minorUnits: 15_000, currency: "TRY" },
  };

  it("wires the item members: one image in, one image id recorded", () => {
    expect(receiptPack.itemImages({ image })).toEqual([image]);
    const record = receiptPack.recordItem({ image }, [imageId]);
    expect(receiptPack.recordImages(record)).toEqual([imageId]);
  });

  it("fires the currency trigger only for a currency other than the policy's (REQ-444)", () => {
    const base = { values, policy, seen: true, policyNewer: false };
    expect(receiptPack.fireTriggers({ ...base, fields: receipt })).toEqual([]);
    const inEuro = { ...receipt, amount: { minorUnits: 15_000, currency: "EUR" } };
    expect(receiptPack.fireTriggers({ ...base, fields: inEuro })).toEqual(["other-currency"]);
    expect(receiptPack.triggers).toContain("other-currency");
  });

  it("scores the amount with its currency", () => {
    const [amount] = receiptPack.scoredValues(receipt);
    expect(amount).toEqual({ field: "amount", text: "150.00 TRY", statement: amountStatement(receipt.amount) });
  });

  it("wires story 11's kind function and reason check over the real decision proposal", () => {
    expect(receiptPack.deriveKind({ fields: receipt, policy, category: "parking" }).kind).toBe(
      "up-to-1000/4.4/parking",
    );
    const proposal = {
      outcome: "accept" as const,
      reason: "Parking.",
      confidence: 0.9,
      clause: "4.4",
      amount: receipt.amount,
    };
    expect(receiptPack.reasonCheck({ fields: receipt, policy, proposal }).passed).toBe(true);
    expect(receiptPack.reasonCheck({ fields: receipt, policy, proposal: { ...proposal, clause: "9.9" } }).passed).toBe(
      false,
    );
  });

  it("passes the field check at the bundle's threshold and fails below it", () => {
    const at = (probability: number) => [
      { field: "amount", probability },
      { field: "date", probability: 0.95 },
    ];
    expect(receiptPack.fieldCheck({ scores: at(0.9), values }).passed).toBe(true);
    expect(receiptPack.fieldCheck({ scores: at(0.89), values }).passed).toBe(false);
  });

  it("renders the decider's prompt the same way twice, without an image, and with no examples for the teacher", () => {
    const input = receiptPack.decisionInput({
      jobId: Schema.decodeUnknownSync(JobId)(UUID7),
      fields: receipt,
      policyVersionId: Schema.decodeUnknownSync(PolicyVersionId)(UUID7),
      policy,
      precedents: [],
      budgetLimit: 10_000,
    });
    const proposal = {
      outcome: "accept" as const,
      reason: "Parking.",
      confidence: 0.9,
      clause: "4.4",
      amount: receipt.amount,
    };
    const example = { input, proposal };
    const bundle = { level: "student" as const, instructions: "Decide.", examples: [example] };
    const prompt = receiptPack.renderDecision(input, bundle);
    expect(receiptPack.renderDecision(input, bundle)).toEqual(prompt);
    expect(JSON.stringify(prompt)).not.toContain("file");
    expect(receiptPack.renderDecision(input, { ...bundle, level: "teacher" })).toHaveLength(2);
  });
});
