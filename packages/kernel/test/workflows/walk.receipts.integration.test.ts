/**
 * The walk, steps 1 to 4, built from the receipt pack (story 16, REQ-382, REQ-448, AD-23 rule 7): the receipt pack's
 * walk is `receipt-job@1` with the table's step names, and the amount is scored together with its currency. Since
 * story 17 the walk runs on to a decision (steps 5 to 8 are tested in `walk.decide.receipts.integration.test.ts`). The
 * pack comes from `@kernel/test-utils/receiptPack`; nothing here imports `@kernel/receipts`.
 */
import { expect, layer } from "@effect/vitest";
import { BundleVersionId, type ImageId, JobId, MemoryVersionId, PolicyVersionId } from "@kernel/domain/ids";
import { Kind } from "@kernel/domain/vocabulary";
import type { BundleVersion, ModelReferences, PolicyVersion } from "@kernel/kernel/settings/Settings";
import { walkOf } from "@kernel/kernel/workflows/walk";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { receiptPack } from "@kernel/test-utils/receiptPack";
import { type RightAnswerRow, layer as scriptedLayer } from "@kernel/test-utils/scriptedProvider";
import { DateTime, Effect } from "effect";
import { capturingProvider, type Decide } from "../gateway/doubles.js";
import {
  engineFor,
  eventOf,
  eventsByStep,
  pngBytes,
  receive,
  servicesFor,
  sha256,
  storedOfJob,
  uuid7,
  walkEnd,
} from "./support.js";

type Receipts = typeof receiptPack;

const walk = walkOf(receiptPack);

// REQ-505: the walk takes the pack only; the rule outcome is the pack's `ruleOutcome`, never a second argument.
// @ts-expect-error `walkOf` takes one argument
walkOf(receiptPack, { rejection: "reject" });

const STUDENT = "receipt-student";
const WEAK_STUDENT = `${STUDENT}+*/*/ReceiptFields@100`;

const bundleWith = (modelId: string): BundleVersion<Receipts> => ({
  bundleVersionId: BundleVersionId.make("01937a00-0000-7000-8000-0000000000d1"),
  approvedAt: DateTime.makeUnsafe("2026-12-01T00:00:00Z"),
  bundle: {
    model: { provider: "scripted", modelId },
    memoryVersionId: MemoryVersionId.make("01937a00-0000-7000-8000-0000000000d2"),
    instructions: receiptPack.defaults.instructions,
    examples: [],
    values: receiptPack.defaults.bundleValues,
  },
});

const policy: PolicyVersion<Receipts> = {
  policyVersionId: PolicyVersionId.make("01937a00-0000-7000-8000-0000000000d3"),
  storedAt: DateTime.makeUnsafe("2026-12-01T00:00:00Z"),
  policy: receiptPack.defaults.policy,
};

const models: ModelReferences = {
  teacher: { provider: "scripted", modelId: "receipt-teacher" },
  scoring: { provider: "scripted", modelId: "receipt-scoring" },
  analyst: { provider: "scripted", modelId: "receipt-analyst" },
};

/** A taxi receipt of 1,850.00 TRY. */
const fields = {
  receiptNumber: "R-0001",
  merchant: { name: "Taksi Durağı", taxNumber: "1234567890", merchantClass: "taxi" },
  date: "2026-12-01",
  amount: { minorUnits: 185_000, currency: "TRY" },
};

const receiptItem = (imageId: ImageId) => ({ imageId });

