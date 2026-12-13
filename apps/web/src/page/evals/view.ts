/**
 * The evals screen's view functions (story 55, REQ-243, REQ-251, REQ-403, REQ-404, REQ-521, INV-20, INV-27), mockup
 * 06, in the classes of `kernel.css`. Regions in order: the view head and lede; the ladder; the golden receipts; the
 * ladder's history; "Student versions, newest last", one card per version; the composer at the foot (the page places
 * it). Stateless: the page owns every state and passes it in.
 *
 * Every value is drawn as the `evals` export sent it (INV-20). The screen computes no figure: no rate, no sum, no bound,
 * and nothing across kinds (REQ-404). The upper bound is the row's own `upperBound`, as a Turkish decimal with its
 * trust mark (INV-27). Where the export is thinner than the mockup, the screen draws what it has:
 *
 * - The ladder: one row per kind of any row. Earned with the version whose row is earned, and that row's alarm; else
 *   Demoted when the kind's latest history change is a demotion, with the alarm of the demoted version's row; else Not
 *   earned, with no alarm (the kernel keeps an old version's alarm for good), since the day of an un-earning override
 *   when that is the kind's latest change. No count of earned kinds against the cap: the cap is not in the export.
 * - A version card: who published it and on which day (the export's `versions`), "You" for the session's user, who
 *   may sign; the signer; the replayed count of each kind; the gate table in the mockup's seven columns; the golden
 *   receipts of each kind filed under another kind; and why a refused promotion was refused.
 * - No alarm windows, replay progress, per-look thresholds, signer's reason or names: ids are shown.
 * - A version's model and pinned memory come from the `settingsLog` export's bundles, when the version is listed there.
 */
import type { LabelledCount } from "@kernel/domain/numbers";
import { dateOfWorkingDay } from "@kernel/domain/workingDay";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { AppRoute } from "../../routes.js";
import { countNumber, LabelledNumber, trustWords } from "../../ui/labelledNumber.js";
import { banner, icon, type Tone } from "../../ui/shell.js";
import { type Column, legendOf, Table } from "../../ui/table.js";
import { formatCalendarDate, workingDayText } from "../../ui/workingDay.js";
import type { BundleListing } from "../settings/queries.js";
import { utcText } from "../settings/view.js";
import { shortId } from "../trace/timeline.js";
import type {
  BundlePublication,
  EvalsExport,
  EvalsRow,
  GoldenAgreement,
  LadderChange,
  PromotionListing,
} from "./queries.js";

type H<M> = Html.H<M>;
type Kids<M> = View.Children<M, never>;

// SMALL PIECES

/** A long id cut for reading, the whole id in `title`. */
export const idView = <M>(h: H<M>, id: string) => h.span.class("id").attr("title", id).children(shortId(id));

/** A counted number in a table cell: the disc alone; the legend says the words. */
const cellCount = <M>(h: H<M>, count: LabelledCount) => LabelledNumber(h, countNumber(count));

const chip = <M>(h: H<M>, tone: Tone, text: string) => h.span.class("chip").attr("data-tone", tone).children(text);

const none = <M>(h: H<M>, text: string) => h.span.class("none").children(text);

/** A trust legend under a table: the marks its cells carry, once each. */
const legend = <M>(h: H<M>, labels: ReadonlyArray<LabelledCount["label"]>) => {
  const used = legendOf(labels);
  return used.length === 0
    ? null
    : h.footer
        .class("card-foot legend")
        .attr("aria-label", "Trust labels")
        .children(
          used.map(({ label }) =>
            h.span.key(label).class("trust").attr("data-trust", label).children(trustWords[label]),
          ),
        );
};

// VIEW HEAD

export const LEDE =
  "A student version answers alone on a kind only after it passes the gate for that kind and a person signs. The alarm takes the kind back.";

export const viewHead = <M>(h: H<M>) =>
  h.header
    .class("view-head")
    .children(
      h.h1.class("view-title").style({ inlineSize: "100%" }).children("Evals"),
      h.p.class("view-lede").children(LEDE),
    );

