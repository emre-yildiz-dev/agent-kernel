/**
 * `replay@1` on the receipt pack (story 49, REQ-183 to REQ-186, REQ-287, REQ-288, INV-5, INV-10), with the scripted
 * provider: each job is first walked by `receipt-job@1`, then replayed under a named bundle version. Every assertion
 * on the replay reads the events of the replay's own execution: the replay reuses the walk's step names on the same
 * job.
 *
 * The settings serve the live version, three named ones and two policy versions: the jobs' own, and a newer current
 * one stored after every version's approval. The pack comes from `@kernel/test-utils/receiptPack`.
 *
 * Every test names its own merchant (tax number): the seen lookup scans the whole file's database.
 */
import { expect, layer } from "@effect/vitest";
import {
  BundleVersionId,
  DistillationId,
  type ImageId,
  JobId,
  MemoryVersionId,
  PolicyVersionId,
  PrecedentId,
  PromotionId,
} from "@kernel/domain/ids";
import { Kind } from "@kernel/domain/vocabulary";
import type { BundleVersion, ModelReferences, PolicyVersion } from "@kernel/kernel/settings/Settings";
import type { SettingValues } from "@kernel/kernel/settings/SettingValues";
import { replayOf } from "@kernel/kernel/workflows/replay/replay";
import { seenEarlier } from "@kernel/kernel/workflows/seen";
import { walkOf } from "@kernel/kernel/workflows/walk";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { receiptPack } from "@kernel/test-utils/receiptPack";
import { type RightAnswerRow, layer as scriptedLayer } from "@kernel/test-utils/scriptedProvider";
import { DateTime, Effect } from "effect";
import {
  budgetFor,
  eventOf,
  pngBytes,
  pricesFor,
  receive,
  sha256,
  storedOfJob,
  uuid7,
  type VersionedPrecedent,
  walkEnd,
} from "../support.js";
import {
  engineWith,
  eventIn,
  multiVersionSettings,
  ofExecution,
  type ReplayPayload,
  replayEventTypes,
  replayServicesFor,
  runReplay,
  walkEventTypes,
} from "./support.js";

type Receipts = typeof receiptPack;

const walk = walkOf(receiptPack);
const replay = replayOf(receiptPack);

const STUDENT = "receipt-student";
/** A student whose every decision is the stored wrong one. */
const WRONG_DECIDER = `${STUDENT}+*/*/ReceiptDecision@100`;

const PIN = MemoryVersionId.make("01937a00-0000-7000-8000-0000000004e2");
const CANDIDATE = MemoryVersionId.make("01937a00-0000-7000-8000-0000000004e3");

const versionOf = (
  id: string,
  over: {
    readonly modelId?: string;
    readonly amountLimit?: number;
    readonly fieldCheckThreshold?: number;
    readonly approvedAt?: string;
  } = {},
): BundleVersion<Receipts> => ({
  bundleVersionId: BundleVersionId.make(id),
  approvedAt: DateTime.makeUnsafe(over.approvedAt ?? "2026-12-01T00:00:00Z"),
  bundle: {
    model: { provider: "scripted", modelId: over.modelId ?? STUDENT },
    memoryVersionId: PIN,
    instructions: receiptPack.defaults.instructions,
    examples: [],
    values: {
      ...receiptPack.defaults.bundleValues,
      ...(over.amountLimit === undefined
        ? {}
        : { amountLimit: { minorUnits: over.amountLimit, currency: "TRY" as const } }),
      ...(over.fieldCheckThreshold === undefined ? {} : { fieldCheckThreshold: over.fieldCheckThreshold }),
    },
  },
});

/** The live version: the walk's. */
const LIVE = versionOf("01937a00-0000-7000-8000-0000000004e1");
/**
 * A named version like the live one, approved before the jobs' policy version was stored: a policy trigger computed
 * from the job's policy would fire for it. The replay never fires one.
 */
const NAMED = versionOf("01937a00-0000-7000-8000-0000000004f1", { approvedAt: "2026-11-01T00:00:00Z" });
/** A named version whose amount limit is 1,000.00 TRY: a taxi fare of 1,850.00 TRY fires over-limit. */
const LOWER_LIMIT = versionOf("01937a00-0000-7000-8000-0000000004f2", { amountLimit: 100_000 });
/** A named version whose decider always gives the stored wrong ruling. */
const WRONG = versionOf("01937a00-0000-7000-8000-0000000004f3", { modelId: WRONG_DECIDER });
/** A named version whose field check passes at 0.99: the scripted scores of 0.97 fail it. */
const STRICT = versionOf("01937a00-0000-7000-8000-0000000004f4", { fieldCheckThreshold: 0.99 });

