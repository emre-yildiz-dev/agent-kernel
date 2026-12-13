/**
 * The update stream (story 25, REQ-137, REQ-275, REQ-276, REQ-277, REQ-529, REQ-530, AD-20).
 *
 * `UpdateHub` holds the process's one `LISTEN` on Record's channel, on a connection of its own reserved from the pool,
 * and fans each notification out to every open stream through a sliding `PubSub` (a slow stream loses the oldest
 * notices, never blocks the others).
 *
 * A store failure never drops notices silently for ever: it ENDS the stream, and the client can tell, because its
 * event stream closes and reconnects, and the web shell re-reads the record on every reconnect (story 66).
 * - The `LISTEN` connection is lost: the hub counts it in `kernel_server_update_listener_lost_total`, logs its tag,
 *   ends every open stream, and listens again after a pause. A stream opened while the hub is not listening (at boot,
 *   or between a loss and the next `LISTEN`) ends at once, so no stream sits open on a hub that hears nothing.
 * - Building one notice fails with anything but `NotVisible` (the scope lookup, say): it is counted in
 *   `kernel_server_undeclared_failures_total` and logged by its tag, and that subscriber's stream ends.
 *
 * `noticesFor(principal)` is one subscriber's stream: each notification is built into an `UpdateNotice` by the
 * Outbox's `updates` export for that principal, so the role and scope check is the Outbox's. A refused notice
 * (`NotVisible`) is dropped silently. The stream never FAILS: a failure would be serialised to the client as a cause;
 * it ends instead.
 */
import { Db } from "@kernel/db/Db";
import type { Principal } from "@kernel/domain/api/session";
import type { UpdateNotice } from "@kernel/domain/messages/out/exports/updates";
import type { Outbox } from "@kernel/kernel/outbox/Outbox";
import { errorTagOf } from "@kernel/observability/errorTag";
import { Cause, Context, Effect, Layer, Metric, PubSub, Queue, Ref, Stream } from "effect";
import { reportUndeclared } from "./errors.js";

/** How long the hub waits before it listens again after losing its connection. */
const RELISTEN_AFTER = "1 second";

/** How many notifications a stream that does not keep up may fall behind before it loses the oldest. */
const CAPACITY = 1024;

/** Times the hub lost its `LISTEN` connection and ended every open stream. */
export const listenerLostTotal = Metric.counter("kernel_server_update_listener_lost_total", {
  description: "Times the update stream's LISTEN connection was lost; every open stream ended",
  incremental: true,
});

/** What the hub fans out: a notification's payload, or the loss of its connection. */
type HubEvent = { readonly _tag: "Notification"; readonly payload: string } | { readonly _tag: "Lost" };

export interface UpdateHubShape {
  /**
   * The payload of every notification on the channel from the moment the stream starts. It ENDS when the hub loses
   * its connection, and at once when the hub is not listening.
   */
  readonly notifications: Stream.Stream<string>;
}

export class UpdateHub extends Context.Service<UpdateHub, UpdateHubShape>()("@kernel/server/updates/UpdateHub") {
  /** The hub over `channel` (Record's), on the database's client. */
  static readonly layer = (channel: string): Layer.Layer<UpdateHub, never, Db> =>
    Layer.effect(
      UpdateHub,
      Effect.gen(function* () {
        const db = yield* Db;
        const pubsub = yield* Effect.acquireRelease(PubSub.sliding<HubEvent>(CAPACITY), PubSub.shutdown);
        const listening = yield* Ref.make(false);

        const listenOnce = Effect.scoped(
          Effect.gen(function* () {
            // `listen` answers once PostgreSQL has confirmed the LISTEN.
            const queue = yield* db.$client.listen(channel);
            yield* Ref.set(listening, true);
            return yield* Effect.forever(
              Effect.flatMap(Queue.take(queue), (notification) =>
                PubSub.publish(pubsub, { _tag: "Notification", payload: notification.payload }),
              ),
            );
          }),
        );
        // On a loss: stop admitting streams, end the open ones, count and log the tag only (AD-18), listen again.
        const listen = listenOnce.pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.gen(function* () {
                  yield* Ref.set(listening, false);
                  yield* PubSub.publish(pubsub, { _tag: "Lost" });
                  const tag = errorTagOf(cause);
                  yield* listenerLostTotal.pipe(Metric.withAttributes({ "error.tag": tag }), Metric.update(1));
                  yield* Effect.logWarning("update listener lost").pipe(Effect.annotateLogs({ "error.tag": tag }));
                  yield* Effect.sleep(RELISTEN_AFTER);
                }),
          ),
          Effect.forever,
        );
        yield* Effect.forkScoped(listen);

        // Subscribed BEFORE the check, so a loss after the check reaches this subscription as `Lost`.
        const notifications = Stream.unwrap(
          Effect.gen(function* () {
            const subscription = yield* PubSub.subscribe(pubsub);
            if (!(yield* Ref.get(listening))) return Stream.empty;
            return Stream.fromSubscription(subscription).pipe(
              Stream.takeWhile((event) => event._tag === "Notification"),
              Stream.map((event) => (event._tag === "Notification" ? event.payload : "")),
            );
          }),
        );

        return UpdateHub.of({ notifications });
      }),
    );
}

/** One notification as a subscriber's stream takes it: a notice, one it does not hear, or the end of the stream. */
type Built =
  | { readonly _tag: "Notice"; readonly notice: UpdateNotice }
  | { readonly _tag: "Skip" }
  | { readonly _tag: "End" };

/** The notices `principal` may hear, built by the Outbox. A refused one is dropped; any other failure ends the stream. */
export const noticesFor = (hub: UpdateHubShape, outbox: Outbox["Service"], principal: Principal) =>
  hub.notifications.pipe(
    Stream.mapEffect((payload) =>
      outbox.export("updates", principal, payload).pipe(
        Effect.map((notice): Built => ({ _tag: "Notice", notice })),
        Effect.catchCause(
          (cause): Effect.Effect<Built> =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause as Cause.Cause<never>)
              : isNotVisible(cause)
                ? Effect.succeed({ _tag: "Skip" })
                : Effect.as(reportUndeclared(cause), { _tag: "End" }),
        ),
      ),
    ),
    Stream.takeWhile((built) => built._tag !== "End"),
    Stream.filter((built): built is Extract<Built, { readonly _tag: "Notice" }> => built._tag === "Notice"),
    Stream.map((built) => built.notice),
  );

/** Whether the only failure is the Outbox's `NotVisible`: a notice this principal does not hear. */
const isNotVisible = (cause: Cause.Cause<unknown>) =>
  cause.reasons.length > 0 &&
  cause.reasons.every(
    (reason) => Cause.isFailReason(reason) && (reason.error as { readonly _tag?: unknown })._tag === "NotVisible",
  );