// STATES

/** Skeleton cards in the shape of the ladder, the golden receipts and a version. */
export const evalsSkeleton = <M>(h: H<M>) =>
  h.div
    .class("stack")
    .attrs({ role: "status", "aria-busy": "true", "aria-label": "Loading evals", "data-state": "loading" })
    .children(
      h.div
        .class("card")
        .children(
          h.div
            .class("card-body")
            .children(
              h.span.class("skeleton").attr("data-w", "20"),
              h.span.class("skeleton").attr("data-w", "90"),
              h.span.class("skeleton").attr("data-w", "90"),
              h.span.class("skeleton").attr("data-w", "90"),
            ),
        ),
      h.div
        .class("card")
        .children(
          h.div
            .class("card-body")
            .children(
              h.span.class("skeleton").attr("data-w", "35"),
              h.span.class("skeleton").attr("data-w", "90"),
              h.span.class("skeleton").attr("data-w", "70"),
            ),
        ),
      h.div
        .class("card")
        .children(
          h.div
            .class("card-body")
            .children(
              h.span.class("skeleton").attr("data-w", "35"),
              h.span.class("skeleton").attr("data-w", "90"),
              h.span.class("skeleton").attr("data-w", "70"),
              h.span.class("skeleton").attr("data-w", "50"),
            ),
        ),
    );

/** The export could not be read: a reject banner with "Try again". */
export const loadFailed = <M>(h: H<M>, onRetry: M) =>
  h.div.attr("data-state", "load-error").children(
    banner(h, {
      tone: "reject",
      icon: "alert",
      role: "alert",
      text: "Evals could not be loaded.",
      action: { label: "Try again", onPress: onRetry },
    }),
  );

/** No row and no promotion yet. */
export const emptyEvals = <M>(h: H<M>) =>
  h.div
    .class("empty")
    .attr("data-state", "empty")
    .children(
      icon(h, "scale"),
      h.h2.children("No judged receipts yet"),
      h.p.children("Each student version's judged acceptances appear here by kind, with its gate."),
    );

// THE LADDER

type LadderRow = Readonly<{
  kind: string;
  state: "earned" | "demoted" | "not-earned";
  version: string | undefined;
  since: number | undefined;
  alarm: boolean;
}>;

/** The kinds of the rows, in the order the export first names them. */
export const kindsOf = (rows: ReadonlyArray<EvalsRow>): ReadonlyArray<string> => [
  ...new Set(rows.map((row) => row.kind)),
];

/** The latest change of a kind in the history, as sent (the export lists them in record order). */
const latestChangeOf = (history: ReadonlyArray<LadderChange>, kind: string): LadderChange | undefined =>
  history.filter((change) => change.kind === kind).at(-1);

export const ladderRows = (exported: EvalsExport): ReadonlyArray<LadderRow> => {
  const history = exported.history ?? [];
  return kindsOf(exported.rows).map((kind) => {
    const ofKind = exported.rows.filter((row) => row.kind === kind);
    const earned = ofKind.find((row) => row.earned);
    const latest = latestChangeOf(history, kind);
    // The kernel keeps an old version's alarm for good: the alarm shown is the row of the version that holds the state.
    if (earned !== undefined) {
      return { kind, state: "earned", version: earned.bundleVersionId, since: latest?.workingDay, alarm: earned.alarm };
    }
    if (latest?.change === "demoted") {
      const demoted = ofKind.find((row) => row.bundleVersionId === latest.bundleVersionId);
      return {
        kind,
        state: "demoted",
        version: latest.bundleVersionId,
        since: latest.workingDay,
        alarm: demoted?.alarm ?? false,
      };
    }
    const unearned = latest?.change === "overridden" && latest.earned === false;
    return {
      kind,
      state: "not-earned",
      version: undefined,
      since: unearned ? latest?.workingDay : undefined,
      alarm: false,
    };
  });
};

