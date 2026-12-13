/**
 * WHAT THE KERNEL'S LOGGER EMITS FOR A LOG LINE THAT CARRIES A CAUSE (REQ-045), the half of the telemetry a span
 * processor cannot reach.
 *
 * `effect/cluster` logs its own failures with the cause in the log's cause slot (`Effect.log*` pulls any `Cause`
 * argument out of the message). The calls that can carry a storage failure, a `PersistenceError` whose `cause`
 * holds the raw `SqlError`, have three shapes, all reproduced here (paths under `effect/src/`):
 *
 * | Shape | Upstream |
 * |---|---|
 * | message + cause, object annotations | `Effect.logError("Defect in entity, restarting", cause)` annotated `module`, `address`, `runner` (`cluster/internal/entityManager.ts`) |
 * | cause alone, no message | `Effect.tapCause(Effect.logWarning)` on a failed cron tick, annotated `module`, `name`, `dateTime` (`cluster/ClusterCron.ts`) |
 * | message + a FAIL cause | `Effect.logWarning("Could not read messages from storage", cause)` (`cluster/Sharding.ts`) |
 *
 * The logger is `makeLoggerLayer` over a real `LoggerProvider` with an in-memory exporter: the function
 * `makeObservabilityLayer` calls, one exporter over. Three things are pinned, each with a control:
 *
 * 1. The exported record carries the message, the annotations and `exception.type`, and nothing of the cause's
 *    text. Control: Effect's default logger, handed the same call, prints the planted value.
 * 2. Nothing reaches the console: `Logger.layer` replaces the logger set. Control: without the layer, the same
 *    call writes the planted value to the console.
 * 3. No span event is added: `tracerLogger` goes with the default set. Control: without the layer, the event's
 *    `effect.cause` holds the planted value.
 *
 * And upstream's own `ClusterCron` warning, from a raw `ClusterCron.make` whose body dies with the storage failure
 * on an in-memory cluster, reaches the real logger as a record with no cause text.
 *
 * NOT COVERED: a failure that escapes the process's main fiber. `runMain`'s error report runs outside the layer
 * that installs this logger, so a boot failure goes through Effect's default logger to the console.
 */

import { describe, expect, it, vi } from "@effect/vitest";
import { makeLoggerLayer } from "@kernel/observability/logger";
import { recordingTracing } from "@kernel/observability/spans/spanRecorder";
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { Cause, Cron, Effect, Layer, Logger } from "effect";
import {
  ClusterCron,
  ClusterError,
  MessageStorage,
  RunnerHealth,
  RunnerStorage,
  Runners,
  Sharding,
  ShardingConfig,
} from "effect/cluster";
import { SqlError, UnknownError } from "effect/sql/SqlError";
import { TestClock } from "effect/testing";

const PLANTED = "PLANTED-SECRET-7f3a-logger";
const PG_MESSAGE = `invalid input syntax for type uuid: "Workflow/Unit/Workflow/${PLANTED}/run/"`;
/** `errorTagOf` labels by `_tag` — the span's `exception.type` is the class name instead. */
const PERSISTENCE_ERROR = "PersistenceError";

/** A storage failure as `SqlMessageStorage` produces it — see `redactingSpanProcessor.test.ts`. */
const persistenceError = () =>
  new ClusterError.PersistenceError({
    cause: new SqlError({
      reason: new UnknownError({
        cause: Object.assign(new Error(PG_MESSAGE), { code: "22P02", severity: "ERROR" }),
        message: "PgConnection: Query failed",
        operation: "query",
      }),
    }),
  });

