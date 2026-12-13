import { describe, expect, it } from "@effect/vitest";
import { cronTick, defineCron } from "@kernel/durable/defineCron";
import { ATTR_FAILURE_REASON } from "@kernel/durable/seal";
import { everythingTheExporterShips, recordingTracing } from "@kernel/observability/spans/spanRecorder";
import { Cause, Cron, DateTime, Effect, Exit, Layer, Logger, Metric, Schema } from "effect";
import {
  ClusterCron,
  MessageStorage,
  RunnerHealth,
  RunnerStorage,
  Runners,
  Sharding,
  ShardingConfig,
} from "effect/cluster";
import { TestClock } from "effect/testing";
import { FakeDriverError, SECRET } from "./support/plantedSecret.js";
import { sealedFailures } from "./support/sealedCount.js";

/**
 * `defineCron`'s tick (REQ-048), alone through `cronTick` and inside a real `ClusterCron` on an in-memory cluster
 * driven by `TestClock` (a 100 ms poll interval, as upstream's own `ClusterCron` tests use; a `* * * * * *` cron
 * then ticks once per ten adjustments).
 *
 * Logs are captured through `Logger.formatLogFmt`, which RENDERS a log's cause with `Cause.pretty`: the strictest
 * sink there is. A capture that ignored the cause could not go red on `ClusterCron`'s own warning, which is where an
 * unsealed tick's text goes. The raw `ClusterCron.make` control proves it does.
 */

class SecretRejected extends Schema.TaggedError<SecretRejected>()("SecretRejected", { detail: Schema.String }) {}

let crons = 0;
const freshName = (label: string) => `cron-test-${label}-${++crons}`;

const inMemorySharding = (entityMessagePollInterval: number) =>
  Sharding.layer.pipe(
    Layer.provideMerge(Runners.layerNoop),
    Layer.provideMerge(MessageStorage.layerMemory),
    Layer.provide([RunnerStorage.layerMemory, RunnerHealth.layerNoop]),
    Layer.provide(ShardingConfig.layer({ entityMessagePollInterval })),
  );

/** A logger that renders each line as logfmt into `lines`. */
const capturing = () => {
  const lines: Array<string> = [];
  const layer = Logger.layer([
    Logger.map(Logger.formatLogFmt, (line) => {
      lines.push(line);
    }),
  ]);
  return { lines, layer };
};

/**
 * Builds `cron` on an in-memory cluster, advances the test clock `seconds` seconds, and returns every log line and
 * every exported span (the redacting processor on).
 */
const runFor = (cron: Layer.Layer<never, never, Sharding.Sharding>, seconds: number) =>
  Effect.gen(function* () {
    const capture = capturing();
    const tracing = recordingTracing(true);
    yield* Effect.gen(function* () {
      for (let i = 0; i < seconds * 10; i++) yield* TestClock.adjust(100);
    }).pipe(
      Effect.provide(
        cron.pipe(Layer.provide(inMemorySharding(100)), Layer.provide(Layer.mergeAll(capture.layer, tracing.layer))),
      ),
    );
    return { lines: capture.lines, spans: tracing.exported() };
  });

const dies = () => Effect.die(new FakeDriverError(SECRET));