const ladderColumns: ReadonlyArray<Column> = [
  { key: "kind", header: "Kind" },
  { key: "state", header: "State" },
  { key: "version", header: "By version" },
  { key: "since", header: "Since" },
  { key: "alarm", header: "Alarm" },
];

export const ladderCard = <M>(h: H<M>, exported: EvalsExport, anchorDate: string) => {
  const rows = ladderRows(exported);
  const [table] = Table<M, LadderRow>(h, {
    caption: "the kinds the live student version decides alone",
    columns: ladderColumns,
    rows,
    rowKey: (row) => row.kind,
    cell: (row, column) => {
      switch (column.key) {
        case "kind":
          return row.kind;
        case "state":
          return row.state === "earned"
            ? chip(h, "accept", "Earned")
            : row.state === "demoted"
              ? chip(h, "reject", "Demoted")
              : chip(h, "neutral", "Not earned");
        case "version":
          return row.version === undefined ? none(h, "none") : ["Student version ", idView(h, row.version)];
        case "since":
          return row.since === undefined ? none(h, "none") : workingDayText(anchorDate, row.since);
        default:
          return row.alarm ? chip(h, "reject", "Fired") : none(h, "not fired");
      }
    },
    legend: [],
  });
  return h.article
    .class("card")
    .attr("data-card", "ladder")
    .children(
      h.header.class("card-head").children(h.h2.class("card-title").children("Ladder")),
      h.div
        .class("card-body")
        .children(rows.length === 0 ? h.p.class("small muted").children("No kind is judged yet.") : table),
    );
};

// GOLDEN RECEIPTS

const goldenColumns: ReadonlyArray<Column> = [
  { key: "day", header: "Working day" },
  { key: "agree", header: "As known answer" },
  { key: "other", header: "Other kind", numeric: true },
];

export const goldenCard = <M>(h: H<M>, golden: ReadonlyArray<GoldenAgreement>, anchorDate: string) => {
  const [table] = Table<M, GoldenAgreement>(h, {
    caption: "By working day",
    columns: goldenColumns,
    rows: golden,
    rowKey: (day) => String(day.workingDay),
    cell: (day, column) => {
      switch (column.key) {
        case "day":
          return [
            `working day ${day.workingDay}`,
            h.span.class("cell-sub").children(formatCalendarDate(dateOfWorkingDay(anchorDate, day.workingDay))),
          ];
        case "agree":
          return ["golden: ", cellCount(h, day.agree), " of ", cellCount(h, day.judged), " agree"];
        default:
          return cellCount(h, day.otherKind);
      }
    },
    legend: [],
  });
  return h.article
    .class("card")
    .attr("data-card", "golden")
    .children(
      h.header
        .class("card-head")
        .children(
          h.h2.class("card-title").children("Golden receipts"),
          h.span
            .class("muted small")
            .children(
              "golden receipts finance judged, how many it judged as their known answer, and how many the kernel filed under another kind than their known one",
            ),
        ),
      h.div
        .class("card-body")
        .children(golden.length === 0 ? h.p.class("small muted").children("No golden receipt judged yet.") : table),
      legend(
        h,
        golden.flatMap((day) => [day.judged.label, day.agree.label, day.otherKind.label]),
      ),
      h.footer
        .class("card-foot")
        .children(
          '"As known answer" shows whether finance\'s own standard drifts. "Other kind" is the check that the kernel assigns kinds correctly. Finance is not shown this card.',
        ),
    );
};

// THE LADDER'S HISTORY

const changeWords: { readonly [C in LadderChange["change"]]: string } = {
  signed: "signed",
  demoted: "demoted",
  overridden: "overridden",
};

const historyEntry = <M>(h: H<M>, change: LadderChange): Kids<M> => [
  `${change.kind}: ${changeWords[change.change]}`,
  ...(change.bundleVersionId === undefined ? [] : [", student version ", idView(h, change.bundleVersionId)]),
  ...(change.by === undefined ? [] : [", by ", idView(h, change.by)]),
  change.earned === undefined ? null : change.earned ? ", earned" : ", not earned",
  ".",
  change.reason === undefined ? null : h.p.class("quote").children(change.reason),
];