/** The three upstream call shapes, each with its own annotations. */
const upstreamShapes = {
  "entity restart (entityManager.ts)": Effect.logError(
    "Defect in entity, restarting",
    Cause.die(persistenceError()),
  ).pipe(
    Effect.annotateLogs({
      module: "EntityManager",
      address: { shardId: { group: "default", id: 7 }, entityType: "Workflow/Unit/Workflow", entityId: "exec-1" },
      runner: { host: "127.0.0.1", port: 34431 },
    }),
  ),
  "failed cron tick (ClusterCron.ts)": Effect.logWarning(Cause.die(persistenceError())).pipe(
    Effect.annotateLogs({ module: "effect/cluster/ClusterCron", name: "unit-cron", dateTime: "2026-12-05T00:00:00Z" }),
  ),
  "storage read (Sharding.ts)": Effect.logWarning(
    "Could not read messages from storage",
    Cause.fail(persistenceError()),
  ).pipe(Effect.annotateLogs({ module: "effect/cluster/Sharding" })),
} as const;

const realLogger = () => {
  const exporter = new InMemoryLogRecordExporter();
  // sdk-logs 3.x takes `{ exporter }`; a bare exporter here exports to `undefined` and fails silently.
  const provider = new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] });
  return {
    layer: makeLoggerLayer(provider),
    /** Flushed first, so a record whose export is still pending is not missed. */
    records: () =>
      Effect.promise(() => provider.forceFlush()).pipe(
        Effect.map(() =>
          exporter.getFinishedLogRecords().map((record) => ({
            body: record.body,
            severityText: record.severityText,
            attributes: { ...record.attributes },
          })),
        ),
      ),
  };
};

/** Every console channel a logger could write to, captured. */
const captureConsole = () => {
  const written: Array<string> = [];
  const record = (...args: ReadonlyArray<unknown>) => {
    written.push(args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" "));
  };
  const spies = [
    ...(["log", "error", "warn", "info", "debug", "trace"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(record),
    ),
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      record(chunk);
      return true;
    }),
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      record(chunk);
      return true;
    }),
  ];
  return {
    written: () => written.join("\n"),
    restore: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
};

const withConsoleCaptured = async (effect: Effect.Effect<void>): Promise<string> => {
  const capture = captureConsole();
  try {
    await Effect.runPromise(effect);
  } finally {
    capture.restore();
  }
  return capture.written();
};

