import { describe, expect, it } from "@effect/vitest";
import { defineWorkflow } from "@kernel/durable/defineWorkflow";
import { defineApproval, durableSleep } from "@kernel/durable/durable";
import { ClusterCallFailed } from "@kernel/durable/errors";
import { WorkflowTestLive } from "@kernel/durable/testing";
import { Cause, Effect, Exit, Fiber, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { SECRET } from "./support/plantedSecret.js";

/**
 * REQ-052 and REQ-058.
 *
 * REQ-052: a durable sleep on the in-memory engine is driven by `TestClock`, with no real waiting, on both sides of
 * the 60 s in-memory threshold. Below it the sleep is an activity around `Effect.sleep`; above it the engine
 * schedules a clock and the execution suspends until the clock resumes it.
 *
 * The engine and the handler are provided INSIDE each `it.effect` body, around the effect that drives the clock:
 * the arrangement these tests pin.
 */

let names = 0;
const fresh = (label: string) => `durable-test/${label}-${++names}@1`;
const Payload = { id: Schema.String } as const;

/** Lets every fiber that can run, run. */
const settle = Effect.gen(function* () {
  for (let i = 0; i < 100; i++) yield* Effect.yieldNow;
});

describe("durableSleep on the in-memory engine", () => {
  it.effect("a 5 s sleep resumes at 5 s, and a one-hour sleep suspends the execution until the full hour", () =>
    Effect.gen(function* () {
      const marks: Array<string> = [];
      const Sleeper = defineWorkflow({
        name: fresh("sleeper"),
        payload: Payload,
        idempotencyKey: ({ id }) => id,
        success: Schema.String,
      });
      const SleeperLive = Sleeper.layer(() =>
        Effect.gen(function* () {
          yield* durableSleep({ name: "short", duration: "5 seconds" });
          marks.push("after short");
          yield* durableSleep({ name: "long", duration: "1 hour" });
          marks.push("after long");
          return "woke";
        }),
      );

      yield* Effect.gen(function* () {
        const caller = yield* Effect.forkChild(Sleeper.execute({ id: "a" }));
        const executionId = yield* Sleeper.executionId({ id: "a" });
        yield* settle;
        expect(marks).toEqual([]);

        // Under the threshold: not resumed at 4 s, resumed at 5 s.
        yield* TestClock.adjust("4 seconds");
        yield* settle;
        expect(marks, "the short sleep ended early").toEqual([]);
        yield* TestClock.adjust("1 second");
        yield* settle;
        expect(marks).toEqual(["after short"]);

        // Over the threshold: suspended after 59 minutes, complete after the full hour.
        yield* TestClock.adjust("59 minutes");
        yield* settle;
        expect(marks, "the long sleep ended early").toEqual(["after short"]);
        const suspended = yield* Sleeper.poll(executionId);
        expect(Option.isSome(suspended) && suspended.value._tag).toBe("Suspended");

        yield* TestClock.adjust("1 minute");
        expect(yield* Fiber.join(caller)).toBe("woke");
        // The clock resumed the execution by replaying its body: the short sleep's stored result was returned
        // without a second wait, but code outside a step ran again.
        expect(marks).toEqual(["after short", "after short", "after long"]);
      }).pipe(Effect.provide(SleeperLive.pipe(Layer.provideMerge(WorkflowTestLive))));
    }),
  );

  it.effect("an execution started with discard: true is polled to completion past a one-hour sleep", () =>
    Effect.gen(function* () {
      const Sleeper = defineWorkflow({
        name: fresh("discarded"),
        payload: Payload,
        idempotencyKey: ({ id }) => id,
        success: Schema.String,
      });
      const SleeperLive = Sleeper.layer(({ id }) =>
        Effect.as(durableSleep({ name: "long", duration: "1 hour" }), `woke:${id}`),
      );

      yield* Effect.gen(function* () {
        const executionId = yield* Sleeper.execute({ id: "b" }, { discard: true });
        expect(executionId).toBe(yield* Sleeper.executionId({ id: "b" }));
        yield* settle;
        const waiting = yield* Sleeper.poll(executionId);
        expect(Option.isSome(waiting) && waiting.value._tag).toBe("Suspended");

        yield* TestClock.adjust("59 minutes");
        yield* settle;
        const stillWaiting = yield* Sleeper.poll(executionId);
        expect(Option.isSome(stillWaiting) && stillWaiting.value._tag).toBe("Suspended");

        yield* TestClock.adjust("1 minute");
        let result = yield* Sleeper.poll(executionId);
        for (let i = 0; i < 500 && !(Option.isSome(result) && result.value._tag === "Complete"); i++) {
          yield* Effect.yieldNow;
          result = yield* Sleeper.poll(executionId);
        }
        expect(Option.isSome(result) && result.value._tag === "Complete" && result.value.exit).toEqual(
          Exit.succeed("woke:b"),
        );
      }).pipe(Effect.provide(SleeperLive.pipe(Layer.provideMerge(WorkflowTestLive))));
    }),
  );
});

/**
 * REQ-058: an approval carries a review id and nothing else. The waiting execution resumes holding exactly that id.
 * An id that is not a UUID v7 dies as `ClusterCallFailed`, nothing is stored, and the execution stays Suspended.
 */
describe("defineApproval, completed with a review id", () => {
  /** A UUID v7: version nibble 7, variant bits 10. */
  const REVIEW_ID = "01890a5d-ac96-7b4b-bcce-b302099a8057";

  it.effect("the waiting execution resumes holding exactly the review id; a non-UUID id is refused", () =>
    Effect.gen(function* () {
      const Signed = defineApproval({ name: "signed" });
      const Waits = defineWorkflow({
        name: fresh("waits"),
        payload: Payload,
        idempotencyKey: ({ id }) => id,
        success: Schema.String,
      });

      yield* Effect.gen(function* () {
        const executionId = yield* Waits.execute({ id: "r" }, { discard: true });
        yield* settle;
        const waiting = yield* Waits.poll(executionId);
        expect(Option.isSome(waiting) && waiting.value._tag).toBe("Suspended");

        // A refused id: one Die(ClusterCallFailed), nothing of the value, and the execution is still waiting.
        const refused = yield* Effect.exit(
          Signed.complete({ workflow: Waits, executionId, reviewId: `not-a-uuid ${SECRET}` }),
        );
        expect(Exit.isFailure(refused) && refused.cause.reasons.map((reason) => reason._tag)).toEqual(["Die"]);
        expect(Exit.isFailure(refused) && (refused.cause.reasons[0] as Cause.Die).defect).toBeInstanceOf(
          ClusterCallFailed,
        );
        expect(Exit.isFailure(refused) && Cause.pretty(refused.cause)).not.toContain(SECRET);
        yield* settle;
        const stillWaiting = yield* Waits.poll(executionId);
        expect(Option.isSome(stillWaiting) && stillWaiting.value._tag).toBe("Suspended");

        yield* Signed.complete({ workflow: Waits, executionId, reviewId: REVIEW_ID });
        let result = yield* Waits.poll(executionId);
        for (let i = 0; i < 500 && !(Option.isSome(result) && result.value._tag === "Complete"); i++) {
          yield* Effect.yieldNow;
          result = yield* Waits.poll(executionId);
        }
        expect(Option.isSome(result) && result.value._tag === "Complete" && result.value.exit).toEqual(
          Exit.succeed(REVIEW_ID),
        );
      }).pipe(Effect.provide(Waits.layer(() => Signed.await).pipe(Layer.provideMerge(WorkflowTestLive))));
    }),
  );
});
