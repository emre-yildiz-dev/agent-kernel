/**
 * Memory's view (story 61, REQ-243, REQ-253, AD-12, AD-16, AD-20), mockups 08 and 02, in the classes of `kernel.css`:
 * the view head with its sections switch, the layer cards of Precedents, Versions, Merges, Archive, the operator's "A
 * run's input", the proposal card of finance's Proposals, and the loading and could-not-load states.
 *
 * - Every value is drawn as the `memory` export sent it. A count and its limit are both drawn with their trust mark; a
 *   meter's width is a style drawn from the two numbers, not a shown figure. "In memory since" is the number of the
 *   version the row names, looked up in the export's `versions`.
 * - A producer and a reviewer are drawn as sent, as plain text: no link leads to the console (finance) or to a run's
 *   trace (the export names a run, not its job).
 * - A run's handed input is drawn as the JSON the export encodes it to, in a `pre`.
 */
import type { LabelledCount } from "@kernel/domain/numbers";
import { Option, Schema } from "effect";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Button } from "effect/ui/kit";
import { AppRoute } from "../../routes.js";
import { countNumber, LabelledNumber } from "../../ui/labelledNumber.js";
import { banner, icon } from "../../ui/shell.js";
import { type Column, Table } from "../../ui/table.js";
import { utcText } from "../trace/view.js";
import {
  type MemoryCapacity,
  MemoryExport,
  type MemoryMerge,
  type MemoryPrecedent,
  type MemoryProposal,
  type MemoryVersion,
  type PendingMerge,
} from "./queries.js";

type H<M> = Html.H<M>;

/** The parts of memory. "run" is the operator's alone. */
export const Section = Schema.Literals(["precedents", "versions", "merges", "archive", "run"]);
export type Section = typeof Section.Type;

const sectionWords: { readonly [S in Section]: string } = {
  precedents: "Precedents",
  versions: "Versions",
  merges: "Merges",
  archive: "Archive",
  run: "A run's input",
};

export type MemoryRole = "finance" | "operator";

const LEDE = "Memory is the reviewed subset that runs may read. The record holds everything else, and no run reads it.";

/** `header.view-head`: the title, the sections switch (four for finance, five for the operator), the lede. */
export const memoryHead = <M>(
  h: H<M>,
  options: Readonly<{ role: MemoryRole; section: Section; onChoose: (section: Section) => M }>,
) => {
  const sections: ReadonlyArray<Section> =
    options.role === "operator"
      ? ["precedents", "versions", "merges", "archive", "run"]
      : ["precedents", "versions", "merges", "archive"];
  return h.header.class("view-head").children(
    h.h1.class("view-title").children("Memory"),
    h.nav
      .class("sections")
      .attr("aria-label", "Parts of memory")
      .children(
        sections.map((section) =>
          h.button
            .key(section)
            .class("section-btn")
            .attrs({ type: "button", "aria-pressed": section === options.section ? "true" : "false" })
            .on("click", options.onChoose(section))
            .children(sectionWords[section]),
        ),
      ),
    h.p.class("view-lede").children(LEDE),
  );
};

// SHARED PIECES

/** A labelled count as sent, its label's word beside the mark (a card), or the mark alone (a table cell). */
const count = <M>(h: H<M>, value: LabelledCount, word = true) => LabelledNumber(h, { ...countNumber(value), word });

/**
 * `.meter`: `used of limit`, each as sent with its trust mark. The fill's width is a style drawn from the two numbers.
 * A limit of zero draws a full bar.
 */
export const capacityMeter = <M>(
  h: H<M>,
  capacity: MemoryCapacity,
  options: Readonly<{ label: string; suffix?: string; tone?: "neutral" }>,
) => {
  const { used, limit } = capacity;
  const pct = limit.value <= 0 ? 100 : Math.min(100, Math.round((used.value / limit.value) * 100));
  return h.div
    .class("meter")
    .attrs({
      role: "meter",
      "aria-label": options.label,
      "aria-valuemin": "0",
      "aria-valuemax": String(limit.value),
      "aria-valuenow": String(used.value),
      "data-tone": options.tone,
      style: `--pct:${pct}%`,
    })
    .children(
      h.span.children(options.label),
      h.span.children(count(h, used), " of ", count(h, limit), options.suffix ?? ""),
      h.span.class("meter-track").children(h.span.class("meter-fill")),
    );
};

