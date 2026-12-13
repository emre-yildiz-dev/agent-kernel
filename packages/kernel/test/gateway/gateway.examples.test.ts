/**
 * Examples are the decider's (story 48, REQ-509, AD-11). A unit test: Record is a test-local double that keeps the
 * appended events in memory, with `Settings.fixed` on a version that carries two pairs, `PriceLists.fixed`, the stub
 * pack and the capturing provider of `doubles.ts`. An extraction run at the student level, requested as the walk's
 * extract step requests it, gets no example turn although its version holds pairs; a student decision run handed the
 * pairs gets them (control).
 */
import { describe, expect, it } from "@effect/vitest";
import { Db, type DbShape } from "@kernel/db/Db";
import { EventId, ImageId, JobId, PolicyVersionId, PriceListVersionId } from "@kernel/domain/ids";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { Gateway, gatewayOf } from "@kernel/kernel/gateway/Gateway";
import { PriceLists } from "@kernel/kernel/gateway/priceList";
import { packLayer } from "@kernel/kernel/pack";
import type { PackEvent, StoredEvent } from "@kernel/kernel/record/projection";
import { Record, type RecordShape } from "@kernel/kernel/record/Record";
import { type BundleVersion, Settings } from "@kernel/kernel/settings/Settings";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { DateTime, Effect, Layer, Option } from "effect";
import type { Prompt } from "effect/ai";
import { capturingProvider } from "./doubles.js";

type Stub = typeof stubPack;

/** A Record double: every append is stored in memory and answered as appended; no image is stored. */
const recordDouble = () => {
  const stored: Array<StoredEvent> = [];
  const shape: RecordShape = {
    append: (input) =>
      Effect.sync(() => {
        const event = input.event as PackEvent;
        const row: StoredEvent = {
          id: EventId.make(Bun.randomUUIDv7()),
          position: stored.length + 1,
          type: event._tag,
          jobId: input.jobId ?? null,
          executionId: input.key?.executionId ?? null,
          stepName: input.key?.stepName ?? null,
          callId: (event as { readonly callId?: string }).callId ?? null,
          workingDay: WorkingDay.make(3),
          recordedAt: DateTime.makeUnsafe(0),
          event,
        };
        stored.push(row);
        return { stored: row, appended: true };
      }),
    appendOutcome: () => Effect.die("this test appends no outcome"),
    eventsOfJob: (jobId) => Effect.sync(() => stored.filter((row) => row.jobId === jobId)),
    storeImage: () => Effect.die("this test stores no image"),
    readImage: () => Effect.succeed(Option.none()),
    rebuild: Effect.void,
  };
  return Layer.succeed(Record, Record.of(shape));
};

/** A `Db` the gateway never reads: the daily cap's sum runs for non-scripted references only. */
const untouchedDb = Layer.succeed(
  Db,
  new Proxy({} as DbShape, {
    get: (_target, property) => {
      throw new Error(`this test's Db is never read (${String(property)})`);
    },
  }),
);

const jobId = JobId.make("01937a00-0000-7000-8000-0000000000e1");
const policyVersionId = PolicyVersionId.make(stubPolicyVersion.policyVersionId);

const pairs = [1, 2].map((size) => {
  const exampleJob = JobId.make(`01937a00-0000-7000-8000-0000000000e${size + 1}`);
  return {
    jobId: exampleJob,
    input: { jobId: exampleJob, topic: "books", size, policyVersionId, precedentIds: [], budgetLimit: 1_000 },
    proposal: { outcome: "yes" as const, ruleId: "r1", reason: `Example ${size}.`, confidence: 0.8 },
  };
}) as unknown as NonNullable<BundleVersion<Stub>["pairs"]>;

const bundle: BundleVersion<Stub> = {
  ...stubBundleVersion,
  bundle: { ...stubBundleVersion.bundle, examples: pairs.map((p) => ({ jobId: p.jobId, answer: "yes" as const })) },
  pairs,
};

const roles = (options: { readonly prompt: Prompt.Prompt }) => options.prompt.content.map((m) => m.role);

const envWith = (slot: ReturnType<typeof capturingProvider>["slot"]) =>
  Gateway.layer({ mode: "simulation", scripted: slot }).pipe(
    Layer.provide(
      Layer.mergeAll(
        recordDouble(),
        Settings.fixed({ bundle, policy: stubPolicyVersion, models: stubModels }),
        PriceLists.fixed({
          priceListVersionId: PriceListVersionId.make("01937a00-0000-7000-8000-0000000000e9"),
          prices: [],
        }),
        packLayer(stubPack),
        untouchedDb,
      ),
    ),
  );

const base = {
  level: "student" as const,
  purpose: "live" as const,
  subject: { _tag: "Job" as const, jobId },
  bundleVersionId: bundle.bundleVersionId,
};

describe("examples are the decider's (REQ-509)", () => {
  it.effect("a student extraction run gets no example turn under a version with pairs", () => {
    const double = capturingProvider();
    return Effect.gen(function* () {
      const gateway = yield* gatewayOf<Stub>();
      const result = yield* gateway.run({
        ...base,
        identity: "extraction",
        step: "extract/student",
        input: { jobId, imageId: ImageId.make("a".repeat(64)), budgetLimit: 50_000 },
      });
      expect(result.ending._tag).toBe("Proposed");
      expect(double.captured.language.map(roles)).toEqual([["system", "user"]]);
    }).pipe(Effect.provide(envWith(double.slot)));
  });

  it.effect("control: a student decision run handed the pairs gets them as example turns", () => {
    const double = capturingProvider({
      generateText: () =>
        Effect.succeed([
          { type: "text", text: JSON.stringify({ outcome: "yes", ruleId: "r1", reason: "Books.", confidence: 0.9 }) },
          { type: "finish", reason: "stop", usage: { inputTokens: { total: 50 }, outputTokens: { total: 9 } } },
        ]),
    });
    return Effect.gen(function* () {
      const gateway = yield* gatewayOf<Stub>();
      yield* gateway.run({
        ...base,
        identity: "decision",
        step: "decide/student",
        input: { jobId, topic: "books", size: 3, policyVersionId, precedentIds: [], budgetLimit: 50_000 },
        examples: pairs.map(({ input, proposal }) => ({ input, proposal })),
      });
      expect(double.captured.language.map(roles)).toEqual([
        ["system", "user", "assistant", "user", "assistant", "user"],
      ]);
    }).pipe(Effect.provide(envWith(double.slot)));
  });
});
