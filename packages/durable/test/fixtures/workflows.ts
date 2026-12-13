import { defineStep } from "@kernel/durable/defineStep";
import { defineWorkflow } from "@kernel/durable/defineWorkflow";
import { Duration, Effect, Schema } from "effect";

/**
 * The workflow the two-process tests start and execute, defined through `@kernel/durable` as production code is.
 * `client.ts` imports the DEFINITION only (the server's position); `runner.ts` registers the body (the worker's).
 *
 * Every marker line carries the execution's id from the payload, so a test reads only its own execution's lines.
 * The payload is an id and nothing else.
 */

const mark = (line: string) => Effect.sync(() => console.log(line));

/** Two steps; B sleeps. Prints `STEP-A <id>`, `STEP-B-START <id>`, `STEP-B-END <id>`; returns `ok:<id>`. */
export const TwoSteps = defineWorkflow({
  name: "cluster-fixture/two-steps@1",
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
});

/** The body of `TwoSteps`, with step B sleeping `stepSleepMillis`: long enough to kill a runner inside it. */
export const twoStepsLayer = (stepSleepMillis: number) =>
  TwoSteps.layer(({ id }) =>
    Effect.gen(function* () {
      yield* defineStep({ name: "a", execute: mark(`STEP-A ${id}`) });
      yield* defineStep({
        name: "b",
        execute: Effect.gen(function* () {
          yield* mark(`STEP-B-START ${id}`);
          yield* Effect.sleep(Duration.millis(stepSleepMillis));
          yield* mark(`STEP-B-END ${id}`);
        }),
      });
      return `ok:${id}`;
    }),
  );
