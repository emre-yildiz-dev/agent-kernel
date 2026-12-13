import "./lifeline.js";
import { BunRuntime } from "@effect/platform-bun";
import { ClusterConfig } from "@kernel/config/ClusterConfig";
import { DbConfig } from "@kernel/config/DbConfig";
import { WorkflowClientLive } from "@kernel/durable/Client";
import { Duration, Effect, Layer, Option } from "effect";
import { TwoSteps } from "./workflows.js";

/**
 * The server's half, as a process: `WorkflowClientLive`, which stores and reads but never executes.
 *
 *   bun client.ts two-steps <id> <timeoutMillis>   start TwoSteps once, then poll until it completes
 *   bun client.ts twice <id> <timeoutMillis>       start TwoSteps twice with one key, then poll
 *
 * It imports the workflow's DEFINITION only, never a body: the server's position.
 *
 * Prints `EXECUTED <executionId>` after each start, `POLLED <tag>` after the first poll (`none` when there is no
 * result yet), then `RESULT ok:<id>`, `RESULT failure:<tags>` (each reason's kind and, for a `Fail`, the error's
 * `_tag`; never a cause), or `RESULT timeout:<last state>`. It polls every 100 ms and exits 0 either way.
 */
console.log(`FIXTURE client pid=${process.pid}`);

const [command, id, timeout] = process.argv.slice(2);
const timeoutMillis = Number(timeout ?? "55000");
const out = (line: string) => Effect.sync(() => console.log(line));

/** A reason's kind; for a `Fail`, the error's `_tag` too. Never a message, never a field. */
const describeReason = (reason: { readonly _tag: string; readonly error?: unknown }): string => {
  if (reason._tag !== "Fail") return reason._tag;
  const error = reason.error;
  const tag =
    typeof error === "object" && error !== null && typeof (error as { _tag?: unknown })._tag === "string"
      ? (error as { _tag: string })._tag
      : "?";
  return `Fail(${tag})`;
};

const awaitResult = (executionId: string) =>
  Effect.gen(function* () {
    const started = Date.now();
    let last = "none";
    let first = true;
    while (Date.now() - started < timeoutMillis) {
      const polled = yield* TwoSteps.poll(executionId);
      last = Option.isSome(polled) ? polled.value._tag : "none";
      if (first) {
        first = false;
        yield* out(`POLLED ${last}`);
      }
      if (Option.isSome(polled) && polled.value._tag === "Complete") {
        const exit = polled.value.exit;
        if (exit._tag === "Success") return yield* out(`RESULT ${exit.value}`);
        return yield* out(`RESULT failure:${exit.cause.reasons.map(describeReason).join(",")}`);
      }
      yield* Effect.sleep(Duration.millis(100));
    }
    return yield* out(`RESULT timeout:${last}`);
  });

const program = Effect.gen(function* () {
  if (id === undefined) return yield* Effect.die(new Error(`client.ts ${command}: missing <id>`));
  switch (command) {
    case "two-steps": {
      const executionId = yield* TwoSteps.execute({ id }, { discard: true });
      yield* out(`EXECUTED ${executionId}`);
      return yield* awaitResult(executionId);
    }
    case "twice": {
      const first = yield* TwoSteps.execute({ id }, { discard: true });
      yield* out(`EXECUTED ${first}`);
      const second = yield* TwoSteps.execute({ id }, { discard: true });
      yield* out(`EXECUTED ${second}`);
      return yield* awaitResult(first);
    }
    default:
      return yield* Effect.die(new Error(`client.ts: unknown command ${command}`));
  }
});

program.pipe(
  Effect.provide(WorkflowClientLive.pipe(Layer.provide(Layer.mergeAll(ClusterConfig.layer, DbConfig.layer)))),
  BunRuntime.runMain,
);
