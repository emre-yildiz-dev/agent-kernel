/**
 * The chat thread's pieces (story 32, REQ-243, REQ-245, mockup 01), in the classes of `kernel.css`: a day divider, the
 * employee's "Receipt sent" message with the stored image's thumbnail and the local time, and one card per job: the
 * job "Received", its `Decision`, or its `HandOff`. Skeleton cards while the export loads.
 *
 * Values are drawn as the `jobs` export sent them (AD-20): the card's state comes from the row's status, the
 * decision's outcome and its `provisional` flag; the reason is shown as written and never read for a state. The only
 * derivation is writing the row's time in the employee's local time, which is formatting, not computing.
 */
import { DateTime, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import type { JobsRow } from "./jobs.js";
import { ReceiptImage } from "./jobs.js";

// ICONS — the mockup's sprite, drawn inline. `shell.ts` holds the shared ones; these are the chat's own.

type CardIcon = "check" | "x" | "person";

const iconPaths: { readonly [I in CardIcon]: ReadonlyArray<string> } = {
  check: ["M5 12.5l4.5 4.5L19 7.5"],
  x: ["M6.5 6.5l11 11M17.5 6.5l-11 11"],
  person: ["M15.5 8a3.5 3.5 0 1 1-7 0a3.5 3.5 0 1 1 7 0z", "M5 20c.8-3.6 3.6-5.5 7-5.5s6.2 1.9 7 5.5"],
};

const cardIcon = <M>(h: Html.H<M>, name: CardIcon) =>
  h.svg
    .class("icon")
    .attrs({ viewBox: "0 0 24 24", "aria-hidden": "true" })
    .children(iconPaths[name].map((d) => h.path.attr("d", d)));

// TIME, IN THE EMPLOYEE'S LOCAL TIME

const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const months = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

const localDate = (at: DateTime.Utc): Date => new Date(DateTime.toEpochMillis(at));

const twoDigits = (n: number): string => (n < 10 ? `0${n}` : String(n));

/** `09:41`: the hour and minute of `at` in the browser's time zone. */
export const localTime = (at: DateTime.Utc): string => {
  const date = localDate(at);
  return `${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}`;
};

/**
 * The day divider's words for the local calendar day of `at` (mockup 01): `Today` when it is the local day of `now`,
 * else `Tuesday 8 December`.
 */
export const localDay = (at: DateTime.Utc, now: Date): string => {
  const date = localDate(at);
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return "Today";
  }
  return `${weekdays[date.getDay()] ?? ""} ${date.getDate()} ${months[date.getMonth()] ?? ""}`;
};

// THE THREAD

/** `.thread-day`: the local day the rows under it were sent. */
export const DayDivider = <M>(h: Html.H<M>, day: string) => h.span.class("thread-day").children(day);

const ThumbMessage = UiSchema.TaggedEnum({ Never: {} });

/**
 * `.receipt--thumb`: the stored image, read by its id (AD-22: every party sees the same bytes). While it loads, or
 * when it cannot be read, the thumb is drawn empty.
 */
export const ReceiptThumb = Html.component({
  name: "ReceiptThumb",
  props: Schema.Struct({ imageId: ReceiptImage.args.fields.imageId }),
  model: Schema.Null,
  message: ThumbMessage,
  queries: { image: { query: ReceiptImage, args: ({ props }) => ({ imageId: props.imageId }) } },
}).make({
  init: () => null,
  update: { Never: ($) => $.model },
  view: (h) =>
    h.span.class("receipt receipt--thumb").children(
      AsyncResult.match(h.queries.image, {
        onInitial: () => null,
        onFailure: () => null,
        onSuccess: ({ value }) =>
          h.img.attrs({ src: value, alt: "The receipt as sent" }).style({
            display: "block",
            inlineSize: "100%",
            blockSize: "100%",
            objectFit: "cover",
          }),
      }),
    ),
});

