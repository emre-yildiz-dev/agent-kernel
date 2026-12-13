/**
 * The walk's box states (story 106, REQ-629 to REQ-634, REQ-644, REQ-646, REQ-647, AD-20): one pure function from the
 * `trace` export's entries to the boxes the walk view draws, as the designer's builder notes "The walk: how a box gets
 * its state" (run trace mockup, 2026-12-13) lay them out, with the architect's `stopped`.
 *
 * - Each entry moves one box, by its event tag first, then its step: `JobReceived` and `DuplicateChecked` move Entry;
 *   `DecisionIssued` moves a Reject by rule box (at entry, at intake) or Exit; `HandedOff` always moves Hand-off;
 *   `PassedUp` moves the pass-up box of the teacher step it starts. Every other tag moves the box of its step, and in
 *   Extract, Field check, Decide and Reason check the step's level suffix picks a level line. An entry with a step name
 *   the walk does not know goes under `otherSteps`, never dropped; an entry with no step and no box of its own (a
 *   verdict, a reversal) moves nothing.
 * - The job's ending is its first `DecisionIssued` or `HandedOff`. A box before the ending that started and has no
 *   outcome is `running` while the job has no ending and `stopped` once it has. Precedent and Shadow run follow the
 *   exit, so neither is ever stopped. A kernel-rule box is never running.
 * - Nothing is computed from a value: a box and a line hold the export's own entries, by reference, so the scores,
 *   thresholds, costs and tokens are the values as sent, with their labels and basis. A failed call that was retried
 *   fails nothing: a box is judged by its run and its check.
 */
import type { TraceEntry } from "./queries.js";

export type BoxId =
  | "entry"
  | "intake"
  | "extract"
  | "field-check"
  | "pass-up-fields"
  | "kind"
  | "level"
  | "decide"
  | "reason-check"
  | "pass-up-decision"
  | "exit"
  | "reject-duplicate"
  | "reject-unreadable"
  | "hand-off"
  | "precedent"
  | "shadow";

export type BoxState =
  | "not-reached"
  | "running"
  | "passed"
  | "failed"
  | "stopped"
  | "passed-up"
  | "ended-here"
  | "not-taken"
  | "in-some-cases";

/** A level line's state: a line exists only once its step has an entry. */
export type LineState = "running" | "passed" | "failed" | "stopped";

export type LevelLine = Readonly<{
  /** The step name as the export carries it, such as `decide/teacher`. */
  step: string;
  level: string;
  state: LineState;
  /** The export's entries of the step, in append order, as sent. */
  entries: ReadonlyArray<TraceEntry>;
}>;

export type Words = Readonly<{
  /** About 18 characters, for the box itself. */
  short: string;
  /** The full sentence, for the accessible name and the panel. */
  sentence: string;
}>;

export type Box = Readonly<{
  box: BoxId;
  state: BoxState;
  /** The export's entries that moved the box, in append order, as sent. */
  entries: ReadonlyArray<TraceEntry>;
  /** Extract, Field check, Decide and Reason check: one line per level that ran, in the order they ran. */
  lines: ReadonlyArray<LevelLine>;
  words: Words;
}>;

/** A step name the walk does not know, with its entries. */
export type OtherStep = Readonly<{ step: string; state: LineState; entries: ReadonlyArray<TraceEntry> }>;

export type Trigger = NonNullable<TraceEntry["trigger"]>;

export type Ending =
  /** The decision issued at the exit. */
  | Readonly<{ _tag: "Decided"; entry: TraceEntry }>
  /** A decision issued by a kernel rule (a duplicate at entry, an unreadable image at intake). */
  | Readonly<{ _tag: "RejectedByRule"; step: string; entry: TraceEntry }>
  /**
   * The hand-off, with its trigger and the step it came from: the step it was recorded under, or for the watchdog the
   * step of the last entry before it (none when no step came before it).
   */
  | Readonly<{ _tag: "HandedOff"; from: string | undefined; trigger: Trigger; entry: TraceEntry }>;