export const historyCard = <M>(h: H<M>, history: ReadonlyArray<LadderChange>, anchorDate: string) =>
  h.article
    .class("card")
    .attr("data-card", "history")
    .children(
      h.header
        .class("card-head")
        .children(
          h.h2.class("card-title").children("Ladder history"),
          h.span.class("muted small").children("each signature, demotion and override, oldest first"),
        ),
      h.div
        .class("card-body")
        .children(
          h.dl
            .class("kv")
            .children(
              history.flatMap((change, index) => [
                h.dt.key(`dt-${index}`).children(workingDayText(anchorDate, change.workingDay)),
                h.dd.key(`dd-${index}`).children(...historyEntry(h, change)),
              ]),
            ),
        ),
    );

// STUDENT VERSIONS

/** The versions of the rows and the promotions, newest last: their ids are UUIDv7, so their order is their time. */
export const versionsOf = (exported: EvalsExport): ReadonlyArray<string> =>
  [
    ...new Set([
      ...exported.rows.map((row) => row.bundleVersionId),
      ...exported.promotions.map((promotion) => promotion.bundleVersionId),
    ]),
  ].sort();

/** The version's publication, as the export sent it (REQ-562). */
export const publicationOf = (exported: EvalsExport, version: string): BundlePublication | undefined =>
  exported.versions?.find((entry) => entry.bundleVersionId === version);

/** The session's user published the version: the sign form is never drawn for them (INV-11). */
export const publishedBy = (exported: EvalsExport, version: string, userId: string): boolean =>
  publicationOf(exported, version)?.publishedBy === userId;

const stateWords: { readonly [S in PromotionListing["state"]]: readonly [Tone, string] } = {
  replaying: ["pending", "Replaying"],
  "awaiting-signature": ["person", "Awaiting a signature"],
  signed: ["accept", "Signed"],
  refused: ["reject", "Refused"],
};

const resultOf = <M>(h: H<M>, row: EvalsRow) => {
  if (row.gate === undefined) return none(h, "no gate");
  if (row.gate.passed) return chip(h, "accept", "Passed");
  if (row.gate.notEnoughEvidence) return chip(h, "neutral", "Not enough evidence");
  return chip(h, "reject", "Failed");
};

/** Mockup 06's gate table: seven columns. Signer, replays and misassigned golden are lines of the card. */
export const gateColumns: ReadonlyArray<Column> = [
  { key: "kind", header: "Kind" },
  { key: "judged", header: "Judged acceptances", numeric: true },
  { key: "errors", header: "Wrong acceptances", numeric: true },
  { key: "bound", header: "Upper bound, 95% (estimated)", numeric: true },
  { key: "gateErrors", header: "Wrong on the gate", numeric: true },
  { key: "look", header: "Look passed", numeric: true },
  { key: "result", header: "Result" },
];

/** The row's own upper bound, as a Turkish decimal with its mark (INV-27). */
export const boundView = <M>(h: H<M>, row: EvalsRow) =>
  LabelledNumber(h, { text: boundText(row.upperBound.value), label: row.upperBound.label });

/**
 * The bound written to three significant digits, rounded up so the text is never below the bound the kernel sent, as
 * Turkish writes a decimal: `0.0068317…` is `0,00684`, `1` is `1,00`. A display format only: done on the digits of the
 * export's value.
 */
export const boundText = (value: number): string => {
  if (!(value > 0)) return "0,00";
  const [mantissa = "", power = "0"] = value.toExponential(16).split("e");
  const digits = mantissa.replace(".", "");
  let head = Number(digits.slice(0, 3));
  let exponent = Number(power);
  if (/[1-9]/.test(digits.slice(3))) head += 1;
  if (head === 1000) {
    head = 100;
    exponent += 1;
  }
  const text = String(head);
  if (exponent < 0) return `0,${"0".repeat(-exponent - 1)}${text}`;
  if (exponent < 2) return `${text.slice(0, exponent + 1)},${text.slice(exponent + 1)}`;
  return `${text}${"0".repeat(exponent - 2)}`;
};