/** A layer at capacity: the sent count reached the sent limit. */
export const isFull = (capacity: MemoryCapacity): boolean => capacity.used.value >= capacity.limit.value;

/** `Version 3`, the number the export sent for the version `id`, with its mark. */
const versionOf = <M>(h: H<M>, versions: ReadonlyArray<MemoryVersion>, id: string, word = false) => {
  const version = versions.find((v) => v.memoryVersionId === id);
  return version === undefined
    ? h.span.children("Version ", h.span.class("id").children(id))
    : h.span.children("Version ", count(h, version.number, word));
};

/** Who proposed a precedent, as the review names them. */
const producerOf = <M>(h: H<M>, producer: MemoryPrecedent["review"]["producer"]) =>
  producer._tag === "Run"
    ? h.span.children("A run, ", h.span.class("id").children(producer.runId))
    : h.span.children("A person, ", h.span.class("id").children(producer.userId));

/** Who approved it: a person by their id, or a named kernel rule. */
const reviewerOf = <M>(h: H<M>, reviewer: MemoryPrecedent["review"]["reviewer"]) =>
  reviewer._tag === "User"
    ? h.span.children("A person, ", h.span.class("id").children(reviewer.userId))
    : h.span.children(`Kernel rule ${reviewer.rule}`);

const countedLegend = [{ label: "counted" as const }];

// STATES

/** Skeleton cards in the shape of the layer cards. */
export const loadingMemory = <M>(h: H<M>) =>
  h.div
    .class("stack")
    .attrs({ "aria-busy": "true", "aria-label": "Loading memory", role: "status" })
    .children(
      [0, 1, 2].map((n) =>
        h.div
          .key(String(n))
          .class("card")
          .children(
            h.div
              .class("card-body")
              .children(
                h.span.class("skeleton").attr("data-w", "35"),
                h.span.class("skeleton").attrs({ "data-w": "90", style: "block-size:6px" }),
                h.span.class("skeleton").attr("data-w", "70"),
              ),
          ),
      ),
    );

/** The export could not be read: the reject banner with "Try again". */
export const couldNotLoad = <M>(h: H<M>, text: string, onRetry: M) =>
  banner(h, { tone: "reject", icon: "alert", role: "alert", text, action: { label: "Try again", onPress: onRetry } });

const emptyBlock = <M>(h: H<M>, title: string, text: string) =>
  h.div.class("empty").children(icon(h, "doc"), h.h2.children(title), h.p.children(text));

// PRECEDENTS

const precedentColumns: ReadonlyArray<Column> = [
  { key: "entry", header: "Entry" },
  { key: "ruling", header: "Ruling" },
  { key: "clause", header: "Clause" },
  { key: "proposed", header: "Proposed by" },
  { key: "approved", header: "Approved by" },
  { key: "since", header: "In memory since" },
];

export type PrecedentsOptions<M> = Readonly<{
  role: MemoryRole;
  exported: MemoryExport;
  /** The kinds whose entries are hidden. */
  hidden: ReadonlyArray<string>;
  onToggle: (kind: string) => M;
  /** "See the merge": opens the Merges section. */
  onOpenMerges: M;
}>;

/** One row of a layer's table: a precedent, or a committed merge of the kind (its merged entry counts in the layer). */
type LayerRow =
  | { readonly _tag: "precedent"; readonly id: string; readonly precedent: MemoryPrecedent }
  | { readonly _tag: "merge"; readonly id: string; readonly merge: MemoryMerge };

/**
 * The live merges of `kind`, by the kind the merge names. A merge a later merge retired (`retiredMemoryVersionId`) is
 * no row of its layer: the export's capacity counts live entries only, so the rows agree with the meter (REQ-560).
 */
