/**
 * The energy screen (story 44, REQ-249, REQ-243, INV-9, INV-20), mockup 04: energy per decision by working day, kind,
 * level and purpose, human minutes beside it, and what the export sends beside the sums.
 *
 * The page reads one query and sends nothing. Only the chosen filters live in the Model; the export lives in the query
 * result. The filters keep the matching rows in the view: the export is read once, for every recorded day. The root's
 * update stream refetches it (`RecordExports`); "Try again" runs the same `RefetchExports`. No stream is opened here.
 */
import { Layer, Schema } from "effect";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { RefetchExports } from "../refresh.js";
import { EnergyQuery } from "./energy/queries.js";
import { energyView } from "./energy/view.js";

// MODEL

export const EnergyModel = Schema.Struct({
  /** The chosen kind; "" is every kind. */
  kind: Schema.String,
  /** The chosen level; "" is every level. */
  level: Schema.String,
  /** The chosen purpose; "" is every purpose. */
  purpose: Schema.String,
});
export type EnergyModel = typeof EnergyModel.Type;

// MESSAGES

export const EnergyMessage = UiSchema.TaggedEnum({
  ChangedKind: { value: Schema.String },
  ChangedLevel: { value: Schema.String },
  ChangedPurpose: { value: Schema.String },
  ClickedTryAgain: {},
});
export type EnergyMessage = typeof EnergyMessage.Type;

// COMPONENT

export const EnergyPageNoDeps = Html.component({
  name: "EnergyPage",
  props: Schema.Struct({
    /** The session's date of working day 1, for the working day's date. */
    anchorDate: Schema.String,
  }),
  model: EnergyModel,
  message: EnergyMessage,
  queries: {
    energy: { query: EnergyQuery, args: () => ({}) },
  },
}).make({
  init: () => ({ kind: "", level: "", purpose: "" }),
  update: {
    ChangedKind: ($, { value }) => $.evolve({ kind: value }),
    ChangedLevel: ($, { value }) => $.evolve({ level: value }),
    ChangedPurpose: ($, { value }) => $.evolve({ purpose: value }),
    ClickedTryAgain: ($) => $.run(RefetchExports.make()),
  },
  view: (h, model) =>
    energyView(h, {
      energy: h.queries.energy,
      filters: model,
      anchorDate: h.props.anchorDate,
      onKind: (value) => EnergyMessage.ChangedKind({ value }),
      onLevel: (value) => EnergyMessage.ChangedLevel({ value }),
      onPurpose: (value) => EnergyMessage.ChangedPurpose({ value }),
      onRetry: EnergyMessage.ClickedTryAgain(),
    }),
});

/** The page with its query and the refetch. What they need is left open: `ApiClient`, the root's. */
export const EnergyPage = EnergyPageNoDeps.pipe(
  Component.provide(Layer.mergeAll(EnergyQuery.layer, RefetchExports.layer)),
);
