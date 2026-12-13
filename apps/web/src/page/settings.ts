/**
 * Agents' settings (story 62, REQ-241, REQ-243, REQ-252, INV-13, INV-17, INV-20, AD-13), mockup 07: the `settingsLog`
 * export as three sections (Settings, Bundles, Models) and the two sends of an operator change: "Propose a change" in
 * the composer at the foot, and "Confirm as second person" in a dialog.
 *
 * - **Reads**: the export (`SettingsLogQuery`, tagged `RecordExports`): the shell's update stream refetches it, and so
 *   does every recorded change. Nothing is optimistic (INV-13): a value, a waiting card or a log card changes only when
 *   the refetched export says so. "Try again" refetches the exports.
 * - **Sends**: each action sends exactly one `inbox.operatorChange` (REQ-241): a `Propose {setting, value, why}` or a
 *   `Confirm {changeId, why}`. The composer and the dialog are closed to a second press while their send is in flight.
 *   Who proposes and who confirms is the session's principal (INV-17); the page knows the session's `userId` only to
 *   tell the proposer's own waiting card, which has no confirm button.
 * - **Answers**: a 202 closes the form or the dialog with a toast that repeats the button's word. A `Propose` answered
 *   `ConfirmationMissing` is recorded and waits: the toast says so. A `Confirm` refused `ConfirmerIsProposer` closes
 *   the dialog and a reject banner says the proposer cannot confirm. Every other refusal stays on the composer's or the
 *   dialog's first line, with the text kept.
 * - **The sections switch** is a row of buttons inside the view, with no route of its own. The composer shows on
 *   Settings and Models once the export is read; never on Bundles, while loading, or when the export could not be read.
 *
 * Only what the person typed and chose lives in the Model; every fetched value lives in the query result.
 */
