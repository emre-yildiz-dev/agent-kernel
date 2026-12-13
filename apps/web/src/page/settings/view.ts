/**
 * The settings screen's view functions (story 62, REQ-243, REQ-252, INV-13, INV-20, AD-13), mockup 07, in the classes
 * of `kernel.css`. Regions in order: the view head with the sections switch and lede; the waiting cards; the current
 * settings card with its legend; "Change log, newest last"; the composer at the foot (the page places it). Bundles and
 * Models are the other two sections. Stateless: the page owns every state and passes it in.
 *
 * Every value is drawn as the `settingsLog` export sent it (INV-20). Where the export is thinner than the mockup, the
 * screen draws what it has and nothing it would have to work out:
 *
 * - No old value: a change card shows the value it set, no struck old value. No "why confirmed": the export has none.
 * - No direction before sending: "Waiting for a second person" is said once the row comes back `proposed`.
 * - Suggested budgets: a list under the current settings, as sent, with their marks; absent or empty, no line.
 * - Bundles: id, model reference, pinned memory version and published time, in export order; no thresholds, number
 *   or live state.
 * - Models: the teacher's, the scoring model's and the analyst's references with their maximum output, or "not in the
 *   price list"; the student's is in its bundle.
 * - Policy: "Policy version N" and the first 12 digits of its content hash, the whole hash in `title`.
 * - A `confirmed` change (never seen in practice: a confirmation applies at once) is drawn like an applied one,
 *   status "Confirmed".
 */
import type { TrustLabel } from "@kernel/domain/numbers";
import { DateTime } from "effect";
import type { View } from "effect/ui";
import { Html } from "effect/ui/html";
import { type DialogDismissReason, dialogFrame } from "../../ui/kit/dialog.js";
import { selectField } from "../../ui/kit/select.js";
import { textareaField } from "../../ui/kit/textarea.js";
import { countNumber, groupDigits, LabelledNumber, trustWords } from "../../ui/labelledNumber.js";
import { banner, type Icon as ShellIcon, icon as shellIcon, type Tone } from "../../ui/shell.js";
import { type Column, legendOf, Table } from "../../ui/table.js";
import { workingDayText } from "../../ui/workingDay.js";
import { type Draft, type FieldName, missingWords, settingLabel, valueText, valueView } from "./fields.js";
import type { BundleListing, SettingChange, SettingsLogExport } from "./queries.js";

type H<M> = Html.H<M>;
type Kids<M> = View.Children<M, never>;

// SMALL PIECES

const ownIcons = {
  check: ["M5 12.5l4.5 4.5L19 7.5"],
  lock: ["M5.5 11h13v9h-13z", "M8.5 11V8.2a3.5 3.5 0 017 0V11"],
} as const;
type OwnIcon = keyof typeof ownIcons;

/** `svg.icon`, decorative: the shell's drawings and two of this screen's own. */
export const icon = <M>(h: H<M>, name: OwnIcon | ShellIcon) =>
  name in ownIcons
    ? h.svg
        .class("icon")
        .attrs({ viewBox: "0 0 24 24", "aria-hidden": "true" })
        .children(ownIcons[name as OwnIcon].map((d) => h.path.attr("d", d)))
    : shellIcon(h, name as ShellIcon);

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const two = (n: number) => String(n).padStart(2, "0");

