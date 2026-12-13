/**
 * The layout of a trace (story 33, REQ-246, AD-20): pure functions from the `trace` export's entries to the cards of
 * the timeline, the route line and the calls of a card, and the words the screen says for steps, events, triggers
 * and outcomes. Grouping is layout, not computing: every entry stays in its place, in append order, and no number is
 * derived from another.
 *
 * - `cardsOf`: consecutive entries with the same `step` make one card, the way the mockup's run card holds
 *   `RunStarted`, the calls and `RunEnded`. A pass-up, a hand-off, an exit, a verdict, a reversal and an entry with no
 *   step stand alone.
 * - `routeOf`: one step of the route line per card.
 * - `callsOf`: one row per call id of a card, in first-seen order.
 */
import type { CallFailure } from "@kernel/domain/messages/out/exports/trace";
import type { ModelReference } from "@kernel/domain/vocabulary";
import type { Tone } from "../../ui/shell.js";
import type { TraceEntry } from "./queries.js";

// WORDS

/** A step's name as people read it. An unknown step is shown as sent. */
export const stepWords = (step: string): string => {
  const [head = "", tail] = step.split("/");
  if (step === "shadow/decide") return "Shadow run";
  switch (head) {
    case "entry":
      return "Entry";
    case "intake":
      return "Intake";
    case "extract":
      return tail === undefined ? step : "Extraction run";
    case "field-check":
      return tail === undefined ? step : "Field check";
    case "kind":
      return "Kind";
    case "level":
      return "Level";
    case "decide":
      return tail === undefined ? step : "Decision run";
    case "reason-check":
      return tail === undefined ? step : "Reason check";
    case "exit":
      return "Exit";
    default:
      return step;
  }
};

/** A name the record writes with hyphens, such as `field-check` or `unseen-merchant`, in words. */
export const nameWords = (name: string): string => name.replaceAll("-", " ");

/** A trigger in words, per its tag (pass-up and hand-off). */
export const triggerWords = (trigger: NonNullable<TraceEntry["trigger"]>): string => {
  switch (trigger._tag) {
    case "CheckFailed":
      return `the ${nameWords(trigger.check)} failed`;
    case "StoppedOnBudget":
      return "the run stopped on its budget";
    case "MalformedOutput":
      return "the run's output was malformed";
    case "CallFailed":
      return "a model call failed";
    case "ScoringFailed":
      return "the scoring model failed";
    case "DailyCap":
      return "the daily cap was reached";
    case "Watchdog":
      return "the watchdog ended the job";
  }
};

/** An outcome as sent, in words: `accept` is "accepted". An unknown outcome is shown as sent. */
export const outcomeWords = (outcome: string): string =>
  outcome === "accept" ? "accepted" : outcome === "reject" ? "rejected" : outcome;

/** An outcome's tone. */
export const outcomeTone = (outcome: string | undefined): Tone =>
  outcome === "accept" ? "accept" : outcome === "reject" ? "reject" : "neutral";

/** A failed call's tag in words. */
export const failureWords = (failure: CallFailure): string => nameWords(failure);

/** A model reference as `modelId on provider`. */
export const modelWords = (model: ModelReference): string => `${model.modelId} on ${model.provider}`;

/**
 * The shortest decimal of a number, written without an exponent: `1e-7` is `0.0000001`. Only the digits `String` gives
 * are moved, so nothing is rounded.
 */
const plainDecimal = (value: number): string => {
  const written = String(value);
  const match = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(written);
  if (match === null) return written;
  const [, sign = "", head = "", tail = "", exponent = "0"] = match;
  const digits = `${head}${tail}`;
  const point = 1 + Number(exponent);
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
};

/**
 * A probability or a score as Turkish writes a decimal, with at least two fraction digits: `0.97` is `0,97`, `0.4` is
 * `0,40`. A longer fraction is kept whole, never rounded.
 */
export const decimalText = (value: number): string => {
  const [whole = "", fraction = ""] = plainDecimal(value).split(".");
  return `${whole},${fraction.padEnd(2, "0")}`;
};

/** A long id cut for reading, `01a26cee…01d1`; the whole id goes in a `title`. */
export const shortId = (id: string): string => (id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id);

// CARDS

export type CardKind = "step" | "event" | "pass-up" | "hand-off" | "exit" | "verdict" | "reversal";

export type TraceCard = Readonly<{
  /** The first entry's event id: a refetch keeps each card's node. */
  key: string;
  kind: CardKind;
  /** The step all its entries share, when they have one. */
  step: string | undefined;
  /** The entries of the card, in append order. */
  entries: ReadonlyArray<TraceEntry>;
}>;

const standalone: { readonly [event: string]: CardKind } = {
  PassedUp: "pass-up",
  HandedOff: "hand-off",
  DecisionIssued: "exit",
  VerdictReceived: "verdict",
  DecisionReversed: "reversal",
};

