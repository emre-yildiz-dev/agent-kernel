/**
 * The update hub's store failures (story 25 follow-up, REQ-137, REQ-276, REQ-277, AD-20): a lost `LISTEN` connection
 * never leaves a stream open on a hub that hears nothing. Every open stream ENDS (the client's event stream closes and
 * reconnects; the web shell re-reads the record on reconnect), the loss is counted in
 * `kernel_server_update_listener_lost_total` with its tag, a stream opened before the next `LISTEN` ends at once, and
 * after the hub listens again a new stream hears the notifications. The `LISTEN` is a fake whose queue the test fails.
 */
import { describe, expect, it } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { Data, Effect, Fiber, Layer, Logger, Metric, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";
import { UpdateHub } from "../src/updates.js";

class ConnectionLost extends Data.TaggedError("ConnectionLost")<{}> {}

interface Notification {
  readonly processId: number;
  readonly channel: string;
  readonly payload: string;
}

const settle = Effect.gen(function* () {
  for (let i = 0; i < 100; i++) yield* Effect.yieldNow;
});

const notification = (payload: string): Notification => ({ processId: 1, channel: "kernel_record", payload });

describe("the update hub (story 25 follow-up)", () => {
  it.effect("a lost LISTEN ends every open stream, is counted, and the hub listens again", () => {
    const queues: Array<Queue.Queue<Notification, ConnectionLost>> = [];
    const listen = (_channel: string) =>
      Effect.tap(Queue.unbounded<Notification, ConnectionLost>(), (queue) => Effect.sync(() => queues.push(queue)));
    const db = Layer.succeed(Db, { $client: { listen } } as never);
    const lines: Array<string> = [];
    const logger = Logger.layer([Logger.map(Logger.formatLogFmt, (line) => void lines.push(line))]);

    return Effect.gen(function* () {
      const hub = yield* UpdateHub;
      yield* settle;
      expect(queues).toHaveLength(1);

      // A stream on a listening hub hears notifications.
      const open = yield* Effect.forkChild(Stream.runCollect(hub.notifications));
      yield* settle;
      yield* Queue.offer(queues[0] as Queue.Queue<Notification, ConnectionLost>, notification("e1"));
      yield* settle;

      // The connection is lost: the open stream ends with what it heard, and the loss is counted with its tag.
      yield* Queue.fail(queues[0] as Queue.Queue<Notification, ConnectionLost>, new ConnectionLost());
      yield* settle;
      expect([...(yield* Fiber.join(open))]).toEqual(["e1"]);
      const lost = (yield* Metric.snapshot).filter((m) => m.id === "kernel_server_update_listener_lost_total");
      expect(
        lost.map((m) => [String(m.attributes?.["error.tag"]), m.type === "Counter" ? Number(m.state.count) : -1]),
      ).toEqual([["ConnectionLost", 1]]);
      expect(lines.filter((line) => line.includes("update listener lost"))).toHaveLength(1);

      // Before the hub listens again, a new stream ends at once: no stream sits on a hub that hears nothing.
      expect([...(yield* Stream.runCollect(hub.notifications))]).toEqual([]);

      // After the pause the hub listens again; a new stream hears the next notification.
      yield* TestClock.adjust("1 second");
      yield* settle;
      expect(queues).toHaveLength(2);
      const again = yield* Effect.forkChild(Stream.runCollect(Stream.take(hub.notifications, 1)));
      yield* settle;
      yield* Queue.offer(queues[1] as Queue.Queue<Notification, ConnectionLost>, notification("e2"));
      expect([...(yield* Fiber.join(again))]).toEqual(["e2"]);
    }).pipe(
      Effect.provide(UpdateHub.layer("kernel_record").pipe(Layer.provide(db))),
      Effect.provide(logger),
      Effect.provideService(Metric.MetricRegistry, new Map()),
    );
  });
});
