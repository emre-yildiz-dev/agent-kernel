/**
 * The run trace (story 33, REQ-243, REQ-246, REQ-346, AD-20, AD-22), mockup 03: a rail of the newest jobs with a field
 * to open a job by its id, and the chosen job's trace: header, route line, summary card, timeline, energy.
 *
 * The page reads three queries and sends nothing. Only what the operator typed lives in the Model; every fetched value
 * lives in the query results. The trace entry drops the previous result, so another job's trace never shows under a
 * new id. The image is asked for by the image id of the job's row in the `jobs` export, once per id; a refetch of the
 * exports leaves it in the cache.
 *
 * The root's update stream refetches the `jobs` export on every notice (`RecordExports`), and the shown trace, coalesced,
 * on a notice that names its job, a poll or a reconnect (`RefetchTrace`, story 107). "Try again" runs both. A found id
 * is opened with `Router.push`, so the route, and this page's props, say which job is shown.
 *
 * Story 107 adds the walk card above the summary, and what the operator chose for it: Graph or List, the box whose
 * events are open, Follow new jobs and a replay of a finished job. The chosen box and the replay name their job, so
 * neither carries over to another job: the page keeps one key across jobs.
 */
import { DateTime, Duration, Effect, Layer, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Connection, RefetchExports } from "../refresh.js";
import { AppRoute } from "../routes.js";
import { JobsQuery, ReceiptImageQuery, RefetchTrace, type TraceEntry, TraceQuery } from "./trace/queries.js";
import { rail, traceView } from "./trace/view.js";
import { type BoxId, walkStatesOf } from "./trace/walk.js";
import { type Freshness, walkCard } from "./trace/walkView.js";

// MODEL

export const TraceModel = Schema.Struct({
  /** The text of the find field. */
  find: Schema.String,
  /** The walk as a graph or as a list (story 107). */
  walkView: Schema.Literals(["graph", "list"]),
  /** The box whose events are open, and the job it belongs to. */
  chosen: Schema.NullOr(Schema.Struct({ jobId: Schema.String, box: Schema.String })),
  /** Follow new jobs: each new job opens as it arrives (REQ-641). */
  follow: Schema.Boolean,
  /** The newest job of the `jobs` export when last seen while following: a different one is new. */
  newestSeen: Schema.NullOr(Schema.String),
  /**
   * A loaded `jobs` export was seen since follow was turned on. Until then `newestSeen` means nothing yet, and the
   * first list to load only records its newest; after, `null` means the list was empty.
   */
  seenJobs: Schema.Boolean,
  /** A replay of a finished job: how many of its entries are shown (REQ-642). */
  replay: Schema.NullOr(Schema.Struct({ jobId: Schema.String, shown: Schema.Number })),
});
export type TraceModel = typeof TraceModel.Type;

// MESSAGES

export const TraceMessage = UiSchema.TaggedEnum({
  ChangedFind: { value: Schema.String },
  SubmittedFind: {},
  ClickedTryAgain: {},
  ChoseWalkView: { view: Schema.Literals(["graph", "list"]) },
  ChoseBox: { box: Schema.String },
  ToggledFollow: {},
  /** A job picked by hand from the rail: follow turns off. */
  PickedJob: {},
  /** The `jobs` export changed: its newest job, the last row (the export lists the oldest first). */
  GotJobs: { newest: Schema.NullOr(Schema.String) },
  ClickedReplay: {},
  ReplayStepped: { jobId: Schema.String, shown: Schema.Number },
});
export type TraceMessage = typeof TraceMessage.Type;

// REPLAY

/** The wait between two replayed entries: their recorded gap, at least 300 ms and at most 1 s. */
export const replayDelay = (entries: ReadonlyArray<TraceEntry>, shown: number): Duration.Duration => {
  const before = entries[shown - 1];
  const next = entries[shown];
  const gap =
    before === undefined || next === undefined
      ? 0
      : DateTime.toEpochMillis(next.at) - DateTime.toEpochMillis(before.at);
  return Duration.millis(Math.min(1000, Math.max(300, gap)));
};

