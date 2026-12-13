/**
 * A receipt from another country on the walk (story 104, REQ-607, REQ-608, REQ-610, AD-23 rule 11), on the scripted
 * provider: fields without a tax number are extracted, give no seen key, fire `unseen-merchant`, and the teacher
 * decides; two receipts of the same name and no tax number never make each other seen; a receipt in another currency
 * without a tax number fires `other-currency` alone and the teacher decides, with nothing converted. The live run of
 * the same path is the opt-in probe `packages/kernel/test/gateway/foreignReceipt.live.integration.test.ts`.
 *
 * The pack comes from `@kernel/test-utils/receiptPack`; nothing here imports `@kernel/receipts`. Every test names its
 * own merchant: the seen lookup scans the whole file's database.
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
import { engineFor, eventOf, pngBytes, receive, servicesFor, sha256, storedOfJob, uuid7, walkEnd } from "./support.js";

type Receipts = typeof receiptPack;

const walk = walkOf(receiptPack);

const STUDENT = "receipt-student";

const bundleWith = (modelId: string): BundleVersion<Receipts> => ({
  bundleVersionId: BundleVersionId.make("01937a00-0000-7000-8000-0000000000e1"),
  approvedAt: DateTime.makeUnsafe("2026-12-01T00:00:00Z"),
  bundle: {
    model: { provider: "scripted", modelId },
    memoryVersionId: MemoryVersionId.make("01937a00-0000-7000-8000-0000000000e2"),
    instructions: receiptPack.defaults.instructions,
    examples: [],
    values: receiptPack.defaults.bundleValues,
  },
});

const policy: PolicyVersion<Receipts> = {
  policyVersionId: PolicyVersionId.make("01937a00-0000-7000-8000-0000000000e3"),
  storedAt: DateTime.makeUnsafe("2026-12-01T00:00:00Z"),
  policy: receiptPack.defaults.policy,
};

const models: ModelReferences = {
  teacher: { provider: "scripted", modelId: "receipt-teacher" },
  scoring: { provider: "scripted", modelId: "receipt-scoring" },
  analyst: { provider: "scripted", modelId: "receipt-analyst" },
};

/** The kind of a taxi receipt between 1,000 and 5,000 TRY. */
const TAXI = Kind.make("1000-to-5000/4.1/taxi");

/** A tax number no other test uses. */
const newMerchant = () => uuid7().replaceAll("-", "").slice(-10);

/** A taxi receipt of 1,850.00 TRY unless another amount is given, printing a tax number only when one is given. */
const fieldsOf = (
  name: string,
  taxNumber: string | undefined,
  amount: { readonly minorUnits: number; readonly currency: string } = { minorUnits: 185_000, currency: "TRY" },
) => ({
  // The scripted provider finds a decision's row by the receipt number in the prompt, so these receipts print one.
  receiptNumber: `R-${uuid7()}`,
  merchant: { name, ...(taxNumber === undefined ? {} : { taxNumber }), merchantClass: "taxi" },
  date: "2026-12-01",
  amount,
});
type Fields = ReturnType<typeof fieldsOf>;

/** A decision citing clause 4.1 and the fields' amount: it passes the reason check. */
const rulingOf = (fields: Fields, outcome: "accept" | "reject" = "accept") => ({
  outcome,
  reason: `The fare is ${outcome === "accept" ? "covered" : "not covered"} by clause 4.1.`,
  confidence: 0.9,
  clause: "4.1",
  amount: fields.amount,
});

/** One job: its image, its id, its fields and its scripted row. */
const jobOf = (fields: Fields, over: { readonly ruling?: unknown; readonly wrongRuling?: unknown } = {}) => {
  const bytes = pngBytes(`receipt:${fields.receiptNumber}`);
  const imageId = sha256(bytes);
  const row: RightAnswerRow = {
    receiptNumber: fields.receiptNumber,
    imageId,
    kind: TAXI,
    subKind: "a",
    answers: {
      ReceiptFields: { right: fields },
      legible: { right: 0.97 },
      amount: { right: 0.97 },
      date: { right: 0.97 },
      category: { right: "taxi" },
      ReceiptDecision: {
        right: (over.ruling ?? rulingOf(fields)) as never,
        ...(over.wrongRuling === undefined ? {} : { wrong: over.wrongRuling as never }),
      },
    },
  };
  return { jobId: JobId.make(uuid7()), bytes, imageId, fields, row };
};
type Job = ReturnType<typeof jobOf>;

const envFor = (
  jobs: ReadonlyArray<Job>,
  setup: {
    readonly student?: string;
    readonly earned?: ReadonlyArray<Kind>;
    readonly policy?: PolicyVersion<Receipts>;
  },
) =>
  engineFor(
    walk,
    servicesFor({
      pack: receiptPack,
      bundle: bundleWith(setup.student ?? STUDENT),
      policy: setup.policy ?? policy,
      models,
      slot: scriptedLayer,
      rows: jobs.map((job) => job.row),
      earned: setup.earned ?? [],
    }),
  );