const gateTable = <M>(h: H<M>, rows: ReadonlyArray<EvalsRow>) => {
  const [table] = Table<M, EvalsRow>(h, {
    caption: "The gate, by kind",
    columns: gateColumns,
    rows,
    rowKey: (row) => row.kind,
    cell: (row, column) => {
      switch (column.key) {
        case "kind":
          return row.kind;
        case "judged":
          return cellCount(h, row.judged);
        case "errors":
          return cellCount(h, row.countedErrors);
        case "bound":
          return boundView(h, row);
        case "gateErrors":
          return row.gate === undefined ? none(h, "no gate") : cellCount(h, row.gate.countedErrors);
        case "look":
          return row.look === undefined ? none(h, "none") : cellCount(h, row.look);
        default:
          return resultOf(h, row);
      }
    },
    legend: [],
  });
  const labels = rows.flatMap((row) => [
    row.judged.label,
    row.countedErrors.label,
    row.upperBound.label,
    row.replayed.label,
    ...(row.look === undefined ? [] : [row.look.label]),
    ...(row.gate === undefined ? [] : [row.gate.countedErrors.label, row.gate.misassignedGolden.label]),
  ]);
  return [table, legend(h, labels)] as const;
};

export type VersionCardOptions<M, R> = Readonly<{
  version: string;
  exported: EvalsExport;
  /** The version's listing in the settings log, when it is there. */
  bundle: BundleListing | undefined;
  anchorDate: string;
  /** The session's user: "You" where the export names them. */
  userId: string;
  /** The action under an awaiting promotion: the sign form, or the producer's sentence. */
  action: (promotion: PromotionListing) => View.Input<M, R>;
}>;

/** Why the kernel refused a promotion (REQ-563), in words. */
const refusalView = <M>(h: H<M>, refusal: PromotionListing["refusal"]): Kids<M> => {
  switch (refusal) {
    case "earned-kinds-cap":
      return [
        "Not signed: more kinds passed than the cap on earned kinds allows. The cap is a setting; it changes only by an operator change in ",
        h.a.attr("href", AppRoute.print(AppRoute.ConsoleSettings())).children("Agents' settings"),
        ".",
      ];
    case "no-kind-passed":
      return ["Refused by the gate: no kind passed."];
    case "signature-refused":
      return ["Refused at the signature."];
    default:
      return ["Refused."];
  }
};

const promotionLine = <M>(h: H<M>, promotion: PromotionListing) => {
  const [tone, words] = stateWords[promotion.state];
  return h.div
    .key(promotion.promotionId)
    .class("row")
    .attrs({ "data-promotion": promotion.promotionId, "data-state": promotion.state })
    .children(
      h.span.children("Promotion ", idView(h, promotion.promotionId)),
      chip(h, tone, words),
      h.span
        .class("small muted")
        .children(
          promotion.state === "replaying"
            ? "the gate is not computed yet"
            : promotion.kinds.length === 0
              ? "passed no kind"
              : `passed: ${promotion.kinds.join(", ")}`,
        ),
      promotion.state === "refused"
        ? h.p
            .class("reason")
            .attr("data-refusal", promotion.refusal ?? "")
            .style({ flexBasis: "100%" })
            .children(...refusalView(h, promotion.refusal))
        : null,
    );
};

/** A person: "You" for the session's user, `bootstrap`, or the id. */
const actorView = <M>(h: H<M>, actor: string, userId: string) =>
  actor === userId ? "You" : actor === "bootstrap" ? h.span.class("id").children("bootstrap") : idView(h, actor);

/** `fuel 655, taxi 73`: each kind's own count with its mark, never added up (INV-20). */
const perKind = <M>(h: H<M>, entries: ReadonlyArray<readonly [string, LabelledCount]>): Kids<M> =>
  entries.flatMap(([kind, count], index) => [
    index === 0 ? `${kind} ` : `, ${kind} `,
    LabelledNumber(h, { ...countNumber(count), word: true }),
  ]);

