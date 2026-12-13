import { describe, expect, it } from "@effect/vitest";
import { defineCron } from "@kernel/durable/defineCron";
import { ShardingTestLive } from "@kernel/durable/testing";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";

/**
 * `ShardingTestLive` (story 67): the in-memory `Sharding` that tests outside this package run a real cron on. A cron
 * defined through `defineCron` ticks on it as `TestClock` moves in 100 ms steps.
 */
describe("ShardingTestLive", () => {
  it.effect("runs a defineCron cron's ticks under TestClock", () => {
    let ticks = 0;
    const cron = defineCron({
      name: "sharding-test-live-every-second",
      cron: "* * * * * *",
      execute: Effect.sync(() => {
        ticks += 1;
      }),
    });
    return Effect.gen(function* () {
      for (let i = 0; i < 30; i++) yield* TestClock.adjust(100);
      expect(ticks).toBeGreaterThanOrEqual(2);
    }).pipe(Effect.provide(cron.pipe(Layer.provide(ShardingTestLive))));
  });
});