const mergesOf = (exported: MemoryExport, kind: string): ReadonlyArray<MemoryMerge> =>
  exported.merges.filter((merge) => merge.kind === kind && merge.retiredMemoryVersionId === undefined);

/** One `.card[data-card=layer]`: the kind, its meter, its waiting proposals, its entries. */
const layerCard = <M>(h: H<M>, capacity: MemoryCapacity, options: PrecedentsOptions<M>) => {
  const { exported, role } = options;
  const kind = capacity.kind;
  const entries: ReadonlyArray<LayerRow> = [
    ...mergesOf(exported, kind).map((merge) => ({ _tag: "merge" as const, id: merge.distillationId, merge })),
    ...exported.precedents
      .filter((p) => p.kind === kind)
      .map((precedent) => ({ _tag: "precedent" as const, id: precedent.precedentId, precedent })),
  ];
  const waiting = exported.proposals.filter((p) => p.kind === kind);
  const open = !options.hidden.includes(kind);
  const full = isFull(capacity);
  return h.article
    .key(kind)
    .class("card")
    .attr("data-card", "layer")
    .children(
      h.header
        .class("card-head")
        .children(
          h.h2.class("card-title").children(kind),
          full ? h.span.class("chip").attr("data-tone", "neutral").children("Full") : null,
        ),
      h.div.class("card-body").children(
        capacityMeter(h, capacity, { label: "Entries in this layer" }),
        full
          ? h.p
              .class("small muted")
              .children(
                "At capacity. The kernel refuses the next precedent proposed for this kind and starts a distillation.",
              )
          : null,
        waiting.map((proposal) =>
          h.p
            .key(proposal.proposalId)
            .class("small muted")
            .children(
              h.span.class("id").children(proposal.proposalId),
              role === "operator"
                ? " awaits finance's review. It is not in memory and is not counted here."
                : " awaits review. It is not in memory and is not counted here. ",
              role === "finance" ? h.a.attr("href", AppRoute.FinanceProposals.href()).children("Open Proposals") : null,
            ),
        ),
        open && entries.length > 0
          ? Table(h, {
              caption: "Entries",
              columns: precedentColumns,
              rows: entries,
              rowKey: (entry) => entry.id,
              cell: (entry, column) => {
                if (entry._tag === "merge") {
                  if (column.key === "entry") return h.span.class("id").children(entry.id);
                  if (column.key !== "ruling") return "";
                  return [
                    entry.merge.entry.statements.map((statement) => statement.text).join(" "),
                    " ",
                    Button(h, { props: { type: "button" }, onPress: options.onOpenMerges })
                      .class("btn btn--secondary")
                      .children("See the merge"),
                  ];
                }
                const row = entry.precedent;
                switch (column.key) {
                  case "entry":
                    return h.span.class("id").children(row.precedentId);
                  case "ruling":
                    return row.precedent.ruling;
                  case "clause":
                    return row.precedent.policyRef;
                  case "proposed":
                    return producerOf(h, row.review.producer);
                  case "approved":
                    return reviewerOf(h, row.review.reviewer);
                  default:
                    return versionOf(h, exported.versions, row.memoryVersionId);
                }
              },
              legend: countedLegend,
            })
          : null,
      ),
      entries.length === 0
        ? null
        : h.div.class("card-actions").children(
            Button(h, { props: { type: "button" }, onPress: options.onToggle(kind) })
              .class("btn btn--secondary")
              .attr("aria-expanded", open ? "true" : "false")
              .children(open ? "Hide entries" : "Show entries"),
          ),
    );
};

/** Precedents: one layer card per kind the export counts, in its order, under the latest version's number. */
export const precedentsSection = <M>(h: H<M>, options: PrecedentsOptions<M>) => {
  const { exported } = options;
  if (exported.capacity.length === 0 && exported.precedents.length === 0) {
    return emptyBlock(
      h,
      "No precedents yet",
      "A precedent is proposed when a teacher run had to interpret an unclear clause.",
    );
  }
  const latest = exported.versions.at(-1);
  return h.div.class("stack").children(
    latest === undefined
      ? null
      : h.p.class("small muted").children("Shown as of memory version ", count(h, latest.number), ", the latest."),
    exported.capacity.map((capacity) => layerCard(h, capacity, options)),
  );
};

