/**
 * The incident drill screen (story 56, REQ-254, REQ-243, INV-20), mockup 09: the drill's five beats, from the seed to
 * the demotion, read from the `drill` export, and beat 2's look and signer from the `evals` export (REQ-568).
 *
 * Read-only: the page sends nothing. Its one message is "Try again" after a failure, which runs `RefetchExports`; the
 * root's update stream refetches the export (`RecordExports`). No stream is opened here. On a live database nothing is
 * read: the drill needs a simulation database.
 */
import { Layer, Schema } from "effect";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { RefetchExports } from "../refresh.js";
import { DrillEvalsQuery, DrillQuery } from "./drill/queries.js";
import { drillView } from "./drill/view.js";

// MESSAGES

export const DrillMessage = UiSchema.TaggedEnum({
  ClickedTryAgain: {},
});
export type DrillMessage = typeof DrillMessage.Type;

// COMPONENT

export const DrillPageNoDeps = Html.component({
  name: "DrillPage",
  props: Schema.Struct({
    /** The session's date of working day 1, for the working day's date. */
    anchorDate: Schema.String,
    /** The database's mode, as the session sent it. */
    mode: Schema.Literals(["live", "simulation"]),
  }),
  model: Schema.Null,
  message: DrillMessage,
  queries: {
    drill: { query: DrillQuery, args: ({ props }) => (props.mode === "simulation" ? {} : undefined) },
    evals: { query: DrillEvalsQuery, args: ({ props }) => (props.mode === "simulation" ? {} : undefined) },
  },
}).make({
  init: () => null,
  update: {
    ClickedTryAgain: ($) => $.run(RefetchExports.make()),
  },
  view: (h) =>
    drillView(h, {
      drill: h.queries.drill,
      evals: h.queries.evals,
      mode: h.props.mode,
      anchorDate: h.props.anchorDate,
      onRetry: DrillMessage.ClickedTryAgain(),
    }),
});

/** The page with its query and the refetch. What they need is left open: `ApiClient`, the root's. */
export const DrillPage = DrillPageNoDeps.pipe(
  Component.provide(Layer.mergeAll(DrillQuery.layer, DrillEvalsQuery.layer, RefetchExports.layer)),
);
