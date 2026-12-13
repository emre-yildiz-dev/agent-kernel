/**
 * The employee chat (story 32, REQ-241, REQ-243, REQ-245, mockup 01): the employee's `jobs` export drawn as a thread of
 * cards, newest last, with the receipt upload as its composer and the whole view as the drop zone.
 *
 * - **The thread** is `JobsQuery`, tagged `RecordExports`: the shell's update stream refetches it on every notice, poll
 *   and reconnect, and a sent job refetches it at once. Nothing is optimistic: a job's card appears when the export
 *   holds it (AD-20).
 * - **The upload** is the shared `ImageUpload` over kit `FileDrop`. The thread goes into its slot `thread`, so the drop
 *   zone is the whole view; its own message ("Receipt sent") is hidden once the export holds the job, so it is drawn
 *   once.
 * - **States**: loading (skeleton cards), empty, could not load (a reject banner with "Try again"), updates lost (a
 *   person banner while the shell's connection is down), and the drop veil while a file is dragged over.
 *
 * - **Questions** (story 70, AD-21): the question field sits in the composer's slot `composer`; each question asked
 *   joins the thread in time order among the jobs, as the person's message and its answer card. The history lives in
 *   this model only: no export lists a person's questions.
 */
import { JobId } from "@kernel/domain/ids";
import { DateTime, Layer, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { AnswerQuery, QuestionCostQuery, SendQuestion } from "../question/answer.js";
import { QuestionEntry } from "../question/card.js";
import { QuestionFieldNoDeps } from "../question/field.js";
import { AskedQuestion, entryKey } from "../question/thread.js";
import { Connection, RefetchExports } from "../refresh.js";
import { ImageUploadNoDeps, SendJob } from "../ui/imageUpload.js";
import { ShrinkPhoto } from "../ui/photo.js";
import { banner, icon } from "../ui/shell.js";
import { DayDivider, JobCard, localDay, SentMessage, ThreadSkeleton } from "./chat/cards.js";
import { JobsQuery, type JobsRow, ReceiptImage } from "./chat/jobs.js";

// MODEL

export const ChatModel = Schema.Struct({
  /** The job the upload sent last: its "Receipt sent" is drawn by the upload until the export holds it. */
  sentJobId: Schema.NullOr(JobId),
  /** The questions asked in this visit, oldest first (story 70). */
  asked: Schema.Array(AskedQuestion),
});
export type ChatModel = typeof ChatModel.Type;

export const ChatMessage = UiSchema.TaggedEnum({
  SentJob: { jobId: JobId },
  ClickedRetryJobs: {},
  Asked: { entry: AskedQuestion },
});
export type ChatMessage = typeof ChatMessage.Type;

// VIEW

type H = Html.H<ChatMessage>;

/** The rows in time order, newest last; the export states no order, so `at` and then the job id decide. */
export const inThreadOrder = (rows: ReadonlyArray<JobsRow>): ReadonlyArray<JobsRow> =>
  [...rows].sort((a, b) => {
    const at = DateTime.toEpochMillis(a.at) - DateTime.toEpochMillis(b.at);
    return at !== 0 ? at : a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0;
  });

/** One question of the thread, with its place among the asked ones (its key). */
type AskedItem = Readonly<{ entry: AskedQuestion; index: number }>;

/** A job of the thread: the employee's message and the kernel's card. */
const jobItem = (h: H, row: JobsRow) => [
  SentMessage(h, row).key(`sent-${row.jobId}`),
  JobCard(h, row).key(`card-${row.jobId}`),
];

/** A question of the thread: the employee's message and the answer card (story 70). */
/** What an answer card needs from the session: the anchor of the working days and the daily question limit. */
type AskContext = Readonly<{ anchorDate: string | null; questionsPerDay: number | null }>;

const questionItem = (h: H, { entry, index }: AskedItem, { anchorDate, questionsPerDay }: AskContext) => [
  QuestionEntry(h, {
    key: entryKey(entry, index),
    entry,
    surface: "employee",
    anchorDate,
    questionsPerDay,
    onAsked: (next) => ChatMessage.Asked({ entry: next }),
  }),
];

type ThreadNode =
  | ReturnType<typeof DayDivider<ChatMessage>>
  | ReturnType<typeof jobItem>[number]
  | ReturnType<typeof questionItem>[number];

/**
 * The thread: a day divider before each local day, then each job's message and the kernel's card, and each question
 * with its answer card, merged by time. A question asked at the same instant as a job comes after it.
 */
const threadOf = (
  h: H,
  rows: ReadonlyArray<JobsRow>,
  asked: ReadonlyArray<AskedItem>,
  now: Date,
  context: AskContext,
): Array<ThreadNode> => {
  const items = [
    ...inThreadOrder(rows).map((row) => ({ at: row.at, row, asked: undefined })),
    ...asked.map((item) => ({ at: item.entry.at, row: undefined, asked: item })),
  ].sort(
    (a, b) =>
      DateTime.toEpochMillis(a.at) - DateTime.toEpochMillis(b.at) ||
      (a.row === undefined ? 1 : 0) - (b.row === undefined ? 1 : 0),
  );
  let day: string | undefined;
  return items.flatMap((item): Array<ThreadNode> => {
    const rowDay = localDay(item.at, now);
    const divider = rowDay === day ? [] : [DayDivider(h, rowDay).key(`day-${rowDay}`)];
    day = rowDay;
    if (item.row !== undefined) return [...divider, ...jobItem(h, item.row)];
    return item.asked === undefined ? divider : [...divider, ...questionItem(h, item.asked, context)];
  });
};

const emptyThread = (h: H) =>
  h.div
    .class("empty")
    .children(
      icon(h, "receipt"),
      h.h2.children("No receipts yet"),
      h.p.children("Add a photo of a receipt. The answer arrives here, usually within seconds."),
    );

const updatesLost = (h: H) =>
  banner(h, {
    tone: "person",
    icon: "alert",
    role: "status",
    text: "Live updates stopped. Reconnecting. New answers appear when the connection returns.",
  });

// COMPONENT

export const ChatPageNoDeps = Html.component({
  name: "ChatPage",
  props: Schema.Struct({
    /** The shell's update stream, for the banner when updates are lost. */
    connection: Connection,
    /** The anchor of the working days, for an answer's words (story 70). */
    anchorDate: Schema.optionalKey(Schema.String),
    /** The daily question limit, from the session export when it sent one (story 70). */
    questionsPerDay: Schema.optionalKey(Schema.Number),
  }),
  model: ChatModel,
  message: ChatMessage,
  queries: { jobs: { query: JobsQuery, args: () => ({}) } },
}).make({
  init: () => ({ sentJobId: null, asked: [] }),
  update: {
    // The job is recorded: fetch the export at once, so its card follows without waiting for a notice.
    SentJob: ($, { jobId }) => $.evolve({ sentJobId: jobId }).run(RefetchExports.make()),
    ClickedRetryJobs: ($) => $.run(RefetchExports.make()),
    Asked: ($, { entry }) => $.evolve({ asked: (asked) => [...asked, entry] }),
  },
  view: (h, model) => {
    const jobs = h.queries.jobs;
    const rows = AsyncResult.isSuccess(jobs) ? jobs.value.rows : [];
    const inThread = model.sentJobId !== null && rows.some((row) => row.jobId === model.sentJobId);
    const down = h.props.connection === "Reconnecting" || h.props.connection === "Offline";
    const asked = model.asked.map((entry, index) => ({ entry, index }));
    const context = { anchorDate: h.props.anchorDate ?? null, questionsPerDay: h.props.questionsPerDay ?? null };
    // One box for every state, laid out as part of the thread around it (`display: contents`). The questions are
    // drawn in it in every state, under the same parent, so a card keeps its instance when the jobs arrive.
    const thread = (rows: ReadonlyArray<JobsRow>) => threadOf(h, rows, asked, new Date(), context);
    const state = AsyncResult.match(jobs, {
      onInitial: () => ({ name: "loading", lead: ThreadSkeleton(h).key("skeleton"), items: thread([]) }),
      onFailure: () => ({
        name: "load-error",
        lead: banner(h, {
          tone: "reject",
          icon: "alert",
          role: "alert",
          text: "Your receipts could not be loaded.",
          action: { label: "Try again", onPress: ChatMessage.ClickedRetryJobs() },
        }).key("load-error"),
        items: thread([]),
      }),
      onSuccess: ({ value }) =>
        value.rows.length === 0 && asked.length === 0
          ? { name: "empty", lead: emptyThread(h).key("empty"), items: [] }
          : { name: "populated", lead: null, items: thread(value.rows) },
    });
    const part = h.div
      .style({ display: "contents" })
      .attr("data-state", state.name)
      .children(state.lead, ...state.items);
    return ImageUploadNoDeps(h, {
      key: "upload",
      props: { inThread },
      // The updates-lost banner sits at the top of the thread in every state: loading, empty, failed or populated.
      slots: {
        thread: [h.h1.class("sr").children("Chat"), down ? updatesLost(h) : null, part],
        composer: QuestionFieldNoDeps(h, {
          key: "ask-field",
          props: { surface: "employee" },
          onEmit: { Asked: ({ entry }) => ChatMessage.Asked({ entry }) },
        }),
      },
      onEmit: { SentJob: ({ jobId }) => ChatMessage.SentJob({ jobId }) },
    });
  },
});

/**
 * The page with its domain Layers: the reads and the upload's Commands. What they need is left open: `ApiClient`, which
 * the entry module provides and a whole-app test swaps for a fake server, and `RefetchExports`, which the root provides.
 */
export const ChatPage = ChatPageNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      JobsQuery.layer,
      ReceiptImage.layer,
      ShrinkPhoto.layer,
      SendJob.layer,
      AnswerQuery.layer,
      // Required by the card's type; never read here, since only the operator's card reads energy.
      QuestionCostQuery.layer,
      SendQuestion.layer,
    ),
  ),
);