// VERSIONS

export const versionsSection = <M>(h: H<M>, exported: MemoryExport) => {
  const latest = exported.versions.at(-1);
  return h.div.class("stack").children(
    h.article
      .class("card")
      .attr("data-card", "memory-versions")
      .children(
        h.header
          .class("card-head")
          .children(
            h.h2.class("card-title").children("Memory versions"),
            h.span.class("muted small").children("each commit to memory makes one"),
          ),
        h.div
          .class("card-body")
          .children(
            h.p.class("reason").children("A decision run reads memory as of the version its bundle pins."),
            latest === undefined
              ? h.p.class("small muted").children("No version yet: nothing has been committed to memory.")
              : h.dl
                  .class("kv")
                  .children(h.dt.children("Latest"), h.dd.children("Memory version ", count(h, latest.number))),
          ),
        exported.versions.length === 0
          ? null
          : Table(h, {
              caption: "Every version",
              columns: [
                { key: "number", header: "Memory version" },
                { key: "at", header: "Committed on" },
              ],
              rows: exported.versions,
              rowKey: (row) => row.memoryVersionId,
              cell: (row, column) => (column.key === "number" ? count(h, row.number, false) : utcText(row.at)),
              legend: countedLegend,
            }),
      ),
  );
};

// MERGES

const statements = <M>(h: H<M>, entry: MemoryMerge["entry"]) =>
  h.ol.class("statements").children(
    entry.statements.map((statement, index) =>
      h.li
        .key(String(index))
        .class("statement")
        .children(
          h.b.children(String(index + 1)),
          h.div.class("prose").children(
            h.p.children(statement.text),
            h.p.class("sources").children(
              h.span.children("From"),
              statement.sourceIds.map((id) => h.span.key(id).class("chip chip--plain").children(id)),
            ),
          ),
        ),
    ),
  );

/** The ids a merged entry's statements cite, once each, in the order they first appear. */
const sourcesOf = (entry: MemoryMerge["entry"]): ReadonlyArray<string> => [
  ...new Set(entry.statements.flatMap((statement) => statement.sourceIds)),
];

const idList = <M>(h: H<M>, ids: ReadonlyArray<string>) =>
  ids.flatMap((id, index) => [index === 0 ? "" : ", ", h.span.key(id).class("id").children(id)]);

const pendingMergeCard = <M>(h: H<M>, merge: PendingMerge) =>
  h.article
    .key(`pending:${merge.distillationId}`)
    .class("card")
    .attrs({ "data-card": "merge", "data-tone": "person" })
    .children(
      h.header
        .class("card-head")
        .children(
          h.h2.class("card-title").children("Merged entry ", h.span.class("id").children(merge.distillationId)),
          h.span.class("status").children(icon(h, "people"), "Awaiting finance's review"),
        ),
      h.div
        .class("card-body")
        .children(
          h.dl
            .class("kv")
            .children(
              h.dt.children("Kind"),
              h.dd.children(merge.kind),
              h.dt.children("Takes the place of"),
              h.dd.children(idList(h, sourcesOf(merge.entry))),
            ),
          h.h3.class("subhead").children("The merged entry: each statement and the originals it came from"),
          statements(h, merge.entry),
        ),
      h.footer.class("card-foot").children("Finance reviews this merge on its Proposals tab. This view sends nothing."),
    );

/**
 * A committed merge. Once a later merge retired its entry (REQ-560), the card says "Retired" in the neutral tone and
 * names the retiring version; its statements stay, for the trace.
 */
