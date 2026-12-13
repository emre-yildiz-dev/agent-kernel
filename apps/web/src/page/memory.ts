/**
 * Memory (story 61, REQ-241, REQ-243, REQ-253, AD-12, AD-16, AD-20), mockup 08: the `memory` export in parts, chosen
 * with a sections switch held in the Model (it has no route of its own): Precedents, Versions, Merges, Archive, and for
 * the operator alone "A run's input", which opens with the run the route names (`/console/memory?runId=`).
 *
 * - **Reads**: the export without a run (`MemoryQuery`, tagged `RecordExports`) for the four permanent parts, and, for
 *   the operator with a run in the route, the same export read with that run, for its handed input. The two reads are
 *   two entries of the one query, so an unknown run ("No run with this id.") leaves the other parts as they are.
 *   Finance's page never names a run, whatever its route holds.
 * - **Nothing is sent**: the page has no form and no composer. A review happens on finance's Proposals tab.
 *
 * Only what the person chose lives in the Model (the open part, the kinds whose entries are hidden); every fetched
 * value lives in the query results.
 */
import { Layer, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { RefetchExports } from "../refresh.js";
import { MemoryQuery } from "./memory/queries.js";
import {
  archiveSection,
  couldNotLoad,
  loadingMemory,
  memoryHead,
  mergesSection,
  noRunChosen,
  precedentsSection,
  runInput,
  Section,
  unknownRun,
  versionsSection,
} from "./memory/view.js";

export const MemoryModel = Schema.Struct({
  section: Section,
  /** The kinds whose entries the person hid. */
  hidden: Schema.Array(Schema.String),
});
export type MemoryModel = typeof MemoryModel.Type;

export const MemoryMessage = UiSchema.TaggedEnum({
  ChoseSection: { section: Section },
  ToggledEntries: { kind: Schema.String },
  ClickedTryAgain: {},
});
export type MemoryMessage = typeof MemoryMessage.Type;

export const MemoryPageNoDeps = Html.component({
  name: "MemoryPage",
  props: Schema.Struct({
    role: Schema.Literals(["finance", "operator"]),
    /** The run of the route: the operator's "A run's input". Ignored for finance. */
    runId: Schema.optional(Schema.String),
  }),
  model: MemoryModel,
  message: MemoryMessage,
  queries: {
    memory: { query: MemoryQuery, args: () => ({}) },
    run: {
      query: MemoryQuery,
      args: ({ props }) =>
        props.role === "operator" && props.runId !== undefined ? { runId: props.runId } : undefined,
      // Another run's input is never kept while the next one loads.
      dropPrevious: true,
    },
  },
}).make({
  init: ($) => ({
    section: $.props.role === "operator" && $.props.runId !== undefined ? "run" : "precedents",
    hidden: [],
  }),
  update: {
    ChoseSection: ($, { section }) => $.evolve({ section }),
    ToggledEntries: ($, { kind }) =>
      $.evolve({
        hidden: $.model.hidden.includes(kind) ? $.model.hidden.filter((k) => k !== kind) : [...$.model.hidden, kind],
      }),
    ClickedTryAgain: ($) => $.run(RefetchExports.make()),
  },
  view: (h, model) => {
    const role = h.props.role;
    const section: Section = role === "finance" && model.section === "run" ? "precedents" : model.section;
    const retry = MemoryMessage.ClickedTryAgain();
    const head = memoryHead(h, { role, section, onChoose: (s) => MemoryMessage.ChoseSection({ section: s }) });

    const runPart = () => {
      const runId = h.props.runId;
      const run = h.queries.run;
      if (runId === undefined || run === undefined) return noRunChosen(h);
      return AsyncResult.match(run, {
        onInitial: () => loadingMemory(h),
        onFailure: (failed) =>
          Option.exists(AsyncResult.error(failed), (error) => error._tag === "NoRun")
            ? unknownRun(h)
            : couldNotLoad(h, "The run's input could not be loaded.", retry),
        onSuccess: ({ value }) => runInput(h, runId, value),
      });
    };

    const content =
      section === "run"
        ? runPart()
        : AsyncResult.match(h.queries.memory, {
            onInitial: () => loadingMemory(h),
            onFailure: () => couldNotLoad(h, "Memory could not be loaded.", retry),
            onSuccess: ({ value }) => {
              switch (section) {
                case "versions":
                  return versionsSection(h, value);
                case "merges":
                  return mergesSection(h, value);
                case "archive":
                  return archiveSection(h, value);
                default:
                  return precedentsSection(h, {
                    role,
                    exported: value,
                    hidden: model.hidden,
                    onToggle: (kind) => MemoryMessage.ToggledEntries({ kind }),
                    onOpenMerges: MemoryMessage.ChoseSection({ section: "merges" }),
                  });
              }
            },
          });
    return h.div.class("thread thread--wide").attr("data-section", section).children(head, content);
  },
});

/** The page with its read and the refetch. What they need is left open: `ApiClient`, the root's. */
export const MemoryPage = MemoryPageNoDeps.pipe(
  Component.provide(Layer.mergeAll(MemoryQuery.layer, RefetchExports.layer)),
);