/** The cards of the timeline: consecutive entries of one step together; the stand-alone events alone. */
export const cardsOf = (entries: ReadonlyArray<TraceEntry>): ReadonlyArray<TraceCard> => {
  const cards: Array<{ key: string; kind: CardKind; step: string | undefined; entries: Array<TraceEntry> }> = [];
  for (const entry of entries) {
    const alone = standalone[entry.event];
    const last = cards.at(-1);
    if (alone === undefined && entry.step !== undefined && last?.kind === "step" && last.step === entry.step) {
      last.entries.push(entry);
      continue;
    }
    cards.push({
      key: entry.eventId,
      kind: alone ?? (entry.step === undefined ? "event" : "step"),
      step: entry.step,
      entries: [entry],
    });
  }
  return cards;
};

/** The first entry of a card with this event, if any. */
export const entryOf = (card: TraceCard, event: string): TraceEntry | undefined =>
  card.entries.find((entry) => entry.event === event);

/** The level of a card: the first level one of its entries carries. */
export const levelOf = (card: TraceCard): TraceEntry["level"] =>
  card.entries.find((entry) => entry.level !== undefined)?.level;

/** The result of the card's check, as sent: the first `passed` one of its entries carries. */
export const passedOf = (card: TraceCard): boolean | undefined =>
  card.entries.find((entry) => entry.passed !== undefined)?.passed;

/** A card's title. A step-less event says what it is; JobReceived is "Received". */
export const titleOf = (card: TraceCard): string => {
  switch (card.kind) {
    case "pass-up":
      return "Passed up";
    case "hand-off":
      return "Exit: handed off to a person";
    case "exit": {
      const outcome = card.entries[0]?.outcome;
      return outcome === undefined ? "Exit" : `Exit: ${outcomeWords(outcome)}`;
    }
    case "verdict": {
      const outcome = card.entries[0]?.outcome;
      return outcome === undefined ? "Verdict" : `Verdict: ${outcome}`;
    }
    case "reversal":
      return "Reversed";
    case "event":
      return card.entries[0]?.event === "JobReceived" ? "Received" : (card.entries[0]?.event ?? "");
    case "step":
      return stepWords(card.step ?? "");
  }
};

/** A card's tone: a person's for a pass-up and a hand-off, the outcome's for an exit, reject for a failed check. */
export const toneOf = (card: TraceCard): Tone | undefined => {
  switch (card.kind) {
    case "pass-up":
    case "hand-off":
      return "person";
    case "exit":
    case "verdict":
      return outcomeTone(card.entries[0]?.outcome);
    case "reversal":
      return "reject";
    case "event":
      return undefined;
    case "step":
      return passedOf(card) === false ? "reject" : undefined;
  }
};

// ROUTE

export type RouteStep = Readonly<{
  key: string;
  label: string;
  tone: Tone | undefined;
  level: TraceEntry["level"];
}>;

/** One step of the route line per card, in order. A check says whether it passed, as sent. */
export const routeOf = (cards: ReadonlyArray<TraceCard>): ReadonlyArray<RouteStep> =>
  cards.map((card) => {
    const passed = passedOf(card);
    const level = card.entries.find((entry) => entry.event === "LevelChosen")?.level;
    const label =
      card.kind === "hand-off"
        ? "Exit: hand-off"
        : level !== undefined
          ? `Level: ${level}`
          : passed === undefined
            ? titleOf(card)
            : `${titleOf(card)} ${passed ? "passed" : "failed"}`;
    const tone =
      card.kind === "step" ? (passed === undefined ? undefined : passed ? "accept" : "reject") : toneOf(card);
    return { key: card.key, label, tone, level: level === undefined ? levelOf(card) : undefined };
  });

// CALLS

export type CallRow = Readonly<{
  callId: string;
  purpose: TraceEntry["purpose"];
  /** The model the call was sent to (`ModelCallStarted`). */
  model: ModelReference | undefined;
  /** The provider's report: tokens and cost. Absent: "no report". */
  metered: TraceEntry | undefined;
  /** The failure's tag (`ModelCallFailed`). */
  failure: CallFailure | undefined;
  /** Whether a `ModelCallFailed` was recorded for the call. */
  failed: boolean;
}>;

/** One row per call id of the card, in first-seen order. */
export const callsOf = (card: TraceCard): ReadonlyArray<CallRow> => {
  const ids: Array<string> = [];
  for (const entry of card.entries) {
    if (entry.callId !== undefined && !ids.includes(entry.callId)) ids.push(entry.callId);
  }
  return ids.map((callId) => {
    const of = card.entries.filter((entry) => entry.callId === callId);
    const failed = of.find((entry) => entry.event === "ModelCallFailed");
    return {
      callId,
      purpose: of.find((entry) => entry.purpose !== undefined)?.purpose,
      model: of.find((entry) => entry.model !== undefined)?.model,
      metered: of.find((entry) => entry.event === "ModelCallMetered"),
      failure: failed?.failure,
      failed: failed !== undefined,
    };
  });
};