describe("a cron tick, alone", () => {
  it.effect("a tick that fails or dies succeeds; its span ends Fail(CronFailed); logs and spans hold no secret", () =>
    Effect.gen(function* () {
      for (const [label, body, reason] of [
        ["fails", Effect.fail(new SecretRejected({ detail: SECRET })), "SecretRejected"],
        ["dies", dies(), "FakeDriverError"],
        [
          "throws",
          Effect.sync(() => {
            throw new FakeDriverError(SECRET);
          }),
          "FakeDriverError",
        ],
      ] as const) {
        const name = freshName(label);
        const tracing = recordingTracing(true);
        const capture = capturing();
        const before = (yield* sealedFailures).count("cron", reason);

        const exit = yield* Effect.exit(cronTick(name, "2026-12-12T00:00:00.000Z")(body)).pipe(
          Effect.provide(Layer.mergeAll(tracing.layer, capture.layer)),
        );
        expect(exit, label).toEqual(Exit.void);

        const span = tracing.exported().find((s) => s.name === `Cron.${name}`);
        expect(span, `${label}: the Cron span was exported`).toBeDefined();
        expect(span?.statusCode, label).toBe(2);
        expect(span?.events.find((event) => event.name === "exception")?.attributes["exception.type"], label).toBe(
          "CronFailed",
        );
        expect(span?.attributes[ATTR_FAILURE_REASON], label).toBe(reason);
        expect(span?.attributes.cron, label).toBe(name);
        for (const s of tracing.exported()) expect(everythingTheExporterShips(s), label).not.toContain(SECRET);

        expect(capture.lines, label).toHaveLength(1);
        expect(capture.lines[0], label).toContain("cron tick failed");
        expect(capture.lines[0], label).toContain(`cron=${name}`);
        expect(capture.lines[0], label).toContain("exception.type=CronFailed");
        expect(capture.lines.join("\n"), label).not.toContain(SECRET);

        expect((yield* sealedFailures).count("cron", reason) - before, label).toBe(1);
      }
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
  );

  it.effect("re-raises an interrupt, and counts it as nothing", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(cronTick(freshName("interrupted"), "t1")(Effect.interrupt));
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect((yield* sealedFailures).labels).toBe("[]");
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
  );

  it.effect("a failure that comes with an interrupt is logged by its tag, and the tick ends interrupted", () =>
    Effect.gen(function* () {
      const capture = capturing();
      const name = freshName("mixed");
      const mixed = Cause.combine(Cause.die(new FakeDriverError(SECRET)), Cause.interrupt(7));
      const exit = yield* Effect.exit(cronTick(name, "t1")(Effect.failCause(mixed))).pipe(
        Effect.provide(capture.layer),
      );
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(capture.lines).toHaveLength(1);
      expect(capture.lines[0]).toContain(`cron=${name}`);
      expect(capture.lines[0]).toContain("exception.type=CronFailed");
      expect(capture.lines.join("\n")).not.toContain(SECRET);
      expect((yield* sealedFailures).count("cron", "FakeDriverError")).toBe(1);
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
  );

  it.effect("a tick that succeeds logs nothing and counts nothing", () =>
    Effect.gen(function* () {
      const capture = capturing();
      const exit = yield* Effect.exit(cronTick(freshName("ok"), "t1")(Effect.void)).pipe(Effect.provide(capture.layer));
      expect(exit).toEqual(Exit.void);
      expect(capture.lines).toEqual([]);
      expect((yield* sealedFailures).labels).toBe("[]");
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
  );
});

describe("defineCron, inside a real ClusterCron on in-memory sharding", () => {
  it.effect("a dying tick logs the cron's name and the tag, never the message, and never ClusterCron's warning", () =>
    Effect.gen(function* () {
      const name = freshName("dies");
      const { lines, spans } = yield* runFor(defineCron({ name, cron: "* * * * * *", execute: dies() }), 3);

      // Each tick's span ends with the tag and carries nothing of the message.
      const tickSpans = spans.filter((span) => span.name === `Cron.${name}`);
      expect(tickSpans.length).toBeGreaterThanOrEqual(2);
      for (const span of tickSpans) {
        expect(span.events.find((event) => event.name === "exception")?.attributes["exception.type"]).toBe(
          "CronFailed",
        );
        expect(span.attributes[ATTR_FAILURE_REASON]).toBe("FakeDriverError");
      }
      for (const span of spans) expect(everythingTheExporterShips(span), span.name).not.toContain(SECRET);

      const ours = lines.filter((line) => line.includes("cron tick failed") && line.includes(`cron=${name}`));
      expect(ours.length).toBeGreaterThanOrEqual(2);
      for (const line of ours) expect(line).toContain("exception.type=CronFailed");
      expect(lines.join("\n")).not.toContain(SECRET);
      // The tick never failed, so ClusterCron's own warning, the line that carries a failed tick's cause, was never
      // written.
      expect(lines.filter((line) => line.includes("level=WARN"))).toEqual([]);

      // CONTROL: raw `ClusterCron.make` over the same body logs the secret, getter and cause chain, through
      // ClusterCron's warning with the cause in its cause slot.
      const raw = yield* runFor(
        ClusterCron.make({ name: `${name}-raw`, cron: Cron.parseUnsafe("* * * * * *", "UTC"), execute: dies() }),
        3,
      );
      expect(raw.lines.join("\n")).toContain(`${SECRET}/getter`);
      expect(raw.lines.join("\n")).toContain(`${SECRET}/cause`);
    }),
  );

  it.effect("a finalizer that dies is sealed like the body: ClusterCron closes its scope outside the tick", () =>
    Effect.gen(function* () {
      const name = freshName("finalizer");
      const { lines } = yield* runFor(
        defineCron({
          name,
          cron: "* * * * * *",
          execute: Effect.andThen(
            Effect.addFinalizer(() => Effect.die(new FakeDriverError(SECRET))),
            Effect.void,
          ),
        }),
        3,
      );
      expect(lines.filter((line) => line.includes(`cron=${name}`)).length).toBeGreaterThanOrEqual(2);
      expect(lines.join("\n")).not.toContain(SECRET);
      expect(lines.filter((line) => line.includes("level=WARN"))).toEqual([]);
      expect((yield* sealedFailures).count("cron", "FakeDriverError")).toBeGreaterThanOrEqual(2);
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
  );

  it.effect("an execute given as a function receives each tick's scheduled time; one that throws is sealed", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
      yield* runFor(
        defineCron({
          name: freshName("scheduled"),
          cron: "* * * * * *",
          execute: (scheduledAt) => Effect.sync(() => void seen.push(DateTime.formatIso(scheduledAt))),
        }),
        3,
      );
      expect(seen.length).toBeGreaterThanOrEqual(2);
      expect(seen.every((iso) => Date.parse(iso) % 1000 === 0)).toBe(true);

      const name = freshName("function-throws");
      const { lines } = yield* runFor(
        defineCron({
          name,
          cron: "* * * * * *",
          execute: () => {
            throw new FakeDriverError(SECRET);
          },
        }),
        3,
      );
      expect(lines.filter((line) => line.includes(`cron=${name}`)).length).toBeGreaterThanOrEqual(2);
      expect(lines.join("\n")).not.toContain(SECRET);
      expect(lines.filter((line) => line.includes("level=WARN"))).toEqual([]);
    }),
  );
});

describe("defineCron refuses at definition", () => {
  it("a second cron of the same name: both would register one ClusterCron entity", () => {
    const name = freshName("twice");
    defineCron({ name, cron: "0 3 * * *", execute: Effect.void });
    expect(() => defineCron({ name, cron: "0 4 * * *", execute: Effect.void })).toThrow(/already defined/);
  });

  it("an expression that is not a cron, at definition rather than at the first tick", () => {
    expect(() => defineCron({ name: freshName("bad"), cron: "every five minutes", execute: Effect.void })).toThrow(
      /not a cron expression/,
    );
  });
});
