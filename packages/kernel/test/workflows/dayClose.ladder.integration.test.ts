/**
 * The day close over the real ladder (story 48 beside story 39): `day-close@1` reads its earned kinds from
 * `Ladder.layer`, the ladder projection that the real Record keeps from the ladder events, not from a fake. A
 * `PromotionSigned` earns a kind, so its solo student acceptance is drawn in the solo stratum and `QueueDrawn` records the
 * kind as earned; after a `KindDemoted` the next day's draw records it no more. The ladder events are appended through
 * the test helpers of `ladderEvents.ts`. The stub pack's acceptance is "no".
 */
import { expect, layer } from "@effect/vitest";
import { Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { WorkflowTestLive } from "@kernel/durable/testing";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Ladder } from "@kernel/kernel/ladder/Ladder";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { Settings } from "@kernel/kernel/settings/Settings";
import { dayCloseLayer } from "@kernel/kernel/workflows/day-close/dayClose";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { Effect, Layer } from "effect";
import { demoteKind, signPromotion } from "../settings/ladderEvents.js";
import { closeDay, decidedJob, drawsOf, sampledWhole } from "./dayCloseSupport.js";

const kind = Kind.make("special/r1");

/** `closeEnv` with the real `Ladder.layer` in place of the fake: the services on a Calendar fixed on `day`. */
const ladderEnv = (day: number) => {
  // Simulation mode: the close reads the mode to find the earlier ended days (story 93).
  const base = Layer.mergeAll(
    Calendar.fixed(WorkingDay.make(day), { mode: "simulation", anchorDate: "2026-12-07" }),
    packLayer(stubPack),
  );
  const services = Layer.mergeAll(
    Record.layer,
    Settings.fixed({
      bundle: stubBundleVersion,
      policy: stubPolicyVersion,
      models: stubModels,
      values: sampledWhole(),
    }),
    Ladder.layer,
  ).pipe(Layer.provideMerge(base));
  return dayCloseLayer.pipe(Layer.provideMerge(WorkflowTestLive), Layer.provideMerge(services));
};

layer(freshDatabaseLayer("day_close_ladder"), { timeout: 120_000 })(
  "The day close over Ladder.layer (story 48)",
  (it) => {
    it.effect("a signed kind is earned in the draw; after its demotion the next day's draw does not earn it", () =>
      Effect.gen(function* () {
        const day = 30;
        const solo = yield* Effect.gen(function* () {
          yield* signPromotion(stubBundleVersion.bundleVersionId, [kind]);
          return yield* decidedJob({ outcome: "no", level: "student", kind });
        }).pipe(Effect.provide(ladderEnv(day)));

        yield* closeDay(day).pipe(Effect.provide(ladderEnv(day + 1)));
        const [first] = yield* drawsOf(day);
        expect(first?.drawn.inputs.earnedKinds).toEqual([kind]);
        expect(first?.drawn.items.filter((item) => item.stratum === "solo").map((item) => item.jobId)).toEqual([
          solo.jobId,
        ]);

        yield* Effect.gen(function* () {
          yield* demoteKind(stubBundleVersion.bundleVersionId, kind);
          yield* decidedJob({ outcome: "no", level: "student", kind });
        }).pipe(Effect.provide(ladderEnv(day + 1)));

        yield* closeDay(day + 1).pipe(Effect.provide(ladderEnv(day + 2)));
        const [next] = yield* drawsOf(day + 1);
        expect(next).toBeDefined();
        expect(next?.drawn.inputs.earnedKinds).toEqual([]);
        expect(next?.drawn.items.filter((item) => item.stratum === "solo")).toEqual([]);
      }),
    );
  },
);