layer(freshDatabaseLayer("walk_receipts"), { timeout: 120_000 })(
  "The walk, steps 1 to 4, on the receipt pack",
  (it) => {
    it.effect("REQ-382: the receipt walk is receipt-job@1 and runs with the table's step names", () => {
      const bytes = pngBytes(`req-382:${uuid7()}`);
      const imageId = sha256(bytes);
      const jobId = JobId.make(uuid7());
      // The student misreads the amount as 999.00 TRY, which the scoring model does not find on the image.
      const row: RightAnswerRow = {
        receiptNumber: fields.receiptNumber,
        imageId,
        kind: Kind.make("1000-to-5000/4.1/taxi"),
        subKind: "a",
        answers: {
          ReceiptFields: { right: fields, wrong: { ...fields, amount: { minorUnits: 99_900, currency: "TRY" } } },
          legible: { right: 0.97 },
          amount: { right: 0.97 },
          date: { right: 0.97 },
          category: { right: "taxi" },
          ReceiptDecision: {
            right: {
              outcome: "accept",
              reason: "A taxi fare of 1850.00 TRY within the city is covered by clause 4.1.",
              confidence: 0.9,
              clause: "4.1",
              amount: fields.amount,
            },
          },
        },
        cases: { amount: { _tag: "PrecedentDependent", marker: "999.00 TRY", answer: 0.1 } },
      };
      const env = engineFor(
        walk,
        servicesFor({
          pack: receiptPack,
          bundle: bundleWith(WEAK_STUDENT),
          policy,
          models,
          slot: scriptedLayer,
          rows: [row],
        }),
      );
      return Effect.gen(function* () {
        expect(walk.workflow._tag).toBe("receipt-job@1");
        yield* receive({ jobId, bytes, item: receiptItem, policyVersionId: policy.policyVersionId });
        expect((yield* walkEnd(walk, jobId)).end).toBe("decided");
        const stored = yield* storedOfJob(jobId);
        expect(Object.keys(eventsByStep(stored))).toEqual([
          "entry",
          "intake",
          "extract/student",
          "field-check/student",
          "extract/teacher",
          "field-check/teacher",
          "kind",
          // A new merchant and a kind not earned: the teacher decides and the student shadows (story 17).
          "level",
          "decide/teacher",
          "reason-check/teacher",
          "exit",
          "shadow/decide",
        ]);
        expect(eventOf(stored, "FieldChecked", "field-check/student")).toMatchObject({
          scores: [
            { field: "amount", probability: 0.1 },
            { field: "date", probability: 0.97 },
          ],
          threshold: 0.9,
          passed: false,
        });
        expect(eventOf(stored, "RunStarted", "extract/student")).toMatchObject({
          identity: "extractor",
          input: { imageId, budgetLimit: 50_000 },
        });
        expect(eventOf(stored, "KindDerived")).toEqual({
          _tag: "KindDerived",
          jobId,
          kind: "1000-to-5000/4.1/taxi",
          basis: {
            band: "rule on the verified amount",
            clause: "rule on the merchant's registered class",
            category: "scoring model",
          },
        });
      }).pipe(Effect.provide(env));
    });

    it.effect(
      "REQ-448: an amount read in the wrong currency is asked with its currency and fails the field check",
      () => {
        const bytes = pngBytes(`req-448 image shows 1850 EUR:${uuid7()}`);
        const jobId = JobId.make(uuid7());
        // The image shows 1,850 EUR; the extraction says 1,850.00 TRY. The scoring model finds no TRY amount on it.
        const decide: Decide = (options) =>
          Effect.succeed({
            answers: Object.fromEntries(
              Object.entries(options.decisions).map(([key, decision]) => {
                if (decision._tag === "Classify") {
                  const labels = Object.keys(decision.criteria);
                  const probabilities = Object.fromEntries(labels.map((l) => [l, l === "taxi" ? 1 : 0]));
                  return [key, { _tag: "Classify" as const, label: "taxi", probabilities }];
                }
                const wrongCurrency = key === "amount" && JSON.stringify(decision.instructions).includes("TRY");
                return [key, { _tag: "Probability" as const, probability: wrongCurrency ? 0.04 : 0.96 }];
              }),
            ),
            usage: { inputTokens: 10, outputTokens: 2 },
          });
        const double = capturingProvider({
          generateText: () =>
            Effect.succeed([
              { type: "text", text: JSON.stringify(fields) },
              { type: "finish", reason: "stop", usage: { inputTokens: { total: 100 }, outputTokens: { total: 20 } } },
            ]),
          decide,
        });
        const env = engineFor(
          walk,
          servicesFor({ pack: receiptPack, bundle: bundleWith(STUDENT), policy, models, slot: double.slot }),
        );
        return Effect.gen(function* () {
          yield* receive({ jobId, bytes, item: receiptItem, policyVersionId: policy.policyVersionId });
          expect((yield* walkEnd(walk, jobId)).end).toBe("handed-off");
          const amountQuestions = double.captured.decision.filter((options) => "amount" in options.decisions);
          expect(amountQuestions.length).toBe(2);
          for (const options of amountQuestions) {
            expect(JSON.stringify(options.decisions.amount?.instructions)).toContain("1850.00 TRY");
            expect(JSON.stringify(options.state)).toContain("1850.00 TRY");
          }
          const stored = yield* storedOfJob(jobId);
          expect(eventOf(stored, "FieldChecked", "field-check/student")).toMatchObject({
            scores: [
              { field: "amount", probability: 0.04 },
              { field: "date", probability: 0.96 },
            ],
            passed: false,
          });
          expect(eventOf(stored, "HandedOff")).toEqual({
            _tag: "HandedOff",
            jobId,
            trigger: { _tag: "CheckFailed", check: "field-check" },
          });
        }).pipe(Effect.provide(env));
      },
    );

    it.effect(
      "REQ-505: of two jobs with the same image, the later is rejected by rule with the pack's ruleOutcome",
      () => {
        const bytes = pngBytes(`req-505:${uuid7()}`);
        const first = JobId.make(uuid7());
        const second = JobId.make(uuid7());
        const env = engineFor(
          walk,
          servicesFor({
            pack: receiptPack,
            bundle: bundleWith(STUDENT),
            policy,
            models,
            slot: scriptedLayer,
            rows: [],
          }),
        );
        return Effect.gen(function* () {
          yield* receive({ jobId: first, bytes, item: receiptItem, policyVersionId: policy.policyVersionId });
          yield* receive({ jobId: second, bytes, item: receiptItem, policyVersionId: policy.policyVersionId });
          expect((yield* walkEnd(walk, second)).end).toBe("rejected");
          const stored = yield* storedOfJob(second);
          // No model is called: the duplicate rule ends the job in the entry step.
          expect(stored.map((s) => s.type)).toEqual(["JobReceived", "DuplicateChecked", "DecisionIssued"]);
          expect(receiptPack.ruleOutcome).toBe("reject");
          expect(eventOf(stored, "DecisionIssued")).toEqual({
            _tag: "DecisionIssued",
            jobId: second,
            outcome: receiptPack.ruleOutcome,
            reason: "duplicate",
            provisional: true,
            by: { _tag: "Rule", rule: "duplicate" },
          });
        }).pipe(Effect.provide(env));
      },
    );
  },
);