const receiptItem = (imageId: ImageId) => ({ imageId });

const receiveJob = (job: Job) =>
  receive({ jobId: job.jobId, bytes: job.bytes, item: receiptItem, policyVersionId: policy.policyVersionId });

/** Receives each job, in order, then walks each, in order; returns each one's end and record. */
const walkAll = (jobs: ReadonlyArray<Job>) =>
  Effect.gen(function* () {
    for (const job of jobs) yield* receiveJob(job);
    const results: Array<{ readonly end: string; readonly stored: Effect.Success<ReturnType<typeof storedOfJob>> }> =
      [];
    for (const job of jobs) {
      const { end } = yield* walkEnd(walk, job.jobId);
      results.push({ end, stored: yield* storedOfJob(job.jobId) });
    }
    return results;
  });

layer(freshDatabaseLayer("walk_foreign_receipts"), { timeout: 120_000 })(
  "A receipt from another country on the walk",
  (it) => {
    it.effect(
      "REQ-607: a TRY receipt without a tax number of an earned kind fires unseen-merchant; the teacher decides",
      () => {
        const job = jobOf(fieldsOf(`Taksi ${newMerchant()}`, undefined));
        return Effect.gen(function* () {
          const [result] = yield* walkAll([job]);
          expect(result?.end).toBe("decided");
          const stored = result?.stored ?? [];
          expect(eventOf(stored, "RunEnded", "extract/student")).toMatchObject({ ending: { _tag: "Proposed" } });
          expect(eventOf(stored, "KindDerived")).toMatchObject({ kind: TAXI });
          expect(eventOf(stored, "LevelChosen")).toMatchObject({
            level: "teacher",
            earned: true,
            triggers: ["unseen-merchant"],
          });
          expect(eventOf(stored, "DecisionIssued")).toMatchObject({
            outcome: "accept",
            by: { _tag: "Run", level: "teacher" },
          });
        }).pipe(Effect.provide(envFor([job], { earned: [TAXI] })));
      },
    );

    it.effect("REQ-608: a decided receipt of the same name and no tax number leaves the next one unseen", () => {
      const name = `Taksi ${newMerchant()}`;
      const first = jobOf(fieldsOf(name, undefined));
      const second = jobOf(fieldsOf(name, undefined));
      // The control: the same pair with a tax number makes the second seen.
      const taxNumber = newMerchant();
      const thirdFields = fieldsOf(name, taxNumber);
      const third = jobOf(thirdFields);
      const fourth = jobOf(fieldsOf(name, taxNumber));
      return Effect.gen(function* () {
        const [one, two, three, four] = yield* walkAll([first, second, third, fourth]);
        expect(eventOf(one?.stored ?? [], "DecisionIssued")).toMatchObject({ by: { _tag: "Run", level: "teacher" } });
        expect(eventOf(two?.stored ?? [], "LevelChosen")?.triggers).toEqual(["unseen-merchant"]);
        expect(eventOf(two?.stored ?? [], "DecisionIssued")).toMatchObject({ by: { _tag: "Run", level: "teacher" } });
        expect(eventOf(three?.stored ?? [], "LevelChosen")?.triggers).toEqual(["unseen-merchant"]);
        expect(eventOf(four?.stored ?? [], "LevelChosen")?.triggers).toEqual([]);
      }).pipe(Effect.provide(envFor([first, second, third, fourth], { earned: [TAXI] })));
    });

    it.effect("REQ-610: a receipt in IDR without a tax number fires other-currency alone; the teacher decides", () => {
      const fields = fieldsOf(`Warung ${newMerchant()}`, undefined, { minorUnits: 4_550_000, currency: "IDR" });
      const job = jobOf(fields);
      return Effect.gen(function* () {
        const [result] = yield* walkAll([job]);
        expect(result?.end).toBe("decided");
        const stored = result?.stored ?? [];
        const derived = eventOf(stored, "KindDerived");
        expect(derived).toBeDefined();
        expect(derived !== undefined && "kind" in derived).toBe(false);
        expect(eventOf(stored, "LevelChosen")).toMatchObject({
          level: "teacher",
          earned: false,
          triggers: ["other-currency"],
          shadow: false,
        });
        expect(eventOf(stored, "DecisionIssued")).toMatchObject({
          outcome: "accept",
          by: { _tag: "Run", level: "teacher" },
        });
        // Nothing is converted: the teacher's run reads the amount as the receipt prints it.
        expect(eventOf(stored, "RunStarted", "decide/teacher")).toMatchObject({ input: { fields } });
        expect(stored.some((s) => s.stepName === "shadow/decide")).toBe(false);
      }).pipe(Effect.provide(envFor([job], { earned: [TAXI] })));
    });
  },
);