/** The jobs' own policy version. */
const JOB_POLICY: PolicyVersion<Receipts> = {
  policyVersionId: PolicyVersionId.make("01937a00-0000-7000-8000-0000000004e4"),
  storedAt: DateTime.makeUnsafe("2026-12-01T00:00:00Z"),
  policy: receiptPack.defaults.policy,
};
/** The current policy version: stored after every version's approval, so it would fire policy-newer. */
const CURRENT_POLICY: PolicyVersion<Receipts> = {
  policyVersionId: PolicyVersionId.make("01937a00-0000-7000-8000-0000000004e5"),
  storedAt: DateTime.makeUnsafe("2026-12-10T00:00:00Z"),
  policy: receiptPack.defaults.policy,
};

const models: ModelReferences = {
  teacher: { provider: "scripted", modelId: "receipt-teacher" },
  scoring: { provider: "scripted", modelId: "receipt-scoring" },
  analyst: { provider: "scripted", modelId: "receipt-analyst" },
};

const TAXI = Kind.make("1000-to-5000/4.1/taxi");

const newMerchant = () => uuid7().replaceAll("-", "").slice(-10);

const fieldsOf = (taxNumber: string) => ({
  receiptNumber: `R-${uuid7()}`,
  merchant: { name: "Taksi Durağı", taxNumber, merchantClass: "taxi" },
  date: "2026-12-01",
  amount: { minorUnits: 185_000, currency: "TRY" },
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

const jobOf = (fields: Fields, outcome: "accept" | "reject" = "accept") => {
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
        right: rulingOf(fields, outcome) as never,
        // A wrong clause: the reason check fails it.
        wrong: { ...rulingOf(fields, outcome), clause: "9.9" } as never,
      },
    },
  };
  return { jobId: JobId.make(uuid7()), bytes, imageId, fields, row };
};
type Job = ReturnType<typeof jobOf>;

const envFor = (
  jobs: ReadonlyArray<Job>,
  setup: { readonly values?: SettingValues; readonly precedents?: ReadonlyArray<VersionedPrecedent> } = {},
) =>
  engineWith(
    walk,
    replay,
    replayServicesFor({
      pack: receiptPack,
      settings: multiVersionSettings({
        live: LIVE,
        bundles: [NAMED, LOWER_LIMIT, WRONG, STRICT],
        current: CURRENT_POLICY,
        policies: [JOB_POLICY],
        models,
        ...(setup.values === undefined ? {} : { values: setup.values }),
      }),
      slot: scriptedLayer,
      rows: jobs.map((job) => job.row),
      prices: pricesFor(STUDENT, WRONG_DECIDER),
      ...(setup.precedents === undefined ? {} : { precedents: setup.precedents }),
    }),
  );

const receiveJob = (job: Job) =>
  receive({
    jobId: job.jobId,
    bytes: job.bytes,
    item: (imageId: ImageId) => ({ imageId }),
    policyVersionId: JOB_POLICY.policyVersionId,
  });

/** Receives and walks each job, in order. */
const walkAll = (jobs: ReadonlyArray<Job>) =>
  Effect.gen(function* () {
    for (const job of jobs) yield* receiveJob(job);
    for (const job of jobs) expect((yield* walkEnd(walk, job.jobId)).end).toBe("decided");
  });

/** A merchant's first job (unseen, decided by the teacher) and a second one (seen), both walked. */
const seenPair = (second: "accept" | "reject" = "accept") => {
  const merchant = newMerchant();
  return [jobOf(fieldsOf(merchant)), jobOf(fieldsOf(merchant), second)] as const;
};

const payloadOf = (job: Job, version: BundleVersion<Receipts>, over: Partial<ReplayPayload> = {}): ReplayPayload => ({
  promotionId: PromotionId.make(uuid7()),
  jobId: job.jobId,
  bundleVersionId: version.bundleVersionId,
  ...over,
});

const count = (stored: ReadonlyArray<{ readonly type: string }>, type: string) =>
  stored.filter((s) => s.type === type).length;