const mergeCard = <M>(h: H<M>, merge: MemoryMerge, versions: ReadonlyArray<MemoryVersion>) => {
  const retired = merge.retiredMemoryVersionId;
  return h.article
    .key(merge.distillationId)
    .class("card")
    .attrs({ "data-card": "merge", "data-tone": retired === undefined ? "accept" : "neutral" })
    .children(
      h.header.class("card-head").children(
        h.h2.class("card-title").children("Merged entry ", h.span.class("id").children(merge.distillationId)),
        h.span.class("status").children(
          h.svg
            .class("icon")
            .attrs({ viewBox: "0 0 24 24", "aria-hidden": "true" })
            .children(h.path.attr("d", retired === undefined ? "M5 12.5l4.5 4.5L19 7.5" : archivePath)),
          retired === undefined ? "Committed" : "Retired",
        ),
      ),
      h.div
        .class("card-body")
        .children(
          h.dl
            .class("kv")
            .children(
              h.dt.children("Took the place of"),
              h.dd.children(idList(h, sourcesOf(merge.entry)), ", now in the archive"),
              h.dt.children("In memory since"),
              h.dd.children(versionOf(h, versions, merge.memoryVersionId, true)),
              retired === undefined ? null : h.dt.children("Retired"),
              retired === undefined ? null : h.dd.children(retiredIn(h, versions, retired)),
            ),
          h.h3.class("subhead").children("The merged entry: each statement and the originals it came from"),
          statements(h, merge.entry),
        ),
    );
};

/** A box with a lid: the archive. */
const archivePath = "M4 5h16v4H4zM5.5 9v10h13V9M10 13h4";

/** "Retired in memory version 3", or the version's id when the export lists no such version. */
const retiredIn = <M>(h: H<M>, versions: ReadonlyArray<MemoryVersion>, id: string) => {
  const version = versions.find((v) => v.memoryVersionId === id);
  return version === undefined
    ? h.span.children("Retired in memory version ", h.span.class("id").children(id))
    : h.span.children("Retired in memory version ", count(h, version.number));
};

/** Merges: those awaiting review above the committed ones. */
export const mergesSection = <M>(h: H<M>, exported: MemoryExport) =>
  exported.merges.length === 0 && exported.pendingMerges.length === 0
    ? emptyBlock(h, "No merges yet", "A merge is proposed when a kind's layer is full.")
    : h.div.class("stack").children(
        exported.pendingMerges.map((merge) => pendingMergeCard(h, merge)),
        exported.merges.map((merge) => mergeCard(h, merge, exported.versions)),
      );

// ARCHIVE

export const archiveSection = <M>(h: H<M>, exported: MemoryExport) =>
  h.div.class("stack").children(
    h.article
      .class("card")
      .attr("data-card", "archive")
      .children(
        h.header
          .class("card-head")
          .children(
            h.h2.class("card-title").children("Archive"),
            h.span.class("muted small").children("originals that a committed merge replaced"),
          ),
        h.div
          .class("card-body")
          .children(
            h.p
              .class("reason")
              .children("Originals leave readable memory and stay here. No agent input is built from the archive."),
            exported.archive.length === 0 ? h.p.class("small muted").children("No original is archived yet.") : null,
          ),
        exported.archive.length === 0
          ? null
          : Table(h, {
              caption: "Archived originals",
              columns: [
                { key: "original", header: "Original" },
                { key: "kind", header: "Kind" },
                { key: "clause", header: "Clause" },
                { key: "merge", header: "Merged into" },
                { key: "since", header: "In memory since" },
              ],
              rows: exported.archive,
              rowKey: (row) => row.precedentId,
              cell: (row, column) => {
                switch (column.key) {
                  case "original":
                    return [h.span.class("id").children(row.precedentId), h.br, row.precedent.ruling];
                  case "kind":
                    return row.kind;
                  case "clause":
                    return row.precedent.policyRef;
                  case "merge":
                    return h.span.class("id").children(row.mergeId);
                  default:
                    return versionOf(h, exported.versions, row.memoryVersionId);
                }
              },
              legend: countedLegend,
            }),
      ),
  );

// A RUN'S INPUT

const encodeExport = Schema.encodeUnknownOption(Schema.toCodecJson(MemoryExport));

/** The handed input as the export encodes it, as indented JSON. */
const inputJson = (exported: MemoryExport): string | undefined =>
  Option.match(encodeExport(exported), {
    onNone: () => undefined,
    onSome: (json) => {
      const handed = (json as { readonly handedInput?: { readonly input: unknown } }).handedInput;
      return handed === undefined ? undefined : JSON.stringify(handed.input, null, 2);
    },
  });