export type Walk = Readonly<{
  /** Every box, in walk order. */
  boxes: ReadonlyArray<Box>;
  otherSteps: ReadonlyArray<OtherStep>;
  /** The boxes reached, and the unknown step names, in the order the entries first reach them. */
  path: ReadonlyArray<string>;
  ending: Ending | undefined;
  /**
   * The job has its ending, no box is running, and no shadow run is still to come after a decision: Precedent's "only
   * in some cases" then reads "None recorded".
   */
  finished: boolean;
}>;

/** The boxes in walk order. */
export const boxIds: ReadonlyArray<BoxId> = [
  "entry",
  "intake",
  "extract",
  "field-check",
  "pass-up-fields",
  "kind",
  "level",
  "decide",
  "reason-check",
  "pass-up-decision",
  "exit",
  "reject-duplicate",
  "reject-unreadable",
  "hand-off",
  "precedent",
  "shadow",
];

/** Boxes a kernel rule moves: never running, never stopped. */
const ruleBoxes: ReadonlySet<BoxId> = new Set<BoxId>([
  "entry",
  "level",
  "exit",
  "reject-duplicate",
  "reject-unreadable",
  "hand-off",
]);

/** Boxes with one line per level. */
const levelled: ReadonlySet<BoxId> = new Set<BoxId>(["extract", "field-check", "decide", "reason-check"]);

/** The box of a step name, by its head; undefined for a name the walk does not know. */
const boxOfStep = (step: string): BoxId | undefined => {
  const [head = "", level] = step.split("/");
  const levels = level === "student" || level === "teacher";
  switch (head) {
    case "entry":
      return step === "entry" ? "entry" : undefined;
    case "intake":
      return step === "intake" ? "intake" : undefined;
    case "kind":
      return step === "kind" ? "kind" : undefined;
    case "level":
      return step === "level" ? "level" : undefined;
    case "exit":
      return step === "exit" ? "exit" : undefined;
    case "propose-precedent":
      return step === "propose-precedent" ? "precedent" : undefined;
    case "extract":
    case "field-check":
    case "decide":
    case "reason-check":
      return levels ? head : undefined;
    case "shadow":
      return step === "shadow/decide" ? "shadow" : undefined;
    default:
      return undefined;
  }
};

/**
 * The box an entry moves, by its tag first, then its step. A pass-up is recorded under the step that handles it: the
 * teacher's extraction for a field-check pass-up, the student's reason check for a reason-check pass-up (as recorded),
 * or the teacher's decision run.
 */
const boxOf = (entry: TraceEntry): BoxId | undefined => {
  switch (entry.event) {
    case "JobReceived":
    case "DuplicateChecked":
      return "entry";
    case "HandedOff":
      return "hand-off";
    case "DecisionIssued":
      return entry.step === "entry"
        ? "reject-duplicate"
        : entry.step === "intake"
          ? "reject-unreadable"
          : entry.step === "exit"
            ? "exit"
            : undefined;
    case "PassedUp":
      if (entry.step === "extract/teacher" || entry.step === "field-check/student") return "pass-up-fields";
      if (entry.step === "decide/teacher" || entry.step === "reason-check/student") return "pass-up-decision";
      return undefined;
    default:
      return entry.step === undefined ? undefined : boxOfStep(entry.step);
  }
};

/**
 * The step that failed for a pass-up or a hand-off recorded under `step` with `trigger`, by the trigger's tag: the
 * check it names, or the run whose proposal is missing. A pass-up always leaves the student level; a hand-off fails at
 * its own step's level. The watchdog names no step.
 */
