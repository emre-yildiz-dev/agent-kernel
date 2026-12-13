/**
 * Live refresh of an open export (story 31, REQ-238, REQ-239, AD-20). The server's update stream carries ids only; on
 * each notice the screen fetches its export again. When the stream is down, the export is polled while the stream is
 * retried, and on reconnect it is fetched once more, since notices sent meanwhile are lost.
 *
 * Two layers:
 *
 * - `refreshSignals`, a pure Stream combinator from "open the update stream" to signals: refetch, and the connection
 *   state as data. Its tests count refetches exactly on the `TestClock`.
 * - The Effect UI binding: `refreshSubscription` turns the signals into messages of the screen, and the screen answers
 *   `RequestedRefetch` with the `RefetchExports` Command, which invalidates every query tagged `RecordExports`. A screen
 *   declares its export as a `Query.Service` with `tags: [RecordExports]`.
 *
 * Every notice refetches the screen's export, whatever its subject: there is no table from subjects to exports. A
 * refetch reads the record, so a notice that concerns another export costs one read and loses nothing.
 * The one exception is the run trace's query (story 107): it is untagged, and the root refetches it with
 * `RefetchTrace` for a notice naming its job, a poll or a reconnect.
 */
import { UpdateNotice } from "@kernel/domain/messages/out/exports/updates";
import { Cause, Clock, Context, Duration, Effect, Exit, Fiber, Layer, Queue, Schema, Stream } from "effect";
import { Command, Query, Subscription, UiSchema } from "effect/ui";
import { ApiClient } from "./api/client.js";

// SIGNALS

/** The connection dot's states (EXPERIENCE.md, "Interaction primitives"). */
export const Connection = Schema.Literals(["Live", "Connecting", "Reconnecting", "Offline"]);
export type Connection = typeof Connection.Type;

/** Why the export is fetched again. */
export const RefetchReason = Schema.Literals(["notice", "poll", "reconnect"]);
export type RefetchReason = typeof RefetchReason.Type;

/** As a field record, so a screen spreads them into its own message union and the Subscription emits them as is. */
export const refreshMessageFields = {
  /** `jobId`: the job a notice names (its `Job` subject), so the run trace refetches only the job it shows. */
  RequestedRefetch: { reason: RefetchReason, jobId: Schema.optionalKey(Schema.String) },
  ChangedConnection: { connection: Connection },
} as const;
export const RefreshSignal = UiSchema.TaggedEnum(refreshMessageFields);
export type RefreshSignal = typeof RefreshSignal.Type;

/** How often the export is polled while the stream is down. */
export const POLL_INTERVAL: Duration.Duration = Duration.seconds(10);

/** After this many failed attempts in a row the connection is `Offline`; before, it is `Reconnecting`. */
export const OFFLINE_AFTER = 3;

/** The wait before the next attempt to open the stream: 1 s, doubled per failure, at most the poll interval. */
export const retryDelay = (failures: number, pollInterval: Duration.Duration = POLL_INTERVAL): Duration.Duration =>
  Duration.min(Duration.seconds(2 ** Math.max(0, failures - 1)), pollInterval);

const decodeNotice = Schema.decodeUnknownOption(UpdateNotice);

/** The job a notice names, read loosely: anything that is not a notice with a `Job` subject names none. */
export const jobOfNotice = (item: unknown): string | undefined => {
  const notice = decodeNotice(item);
  return notice._tag === "Some" && notice.value.subject?._tag === "Job" ? notice.value.subject.jobId : undefined;
};

/** The refetch a notice asks for, with the job it names, if any. */
const noticeRefetch = (item: unknown): RefreshSignal => {
  const jobId = jobOfNotice(item);
  return RefreshSignal.RequestedRefetch(jobId === undefined ? { reason: "notice" } : { reason: "notice", jobId });
};

export type RefreshOptions = Readonly<{ pollInterval?: Duration.Duration; offlineAfter?: number }>;

/**
 * The signals of one watched export, from `open`: an Effect that opens the update stream and succeeds once it is
 * open, with the stream of its notices.
 *
 * - Starts `Connecting`. The first open emits `Live` and no refetch: the screen's query loads on its own. Until an
 *   open succeeds the export is polled, so a first open that hangs still falls back to polling.
 * - Each notice: one `RequestedRefetch` with reason `notice`, and the job it names (story 107).
 * - The stream fails, ends, dies, or cannot be opened (a defect included): `Reconnecting`, or `Offline` after `offlineAfter` failed attempts in
 *   a row. While down, one `RequestedRefetch` with reason `poll` every `pollInterval`, counted from the drop, and a
 *   new attempt after `retryDelay`.
 * - An open after a drop: `Live`, polling stops, and one `RequestedRefetch` with reason `reconnect`.
 * - The count of failed attempts starts again only after a healthy stream: one that carried a notice or stayed up
 *   for `pollInterval`. A stream that opens and drops at once counts as a failure, so it is not reopened every
 *   second: the waits grow to `pollInterval` and the dot reaches `Offline`.
 *
 * The result never fails and never ends: a Subscription's Stream may not fail, and one that ends stays stopped.
 */