const runNote = "This input existed for this run only. To see another run's input, open it from that job's trace.";

/** No run named: where a run's input opens from. */
export const noRunChosen = <M>(h: H<M>) =>
  emptyBlock(h, "No run chosen", "A run's input opens from a job's trace: each run there links to its input.");

/** The named run is not in the record. */
export const unknownRun = <M>(h: H<M>) =>
  h.div
    .class("stack")
    .children(banner(h, { tone: "neutral", icon: "search", role: "status", text: "No run with this id." }));

/** The run's identity and the input the kernel handed it, as the record holds it. */
export const runInput = <M>(h: H<M>, runId: string, exported: MemoryExport) => {
  const handed = exported.handedInput;
  const json = inputJson(exported);
  if (handed === undefined || json === undefined) return unknownRun(h);
  return h.div.class("stack").children(
    h.article
      .class("card")
      .attr("data-card", "run-input")
      .children(
        h.header
          .class("card-head")
          .children(
            h.h2.class("card-title").children("Input of one run"),
            h.span.class("muted small").children("from the record"),
          ),
        h.div
          .class("card-body")
          .children(
            h.dl
              .class("kv")
              .children(
                h.dt.children("Run"),
                h.dd.children(h.span.class("id").children(runId)),
                h.dt.children("Identity"),
                h.dd.children(handed.identity),
              ),
            h.p.class("small muted").children(runNote),
          ),
      ),
    h.article
      .class("card")
      .attrs({ "data-card": "handed", "data-tone": "accept" })
      .children(
        h.header.class("card-head").children(h.span.class("status").children("Handed to this run")),
        h.div.class("card-body").children(h.pre.class("small").children(json)),
      ),
  );
};

// FINANCE'S PROPOSALS

/** `.card[data-card=precedent][data-tone=person]`: the proposal as sent, its kind's meter, and its review form. */
export const proposalCard = <M, R = never>(
  h: H<M>,
  proposal: MemoryProposal,
  capacity: MemoryCapacity | undefined,
  form: View.Input<M, R>,
) =>
  h.article
    .class("card")
    .attrs({ "data-card": "precedent", "data-tone": "person" })
    .children(
      h.header
        .class("card-head")
        .children(
          h.h2.class("card-title").children("Precedent ", h.span.class("id").children(proposal.proposalId)),
          h.span.class("status").children(icon(h, "people"), "Awaiting your review"),
        ),
      h.div.class("card-body").children(
        h.dl
          .class("kv")
          .children(
            h.dt.children("Clause"),
            h.dd.children(proposal.precedent.policyRef),
            h.dt.children("Kind"),
            h.dd.children(proposal.kind),
          ),
        capacity === undefined
          ? null
          : capacityMeter(h, capacity, {
              label: "The layer of this kind holds",
              suffix: " precedents",
              tone: "neutral",
            }),
        h.h3.class("subhead").children("The ruling"),
        h.p.class("quote").children(proposal.precedent.ruling),
      ),
      h.div.class("card-actions").children(form),
    );

/** Two skeleton cards, as the Proposals tab loads. */
export const loadingProposals = <M>(h: H<M>) =>
  h.div
    .class("stack")
    .attrs({ "aria-busy": "true", "aria-label": "Loading the proposals", role: "status" })
    .children(
      [0, 1].map((n) =>
        h.div
          .key(String(n))
          .class("card")
          .children(
            h.div
              .class("card-body")
              .children(
                h.span.class("skeleton").attr("data-w", "35"),
                h.span.class("skeleton").attr("data-w", "70"),
                h.span.class("skeleton").attrs({ "data-w": "90", style: "block-size:6px" }),
                h.span.class("skeleton").attr("data-w", "90"),
              ),
          ),
      ),
    );

/** No proposal awaits review. */
export const nothingAwaits = <M>(h: H<M>) =>
  h.div
    .class("empty")
    .children(
      icon(h, "inbox"),
      h.h2.children("Nothing awaits review"),
      h.p.children("New precedents and merged entries appear here."),
    );