const kv = <M>(h: H<M>, term: string, ...value: Kids<M>) => [h.dt.children(term), h.dd.children(...value)];

/** One student version: its listing, its promotions, its rows by kind, and a sign form per awaiting promotion. */
export const versionCard = <M, R>(h: H<M>, options: VersionCardOptions<M, R>) => {
  const { version, exported, bundle, anchorDate, userId } = options;
  const rows = exported.rows.filter((row) => row.bundleVersionId === version);
  const promotions = exported.promotions.filter((promotion) => promotion.bundleVersionId === version);
  const latest = promotions.at(-1);
  const tone = latest === undefined ? undefined : stateWords[latest.state][0];
  const awaiting = promotions.filter((promotion) => promotion.state === "awaiting-signature");
  const publication = publicationOf(exported, version);
  const own = publication?.publishedBy === userId;
  const signer = rows.find((row) => row.signer !== undefined)?.signer;
  const gated = rows.filter((row) => row.gate !== undefined);
  const [table, tableLegend] = gateTable(h, rows);
  return h.article
    .key(version)
    .class("card")
    .attrs({ "data-card": "version", "data-version": version, "data-tone": tone })
    .children(
      h.header
        .class("card-head")
        .children(
          h.h2.class("card-title").children("Student version ", idView(h, version)),
          latest === undefined ? null : h.span.class("status").children(stateWords[latest.state][1]),
        ),
      h.div.class("card-body").children(
        h.dl.class("kv").children(
          ...(publication === undefined
            ? []
            : kv(
                h,
                "Published by",
                actorView(h, publication.publishedBy, userId),
                `, ${workingDayText(anchorDate, publication.workingDay)}`,
              )),
          ...(bundle === undefined
            ? []
            : [
                ...kv(h, "Model", `${bundle.model.modelId} on ${bundle.model.provider}`),
                ...kv(h, "Pinned memory", idView(h, bundle.memoryVersionId)),
                ...kv(h, "Published at", utcText(bundle.at)),
              ]),
          ...(rows.length === 0
            ? []
            : kv(
                h,
                "Replay",
                ...perKind(
                  h,
                  rows.map((row) => [row.kind, row.replayed] as const),
                ),
              )),
          ...(signer === undefined ? [] : kv(h, "Signed by", actorView(h, signer, userId))),
          ...(awaiting.length === 0 || publication === undefined
            ? []
            : kv(h, "Can sign", own ? "Any operator other than you" : "Any operator other than its publisher")),
        ),
        promotions.length === 0
          ? null
          : h.div.class("stack").children(
              h.h3.class("subhead").children("Promotions"),
              promotions.map((promotion) => promotionLine(h, promotion)),
            ),
        rows.length === 0 ? h.p.class("small muted").children("No judged acceptance of this version yet.") : null,
      ),
      rows.length === 0 ? null : table,
      rows.length === 0 ? null : tableLegend,
      gated.length === 0
        ? null
        : h.div
            .class("card-body")
            .attr("data-part", "misassigned")
            .children(
              h.p.class("small").children(
                "Golden receipts filed under another kind: ",
                ...perKind(
                  h,
                  gated.flatMap((row) =>
                    row.gate === undefined ? [] : [[row.kind, row.gate.misassignedGolden] as const],
                  ),
                ),
              ),
            ),
      ...awaiting.map((promotion) =>
        h.div
          .key(`sign-${promotion.promotionId}`)
          .class("card-actions")
          .attr("data-sign", promotion.promotionId)
          .children(options.action(promotion)),
      ),
    );
};

/** The producer's sentence in place of the sign form (INV-11). */
export const publisherNote = <M>(h: H<M>) =>
  h.div
    .class("banner")
    .attrs({ "data-tone": "person", role: "note" })
    .style({ inlineSize: "100%" })
    .children(icon(h, "people"), h.span.children("You published this version. A different operator must sign it."));