describe("the real logger, handed a Cause that holds a driver error", () => {
  it("records the message, the annotations and the error's TYPE — nothing of the cause's text", async () => {
    for (const [shape, log] of Object.entries(upstreamShapes)) {
      const logger = realLogger();
      await Effect.runPromise(log.pipe(Effect.provide(logger.layer)));

      const records = await Effect.runPromise(logger.records());
      expect(records, shape).toHaveLength(1);
      const [record] = records;
      expect(record?.attributes["exception.type"], shape).toBe(PERSISTENCE_ERROR);
      expect(record?.attributes, shape).not.toHaveProperty("exception.message");
      expect(record?.attributes, shape).not.toHaveProperty("exception.stacktrace");
      expect(typeof record?.attributes.module, shape).toBe("string");
      const everything = JSON.stringify(records);
      expect(everything, shape).not.toContain(PLANTED);
      expect(everything, shape).not.toContain("invalid input syntax");
      expect(everything, shape).not.toContain("PgConnection");
    }
    // The message survives where there is one; the cron's warning has none.
    const logger = realLogger();
    await Effect.runPromise(upstreamShapes["entity restart (entityManager.ts)"].pipe(Effect.provide(logger.layer)));
    expect((await Effect.runPromise(logger.records()))[0]?.body).toBe("Defect in entity, restarting");
  });

  it("writes an error passed as a message part or an annotation as its tag, never its fields", async () => {
    class ProviderFailed extends Error {
      readonly _tag = "ProviderFailed";
      readonly detail = `Failing row contains (${PLANTED})`;
      constructor() {
        super(`body: ${PLANTED}`);
      }
    }
    const error = new ProviderFailed();
    const logger = realLogger();
    await Effect.runPromise(
      Effect.logError("provider failed", error).pipe(
        Effect.annotateLogs({ error, request: { attempt: 2 } }),
        Effect.provide(logger.layer),
      ),
    );
    const records = await Effect.runPromise(logger.records());
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records)).not.toContain(PLANTED);
    expect(records[0]?.body).toBe("provider failed ProviderFailed");
    expect(records[0]?.attributes.error).toBe("ProviderFailed");
    // A plain object keeps its JSON.
    expect(records[0]?.attributes.request).toBe('{"attempt":2}');
  });

  it("writes nothing to the console: the set is replaced, Effect's default logger is gone", async () => {
    for (const [shape, log] of Object.entries(upstreamShapes)) {
      // CONTROL: Effect's default set, handed the same call, prints the cause — planted value and all.
      expect(await withConsoleCaptured(log), `control: ${shape}`).toContain(PLANTED);
      expect(await withConsoleCaptured(log.pipe(Effect.provide(realLogger().layer))), shape).toBe("");
    }
  });

  it("adds no span event: tracerLogger went with the default set", async () => {
    const inSpan = upstreamShapes["failed cron tick (ClusterCron.ts)"].pipe(
      Effect.withSpan("ClusterCron/unit-cron.run"),
    );

    // CONTROL: the default set includes `tracerLogger`, which writes `Cause.pretty` onto the span.
    const control = recordingTracing(false);
    await withConsoleCaptured(inSpan.pipe(Effect.provide(control.layer)));
    const [leaking] = control.exported();
    expect(JSON.stringify(leaking?.events)).toContain(PLANTED);
    expect(leaking?.events.some((event) => "effect.cause" in event.attributes)).toBe(true);

    const tracing = recordingTracing(false);
    await Effect.runPromise(inSpan.pipe(Effect.provide(Layer.mergeAll(realLogger().layer, tracing.layer))));
    const [span] = tracing.exported();
    expect(span?.name).toBe("ClusterCron/unit-cron.run");
    expect(span?.events).toEqual([]);
  });

  /**
   * Upstream's own warning, not a copy of its shape: a raw `ClusterCron.make` (raw on purpose — the
   * control the durable package's cron constructor exists to replace) whose body dies with the storage failure,
   * on an in-memory cluster, ticking under `TestClock`.
   */
  it.effect("upstream's own ClusterCron warning reaches the real logger without its cause", () =>
    Effect.gen(function* () {
      const InMemorySharding = Sharding.layer.pipe(
        Layer.provideMerge(Runners.layerNoop),
        Layer.provideMerge(MessageStorage.layerMemory),
        Layer.provide([RunnerStorage.layerMemory, RunnerHealth.layerNoop]),
        Layer.provide(ShardingConfig.layer({ entityMessagePollInterval: 100 })),
      );
      const runCron = (name: string, loggers: Layer.Layer<never>) =>
        Effect.gen(function* () {
          for (let i = 0; i < 30; i++) yield* TestClock.adjust(100);
        }).pipe(
          Effect.provide(
            ClusterCron.make({
              name,
              cron: Cron.parseUnsafe("* * * * * *", "UTC"),
              execute: Effect.die(persistenceError()),
            }).pipe(Layer.provide(InMemorySharding), Layer.provide(loggers)),
          ),
        );

      // CONTROL: through a logger that renders the cause (`Logger.formatLogFmt` uses `Cause.pretty`),
      // ClusterCron's warning carries the planted value.
      const lines: Array<string> = [];
      yield* runCron(
        "logger-control-cron",
        Logger.layer([Logger.map(Logger.formatLogFmt, (line) => void lines.push(line))]),
      );
      expect(lines.filter((line) => line.includes("effect/cluster/ClusterCron")).join("\n")).toContain(PLANTED);

      const logger = realLogger();
      yield* runCron("logger-real-cron", logger.layer);
      const records = yield* logger.records();
      const warnings = records.filter((record) => record.attributes.module === "effect/cluster/ClusterCron");
      expect(warnings.length).toBeGreaterThan(0);
      for (const warning of warnings) {
        expect(warning.severityText).toBe("WARN");
        expect(warning.attributes.name).toBe("logger-real-cron");
        expect(warning.attributes["exception.type"]).toBe(PERSISTENCE_ERROR);
      }
      expect(JSON.stringify(records)).not.toContain(PLANTED);
      expect(JSON.stringify(records)).not.toContain("invalid input syntax");
    }),
  );
});