/** Shows one more entry of the replay after `millis`. */
export const ReplayStep = Command.make(
  "@kernel/web/trace/ReplayStep",
  { args: { jobId: Schema.String, shown: Schema.Number, millis: Schema.Number } },
  ({ jobId, shown, millis }) =>
    Effect.sleep(Duration.millis(millis)).pipe(Effect.as(TraceMessage.ReplayStepped({ jobId, shown }))),
);

const newestOf = (
  jobs: AsyncResult.AsyncResult<{ readonly rows: ReadonlyArray<{ readonly jobId: string }> }, unknown>,
) => (AsyncResult.isSuccess(jobs) ? (jobs.value.rows.at(-1)?.jobId ?? null) : null);

// COMPONENT

export const TracePageNoDeps = Html.component({
  name: "TracePage",
  props: Schema.Struct({
    /** The job of the route, if one is chosen. */
    jobId: Schema.optional(Schema.String),
    /** The session's date of working day 1, for the working day's date. */
    anchorDate: Schema.String,
    /** The update stream's state: the walk says "live" only while it is Live (REQ-638). */
    connection: Connection,
  }),
  model: TraceModel,
  message: TraceMessage,
  queries: {
    jobs: {
      query: JobsQuery,
      args: () => ({}),
      onChange: (result) =>
        AsyncResult.isSuccess(result) ? TraceMessage.GotJobs({ newest: newestOf(result) }) : undefined,
    },
    trace: {
      query: TraceQuery,
      args: ({ props }) => (props.jobId === undefined ? undefined : { jobId: props.jobId }),
      dropPrevious: true,
    },
    image: {
      query: ReceiptImageQuery,
      args: ({ props, queries }) => {
        if (props.jobId === undefined || !AsyncResult.isSuccess(queries.jobs)) return undefined;
        const imageId = queries.jobs.value.rows.find((row) => row.jobId === props.jobId)?.imageIds[0];
        return imageId === undefined ? undefined : { imageId };
      },
    },
  },
}).make({
  init: () => ({
    find: "",
    walkView: "graph",
    chosen: null,
    follow: false,
    newestSeen: null,
    seenJobs: false,
    replay: null,
  }),
  update: {
    ChangedFind: ($, { value }) => $.evolve({ find: value }),
    SubmittedFind: ($) => {
      const jobId = $.model.find.trim();
      return jobId === ""
        ? $.model
        : $.evolve({ follow: false }).run(
            Router.push(AppRoute, AppRoute.ConsoleTraceJob({ params: { jobId } })).pipe(Command.asNoop),
          );
    },
    ClickedTryAgain: ($) => {
      const jobId = $.props.jobId;
      return jobId === undefined
        ? $.run(RefetchExports.make())
        : $.run(RefetchExports.make(), RefetchTrace.make({ jobId }));
    },
    ChoseWalkView: ($, { view }) => $.evolve({ walkView: view }),
    ChoseBox: ($, { box }) => {
      const jobId = $.props.jobId;
      return jobId === undefined ? $.model : $.evolve({ chosen: { jobId, box } });
    },
    ToggledFollow: ($) =>
      $.model.follow
        ? $.evolve({ follow: false })
        : $.evolve({
            follow: true,
            newestSeen: newestOf($.queries.jobs),
            seenJobs: AsyncResult.isSuccess($.queries.jobs),
          }),
    PickedJob: ($) => $.evolve({ follow: false }),
    GotJobs: ($, { newest }) => {
      if (!$.model.follow) return $.model;
      // Turned on before the list loaded: the first list says what is already there, and opens nothing.
      if (!$.model.seenJobs) return $.evolve({ seenJobs: true, newestSeen: newest });
      if (newest === null || newest === $.model.newestSeen) return $.model;
      const next = $.evolve({ newestSeen: newest });
      return newest === $.props.jobId
        ? next
        : next.run(Router.push(AppRoute, AppRoute.ConsoleTraceJob({ params: { jobId: newest } })).pipe(Command.asNoop));
    },
    ClickedReplay: ($) => {
      const jobId = $.props.jobId;
      const trace = $.queries.trace;
      if (jobId === undefined || !AsyncResult.isSuccess(trace) || trace.value.entries.length === 0) return $.model;
      const entries = trace.value.entries;
      return $.evolve({ replay: { jobId, shown: 1 } }).run(
        ReplayStep.make({ jobId, shown: 2, millis: Duration.toMillis(replayDelay(entries, 1)) }),
      );
    },
    ReplayStepped: ($, { jobId, shown }) => {
      const trace = $.queries.trace;
      // Stop on a job change, or a late step of a replay that has ended.
      if ($.model.replay?.jobId !== jobId || $.props.jobId !== jobId || !AsyncResult.isSuccess(trace)) {
        return $.model.replay?.jobId === jobId ? $.evolve({ replay: null }) : $.model;
      }
      const entries = trace.value.entries;
      if (shown >= entries.length) return $.evolve({ replay: null });
      return $.evolve({ replay: { jobId, shown } }).run(
        ReplayStep.make({ jobId, shown: shown + 1, millis: Duration.toMillis(replayDelay(entries, shown)) }),
      );
    },
  },
  view: (h, model) => {
    const jobId = h.props.jobId;
    const jobs = h.queries.jobs;
    const imageId =
      jobId === undefined || !AsyncResult.isSuccess(jobs)
        ? undefined
        : jobs.value.rows.find((row) => row.jobId === jobId)?.imageIds[0];
    return h.div.class("split").children(
      rail(h, {
        jobs,
        current: jobId,
        find: model.find,
        onFindInput: (value) => TraceMessage.ChangedFind({ value }),
        onFindSubmit: TraceMessage.SubmittedFind(),
        onRetry: TraceMessage.ClickedTryAgain(),
        follow: model.follow,
        onToggleFollow: TraceMessage.ToggledFollow(),
        onPick: TraceMessage.PickedJob(),
      }),
      h.div.class("view-main").children(
        h.div.class("thread thread--wide").children(
          traceView(h, {
            jobId,
            trace: jobId === undefined ? undefined : h.queries.trace,
            image: {
              imageId,
              lookup: AsyncResult.isFailure(jobs) ? "failed" : AsyncResult.isSuccess(jobs) ? "settled" : "pending",
              result: imageId === undefined ? undefined : h.queries.image,
            },
            anchorDate: h.props.anchorDate,
            onRetry: TraceMessage.ClickedTryAgain(),
            walk: (trace) => {
              const full = walkStatesOf(trace.entries);
              const replay = model.replay?.jobId === jobId ? model.replay : null;
              const freshness: Freshness =
                replay !== null
                  ? "replay"
                  : full.finished
                    ? "recorded"
                    : h.props.connection === "Live"
                      ? "live"
                      : "polling";
              return walkCard(h, {
                walk: replay === null ? full : walkStatesOf(trace.entries.slice(0, replay.shown)),
                waiting: false,
                mode: model.walkView,
                chosen: model.chosen !== null && model.chosen.jobId === jobId ? (model.chosen.box as BoxId) : undefined,
                freshness,
                canReplay: replay === null && full.finished,
                onMode: (view) => TraceMessage.ChoseWalkView({ view }),
                onChoose: (box) => TraceMessage.ChoseBox({ box }),
                onReplay: TraceMessage.ClickedReplay(),
              });
            },
            waiting: model.follow
              ? walkCard(h, {
                  walk: walkStatesOf([]),
                  waiting: true,
                  mode: model.walkView,
                  chosen: undefined,
                  freshness: h.props.connection === "Live" ? "live" : "polling",
                  canReplay: false,
                  onMode: (view) => TraceMessage.ChoseWalkView({ view }),
                  onChoose: (box) => TraceMessage.ChoseBox({ box }),
                  onReplay: TraceMessage.ClickedReplay(),
                })
              : undefined,
          }),
        ),
      ),
    );
  },
});

/** The page with its queries and the refetch. What they need is left open: `ApiClient` and the Router, the root's. */
export const TracePage = TracePageNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      JobsQuery.layer,
      TraceQuery.layer,
      ReceiptImageQuery.layer,
      RefetchExports.layer,
      RefetchTrace.layer,
    ),
  ),
);