export const refreshSignals = <E1, E2>(
  open: Effect.Effect<Stream.Stream<unknown, E2>, E1>,
  options?: RefreshOptions,
): Stream.Stream<RefreshSignal> => {
  const pollInterval = options?.pollInterval ?? POLL_INTERVAL;
  const offlineAfter = options?.offlineAfter ?? OFFLINE_AFTER;
  return Stream.callback<RefreshSignal>((queue) =>
    Effect.gen(function* () {
      const emit = (signal: RefreshSignal) => Queue.offer(queue, signal);
      let shown: Connection | undefined;
      const show = (connection: Connection) =>
        Effect.suspend(() => {
          if (shown === connection) return Effect.void;
          shown = connection;
          return emit(RefreshSignal.ChangedConnection({ connection }));
        });
      const poll = Effect.forever(
        Effect.sleep(pollInterval).pipe(Effect.andThen(emit(RefreshSignal.RequestedRefetch({ reason: "poll" })))),
      );
      let poller: Fiber.Fiber<never> | undefined;
      const startPolling = Effect.suspend(() =>
        poller === undefined
          ? Effect.map(Effect.forkScoped(poll), (fiber) => {
              poller = fiber;
            })
          : Effect.void,
      );
      const stopPolling = Effect.suspend(() => {
        const fiber = poller;
        poller = undefined;
        return fiber === undefined ? Effect.void : Fiber.interrupt(fiber);
      });

      /**
       * Runs `effect` to its exit. An interrupt alone stays one, so the Subscription stops when its key leaves; any
       * other cause, a defect included, is a failed attempt and never ends the signals.
       */
      const attempt = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.flatMap(Effect.exit(effect), (exit) =>
          Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? Effect.interrupt : Effect.succeed(exit),
        );

      yield* show("Connecting");
      // Polling runs from the start: an open that hangs still leaves the export polled. An open stops it.
      yield* startPolling;
      let failures = 0;
      let dropped = false;
      while (true) {
        const opened = yield* attempt(open);
        if (Exit.isSuccess(opened)) {
          yield* stopPolling;
          yield* show("Live");
          if (dropped) yield* emit(RefreshSignal.RequestedRefetch({ reason: "reconnect" }));
          const openedAt = yield* Clock.currentTimeMillis;
          let notices = 0;
          yield* attempt(
            opened.value.pipe(
              Stream.runForEach((item) =>
                Effect.suspend(() => {
                  notices += 1;
                  return emit(noticeRefetch(item));
                }),
              ),
            ),
          );
          // A stream that carried a notice or stayed up a poll interval was healthy: the count of failures starts
          // again. One that dropped at once counts as a failure, so the waits grow and the dot reaches Offline.
          const upFor = (yield* Clock.currentTimeMillis) - openedAt;
          if (notices > 0 || upFor >= Duration.toMillis(pollInterval)) failures = 0;
        }
        dropped = true;
        failures += 1;
        yield* show(failures >= offlineAfter ? "Offline" : "Reconnecting");
        yield* startPolling;
        yield* Effect.sleep(retryDelay(failures, pollInterval));
      }
    }),
  );
};

// EFFECT UI BINDING

/** The update stream, as the source of the screens' Subscriptions. */
export class UpdateFeed extends Context.Service<UpdateFeed, { readonly signals: Stream.Stream<RefreshSignal> }>()(
  "@kernel/web/refresh/UpdateFeed",
) {
  /** A feed over any opener: tests open a stub stream. */
  static readonly layerFrom = <E1, E2>(open: Effect.Effect<Stream.Stream<unknown, E2>, E1>, options?: RefreshOptions) =>
    Layer.succeed(UpdateFeed)({ signals: refreshSignals(open, options) });

  /** The server's `updates` export through `ApiClient`. */
  static readonly layer: Layer.Layer<UpdateFeed, never, ApiClient> = Layer.effect(
    UpdateFeed,
    Effect.gen(function* () {
      const client = yield* ApiClient;
      return { signals: refreshSignals(client.recordExport.updates()) };
    }),
  );
}

/** The tag every record export query carries, so one Command refetches whichever export the screen watches. */
export const RecordExports = Query.Tag("record-export");

/** Invalidates every query tagged `RecordExports`: a watched one refetches at once. Silent. */
export class RefetchExports extends Command.Service<RefetchExports>()("@kernel/web/RefetchExports", {
  invalidates: () => [RecordExports],
}) {
  static readonly layer = this.toLayer(() => Effect.void);
}

/**
 * The screen's Subscription: each signal as the screen's own message. The screen spreads `refreshMessageFields` into
 * its message union, answers `RequestedRefetch` with `$.run(RefetchExports.make())`, and keeps the connection in its
 * Model for the connection dot.
 */
export const refreshSubscription = Subscription.make(
  "refresh",
  Stream.unwrap(UpdateFeed.useSync((feed) => feed.signals)),
);