layer(freshDatabaseLayer("replay_receipts"), { timeout: 180_000 })("replay@1 on the receipt pack", (it) => {
  it.effect("REQ-183, REQ-287: a decided job is replayed with purpose replay; it keeps its one decision", () => {
    const [first, second] = seenPair();
    return Effect.gen(function* () {
      yield* walkAll([first, second]);
      const before = yield* storedOfJob(second.jobId);
      const issued = eventOf(before, "DecisionIssued");
      expect(issued).toBeDefined();

      const { executionId, result } = yield* runReplay(replay, payloadOf(second, NAMED));
      expect(result).toBe("accept");
      expect(replay.workflow._tag).toBe("replay@1");
      expect(replay.steps).toEqual([
        "extract/student",
        "field-check/student",
        "kind",
        "triggers",
        "decide/student",
        "end",
      ]);

      const stored = yield* storedOfJob(second.jobId);
      // The job still holds exactly the decision it had.
      expect(count(stored, "DecisionIssued")).toBe(1);
      expect(eventOf(stored, "DecisionIssued")).toEqual(issued);
      expect(count(stored, "HandedOff")).toBe(0);

      const own = ofExecution(stored, executionId);
      expect(own.length).toBeGreaterThan(0);
      // Only run and call events and one `ReplayEnded`; no walk event.
      for (const s of own) expect(replayEventTypes as ReadonlyArray<string>).toContain(s.type);
      for (const type of walkEventTypes) expect(count(own, type)).toBe(0);
      // Every run and call event carries purpose replay.
      for (const s of own.filter((e) => e.type !== "ReplayEnded")) {
        expect((s.event as { readonly purpose?: string }).purpose).toBe("replay");
      }
      expect(own.filter((s) => s.type === "RunStarted").map((s) => s.stepName)).toEqual([
        "extract/student",
        "decide/student",
      ]);
      expect(count(own, "ReplayEnded")).toBe(1);
      expect(eventIn(stored, executionId, "ReplayEnded")).toMatchObject({
        jobId: second.jobId,
        bundleVersionId: NAMED.bundleVersionId,
        result: "accept",
      });

      // REQ-287: the policy changed since; the replay decides under the job's own policy version.
      const decision = eventIn(stored, executionId, "RunStarted", "decide/student");
      expect(decision).toMatchObject({
        level: "student",
        bundleVersionId: NAMED.bundleVersionId,
        input: { fields: second.fields, policyVersionId: JOB_POLICY.policyVersionId },
      });
    }).pipe(Effect.provide(envFor([first, second])));
  });

  it.effect("REQ-184: a reject is replayed as reject", () => {
    const [first, second] = seenPair("reject");
    return Effect.gen(function* () {
      yield* walkAll([first, second]);
      expect((yield* runReplay(replay, payloadOf(second, NAMED))).result).toBe("reject");
    }).pipe(Effect.provide(envFor([first, second])));
  });

  it.effect("REQ-184, INV-10: a failed reason check under the named version's own model would pass up", () => {
    const [first, second] = seenPair();
    return Effect.gen(function* () {
      yield* walkAll([first, second]);
      const { executionId, result } = yield* runReplay(replay, payloadOf(second, WRONG));
      expect(result).toBe("would-pass-up");
      const stored = yield* storedOfJob(second.jobId);
      // The named version's model decided, not the live one's.
      const call = ofExecution(stored, executionId).find(
        (s) => s.type === "ModelCallStarted" && s.stepName === "decide/student",
      );
      expect((call?.event as { readonly model?: unknown } | undefined)?.model).toEqual({
        provider: "scripted",
        modelId: WRONG_DECIDER,
      });
      expect(eventIn(stored, executionId, "ReplayEnded")).toMatchObject({ result: "would-pass-up" });
    }).pipe(Effect.provide(envFor([first, second])));
  });

  it.effect("REQ-184: a fixed trigger under the named version's lower amount limit would pass up", () => {
    const [first, second] = seenPair();
    return Effect.gen(function* () {
      yield* walkAll([first, second]);
      const { executionId, result } = yield* runReplay(replay, payloadOf(second, LOWER_LIMIT));
      expect(result).toBe("would-pass-up");
      // The decision run is skipped.
      const own = ofExecution(yield* storedOfJob(second.jobId), executionId);
      expect(own.some((s) => s.stepName === "decide/student")).toBe(false);
      expect(count(own, "ReplayEnded")).toBe(1);
    }).pipe(Effect.provide(envFor([first, second])));
  });

  it.effect("REQ-184: a failed field check under the named version's own threshold would pass up", () => {
    const [first, second] = seenPair();
    return Effect.gen(function* () {
      yield* walkAll([first, second]);
      const { executionId, result } = yield* runReplay(replay, payloadOf(second, STRICT));
      expect(result).toBe("would-pass-up");
      const own = ofExecution(yield* storedOfJob(second.jobId), executionId);
      // Nothing after the field check runs: no category call, no decision run.
      expect(own.some((s) => s.stepName === "kind" || s.stepName === "decide/student")).toBe(false);
      expect(own.some((s) => s.stepName === "field-check/student" && s.type === "ModelCallMetered")).toBe(true);
      expect(count(own, "ReplayEnded")).toBe(1);
    }).pipe(Effect.provide(envFor([first, second])));
  });

  it.effect("REQ-184: a decision run without a proposal would pass up", () => {
    const [first, second] = seenPair();
    return Effect.gen(function* () {
      yield* walkAll([first, second]);
    }).pipe(
      Effect.provide(envFor([first, second])),
      Effect.andThen(
        Effect.gen(function* () {
          // A budget of 1 micro-USD for the decider: its priced prompt alone exceeds it.
          const { executionId, result } = yield* runReplay(replay, payloadOf(second, NAMED));
          expect(result).toBe("would-pass-up");
          const ended = eventIn(yield* storedOfJob(second.jobId), executionId, "RunEnded", "decide/student");
          expect(ended?.ending._tag).toBe("StoppedOnBudget");
        }).pipe(Effect.provide(envFor([first, second], { values: budgetFor("decider", 1) }))),
      ),
    );
  });

  it.effect(
    "REQ-185: the original's unseen merchant would pass up though the merchant was decided since; a seen one is accepted",
    () => {
      const [first, second] = seenPair();
      return Effect.gen(function* () {
        yield* walkAll([first, second]);
        expect(eventOf(yield* storedOfJob(first.jobId), "LevelChosen")?.triggers).toContain("unseen-merchant");
        expect(eventOf(yield* storedOfJob(second.jobId), "LevelChosen")?.triggers).not.toContain("unseen-merchant");
        // The merchant has been decided since, and the current policy is newer than the version's approval.
        expect((yield* runReplay(replay, payloadOf(first, NAMED))).result).toBe("would-pass-up");
        // The seen receipt under the same changed policy: no policy trigger fires.
        expect((yield* runReplay(replay, payloadOf(second, NAMED))).result).toBe("accept");
      }).pipe(Effect.provide(envFor([first, second])));
    },
  );

  it.effect("REQ-185: the replay reuses the recorded unseen result, not a fresh seen lookup", () => {
    const merchant = newMerchant();
    const a = jobOf(fieldsOf(merchant));
    const b = jobOf(fieldsOf(merchant));
    return Effect.gen(function* () {
      // A is received before B; B is walked first, while A is undecided: B records unseen-merchant.
      yield* receiveJob(a);
      yield* receiveJob(b);
      expect((yield* walkEnd(walk, b.jobId)).end).toBe("decided");
      expect(eventOf(yield* storedOfJob(b.jobId), "LevelChosen")?.triggers).toContain("unseen-merchant");
      expect((yield* walkEnd(walk, a.jobId)).end).toBe("decided");
      // A fresh lookup for B now answers seen: A was received earlier and is decided.
      const position = (yield* storedOfJob(b.jobId)).find((s) => s.type === "JobReceived")?.position ?? -1;
      expect(yield* seenEarlier({ jobId: b.jobId, position, key: merchant, pack: receiptPack })).toBe(true);
      // The replay uses what B's walk recorded.
      expect((yield* runReplay(replay, payloadOf(b, NAMED))).result).toBe("would-pass-up");
    }).pipe(Effect.provide(envFor([a, b])));
  });

  it.effect("REQ-184: an extraction run without a proposal would pass up", () => {
    const job = jobOf(fieldsOf(newMerchant()));
    return Effect.gen(function* () {
      yield* receiveJob(job);
      // A budget of 1 micro-USD for the extractor: its priced prompt alone exceeds it.
      const { executionId, result } = yield* runReplay(replay, payloadOf(job, NAMED));
      expect(result).toBe("would-pass-up");
      const own = ofExecution(yield* storedOfJob(job.jobId), executionId);
      expect(eventIn(own, executionId, "RunEnded", "extract/student")?.ending._tag).toBe("StoppedOnBudget");
      expect(own.some((s) => s.stepName === "field-check/student" || s.stepName === "decide/student")).toBe(false);
      expect(count(own, "ReplayEnded")).toBe(1);
    }).pipe(Effect.provide(envFor([job], { values: budgetFor("extractor", 1) })));
  });

  it.effect("REQ-185: a job with no LevelChosen would pass up", () => {
    const job = jobOf(fieldsOf(newMerchant()));
    return Effect.gen(function* () {
      // Received, never walked: nothing recorded vouches for the merchant.
      yield* receiveJob(job);
      const { executionId, result } = yield* runReplay(replay, payloadOf(job, NAMED));
      expect(result).toBe("would-pass-up");
      const stored = yield* storedOfJob(job.jobId);
      expect(count(stored, "LevelChosen")).toBe(0);
      expect(ofExecution(stored, executionId).some((s) => s.stepName === "decide/student")).toBe(false);
    }).pipe(Effect.provide(envFor([job])));
  });

  it.effect("REQ-288: the precedents of a named candidate memory version, else of the named version's pin", () => {
    const [first, second] = seenPair();
    const precedentOf = (memoryVersionId: MemoryVersionId, ruling: string): VersionedPrecedent => ({
      precedentId: PrecedentId.make(uuid7()),
      kind: TAXI,
      memoryVersionId,
      precedent: { policyRef: "4.1", ruling },
    });
    const pinned = precedentOf(PIN, "A night fare is covered.");
    const candidate = precedentOf(CANDIDATE, "Any fare is covered.");
    const precedentsOf = (decision: unknown) =>
      (decision as { readonly input: { readonly precedents: ReadonlyArray<unknown> } }).input.precedents;
    return Effect.gen(function* () {
      yield* walkAll([first, second]);
      // The candidate is a distillation's: its replay names the distillation, not a promotion.
      const distillationId = DistillationId.make(uuid7());
      const withCandidate = yield* runReplay(
        replay,
        payloadOf(second, NAMED, { memoryVersionId: CANDIDATE, distillationId }),
      );
      const withPin = yield* runReplay(replay, payloadOf(second, NAMED));
      expect(withCandidate.executionId).not.toBe(withPin.executionId);
      const stored = yield* storedOfJob(second.jobId);
      expect(precedentsOf(eventIn(stored, withCandidate.executionId, "RunStarted", "decide/student"))).toEqual([
        { precedentId: candidate.precedentId, precedent: candidate.precedent },
      ]);
      expect(precedentsOf(eventIn(stored, withPin.executionId, "RunStarted", "decide/student"))).toEqual([
        { precedentId: pinned.precedentId, precedent: pinned.precedent },
      ]);
      const ended = eventIn(stored, withCandidate.executionId, "ReplayEnded");
      expect(ended).toMatchObject({ distillationId, result: "accept" });
      expect(ended !== undefined && "promotionId" in ended).toBe(false);
    }).pipe(Effect.provide(envFor([first, second], { precedents: [pinned, candidate] })));
  });

  it.effect("REQ-186: the same replay started twice is one execution with one ReplayEnded", () => {
    const [first, second] = seenPair();
    const payload = payloadOf(second, NAMED);
    return Effect.gen(function* () {
      yield* walkAll([first, second]);
      const one = yield* runReplay(replay, payload);
      const runsBefore = count(ofExecution(yield* storedOfJob(second.jobId), one.executionId), "RunStarted");
      const two = yield* runReplay(replay, payload);
      expect(two.executionId).toBe(one.executionId);
      expect(two.result).toBe(one.result);
      const stored = yield* storedOfJob(second.jobId);
      expect(count(stored, "ReplayEnded")).toBe(1);
      expect(count(ofExecution(stored, one.executionId), "RunStarted")).toBe(runsBefore);
    }).pipe(Effect.provide(envFor([first, second])));
  });

  it.effect("INV-5: the replay executed again on a second engine build stores no second ReplayEnded", () => {
    const [first, second] = seenPair();
    const payload = payloadOf(second, NAMED);
    return Effect.gen(function* () {
      const firstBuild = yield* Effect.gen(function* () {
        yield* walkAll([first, second]);
        return yield* runReplay(replay, payload);
      }).pipe(Effect.provide(envFor([first, second])));
      const runsBefore = count(
        ofExecution(yield* storedOfJob(second.jobId).pipe(Effect.provide(envFor([]))), firstBuild.executionId),
        "RunStarted",
      );
      // A second build: no stored step result, every step body runs again against the record.
      const secondBuild = yield* runReplay(replay, payload).pipe(Effect.provide(envFor([first, second])));
      expect(secondBuild.executionId).toBe(firstBuild.executionId);
      expect(secondBuild.result).toBe("accept");
      const stored = yield* storedOfJob(second.jobId).pipe(Effect.provide(envFor([])));
      expect(count(stored, "ReplayEnded")).toBe(1);
      expect(count(ofExecution(stored, firstBuild.executionId), "RunStarted")).toBe(runsBefore);
      expect(count(stored, "DecisionIssued")).toBe(1);
    });
  });
});