const failedStepOf = (entry: TraceEntry, step: string, trigger: Trigger): string | undefined => {
  const [head = "", ownLevel] = step.split("/");
  const level = entry.event === "PassedUp" ? "student" : ownLevel;
  const at = (box: string) => (level === undefined ? step : `${box}/${level}`);
  switch (trigger._tag) {
    case "CheckFailed":
      return at(trigger.check === "field-check" ? "field-check" : "reason-check");
    case "MalformedOutput":
    case "StoppedOnBudget":
    case "CallFailed":
    case "DailyCap":
      if (head === "extract" || head === "field-check") return at("extract");
      if (head === "decide" || head === "reason-check") return at("decide");
      return step;
    case "ScoringFailed":
      return step;
    case "Watchdog":
      return undefined;
  }
};

/** The job's ending: its first outcome fact (a job holds one). */
const endingOf = (entries: ReadonlyArray<TraceEntry>): Ending | undefined => {
  let lastStep: string | undefined;
  for (const entry of entries) {
    if (entry.event === "HandedOff" && entry.trigger !== undefined) {
      const watchdog = entry.trigger._tag === "Watchdog" || entry.step === "watchdog";
      return { _tag: "HandedOff", from: watchdog ? lastStep : entry.step, trigger: entry.trigger, entry };
    }
    if (entry.event === "DecisionIssued") {
      return entry.step === "exit"
        ? { _tag: "Decided", entry }
        : { _tag: "RejectedByRule", step: entry.step ?? "", entry };
    }
    if (entry.step !== undefined) lastStep = entry.step;
  }
  return undefined;
};

const checkEvents: ReadonlySet<string> = new Set(["IntakeChecked", "FieldChecked", "ReasonChecked"]);
const outcomeEvents: ReadonlySet<string> = new Set(["RunEnded", "KindDerived", "LevelChosen", "PrecedentProposed"]);

/** The outcome the entries of one step record: failed, passed or none yet. */
const outcomeOf = (
  step: string,
  entries: ReadonlyArray<TraceEntry>,
  failed: ReadonlySet<string>,
): "failed" | "passed" | undefined => {
  if (failed.has(step) || entries.some((e) => checkEvents.has(e.event) && e.passed === false)) return "failed";
  if (entries.some((e) => (checkEvents.has(e.event) && e.passed === true) || outcomeEvents.has(e.event))) {
    return "passed";
  }
  return undefined;
};

const groupBy = <K>(entries: ReadonlyArray<TraceEntry>, key: (entry: TraceEntry) => K | undefined) => {
  const groups = new Map<K, Array<TraceEntry>>();
  for (const entry of entries) {
    const k = key(entry);
    if (k === undefined) continue;
    const list = groups.get(k);
    if (list === undefined) groups.set(k, [entry]);
    else list.push(entry);
  }
  return groups;
};

/**
 * The boxes of the walk, its path and its ending, from the `trace` export's entries in append order. Pure: the same
 * entries give the same walk.
 */