import { DateTime, Layer, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { DialogDismissReason } from "effect/ui/kit";
import { RefetchExports } from "../refresh.js";
import {
  afterExpiry,
  ExpireToast,
  nextToast,
  TOAST_SECONDS,
  Toast,
  toastMessageFields,
  toastView,
} from "../ui/kit/toast.js";
import { banner } from "../ui/shell.js";
import { Refusal, SendOperatorChange, sendMessageFields } from "./settings/commands.js";
import {
  currentValueOf,
  Draft,
  draftFor,
  FieldName,
  missingOf,
  parsedValue,
  proposableSettings,
  refusalWords,
  valueText,
} from "./settings/fields.js";
import { type SettingChange, SettingsLogQuery } from "./settings/queries.js";
import {
  bundlesCard,
  changeCard,
  changeRows,
  composer,
  composerRefs,
  confirmDialog,
  currentSettingsCard,
  emptyLog,
  firstSettingsCard,
  loadFailed,
  modelsCard,
  Section,
  settingsSkeleton,
  viewHead,
  waitingCard,
} from "./settings/view.js";

// MODEL

const SectionSchema = Schema.Literals(Section);

const emptyDraft: Draft = { setting: "", value: "", why: "" };

export const SettingsModel = Schema.Struct({
  section: SectionSchema,
  composerOpen: Schema.Boolean,
  draft: Draft,
  /** A propose was tried: missing fields show their line. */
  tried: Schema.Boolean,
  proposing: Schema.Boolean,
  proposeError: Schema.NullOr(Refusal),
  /** The waiting change the dialog confirms; `null` while the dialog is closed. */
  confirmId: Schema.NullOr(Schema.String),
  confirmWhy: Schema.String,
  confirmTried: Schema.Boolean,
  confirming: Schema.Boolean,
  confirmError: Schema.NullOr(Refusal),
  /** The kernel refused a confirmation by the change's proposer: the banner says so until the next confirm. */
  proposerRefused: Schema.Boolean,
  toast: Schema.NullOr(Toast),
  /** How many toasts were raised: the next one's id. */
  toasts: Schema.Number,
});
export type SettingsModel = typeof SettingsModel.Type;

// MESSAGES

export const SettingsMessage = UiSchema.TaggedEnum({
  ...sendMessageFields,
  ...toastMessageFields,
  ClickedSection: { section: SectionSchema },
  ClickedProposeChange: {},
  ClickedCancelComposer: {},
  /** A setting was chosen: the value field is prefilled with its current value as JSON. */
  ChosenSetting: { setting: Schema.String, value: Schema.String },
  ChangedField: { name: FieldName, value: Schema.String },
  SubmittedComposer: {},
  ClickedConfirm: { changeId: Schema.String },
  ChangedConfirmWhy: { value: Schema.String },
  SubmittedConfirm: {},
  RequestedCloseConfirm: { reason: DialogDismissReason },
  ClickedTryAgain: {},
});
export type SettingsMessage = typeof SettingsMessage.Type;

/** Moves the focus to the first invalid control of the composer. */
const focusOn = (name: FieldName) => {
  const done = () => Component.noop;
  switch (name) {
    case "setting":
      return HtmlCommand.focus(composerRefs.setting, done);
    case "value":
      return HtmlCommand.focus(composerRefs.value, done);
    case "why":
      return HtmlCommand.focus(composerRefs.why, done);
  }
};

const closedDialog = { confirmId: null, confirmWhy: "", confirmTried: false, confirming: false, confirmError: null };

// COMPONENT

export const SettingsPageNoDeps = Html.component({
  name: "SettingsPage",
  props: Schema.Struct({
    /** The session's user: their own waiting change has no confirm button. */
    userId: Schema.String,
    /** The session's date of working day 1, for a working day's date. */
    anchorDate: Schema.String,
  }),
  model: SettingsModel,
  message: SettingsMessage,
  queries: { log: { query: SettingsLogQuery, args: () => ({}) } },
}).make({
  init: () => ({
    section: "settings",
    composerOpen: false,
    draft: emptyDraft,
    tried: false,
    proposing: false,
    proposeError: null,
    ...closedDialog,
    proposerRefused: false,
    toast: null,
    toasts: 0,
  }),
  update: {
    ClickedSection: ($, { section }) => $.evolve({ section }),
    ClickedProposeChange: ($) => $.evolve({ composerOpen: true }),
    ClickedCancelComposer: ($) =>
      $.model.proposing
        ? $.model
        : $.evolve({ composerOpen: false, draft: emptyDraft, tried: false, proposeError: null }),
    ChosenSetting: ($, { setting, value }) =>
      $.model.proposing ? $.model : $.evolve({ draft: { ...$.model.draft, setting, value } }),
    ChangedField: ($, { name, value }) =>
      $.model.proposing ? $.model : $.evolve({ draft: { ...$.model.draft, [name]: value } }),
    SubmittedComposer: ($) => {
      if ($.model.proposing) return $.model;
      const draft = $.model.draft;
      const [first] = missingOf(draft);
      if (first !== undefined) return $.evolve({ tried: true }).run(focusOn(first));
      const parsed = parsedValue(draft.value);
      if (parsed === undefined) return $.model;
      return $.evolve({ tried: true, proposing: true, proposeError: null }).run(
        SendOperatorChange.make({
          message: { _tag: "Propose", setting: draft.setting, value: parsed.value, why: draft.why },
        }),
      );
    },
    ClickedConfirm: ($, { changeId }) =>
      $.model.confirming ? $.model : $.evolve({ ...closedDialog, confirmId: changeId, proposerRefused: false }),
    ChangedConfirmWhy: ($, { value }) => ($.model.confirming ? $.model : $.evolve({ confirmWhy: value })),
    SubmittedConfirm: ($) => {
      const { confirmId, confirmWhy, confirming } = $.model;
      if (confirming || confirmId === null) return $.model;
      if (confirmWhy.trim() === "") return $.evolve({ confirmTried: true });
      return $.evolve({ confirmTried: true, confirming: true, confirmError: null }).run(
        SendOperatorChange.make({ message: { _tag: "Confirm", changeId: confirmId as never, why: confirmWhy } }),
      );
    },
    // A close is a request: refused while the confirmation is in flight.
    RequestedCloseConfirm: ($) => ($.model.confirming ? $.model : $.evolve(closedDialog)),
    SucceededSendOperatorChange: ($, { action, waits }) => {
      const raised = nextToast($.model.toasts, {
        text:
          action === "confirm"
            ? "Change confirmed"
            : waits
              ? "Change proposed. It waits for a second person."
              : "Change proposed",
        tone: waits ? "person" : "accept",
      });
      const closed =
        action === "propose"
          ? { composerOpen: false, draft: emptyDraft, tried: false, proposing: false, proposeError: null }
          : { ...closedDialog, proposerRefused: false };
      return $.evolve({ ...closed, ...raised }).run(
        RefetchExports.make(),
        ExpireToast.make({ id: raised.toast.id, seconds: TOAST_SECONDS }),
      );
    },
    FailedSendOperatorChange: ($, { action, refusal }) => {
      if (action === "propose") return $.evolve({ proposing: false, proposeError: refusal });
      if (refusal._tag === "ConfirmerIsProposer") {
        return $.evolve({ ...closedDialog, proposerRefused: true }).run(RefetchExports.make());
      }
      return $.evolve({ confirming: false, confirmError: refusal });
    },
    ExpiredToast: ($, { id }) => $.evolve({ toast: afterExpiry($.model.toast, id) }),
    ClickedDismissToast: ($) => $.evolve({ toast: null }),
    ClickedTryAgain: ($) => $.run(RefetchExports.make()),
  },
  view: (h, model) => {
    const { anchorDate, userId } = h.props;
    const log = h.queries.log;
    const exported = AsyncResult.isSuccess(log) ? log.value : undefined;
    const proposed = exported?.changes.filter((change) => change.state === "proposed") ?? [];

    const settingsSection = () => {
      if (exported === undefined) return null;
      const bootstrapped = exported.changes.filter((change) => change.who === "bootstrap");
      // The export orders by proposal time; the log is drawn by `at` (the applied time), stable on ties.
      const logged = exported.changes
        .filter((change) => change.who !== "bootstrap" && change.state !== "proposed")
        .map((change, index) => ({ change, index }))
        .sort((a, b) => DateTime.toEpochMillis(a.change.at) - DateTime.toEpochMillis(b.change.at) || a.index - b.index)
        .map(({ change }) => change);
      const people = exported.changes.filter((change) => change.who !== "bootstrap");
      return h.div
        .class("stack")
        .attr("data-state", people.length === 0 ? "empty" : "populated")
        .children(
          model.proposerRefused
            ? banner(h, {
                tone: "reject",
                icon: "alert",
                role: "alert",
                text: "Not confirmed. The proposer of a change cannot confirm it.",
              })
            : null,
          ...proposed.map((change) =>
            waitingCard(h, change, {
              anchorDate,
              userId,
              onConfirm: SettingsMessage.ClickedConfirm({ changeId: change.changeId }),
            }),
          ),
          currentSettingsCard(h, exported, {
            anchorDate,
            onModels: SettingsMessage.ClickedSection({ section: "models" }),
          }),
          h.h2.class("subhead").children("Change log, newest last"),
          firstSettingsCard(h, bootstrapped, anchorDate),
          ...(logged.length === 0
            ? [emptyLog(h)]
            : logged.map((change) => changeCard(h, change, { anchorDate, userId }))),
        );
    };

    const content = AsyncResult.match(log, {
      onInitial: () => settingsSkeleton(h),
      onFailure: () => loadFailed(h, SettingsMessage.ClickedTryAgain()),
      onSuccess: ({ value }) =>
        model.section === "bundles"
          ? h.div.class("stack").children(bundlesCard(h, value))
          : model.section === "models"
            ? h.div
                .class("stack")
                .children(modelsCard(h, value, SettingsMessage.ClickedSection({ section: "bundles" })))
            : settingsSection(),
    });

    const showComposer = exported !== undefined && model.section !== "bundles";
    const now =
      exported === undefined || model.draft.setting === ""
        ? undefined
        : valueText(currentValueOf(exported, model.draft.setting));
    const confirming: SettingChange | undefined =
      model.confirmId === null ? undefined : proposed.find((change) => change.changeId === model.confirmId);

    return h.div
      .attr("data-section", model.section)
      .style({ position: "relative", minBlockSize: "100%", display: "flex", flexDirection: "column" })
      .children(
        toastView(h, model.toast, { onDismiss: SettingsMessage.ClickedDismissToast() }),
        h.div
          .class("thread thread--wide")
          .style({ flex: "1" })
          .children(
            viewHead(h, model.section, (section) => SettingsMessage.ClickedSection({ section })),
            content,
          ),
        showComposer && exported !== undefined
          ? composer(h, {
              open: model.composerOpen,
              draft: model.draft,
              settings: proposableSettings(exported),
              now,
              missing: model.tried ? missingOf(model.draft) : [],
              sending: model.proposing,
              error: model.proposeError === null ? undefined : refusalWords("propose", model.proposeError),
              onOpen: SettingsMessage.ClickedProposeChange(),
              onCancel: SettingsMessage.ClickedCancelComposer(),
              onSubmit: SettingsMessage.SubmittedComposer(),
              onField: (name, value) =>
                name === "setting"
                  ? SettingsMessage.ChosenSetting({
                      setting: value,
                      value: value === "" ? "" : draftFor(exported, value, "").value,
                    })
                  : SettingsMessage.ChangedField({ name, value }),
              ids: { setting: h.id("propose-setting"), value: h.id("propose-value"), why: h.id("propose-why") },
            })
          : null,
        confirmDialog(h, {
          change: confirming,
          why: model.confirmWhy,
          whyMissing: model.confirmTried && model.confirmWhy.trim() === "",
          sending: model.confirming,
          error: model.confirmError === null ? undefined : refusalWords("confirm", model.confirmError),
          details: (change) => changeRows(h, change, anchorDate, userId),
          onWhy: (value) => SettingsMessage.ChangedConfirmWhy({ value }),
          onSubmit: SettingsMessage.SubmittedConfirm(),
          onRequestClose: (reason) => SettingsMessage.RequestedCloseConfirm({ reason }),
        }),
      );
  },
});

/** The page with its read and its Commands. What they need is left open: `ApiClient`, the root's. */
export const SettingsPage = SettingsPageNoDeps.pipe(
  Component.provide(Layer.mergeAll(SettingsLogQuery.layer, SendOperatorChange.layer, RefetchExports.layer)),
);