/** `11 Dec 2026, 14:37 UTC`: times on the console are UTC and say so. */
export const utcText = (at: DateTime.Utc): string => {
  const d = DateTime.toDateUtc(at);
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${two(d.getUTCHours())}:${two(d.getUTCMinutes())} UTC`;
};

/** A long id cut for reading, the whole id in `title`. */
const idView = <M>(h: H<M>, id: string) =>
  h.span
    .class("id")
    .attr("title", id)
    .children(id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id);

/** A value as drawn in a cell or a row: words, or compact JSON in `code`. */
export const valueCell = <M>(h: H<M>, value: SettingChange["value"] | undefined) => {
  const view = valueView(value);
  return view.code ? h.code.class("id").style({ whiteSpace: "normal" }).children(view.text) : view.text;
};

/** Who: the user's name as sent, `bootstrap` as an id, or the user id when the export names no one. */
const partyView = <M>(h: H<M>, actor: string, name: string | undefined) =>
  name !== undefined ? name : actor === "bootstrap" ? h.span.class("id").children("bootstrap") : idView(h, actor);

/** The proposer, as "You, <name>" on the proposer's own screen. */
const proposerView = <M>(h: H<M>, change: SettingChange, userId: string): Kids<M> =>
  change.who === userId
    ? ["You, ", partyView(h, change.who, change.whoName)]
    : [partyView(h, change.who, change.whoName)];

/** A `kv` row. */
const row = <M>(h: H<M>, term: string, ...value: Kids<M>) => [h.dt.children(term), h.dd.children(...value)];

/** The rows every change card and the dialog share: setting, value, proposer with day, why. */
export const changeRows = <M>(h: H<M>, change: SettingChange, anchorDate: string, userId: string): Kids<M> => [
  ...row(h, "Setting", settingLabel(change.setting)),
  ...row(h, "Value", valueCell(h, change.value)),
  ...row(h, "Proposed by", ...proposerView(h, change, userId), `, ${workingDayText(anchorDate, change.workingDay)}`),
  ...row(h, "Why", h.p.class("quote").children(change.why)),
];

// VIEW HEAD

export const Section = ["settings", "bundles", "models"] as const;
export type Section = (typeof Section)[number];

const sectionWords: { readonly [S in Section]: string } = {
  settings: "Settings",
  bundles: "Bundles",
  models: "Models",
};

export const LEDE =
  "Settings change only by an operator change that records who, when and why. A change that loosens a check waits for a second person.";

/** `header.view-head`: title, the sections switch (no route of its own), the lede. */
export const viewHead = <M>(h: H<M>, section: Section, onSection: (section: Section) => M) =>
  h.header.class("view-head").children(
    h.h1.class("view-title").children("Agents' settings"),
    h.nav
      .class("sections")
      .attrs({ role: "tablist", "aria-label": "Parts of agents' settings" })
      .children(
        Section.map((s) =>
          h.button
            .key(s)
            .class("section-btn")
            .attrs({ type: "button", role: "tab", "aria-selected": s === section ? "true" : "false" })
            .on("click", onSection(s))
            .children(sectionWords[s]),
        ),
      ),
    h.p.class("view-lede").children(LEDE),
  );

// STATES

/** Skeleton cards in the shape of a change card, the table and the log. */
export const settingsSkeleton = <M>(h: H<M>) =>
  h.div
    .class("stack")
    .attrs({ role: "status", "aria-busy": "true", "aria-label": "Loading the settings", "data-state": "loading" })
    .children(
      h.div
        .class("card")
        .children(
          h.div
            .class("card-body")
            .children(
              h.span.class("skeleton").attr("data-w", "35"),
              h.span.class("skeleton").attr("data-w", "70"),
              h.span.class("skeleton").attr("data-w", "50"),
            ),
        ),
      h.div
        .class("card")
        .children(
          h.div
            .class("card-body")
            .children(
              h.span.class("skeleton").attr("data-w", "20"),
              h.span.class("skeleton").attr("data-w", "90"),
              h.span.class("skeleton").attr("data-w", "90"),
              h.span.class("skeleton").attr("data-w", "70"),
            ),
        ),
      h.div
        .class("card")
        .children(
          h.div
            .class("card-body")
            .children(h.span.class("skeleton").attr("data-w", "20"), h.span.class("skeleton").attr("data-w", "70")),
        ),
    );

/** The export could not be read: a reject banner with "Try again". */
export const loadFailed = <M>(h: H<M>, onRetry: M) =>
  h.div.attr("data-state", "load-error").children(
    banner(h, {
      tone: "reject",
      icon: "alert",
      role: "alert",
      text: "The settings could not be loaded.",
      action: { label: "Try again", onPress: onRetry },
    }),
  );

// THE WAITING CARD

/** A `proposed` change: person tone; a confirm button for any operator but the proposer. */
export const waitingCard = <M>(
  h: H<M>,
  change: SettingChange,
  options: Readonly<{ anchorDate: string; userId: string; onConfirm: M }>,
) =>
  h.article
    .key(`waiting-${change.changeId}`)
    .class("card")
    .attrs({ "data-card": "change", "data-tone": "person", "data-state": "proposed" })
    .children(
      h.header
        .class("card-head")
        .children(
          h.span.class("status").children(icon(h, "people"), "Waiting for a second person"),
          h.time.class("card-time").children(utcText(change.at)),
        ),
      h.div
        .class("card-body")
        .children(h.dl.class("kv").children(...changeRows(h, change, options.anchorDate, options.userId))),
      h.div
        .class("card-actions")
        .children(
          change.who === options.userId
            ? h.div
                .class("banner")
                .attrs({ "data-tone": "person", role: "note" })
                .style({ inlineSize: "100%" })
                .children(
                  icon(h, "lock"),
                  h.span.children("You proposed this change. A different operator must confirm it."),
                )
            : h.button
                .class("btn")
                .attr("type", "button")
                .on("click", options.onConfirm)
                .children(icon(h, "people"), "Confirm as second person"),
        ),
    );

// THE CURRENT SETTINGS CARD

/**
 * The applied (or confirmed) change of `setting` with the greatest `at` (its applied time); on a tie the later one in
 * export order. The export orders by proposal time, so a change proposed early and confirmed late is not last there.
 */
const lastChangeOf = (changes: ReadonlyArray<SettingChange>, setting: string): SettingChange | undefined =>
  changes.reduce<SettingChange | undefined>(
    (last, change) =>
      change.setting !== setting || change.state === "proposed"
        ? last
        : last === undefined || DateTime.toEpochMillis(change.at) >= DateTime.toEpochMillis(last.at)
          ? change
          : last,
    undefined,
  );

const lastChangedView = <M>(h: H<M>, change: SettingChange | undefined, anchorDate: string): Kids<M> => {
  if (change === undefined) return [h.span.class("none").children("no change in the log")];
  const day = workingDayText(anchorDate, change.workingDay);
  const who = partyView(h, change.who, change.whoName);
  return change.confirmer === undefined
    ? [`${day.charAt(0).toUpperCase()}${day.slice(1)}, `, who]
    : [
        `${day.charAt(0).toUpperCase()}${day.slice(1)}, `,
        who,
        " and ",
        partyView(h, change.confirmer, change.confirmerName),
      ];
};

const currentColumns: ReadonlyArray<Column> = [
  { key: "setting", header: "Setting" },
  { key: "value", header: "Value" },
  { key: "changed", header: "Last changed" },
];

/** The suggested run budgets as sent: per identity, µUSD with its mark and the runs it comes from with theirs. */
const suggestions = <M>(h: H<M>, exported: SettingsLogExport) => {
  const list = exported.suggestedBudgets ?? [];
  if (list.length === 0) return null;
  return h.div
    .class("card-body")
    .attr("data-part", "suggested-budgets")
    .children(
      h.p.class("subhead").children("Suggested run budgets: three times the median run"),
      h.dl.class("kv").children(
        ...list.flatMap((suggestion) =>
          row(
            h,
            suggestion.identity,
            LabelledNumber(h, {
              text: `${groupDigits(suggestion.microUsd.value)} µUSD`,
              label: suggestion.microUsd.label,
            }),
            " from ",
            LabelledNumber(h, countNumber(suggestion.runs)),
            suggestion.runs.value === 1 ? " run" : " runs",
          ),
        ),
      ),
      h.p
        .class("small muted")
        .children("A suggestion changes nothing. Only an operator change to the run budgets applies it."),
    );
};

/** The legend of the marks the card uses, once each. */
const legendFoot = <M>(h: H<M>, labels: ReadonlyArray<TrustLabel>) =>
  labels.length === 0
    ? null
    : h.footer
        .class("card-foot legend")
        .attr("aria-label", "Trust labels")
        .children(
          legendOf(labels).map(({ label }) =>
            h.span.key(label).class("trust").attr("data-trust", label).children(trustWords[label]),
          ),
        );

export const currentSettingsCard = <M>(
  h: H<M>,
  exported: SettingsLogExport,
  options: Readonly<{ anchorDate: string; onModels: M }>,
) => {
  const proposed = exported.changes.filter((change) => change.state === "proposed");
  const [table] = Table(h, {
    caption: "Current settings",
    columns: currentColumns,
    rows: exported.current,
    rowKey: (current) => current.setting,
    cell: (current, column) => {
      switch (column.key) {
        case "setting":
          return settingLabel(current.setting);
        case "value": {
          const waiting = proposed.filter((change) => change.setting === current.setting);
          return h.span.children(
            valueCell(h, current.value),
            ...waiting.map((change) =>
              h.span
                .key(change.changeId)
                .class("chip")
                .attr("data-tone", "person")
                .style({ marginInlineStart: "var(--s2)" })
                .children(`${valueText(change.value)} proposed`),
            ),
          );
        }
        default:
          return h.span.children(
            ...lastChangedView(h, lastChangeOf(exported.changes, current.setting), options.anchorDate),
          );
      }
    },
    legend: [],
  });
  const policy = exported.policy;
  const labels: Array<TrustLabel> = [
    ...(exported.suggestedBudgets ?? []).flatMap((s) => [s.microUsd.label, s.runs.label]),
    ...(policy === undefined ? [] : [policy.number.label]),
  ];
  return h.article
    .class("card")
    .attr("data-card", "settings")
    .children(
      // The table's caption is the card's title, as on the run trace: the card names itself once.
      h.div
        .class("card-body")
        .children(
          table,
          h.p.class("small muted").children("Every value is the result of the changes in the log below."),
        ),
      suggestions(h, exported),
      h.footer
        .class("card-foot")
        .children(
          h.span.children(
            "The teacher's, the analyst's and the scoring model's references are settings too. They are under ",
            h.button
              .class("section-btn")
              .attrs({ type: "button" })
              .style({ minBlockSize: "auto" })
              .on("click", options.onModels)
              .children("Models"),
            ".",
          ),
          policy === undefined
            ? null
            : h.span
                .attr("data-part", "policy")
                .children(
                  "Policy version ",
                  LabelledNumber(h, { text: groupDigits(policy.number.value), label: policy.number.label }),
                  ", content ",
                  h.span.class("id").attr("title", policy.hash).children(policy.hash.slice(0, 12)),
                ),
        ),
      legendFoot(h, labels),
    );
};

// THE CHANGE LOG

/** Every change `bootstrap` wrote, folded into ONE neutral card naming what it wrote and the seed users. */
export const firstSettingsCard = <M>(h: H<M>, changes: ReadonlyArray<SettingChange>, anchorDate: string) => {
  const [first] = changes;
  if (first === undefined) return null;
  const users = changes.filter((change) => change.setting === "user");
  const written = [
    ...new Set(changes.filter((change) => change.setting !== "user").map((c) => settingLabel(c.setting))),
  ];
  const userWords = users.map((change) => {
    const value = change.value as { readonly name?: unknown; readonly role?: unknown } | null;
    return typeof value === "object" && value !== null && typeof value.name === "string"
      ? `${value.name}${typeof value.role === "string" ? `, ${value.role}` : ""}`
      : valueText(change.value);
  });
  return h.article
    .key("first-settings")
    .class("card")
    .attrs({ "data-card": "change", "data-tone": "neutral", "data-state": "bootstrap" })
    .children(
      h.header
        .class("card-head")
        .children(
          h.span.class("status").children(icon(h, "check"), "First settings"),
          h.time.class("card-time").children(utcText(first.at)),
        ),
      h.div
        .class("card-body")
        .children(
          h.dl
            .class("kv")
            .children(
              ...row(
                h,
                "Written by",
                h.span.class("id").children("bootstrap"),
                `, ${workingDayText(anchorDate, first.workingDay)}. A principal of the kernel, not a person`,
              ),
              ...row(h, "What", written.join(", ")),
              ...(userWords.length === 0 ? [] : row(h, "Seed users", userWords.join(". "))),
              ...row(h, "Why", h.p.class("quote").children(first.why)),
            ),
        ),
    );
};

/** An applied (or confirmed) change: accept tone, its setting, value, proposer, why and confirmer. */
export const changeCard = <M>(
  h: H<M>,
  change: SettingChange,
  options: Readonly<{ anchorDate: string; userId: string }>,
) =>
  h.article
    .key(change.changeId)
    .class("card")
    .attrs({ "data-card": "change", "data-tone": "accept" satisfies Tone, "data-state": change.state })
    .children(
      h.header
        .class("card-head")
        .children(
          h.span.class("status").children(icon(h, "check"), change.state === "confirmed" ? "Confirmed" : "Applied"),
          h.h3.class("card-title").children(settingLabel(change.setting)),
          h.time.class("card-time").children(utcText(change.at)),
        ),
      h.div
        .class("card-body")
        .children(
          h.dl
            .class("kv")
            .children(
              ...row(h, "Value", valueCell(h, change.value)),
              ...row(
                h,
                "Proposed by",
                ...proposerView(h, change, options.userId),
                `, ${workingDayText(options.anchorDate, change.workingDay)}`,
              ),
              ...row(h, "Why", h.p.class("quote").children(change.why)),
              ...(change.confirmer === undefined
                ? []
                : row(h, "Confirmed by", partyView(h, change.confirmer, change.confirmerName))),
            ),
        ),
    );

/** No operator change yet: a quiet card. */
export const emptyLog = <M>(h: H<M>) =>
  h.article
    .class("card card--quiet")
    .attrs({ "data-card": "change", "data-state": "empty" })
    .children(
      h.div
        .class("card-body")
        .children(
          h.p.class("small muted").children("No operator change yet. Each change appears here with who, when and why."),
        ),
    );

// BUNDLES

const bundleColumns: ReadonlyArray<Column> = [
  { key: "version", header: "Version" },
  { key: "model", header: "Model reference" },
  { key: "memory", header: "Pinned memory version" },
  { key: "published", header: "Published" },
];

export const bundlesCard = <M>(h: H<M>, exported: SettingsLogExport) => {
  const [table] = Table<M, BundleListing>(h, {
    caption: "Student versions",
    columns: bundleColumns,
    rows: exported.bundles,
    rowKey: (bundle) => bundle.bundleVersionId,
    cell: (bundle, column) => {
      switch (column.key) {
        case "version":
          return idView(h, bundle.bundleVersionId);
        case "model":
          return `${bundle.model.modelId} on ${bundle.model.provider}`;
        case "memory":
          return idView(h, bundle.memoryVersionId);
        default:
          return utcText(bundle.at);
      }
    },
    legend: [],
  });
  return h.article
    .class("card")
    .attr("data-card", "bundles")
    .children(
      h.div
        .class("card-body")
        .children(
          exported.bundles.length === 0 ? h.p.class("small muted").children("No student version yet.") : table,
          h.p
            .class("reason")
            .children(
              "One bundle each. A bundle value changes only by a new version, and a new version reaches live work only through the gate. This screen publishes none.",
            ),
        ),
    );
};

// MODELS

type ModelRow = Readonly<{
  key: string;
  role: string;
  level: "student" | "teacher" | "none";
  listing?: SettingsLogExport["models"]["teacher"];
}>;

const modelColumns: ReadonlyArray<Column> = [
  { key: "role", header: "Role" },
  { key: "provider", header: "Provider" },
  { key: "model", header: "Model" },
  { key: "output", header: "Maximum output, tokens", numeric: true },
  { key: "where", header: "Where it is set" },
];

export const modelsCard = <M>(h: H<M>, exported: SettingsLogExport, onBundles: M) => {
  const rows: ReadonlyArray<ModelRow> = [
    { key: "student", role: "Student level", level: "student" },
    { key: "teacher", role: "Teacher level", level: "teacher", listing: exported.models.teacher },
    { key: "analyst", role: "Analyst", level: "none", listing: exported.models.analyst },
    { key: "scoring", role: "Scoring model", level: "none", listing: exported.models.scoring },
  ];
  const labels = rows.flatMap((r) =>
    r.listing?.maxOutputTokens === undefined ? [] : [r.listing.maxOutputTokens.label],
  );
  const [table] = Table<M, ModelRow>(h, {
    caption: "Model references",
    columns: modelColumns,
    rows,
    rowKey: (r) => r.key,
    cell: (r, column) => {
      const listing = r.listing;
      switch (column.key) {
        case "role":
          return h.span.class("level").attr("data-level", r.level).children(r.role);
        case "provider":
          return listing === undefined ? h.span.class("none").children("in its bundle") : listing.provider;
        case "model":
          return listing === undefined ? h.span.class("none").children("in its bundle") : listing.modelId;
        case "output":
          if (listing === undefined) return h.span.class("none").children("in its bundle");
          return listing.maxOutputTokens === undefined
            ? h.span.class("none").children("not in the price list")
            : LabelledNumber(h, countNumber(listing.maxOutputTokens));
        default:
          return listing === undefined
            ? h.span.children(
                "In its bundle. It changes only by a new student version. ",
                h.button
                  .class("section-btn")
                  .attrs({ type: "button" })
                  .style({ minBlockSize: "auto" })
                  .on("click", onBundles)
                  .children("See Bundles"),
              )
            : r.key === "analyst"
              ? "A setting of its own"
              : "A setting";
      }
    },
    legend: [],
  });
  return h.article
    .class("card")
    .attr("data-card", "models")
    .children(
      h.div.class("card-body").children(table),
      h.footer
        .class("card-foot")
        .children(
          h.span.children(
            "To change the teacher's, the analyst's or the scoring model's reference, propose a change below.",
          ),
        ),
      legendFoot(h, labels),
    );
};

// THE COMPOSER

/** The form's controls, so the first invalid one takes the focus (EXPERIENCE.md, "Field invalid"). */
export const composerRefs = {
  setting: Html.ref("SettingsComposer.setting", "select"),
  value: Html.ref("SettingsComposer.value", "input"),
  why: Html.ref("SettingsComposer.why", "textarea"),
} as const;

export type ComposerOptions<M> = Readonly<{
  open: boolean;
  draft: Draft;
  /** The settings the form may propose, in order. */
  settings: ReadonlyArray<string>;
  /** The chosen setting's current value in words, for "Now: …". */
  now: string | undefined;
  /** Missing fields, shown after a send was tried. */
  missing: ReadonlyArray<FieldName>;
  sending: boolean;
  error: string | undefined;
  onOpen: M;
  onCancel: M;
  onSubmit: M;
  onField: (name: FieldName, value: string) => M;
  ids: Readonly<{ setting: string; value: string; why: string }>;
}>;

/** `footer.composer`: the one button, or the open form that sends one `Propose`. */
export const composer = <M>(h: H<M>, options: ComposerOptions<M>) => {
  const foot = h.footer.class("composer").attr("style", "position:sticky;inset-block-end:0;--thread-w:1120px");
  if (!options.open) {
    return foot.children(
      h.div
        .class("composer-inner")
        .children(
          h.button
            .class("btn btn--lg")
            .attr("type", "button")
            .on("click", options.onOpen)
            .children(icon(h, "pen"), "Propose a change"),
          h.span
            .class("composer-hint hide-phone")
            .children("Sends an operator change with your name, the time and your reason."),
        ),
    );
  }
  const missing = new Set(options.missing);
  const errorId = (name: FieldName) => `${options.ids[name]}-error`;
  const errorLine = (name: FieldName) =>
    missing.has(name)
      ? h.p
          .class("field-error")
          .attrs({ id: errorId(name), role: "alert" })
          .children(missingWords[name])
      : null;
  const errorOf = (name: FieldName) =>
    missing.has(name) ? { id: errorId(name), text: missingWords[name] } : undefined;
  const invalid = (name: FieldName) => (missing.has(name) ? "true" : undefined);
  const off = options.sending;
  return foot.children(
    h.form
      .class("composer-inner")
      .attrs({ "aria-label": "Propose a change", novalidate: "" })
      .on("submit", options.onSubmit)
      .children(
        h.div
          .class("stack")
          .style({ inlineSize: "100%" })
          .children(
            options.error === undefined
              ? null
              : h.p.class("composer-error").attr("role", "alert").children(options.error),
            h.div.class("form-grid").children(
              selectField(h, {
                id: options.ids.setting,
                label: "Setting",
                value: options.draft.setting,
                placeholder: "Choose a setting",
                options: options.settings.map((setting) => ({ value: setting, text: settingLabel(setting) })),
                ref: composerRefs.setting,
                disabled: off,
                error: errorOf("setting"),
                hint: options.now === undefined ? undefined : { text: `Now: ${options.now}` },
                tall: true,
                onChange: (value) => options.onField("setting", value),
              }),
              h.div.class("field").children(
                h.label.class("field-label").attr("for", options.ids.value).children("New value"),
                h.input
                  .class("input")
                  .ref(composerRefs.value)
                  .attrs({
                    id: options.ids.value,
                    type: "text",
                    autocomplete: "off",
                    spellcheck: "false",
                    "aria-invalid": invalid("value"),
                    "aria-describedby": missing.has("value") ? errorId("value") : `${options.ids.value}-hint`,
                  })
                  .style({ minBlockSize: "44px" })
                  .disabled(off)
                  .value(options.draft.value)
                  .on("input", ({ value }) => options.onField("value", value)),
                h.span
                  .class("field-hint")
                  .attr("id", `${options.ids.value}-hint`)
                  .children("Written as JSON, in the form of the current value. A decimal takes a point: 0.85."),
                errorLine("value"),
              ),
            ),
            textareaField(h, {
              id: options.ids.why,
              label: "Why",
              value: options.draft.why,
              ref: composerRefs.why,
              disabled: off,
              error: errorOf("why"),
              hint: {
                id: `${options.ids.why}-hint`,
                text: "Required. Recorded as written, with your name and the time.",
              },
              onInput: (value) => options.onField("why", value),
            }),
            h.div.class("row").children(
              h.button
                .class("btn")
                .attrs({ type: "submit", "aria-busy": off ? "true" : undefined })
                .disabled(off)
                .children(off ? "Proposing" : "Propose change"),
              h.button
                .class("btn btn--secondary")
                .attr("type", "button")
                .disabled(off)
                .on("click", options.onCancel)
                .children("Cancel"),
            ),
          ),
      ),
  );
};

// THE CONFIRM DIALOG

export type ConfirmDialogOptions<M> = Readonly<{
  /** The waiting change, or `undefined` while the dialog is closed. */
  change: SettingChange | undefined;
  why: string;
  /** A confirm was tried with an empty why: its line shows. */
  whyMissing: boolean;
  sending: boolean;
  /** The refusal's sentence on the dialog's first line, if the last send was refused. */
  error: string | undefined;
  /** The change's key and value rows, drawn by the page. */
  details: (change: SettingChange) => View.Input<M>;
  onWhy: (value: string) => M;
  onSubmit: M;
  onRequestClose: (reason: DialogDismissReason) => M;
}>;

/**
 * "Confirm as second person" (story 62, REQ-252, AD-13), mockup 07 state `confirm`: the kit's dialog frame with the
 * waiting change, the why field and two buttons. Its one action sends one `Confirm`.
 */
export const confirmDialog = <M>(h: H<M>, options: ConfirmDialogOptions<M>) => {
  const change = options.change;
  return dialogFrame(h, {
    key: "confirm-dialog",
    open: change !== undefined,
    title: "Confirm this change as second person?",
    card: "confirm",
    onRequestClose: options.onRequestClose,
    body: ({ cancel }) => {
      if (change === undefined) return null;
      const whyId = h.id("confirm-why");
      return [
        options.error === undefined ? null : h.p.class("composer-error").attr("role", "alert").children(options.error),
        h.dl.class("kv").children(options.details(change)),
        h.p.class("small muted").children("The change applies when you confirm."),
        h.form
          .class("stack")
          .attrs({ novalidate: "", "aria-label": "Confirm as second person" })
          .on("submit", options.onSubmit)
          .children(
            textareaField(h, {
              id: whyId,
              label: "Why you confirm",
              value: options.why,
              disabled: options.sending,
              error: options.whyMissing
                ? { id: h.id("confirm-why-error"), text: "Write why you confirm. It is recorded as written." }
                : undefined,
              hint: {
                id: h.id("confirm-why-hint"),
                text: "Required. Recorded as written, with your name and the time.",
              },
              onInput: options.onWhy,
            }),
            h.div.class("dialog-actions").children(
              cancel("Cancel", { disabled: options.sending }),
              h.button
                .class("btn")
                .attrs({ type: "submit", "aria-busy": options.sending ? "true" : undefined })
                .disabled(options.sending)
                .children(options.sending ? "Confirming" : "Confirm change"),
            ),
          ),
      ];
    },
  });
};
