/**
 * The walk, steps 5 to 8 and the shadow run, built from the receipt pack (story 17, REQ-382, REQ-449, REQ-107,
 * REQ-110, REQ-510, AD-23 rule 7): the receipt walk decides; a receipt in another currency has no kind, fires its own
 * trigger and gets no shadow run; the reason check's two causes; and the seen rule, by the `unseen-merchant` trigger
 * and by calling `seenEarlier` directly. The pack comes from `@kernel/test-utils/receiptPack`; nothing here imports
 * `@kernel/receipts`.
 *
 * Every test names its own merchant (tax number): the seen lookup scans the whole file's database.
 */
import { expect, layer } from "@effect/vitest";
import { BundleVersionId, type ImageId, JobId, MemoryVersionId, PolicyVersionId, RunId } from "@kernel/domain/ids";
import { Kind } from "@kernel/domain/vocabulary";
import { Record } from "@kernel/kernel/record/Record";
import type { BundleVersion, ModelReferences, PolicyVersion } from "@kernel/kernel/settings/Settings";
import { seenEarlier } from "@kernel/kernel/workflows/seen";
import { walkOf } from "@kernel/kernel/workflows/walk";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { receiptPack } from "@kernel/test-utils/receiptPack";
import { type RightAnswerRow, layer as scriptedLayer } from "@kernel/test-utils/scriptedProvider";
import { DateTime, Effect } from "effect";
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

const STUDENT = "receipt-student";
/** A student whose every decision is the stored wrong one. */
const WRONG_DECIDER = `${STUDENT}+*/*/ReceiptDecision@100`;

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