export const walkStatesOf = (entries: ReadonlyArray<TraceEntry>): Walk => {
  const ending = endingOf(entries);
  const decided = ending?._tag === "Decided";
  const failed = new Set<string>();
  for (const entry of entries) {
    if ((entry.event === "PassedUp" || entry.event === "HandedOff") && entry.step !== undefined && entry.trigger) {
      const step = failedStepOf(entry, entry.step, entry.trigger);
      if (step !== undefined) failed.add(step);
    }
  }

  const byBox = groupBy(entries, boxOf);
  const unknown = groupBy(entries, (entry) =>
    boxOf(entry) === undefined && entry.step !== undefined ? entry.step : undefined,
  );
  const reached = groupBy(entries, (entry) => boxOf(entry) ?? entry.step);
  const reachedOrder = [...reached.keys()];

  /** A started step with no outcome: running while the job has no ending, else stopped. */
  const openState = (): LineState => (ending === undefined ? "running" : "stopped");
  const lineState = (step: string, of: ReadonlyArray<TraceEntry>): LineState =>
    outcomeOf(step, of, failed) ?? openState();

  const shadowChosen = entries.find((e) => e.event === "LevelChosen")?.shadow;
  const teacherDecided = entries.some((e) => e.step === "decide/teacher" && e.event === "RunEnded");

  const stateOf = (box: BoxId, of: ReadonlyArray<TraceEntry>, lines: ReadonlyArray<LevelLine>): BoxState => {
    const untouched: BoxState = ending === undefined ? "not-reached" : "not-taken";
    switch (box) {
      case "exit":
      case "reject-duplicate":
      case "reject-unreadable":
      case "hand-off":
        return ending !== undefined && of.includes(ending.entry) ? "ended-here" : untouched;
      case "pass-up-fields":
      case "pass-up-decision":
        return of.some((e) => e.event === "PassedUp") ? "passed-up" : untouched;
      case "entry":
        if (ending?._tag === "RejectedByRule" && ending.step === "entry") return "failed";
        return of.some((e) => e.event === "DuplicateChecked") ? "passed" : untouched;
      case "level":
        return of.some((e) => e.event === "LevelChosen") ? "passed" : untouched;
      case "precedent":
        if (of.some((e) => e.event === "PrecedentProposed")) return "passed";
        if (ending !== undefined && !decided) return "not-taken";
        if (of.length > 0) return "running";
        if (teacherDecided) return "in-some-cases";
        return ending === undefined ? "not-reached" : "not-taken";
      case "shadow":
        if (of.length > 0) return outcomeOf("shadow/decide", of, failed) ?? "running";
        if (shadowChosen === false || (ending !== undefined && !decided)) return "not-taken";
        return shadowChosen === true ? "in-some-cases" : "not-reached";
      default: {
        if (levelled.has(box)) {
          if (lines.length === 0) return untouched;
          if (lines.some((line) => line.state === "running")) return "running";
          return lines.at(-1)?.state ?? untouched;
        }
        // Intake and Kind: a step of their own name.
        if (of.length === 0) return untouched;
        return lineState(box, of);
      }
    }
  };

  const draft = boxIds.map((box) => {
    const of = byBox.get(box) ?? [];
    const lines: ReadonlyArray<LevelLine> = levelled.has(box)
      ? [...groupBy(of, (e) => e.step).entries()].map(([step, stepEntries]) => ({
          step,
          level: step.split("/")[1] ?? "",
          state: lineState(step, stepEntries),
          entries: stepEntries,
        }))
      : [];
    const state = stateOf(box, of, lines);
    // A kernel-rule box is never running or stopped: an entry that is not its outcome leaves it not reached.
    const guarded: BoxState =
      ruleBoxes.has(box) && (state === "running" || state === "stopped") ? "not-reached" : state;
    return { box, state: guarded, entries: of, lines };
  });

  const otherSteps: ReadonlyArray<OtherStep> = [...unknown.entries()].map(([step, of]) => ({
    step,
    state:
      outcomeOf(step, of, failed) ??
      // A step first reached after the exit runs on, as Precedent and Shadow do.
      (decided && ending !== undefined && entries.indexOf(of[0] as TraceEntry) > entries.indexOf(ending.entry)
        ? "running"
        : openState()),
    entries: of,
  }));
  const finished =
    ending !== undefined &&
    !otherSteps.some((step) => step.state === "running") &&
    !draft.some((box) => box.state === "running" || (box.box === "shadow" && box.state === "in-some-cases"));
  const boxes: ReadonlyArray<Box> = draft.map((box) => ({ ...box, words: boxWords(box, ending, finished) }));
  // A box an entry moved but that still reads not reached (a rule box without its outcome) is not on the path.
  const unreached = new Set<string>(draft.filter((box) => box.state === "not-reached").map((box) => box.box));
  const path = reachedOrder.filter((key) => !unreached.has(key) || unknown.has(key));
  return { boxes, otherSteps, path, ending, finished };
};

// WORDS