/** `.msg-out`: the employee's own message, "Receipt sent", with the stored image and the local time it was sent. */
export const SentMessage = <M>(h: Html.H<M>, row: JobsRow) => {
  const [imageId] = row.imageIds;
  return h.div
    .class("msg-out")
    .attr("data-job", row.jobId)
    .children(
      imageId === undefined
        ? h.span.class("receipt receipt--thumb")
        : ReceiptThumb(h, { key: imageId, props: { imageId } }),
      h.span.children(h.b.children("Receipt sent"), h.span.class("muted").children(localTime(row.at))),
    );
};

/** The job is recorded and waits for its answer: one quiet "Received" card (the export has one status, `open`). */
const ReceivedCard = <M>(h: Html.H<M>, row: JobsRow) =>
  h.article
    .class("card card--quiet")
    .attrs({ "data-card": "job-status", "data-tone": "neutral" })
    .children(
      h.header
        .class("card-head")
        .children(
          h.span.class("status").children(cardIcon(h, "check"), "Received"),
          h.time.class("card-time").children(localTime(row.at)),
        ),
      h.div.class("card-body").children(h.p.class("small muted").children("Waiting to be read.")),
    );

/** The `Decision`: accepted or rejected by its outcome, its reason as sent, provisional until the payment run. */
const DecisionCard = <M>(h: Html.H<M>, decision: NonNullable<JobsRow["decision"]>) => {
  const accepted = decision.outcome === "accept";
  return h.article
    .class("card")
    .attrs({ "data-card": "decision", "data-tone": accepted ? "accept" : "reject" })
    .children(
      h.header
        .class("card-head")
        .children(
          h.span.class("status").children(cardIcon(h, accepted ? "check" : "x"), accepted ? "Accepted" : "Rejected"),
        ),
      h.div.class("card-body").children(h.p.class("reason").children(decision.reason)),
      decision.provisional ? h.footer.class("card-foot").children("Provisional until the payment run.") : null,
    );
};

/** The `HandOff`: the job is with a person. It promises a person's decision and names no place or time. */
const HandOffCard = <M>(h: Html.H<M>) =>
  h.article
    .class("card")
    .attrs({ "data-card": "hand-off", "data-tone": "person" })
    .children(
      h.header.class("card-head").children(h.span.class("status").children(cardIcon(h, "person"), "With a person")),
      h.div
        .class("card-body")
        .children(
          h.p
            .class("reason")
            .children(
              "This receipt could not be decided automatically. A person on the finance team decides it. You do not need to send it again.",
            ),
        ),
    );

/** The kernel's card for one job, from its status and the out message the export sent with it. */
export const JobCard = <M>(h: Html.H<M>, row: JobsRow) => {
  if (row.status === "decided" && row.decision !== undefined) return DecisionCard(h, row.decision);
  if (row.status === "handed-off" && row.handOff !== undefined) return HandOffCard(h);
  return ReceivedCard(h, row);
};

/** Skeleton cards in the shape of the thread while the export loads; never a spinner alone. */
export const ThreadSkeleton = <M>(h: Html.H<M>) =>
  h.div
    .style({ display: "contents" })
    .attrs({ role: "status", "aria-busy": "true", "aria-label": "Loading your receipts" })
    .children(
      // Mockup 01: the first card has three bars, the second two.
      [
        ["20", "90", "70"],
        ["20", "70"],
      ].flatMap((bars) => [
        h.div
          .class("msg-out")
          .attr("aria-hidden", "true")
          .style({ inlineSize: "11rem" })
          .children(
            h.span.class("receipt receipt--thumb"),
            h.span.style({ flex: "1" }).children(h.span.class("skeleton").attr("data-w", "90")),
          ),
        h.div
          .class("card")
          .attr("aria-hidden", "true")
          .children(
            h.div.class("card-body").children(bars.map((width) => h.span.class("skeleton").attr("data-w", width))),
          ),
      ]),
    );