/** A taxi receipt of the merchant with `taxNumber`, of 1,850.00 TRY unless another amount is given. */
const fieldsOf = (taxNumber: string, amount = { minorUnits: 185_000, currency: "TRY" }) => ({
  receiptNumber: `R-${uuid7()}`,
  merchant: { name: "Taksi Durağı", taxNumber, merchantClass: "taxi" },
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

layer(freshDatabaseLayer("walk_decide_receipts"), { timeout: 120_000 })(
  "The walk, steps 5 to 8 and the shadow run, on the receipt pack",
  (it) => {
    it.effect("REQ-382: the receipt walk receipt-job@1 decides, with the table's step names", () => {
      const job = jobOf(fieldsOf(newMerchant()));
      return Effect.gen(function* () {
        expect(walk.workflow._tag).toBe("receipt-job@1");
        expect(walk.steps).toEqual([
          "entry",
          "intake",
          "extract/student",
          "field-check/student",
          "extract/teacher",
          "field-check/teacher",
          "kind",
          "level",
          "decide/student",
          "reason-check/student",
          "decide/teacher",
          "reason-check/teacher",
          "exit",
          "shadow/decide",
        ]);
        const [result] = yield* walkAll([job]);
        expect(result?.end).toBe("decided");
        const stored = result?.stored ?? [];
        // A new merchant: the teacher decides; the kind is not earned: the student shadows.
        expect(Object.keys(eventsByStep(stored))).toEqual([
          "entry",
          "intake",
          "extract/student",
          "field-check/student",
          "kind",
          "level",
          "decide/teacher",
          "reason-check/teacher",
          "exit",
          "shadow/decide",
        ]);
        expect(eventOf(stored, "RunStarted", "decide/teacher")).toMatchObject({
          identity: "decider",
          input: { fields: job.fields, policyVersionId: policy.policyVersionId, precedents: [], budgetLimit: 50_000 },
        });
        expect(eventOf(stored, "ReasonChecked")).toMatchObject({
          checks: [
            { check: "clause-exists", passed: true },
            { check: "amount-matches", passed: true },
          ],
          passed: true,
        });
        expect(eventOf(stored, "DecisionIssued")).toMatchObject({ outcome: "accept", by: { level: "teacher" } });
      }).pipe(Effect.provide(envFor([job], {})));
    });

    it.effect("REQ-449: a receipt in EUR has no kind, fires other-currency alone, and gets no shadow run", () => {
      const fields = fieldsOf(newMerchant(), { minorUnits: 185_000, currency: "EUR" });
      const job = jobOf(fields);
      return Effect.gen(function* () {
        const [result] = yield* walkAll([job]);
        expect(result?.end).toBe("decided");
        const stored = result?.stored ?? [];
        const derived = eventOf(stored, "KindDerived");
        expect(derived !== undefined && "kind" in derived).toBe(false);
        expect(eventOf(stored, "LevelChosen")).toEqual({
          _tag: "LevelChosen",
          jobId: job.jobId,
          level: "teacher",
          earned: false,
          triggers: ["other-currency"],
          shadow: false,
          bundleVersionId: bundleWith(STUDENT).bundleVersionId,
        });
        expect(eventOf(stored, "DecisionIssued")).toMatchObject({ by: { _tag: "Run", level: "teacher" } });
        expect(stored.some((s) => s.stepName === "shadow/decide")).toBe(false);
      }).pipe(Effect.provide(envFor([job], { earned: [TAXI] })));
    });

    it.effect(
      "REQ-107: an earned kind over the amount limit goes to the teacher with over-limit in its triggers",
      () => {
        const over = Kind.make("over-5000/4.1/taxi");
        const job = jobOf(fieldsOf(newMerchant(), { minorUnits: 600_000, currency: "TRY" }));
        return Effect.gen(function* () {
          const [result] = yield* walkAll([job]);
          expect(result?.end).toBe("decided");
          const stored = result?.stored ?? [];
          expect(eventOf(stored, "KindDerived")).toMatchObject({ kind: over });
          expect(eventOf(stored, "LevelChosen")).toMatchObject({
            level: "teacher",
            earned: true,
            triggers: ["over-limit", "unseen-merchant"],
            shadow: false,
          });
          expect(stored.some((s) => s.stepName === "shadow/decide")).toBe(false);
        }).pipe(Effect.provide(envFor([job], { earned: [over] })));
      },
    );

    const reasonCauses = [
      { name: "a wrong clause", check: "clause-exists", wrong: (f: Fields) => ({ ...rulingOf(f), clause: "9.9" }) },
      {
        name: "a wrong amount",
        check: "amount-matches",
        wrong: (f: Fields) => ({ ...rulingOf(f), amount: { minorUnits: 99_900, currency: "TRY" } }),
      },
    ] as const;
    for (const cause of reasonCauses) {
      it.effect(
        `REQ-110: the student's reason check fails by ${cause.name}; it passes up and the teacher decides`,
        () => {
          const merchant = newMerchant();
          // The first job of the merchant is decided by the teacher (unseen), so the second is seen: no trigger.
          const first = jobOf(fieldsOf(merchant));
          const secondFields = fieldsOf(merchant);
          const second = jobOf(secondFields, { wrongRuling: cause.wrong(secondFields) });
          return Effect.gen(function* () {
            const [one, two] = yield* walkAll([first, second]);
            expect(one?.end).toBe("decided");
            expect(eventOf(one?.stored ?? [], "LevelChosen")).toMatchObject({
              level: "teacher",
              triggers: ["unseen-merchant"],
            });
            expect(two?.end).toBe("decided");
            const stored = two?.stored ?? [];
            expect(eventOf(stored, "LevelChosen")).toMatchObject({ level: "student", earned: true, triggers: [] });
            expect(eventOf(stored, "ReasonChecked", "reason-check/student")).toMatchObject({ passed: false });
            const passed = stored.find((s) => s.type === "PassedUp");
            expect(passed?.stepName).toBe("reason-check/student");
            expect(passed?.event).toEqual({
              _tag: "PassedUp",
              jobId: second.jobId,
              step: "reason-check/student",
              trigger: { _tag: "CheckFailed", check: cause.check },
            });
            expect(eventOf(stored, "DecisionIssued")).toMatchObject({ outcome: "accept", by: { level: "teacher" } });
          }).pipe(Effect.provide(envFor([first, second], { student: WRONG_DECIDER, earned: [TAXI] })));
        },
      );
    }

    it.effect("REQ-107: a policy stored after the bundle version's approval fires policy-newer", () => {
      const job = jobOf(fieldsOf(newMerchant()));
      const newer: PolicyVersion<Receipts> = { ...policy, storedAt: DateTime.makeUnsafe("2026-12-05T00:00:00Z") };
      return Effect.gen(function* () {
        const [result] = yield* walkAll([job]);
        expect(result?.end).toBe("decided");
        expect(eventOf(result?.stored ?? [], "LevelChosen")).toMatchObject({
          level: "teacher",
          earned: true,
          triggers: ["unseen-merchant", "policy-newer"],
          shadow: false,
        });
      }).pipe(Effect.provide(envFor([job], { earned: [TAXI], policy: newer })));
    });

    it.effect("REQ-510: an earlier teacher-level reject of the merchant makes it seen", () => {
      const merchant = newMerchant();
      const firstFields = fieldsOf(merchant);
      const first = jobOf(firstFields, { ruling: rulingOf(firstFields, "reject") });
      const second = jobOf(fieldsOf(merchant));
      return Effect.gen(function* () {
        const [one, two] = yield* walkAll([first, second]);
        expect(eventOf(one?.stored ?? [], "DecisionIssued")).toMatchObject({
          outcome: "reject",
          by: { _tag: "Run", level: "teacher" },
        });
        expect(eventOf(one?.stored ?? [], "LevelChosen")?.triggers).toContain("unseen-merchant");
        expect(eventOf(two?.stored ?? [], "LevelChosen")?.triggers).not.toContain("unseen-merchant");
      }).pipe(Effect.provide(envFor([first, second], {})));
    });

    it.effect("REQ-510: jobs arriving together stay unseen until one is decided; a later job does not count", () => {
      const merchant = newMerchant();
      const jobs = Array.from({ length: 10 }, () => jobOf(fieldsOf(merchant)));
      return Effect.gen(function* () {
        const record = yield* Record;
        const positions: Array<number> = [];
        for (const job of jobs) {
          yield* receiveJob(job);
          const stored = yield* storedOfJob(job.jobId);
          positions.push(stored.find((s) => s.type === "JobReceived")?.position ?? -1);
          yield* verified(job, true);
        }
        const seen = (i: number) =>
          seenEarlier({
            jobId: jobs[i]?.jobId as JobId,
            position: positions[i] ?? -1,
            key: merchant,
            pack: receiptPack,
          });
        // Verified fields, but no job decided yet: every job is unseen.
        for (const i of jobs.keys()) expect(yield* seen(i)).toBe(false);
        // The fourth job is decided.
        yield* record.append({ event: decided(jobs[3] as Job) as never });
        expect(yield* seen(9)).toBe(true);
        expect(yield* seen(4)).toBe(true);
        // Not by itself, and not for the jobs that arrived before it.
        expect(yield* seen(3)).toBe(false);
        expect(yield* seen(2)).toBe(false);
        // Another key is not seen.
        expect(
          yield* seenEarlier({
            jobId: jobs[9]?.jobId as JobId,
            position: positions[9] ?? -1,
            key: "0000000000",
            pack: receiptPack,
          }),
        ).toBe(false);
      }).pipe(Effect.provide(envFor(jobs, {})));
    });

    it.effect("REQ-510: only the run whose field check passed makes its merchant seen", () => {
      // One earlier decided job with two extraction runs: merchant X's fields failed, merchant Y's passed.
      const x = newMerchant();
      const y = newMerchant();
      const earlier = jobOf(fieldsOf(x));
      const later = jobOf(fieldsOf(y));
      return Effect.gen(function* () {
        const record = yield* Record;
        yield* receiveJob(earlier);
        yield* verified(earlier, false);
        yield* verified({ ...earlier, fields: fieldsOf(y) }, true);
        yield* record.append({ event: decided(earlier) as never });
        yield* receiveJob(later);
        const position = (yield* storedOfJob(later.jobId)).find((s) => s.type === "JobReceived")?.position ?? -1;
        const seen = (key: string) => seenEarlier({ jobId: later.jobId, position, key, pack: receiptPack });
        expect(yield* seen(x)).toBe(false);
        expect(yield* seen(y)).toBe(true);
      }).pipe(Effect.provide(envFor([earlier, later], {})));
    });

    it.effect("REQ-510: an earlier job whose field check failed counts for nothing, even when decided", () => {
      const merchant = newMerchant();
      const failed = jobOf(fieldsOf(merchant));
      const later = jobOf(fieldsOf(merchant));
      return Effect.gen(function* () {
        const record = yield* Record;
        yield* receiveJob(failed);
        yield* verified(failed, false);
        yield* record.append({ event: decided(failed) as never });
        yield* receiveJob(later);
        const position = (yield* storedOfJob(later.jobId)).find((s) => s.type === "JobReceived")?.position ?? -1;
        expect(yield* seenEarlier({ jobId: later.jobId, position, key: merchant, pack: receiptPack })).toBe(false);
      }).pipe(Effect.provide(envFor([failed, later], {})));
    });
  },
);

/** Appends an extraction run's proposed fields and its field check, passed or failed, as steps 3 and 4 would. */
const verified = (job: Job, passed: boolean) =>
  Effect.gen(function* () {
    const record = yield* Record;
    const runId = RunId.make(uuid7());
    yield* record.append({
      event: {
        _tag: "RunEnded",
        runId,
        level: "student",
        purpose: "live",
        identity: "extractor",
        ending: { _tag: "Proposed", proposal: job.fields },
      } as never,
      jobId: job.jobId,
    });
    yield* record.append({
      event: {
        _tag: "FieldChecked",
        jobId: job.jobId,
        runId,
        level: "student",
        scores: [
          { field: "amount", probability: passed ? 0.97 : 0.1 },
          { field: "date", probability: 0.97 },
        ],
        threshold: 0.9,
        passed,
      } as never,
    });
  });

/** A decision issued for the job by a teacher run. */
const decided = (job: Job) => ({
  _tag: "DecisionIssued",
  jobId: job.jobId,
  outcome: "accept",
  reason: "Covered by clause 4.1.",
  provisional: true,
  by: { _tag: "Run", runId: RunId.make(uuid7()), level: "teacher" },
});