/** Each box's title, as the walk names it. */
export const boxTitles: { readonly [box in BoxId]: string } = {
  entry: "Entry",
  intake: "Intake",
  extract: "Extract",
  "field-check": "Field check",
  "pass-up-fields": "Pass up, extract and check again at the teacher level",
  kind: "Kind",
  level: "Level",
  decide: "Decide",
  "reason-check": "Reason check",
  "pass-up-decision": "Pass up, the teacher decides",
  exit: "Exit",
  "reject-duplicate": "Reject by rule, a duplicate",
  "reject-unreadable": "Reject by rule, unreadable",
  "hand-off": "Hand-off",
  precedent: "Precedent",
  shadow: "Shadow run",
};

const stateWords: { readonly [state in BoxState]: string } = {
  "not-reached": "Not reached",
  running: "Running",
  passed: "Passed",
  failed: "Failed",
  stopped: "Stopped, not finished",
  "passed-up": "Passed up",
  "ended-here": "Ended here",
  "not-taken": "Not taken",
  "in-some-cases": "Only in some cases",
};

/** A trigger in a few words. */
export const triggerShort = (trigger: Trigger): string => {
  switch (trigger._tag) {
    case "CheckFailed":
      return "Check failed";
    case "StoppedOnBudget":
      return "Over budget";
    case "MalformedOutput":
      return "Malformed";
    case "CallFailed":
      return "Call failed";
    case "ScoringFailed":
      return "Scoring failed";
    case "DailyCap":
      return "Daily cap";
    case "Watchdog":
      return "Watchdog";
  }
};

const capitalised = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** A step name's box title, or the name as sent. */
const stepTitle = (step: string | undefined): string => {
  const box = step === undefined ? undefined : boxOfStep(step);
  return box === undefined ? (step ?? "no step") : boxTitles[box];
};

/** A line in words: a run line says "ended", never the decision (the outcome is on Exit). */
const lineWords = (box: BoxId, line: LevelLine): string => {
  const run = box === "extract" || box === "decide";
  return `${line.level}, ${line.state === "passed" && run ? "ended" : line.state}`;
};

/**
 * A box's words, from tags, triggers, levels and states only: a short label of about 18 characters and the full
 * sentence. Story 107 may change the words; the facts are the box's.
 */
export const boxWords = (
  box: Pick<Box, "box" | "state" | "entries" | "lines">,
  ending: Ending | undefined,
  finished: boolean,
): Words => {
  const title = boxTitles[box.box];
  const passedUp = box.entries.find((e) => e.event === "PassedUp")?.trigger;
  const chosen = box.entries.find((e) => e.event === "LevelChosen");
  let short = stateWords[box.state];
  if (box.state === "ended-here" && ending !== undefined) {
    if (ending._tag === "Decided") short = capitalised(ending.entry.outcome === "accept" ? "accepted" : "rejected");
    else if (ending._tag === "RejectedByRule") short = ending.step === "entry" ? "A duplicate" : "Unreadable";
    else
      short = ending.trigger._tag === "Watchdog" ? `Watchdog: ${stepTitle(ending.from)}` : triggerShort(ending.trigger);
  } else if (box.state === "passed-up" && passedUp !== undefined) {
    short = `Taken: ${triggerShort(passedUp).toLowerCase()}`;
  } else if (box.box === "level" && chosen?.level !== undefined) {
    const fired = chosen.triggers !== undefined && chosen.triggers.length > 0;
    short = `${capitalised(chosen.level)}: ${fired ? "triggered" : chosen.earned === true ? "earned" : "not earned"}`;
  } else if (box.box === "precedent" && box.state === "in-some-cases" && finished) {
    short = "None recorded";
  }
  const lines = box.lines.length === 0 ? "" : ` (${box.lines.map((line) => lineWords(box.box, line)).join("; ")})`;
  const from = box.state === "ended-here" && ending?._tag === "HandedOff" ? `, from ${stepTitle(ending.from)}` : "";
  const triggers =
    box.box === "level" && chosen?.triggers !== undefined && chosen.triggers.length > 0
      ? `, triggers: ${chosen.triggers.map((t) => t.replaceAll("-", " ")).join(", ")}`
      : "";
  return { short, sentence: `${title}: ${short}${lines}${from}${triggers}` };
};
