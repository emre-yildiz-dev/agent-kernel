/**
 * The walk card (story 107, REQ-635 to REQ-643, REQ-645, AD-20): Figure 4 of the hand-in as a graph of the job's steps,
 * drawn from `walkStatesOf` (story 106) over the `trace` export, at the top of the run trace. Mockup 03, states
 * `walk-*`; the node table and the edges are the designer's (`build.py`, `WALK_NODES`, `WALK_EDGES`) on a 1,062 by
 * 434 px canvas.
 *
 * - Category is the fill and the stripe (`data-cat`), with its word in the legend and in each box's name; state is the
 *   outline, an icon and a word (`data-state`). Never the hue alone.
 * - A box is a button: it opens the box's entries under the graph, as sent, with the labelled-number pieces of the
 *   timeline. Nothing is summed and no duration is drawn.
 * - The line under the title is a polite live region; Graph or List shows the same walk as an ordered list.
 *
 * Stateless: the page owns the chosen box, the view mode and the replay, and passes them in.
 */
import type { TrustLabel } from "@kernel/domain/numbers";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { groupDigits, LabelledNumber, tokenNumber } from "../../ui/labelledNumber.js";
import type { Icon as ShellIcon, Tone } from "../../ui/shell.js";
import { type Column, Table } from "../../ui/table.js";
import type { TraceEntry } from "./queries.js";
import { failureWords, nameWords, outcomeWords, triggerWords } from "./timeline.js";
import {
  convertedBasis,
  icon,
  legendFor,
  levelMark,
  modelCell,
  moneyCell,
  scoreNumber,
  type TraceIcon,
  utcText,
} from "./view.js";
import { type Box, type BoxId, boxTitles, type Ending, type LevelLine, type Walk } from "./walk.js";

type H<M> = Html.H<M>;

// THE FIGURE

export type Category = "rule" | "model" | "end" | "branch";

export type WalkNode = Readonly<{
  box: BoxId;
  /** The step number of the figure, or `""` for a box without one. */
  num: string;
  name: string;
  sub: string;
  cat: Category;
  x: number;
  y: number;
  w: number;
  h: number;
}>;

const node = (
  box: BoxId,
  num: string,
  name: string,
  sub: string,
  cat: Category,
  x: number,
  y: number,
  w: number,
  h: number,
): WalkNode => ({ box, num, name, sub, cat, x, y, w, h });

/** The canvas, in px. The ticket says 1,070 wide; the design's coordinates win. */
export const CANVAS = { width: 1062, height: 434 } as const;

/** The boxes, in the figure's order (`WALK_NODES`). */
export const walkNodes: ReadonlyArray<WalkNode> = [
  node("entry", "1", "Entry", "duplicate lookup", "rule", 8, 8, 156, 92),
  node("reject-duplicate", "", "Reject by rule", "a duplicate", "end", 8, 132, 156, 62),
  node("intake", "2", "Intake", "legible image?", "model", 186, 8, 156, 92),
  node("reject-unreadable", "", "Reject by rule", "unreadable", "end", 186, 132, 156, 62),
  node("extract", "3", "Extract", "reads the fields", "model", 364, 8, 156, 92),
  node("field-check", "4", "Field check", "amount and date", "model", 542, 8, 156, 92),
  node("pass-up-fields", "", "Pass up", "extract and check again at the teacher level", "branch", 470, 132, 300, 62),
  node("kind", "4", "Kind", "band, clause, category", "model", 720, 8, 156, 92),
  node("level", "5", "Level", "ladder and triggers", "rule", 898, 8, 156, 92),
  node("decide", "6", "Decide", "accept or reject", "model", 8, 240, 156, 92),
  node("reason-check", "7", "Reason check", "clause, amount", "rule", 186, 240, 156, 92),
  node("pass-up-decision", "", "Pass up", "the teacher decides", "branch", 114, 364, 300, 62),
  node("exit", "8", "Exit", "decision, provisional", "rule", 364, 240, 156, 92),
  node("precedent", "10", "Precedent", "proposed to memory", "rule", 542, 240, 156, 92),
  node("shadow", "", "Shadow run", "recorded, never used", "model", 720, 240, 156, 92),
  node("hand-off", "", "Hand-off", "a person decides", "end", 898, 240, 156, 92),
];

const nodeOf = (box: BoxId): WalkNode => walkNodes.find((n) => n.box === box) as WalkNode;

export type WalkEdge = Readonly<{ id: string; from: BoxId; to: BoxId; d: string; dashed: boolean }>;

const edge = (from: BoxId, to: BoxId, d: string, dashed: boolean): WalkEdge => ({
  id: `${from}-${to}`,
  from,
  to,
  d,
  dashed,
});

/** The 16 edges of the figure (`WALK_EDGES`); a dashed one is taken only in some cases. */
export const walkEdges: ReadonlyArray<WalkEdge> = [
  edge("entry", "intake", "M164 54H184", false),
  edge("intake", "extract", "M342 54H362", false),
  edge("extract", "field-check", "M520 54H540", false),
  edge("field-check", "kind", "M698 54H718", false),
  edge("kind", "level", "M876 54H896", false),
  edge("entry", "reject-duplicate", "M86 100V130", false),
  edge("intake", "reject-unreadable", "M264 100V130", false),
  edge("field-check", "pass-up-fields", "M620 100V130", false),
  edge("pass-up-fields", "hand-off", "M770 163H1040V238", true),
  edge("level", "decide", "M976 100V216H86V238", false),
  edge("decide", "reason-check", "M164 286H184", false),
  edge("reason-check", "exit", "M342 286H362", false),
  edge("exit", "precedent", "M520 286H540", true),
  edge("exit", "shadow", "M442 332V348H798V334", true),
  edge("reason-check", "pass-up-decision", "M264 332V362", false),
  edge("pass-up-decision", "hand-off", "M414 395H976V334", true),
];

/** A category in words, for a box's accessible name and the list. */
export const categoryWords: { readonly [C in Category]: string } = {
  rule: "kernel rule",
  model: "model call",
  end: "ending without a model's decision",
  branch: "pass-up path",
};

/** The look of a state, in the mockup's vocabulary (`data-state`). */
export type Look =
  | "idle"
  | "running"
  | "passed"
  | "failed"
  | "stopped"
  | "taken"
  | "ended-accept"
  | "ended-reject"
  | "ended-person"
  | "skipped"
  | "optional";

/** The look of the box where the job ended, by its ending. */
const endedLook = (ending: Ending | undefined): Look =>
  ending?._tag === "HandedOff"
    ? "ended-person"
    : ending?._tag === "Decided" && ending.entry.outcome === "accept"
      ? "ended-accept"
      : "ended-reject";

export const lookOf = (box: Box, ending: Ending | undefined): Look => {
  switch (box.state) {
    case "not-reached":
      return "idle";
    case "passed-up":
      return "taken";
    case "ended-here":
      return endedLook(ending);
    case "not-taken":
      return "skipped";
    case "in-some-cases":
      return "optional";
    default:
      return box.state;
  }
};

const lookIcon: Partial<Record<Look | LevelLine["state"], TraceIcon | ShellIcon>> = {
  running: "clock",
  passed: "check",
  failed: "x",
  taken: "up",
  "ended-accept": "check",
  "ended-reject": "x",
  "ended-person": "person",
  stopped: "stop",
};

const lookTone: Partial<Record<Look, Tone>> = {
  running: "pending",
  passed: "accept",
  "ended-accept": "accept",
  failed: "reject",
  "ended-reject": "reject",
  taken: "person",
  "ended-person": "person",
};

const iconFor = <M>(h: H<M>, look: Look | LevelLine["state"]) => {
  const name = lookIcon[look];
  return name === undefined ? null : icon(h, name);
};

/** A level line in words, as story 106 words it: a run line says "ended", never the decision. */
export const lineWords = (box: BoxId, line: LevelLine): string =>
  `${line.level}, ${line.state === "passed" && (box === "extract" || box === "decide") ? "ended" : line.state}`;

/** `6 Decide`, or the name alone for a box without a step number. */
const numbered = (n: WalkNode): string => (n.num === "" ? n.name : `${n.num} ${n.name}`);

/** The box's sentence after its title: its state words, its lines, where a hand-off came from. */
const sentenceTail = (box: Box): string => {
  const prefix = `${boxTitles[box.box]}: `;
  return box.words.sentence.startsWith(prefix) ? box.words.sentence.slice(prefix.length) : box.words.sentence;
};

/** `Step 6 Decide, accept or reject, model call: Running (teacher, running)`. */
export const nodeLabel = (box: Box): string => {
  const n = nodeOf(box.box);
  return `${n.num === "" ? "" : `Step ${n.num} `}${n.name}, ${n.sub}, ${categoryWords[n.cat]}: ${sentenceTail(box)}`;
};

/**
 * The pass-up box a hand-off came through, by the step it came from: a field check's or an extraction's through the
 * pass-up under Field check, a decision's or a reason check's through the one under Reason check. The watchdog, and
 * any other step, came through none: the figure has no edge for it.
 */
const handOffThrough = (ending: Ending | undefined): BoxId | undefined => {
  if (ending?._tag !== "HandedOff" || ending.trigger._tag === "Watchdog" || ending.from === undefined) return undefined;
  const head = ending.from.split("/")[0];
  if (head === "field-check" || head === "extract") return "pass-up-fields";
  if (head === "decide" || head === "reason-check") return "pass-up-decision";
  return undefined;
};

/**
 * An edge is taken when both its boxes were reached, `from` first. Into Hand-off, only the edge from the pass-up box
 * the hand-off came through.
 */
const isTaken = (walk: Walk, e: WalkEdge): boolean => {
  if (e.to === "hand-off" && e.from !== handOffThrough(walk.ending)) return false;
  const from = walk.path.indexOf(e.from);
  const to = walk.path.indexOf(e.to);
  return from >= 0 && to > from;
};

const boxOf = (walk: Walk, id: BoxId): Box => walk.boxes.find((b) => b.box === id) as Box;

/** The running box the walk reached last, if any. */
const runningBox = (walk: Walk): Box | undefined =>
  [...walk.path]
    .reverse()
    .map((key) => walk.boxes.find((b) => b.box === key))
    .find((b) => b?.state === "running");

/** The box whose details open by default: the running one, else where the job ended, else the last reached. */
export const defaultBox = (walk: Walk): BoxId | undefined => {
  const running = runningBox(walk);
  if (running !== undefined) return running.box;
  const ended = walk.boxes.find((b) => b.state === "ended-here");
  if (ended !== undefined) return ended.box;
  return [...walk.path].reverse().find((key): key is BoxId => walk.boxes.some((b) => b.box === key));
};

// THE LINE UNDER THE TITLE

/** How the shown trace is kept up to date, in the card's words. */
export type Freshness = "live" | "polling" | "recorded" | "replay";

const freshnessWords: { readonly [F in Freshness]: string } = {
  live: "live",
  polling: "polling every 10 seconds",
  recorded: "recorded run",
  replay: "replay of a recorded run",
};

/** `p.walk-now`: what is running, or where the job ended, then how the trace is kept up to date. */
const nowLine = <M>(h: H<M>, walk: Walk | undefined, freshness: Freshness | undefined) => {
  const parts: Array<View.Content<M>> = [];
  if (walk === undefined) {
    parts.push(
      h.span.key("now").class("status").attr("data-tone", "pending").children("Waiting for the next receipt"),
      h.span.key("then").class("muted").children("It opens here as soon as it is received."),
    );
  } else {
    const running = runningBox(walk);
    const ended = walk.boxes.find((b) => b.state === "ended-here");
    if (running !== undefined) {
      const level = running.lines.find((line) => line.state === "running")?.level;
      parts.push(
        h.span
          .key("now")
          .class("status")
          .attr("data-tone", "pending")
          .children(
            iconFor(h, "running"),
            `Now: ${numbered(nodeOf(running.box))}, running${level === undefined ? "" : ` at the ${level} level`}`,
          ),
      );
    } else if (ended !== undefined) {
      const look = lookOf(ended, walk.ending);
      parts.push(
        h.span
          .key("now")
          .class("status")
          .attr("data-tone", lookTone[look])
          .children(iconFor(h, look), `Ended at ${numbered(nodeOf(ended.box))}: ${ended.words.short}`),
      );
    } else {
      const last = defaultBox(walk);
      if (last !== undefined) {
        const box = boxOf(walk, last);
        parts.push(
          h.span
            .key("now")
            .class("status")
            .children(`Last step: ${numbered(nodeOf(last))}: ${box.words.short}`),
        );
      }
    }
    for (const stopped of walk.boxes.filter((b) => b.state === "stopped")) {
      parts.push(
        h.span
          .key(`stopped-${stopped.box}`)
          .children(`${numbered(nodeOf(stopped.box))} had started and never finished.`),
      );
    }
  }
  if (freshness !== undefined) {
    parts.push(
      h.span.key("freshness").class("muted").attr("data-freshness", freshness).children(freshnessWords[freshness]),
    );
  }
  return h.p.class("walk-now").attrs({ role: "status", "aria-live": "polite" }).children(parts);
};

// THE GRAPH

const ARROWS = ["muted", "taken", "running"] as const;

const edgesView = <M>(h: H<M>, walk: Walk) =>
  h.svg
    .class("walk-edges")
    .attrs({ viewBox: `0 0 ${CANVAS.width} ${CANVAS.height}`, "aria-hidden": "true" })
    .children(
      h.defs.children(
        ARROWS.map((kind) =>
          h.marker
            .key(kind)
            .attrs({
              id: `walk-arrow-${kind}`,
              viewBox: "0 0 8 8",
              refX: "7",
              refY: "4",
              markerWidth: "9",
              markerHeight: "9",
              markerUnits: "userSpaceOnUse",
              orient: "auto-start-reverse",
            })
            .children(h.path.class(`walk-arrow walk-arrow--${kind}`).attr("d", "M0 0L8 4L0 8z")),
        ),
      ),
      walkEdges.map((e) => {
        const taken = isTaken(walk, e);
        const running = taken && boxOf(walk, e.to).state === "running";
        const kind = running ? "running" : taken ? "taken" : "muted";
        return h.path
          .key(e.id)
          .class(running ? "walk-edge is-running" : taken ? "walk-edge is-taken" : "walk-edge")
          .attrs({
            d: e.d,
            "data-edge": e.id,
            "data-dashed": e.dashed ? "" : undefined,
            "marker-end": `url(#walk-arrow-${kind})`,
          });
      }),
    );

const nodeView = <M>(h: H<M>, walk: Walk, n: WalkNode, chosen: BoxId | undefined, onChoose: (box: BoxId) => M) => {
  const box = boxOf(walk, n.box);
  const look = lookOf(box, walk.ending);
  return h.button
    .key(n.box)
    .class("walk-node")
    .attrs({
      type: "button",
      "data-box": n.box,
      "data-cat": n.cat,
      "data-state": look,
      style: `--x:${n.x}px;--y:${n.y}px;--w:${n.w}px;--h:${n.h}px`,
      "aria-pressed": chosen === n.box ? "true" : "false",
      "aria-label": nodeLabel(box),
    })
    .on("click", onChoose(n.box))
    .children(
      h.span.class("walk-name").children(n.num === "" ? null : h.b.children(n.num), n.name),
      h.span.class("walk-sub").children(n.sub),
      box.lines.length === 0
        ? h.span.class("walk-state").children(iconFor(h, look), box.words.short)
        : h.span.class("walk-tries").children(
            box.lines.map((line) =>
              h.span
                .key(line.step)
                .class("walk-try")
                .attr("data-state", line.state)
                .children(iconFor(h, line.state), levelMark(h, line.level, lineWords(box.box, line))),
            ),
          ),
    );
};

const graphView = <M>(h: H<M>, walk: Walk, chosen: BoxId | undefined, onChoose: (box: BoxId) => M) =>
  h.div.class("walk-scroll").children(
    h.div.class("walk-canvas").children(
      edgesView(h, walk),
      walkNodes.map((n) => nodeView(h, walk, n, chosen, onChoose)),
    ),
  );

// THE LIST

const listItem = <M>(h: H<M>, walk: Walk, box: Box, onChoose: (box: BoxId) => M) => {
  const n = nodeOf(box.box);
  const look = lookOf(box, walk.ending);
  return h.li
    .key(box.box)
    .class("walk-item")
    .attrs({ "data-box": box.box, "data-cat": n.cat, "data-state": look })
    .children(
      h.details.children(
        // Choosing the item opens its events under the list too: on a phone the graph's buttons are not drawn.
        h.summary
          .attr("data-box", box.box)
          .on("click", onChoose(box.box))
          .children(
            h.span.class("walk-state").children(iconFor(h, look) ?? h.span.class("walk-dot")),
            h.span.class("walk-name").children(n.num === "" ? null : h.b.children(n.num), n.name),
            h.span.class("walk-words").children(box.words.short),
          ),
        h.p.class("walk-sub").children(`${n.sub}, ${categoryWords[n.cat]}`),
        box.lines.length === 0
          ? null
          : h.ul
              .class("walk-tries")
              .children(
                box.lines.map((line) =>
                  h.li.key(line.step).children(levelMark(h, line.level, lineWords(box.box, line))),
                ),
              ),
      ),
    );
};

/** `ol.walk-list`: every reached box in the order reached, the boxes that may still come, then the rest by name. */
const listView = <M>(h: H<M>, walk: Walk, onChoose: (box: BoxId) => M) => {
  const reached = walk.path.flatMap((key) => {
    const box = walk.boxes.find((b) => b.box === key);
    if (box !== undefined) return [listItem(h, walk, box, onChoose)];
    const other = walk.otherSteps.find((step) => step.step === key);
    return other === undefined
      ? []
      : [
          h.li
            .key(`other-${key}`)
            .class("walk-item")
            .attr("data-state", other.state)
            .children(
              h.details.children(
                h.summary.children(
                  h.span.class("walk-state").children(iconFor(h, other.state)),
                  h.span.class("walk-name").children(key),
                  h.span.class("walk-words").children(other.state),
                ),
                h.p.class("walk-sub").children("a step the walk does not draw"),
              ),
            ),
        ];
  });
  const maybe = walk.boxes.filter((b) => b.state === "in-some-cases" && !walk.path.includes(b.box));
  const names = (state: Box["state"]) =>
    walkNodes
      .filter((n) => boxOf(walk, n.box).state === state)
      .map((n) => (n.num === "" ? `${n.name} (${n.sub})` : numbered(n)));
  const notTaken = names("not-taken");
  const notReached = names("not-reached");
  const pathWords = walk.path.map((key) => {
    const n = walkNodes.find((w) => w.box === key);
    return n === undefined ? key : numbered(n);
  });
  return h.ol
    .class("walk-list")
    .attr("aria-label", "The walk of this job, step by step, in the order taken")
    .children(
      reached,
      maybe.map((box) => listItem(h, walk, box, onChoose)),
      notTaken.length === 0
        ? null
        : h.li
            .key("not-taken")
            .class("walk-item walk-item--skipped")
            .children(h.span.class("walk-words").children(`Not taken: ${notTaken.join(", ")}`)),
      notReached.length === 0
        ? null
        : h.li
            .key("not-reached")
            .class("walk-item walk-item--skipped")
            .children(h.span.class("walk-words").children(`Not reached: ${notReached.join(", ")}`)),
      pathWords.length === 0
        ? null
        : h.li
            .key("path")
            .class("walk-item walk-item--empty")
            .children(`Path taken: ${pathWords.join(", then ")}`),
    );
};

// THE LEGENDS

const kindLegend = <M>(h: H<M>) =>
  h.div
    .class("walk-legend")
    .attr("aria-label", "Kinds of step")
    .children(
      h.span.attr("data-cat", "rule").children("kernel rule, no model"),
      h.span.attr("data-cat", "model").children("model call"),
      h.span.attr("data-cat", "end").children("an ending without a model's decision"),
      h.span.attr("data-cat", "branch").children("pass-up path"),
      h.span.children("Dashed lines: taken only in some cases"),
    );

const stateLegend = <M>(h: H<M>) =>
  h.div
    .class("walk-legend walk-legend--states")
    .attr("aria-label", "States of a step")
    .children(
      h.span.attr("data-state", "idle").children(h.span.class("walk-dot"), "Not reached"),
      h.span.attr("data-state", "running").children(icon(h, "clock"), "Running"),
      h.span.attr("data-state", "passed").children(icon(h, "check"), "Passed"),
      h.span.attr("data-state", "failed").children(icon(h, "x"), "Failed"),
      h.span.attr("data-state", "stopped").children(icon(h, "stop"), "Stopped, not finished"),
      h.span.attr("data-state", "taken").children(icon(h, "up"), "Passed up"),
      h.span.attr("data-state", "skipped").children("Faded: not taken"),
      h.span.children("Heavy outline: where the job ended"),
    );

// THE DETAILS

const detailColumns: ReadonlyArray<Column> = [
  { key: "time", header: "Time, UTC" },
  { key: "step", header: "Step" },
  { key: "event", header: "Event" },
  { key: "model", header: "Model" },
  { key: "in", header: "Tokens in", numeric: true },
  { key: "out", header: "Tokens out", numeric: true },
  { key: "cost", header: "Cost, µUSD", numeric: true },
  { key: "says", header: "What it says" },
];

/** What an entry says besides its numbers, from its own fields as sent: scores against the threshold, triggers… */
const saysOf = <M>(h: H<M>, e: TraceEntry): View.Children<M, never> => {
  const parts: Array<View.Content<M> | string> = [];
  if (e.level !== undefined) parts.push(`${e.level} level`);
  if (e.score !== undefined) {
    parts.push(
      h.span.children(
        "score ",
        scoreNumber(h, e.score),
        e.threshold === undefined ? null : " against ",
        e.threshold === undefined ? null : scoreNumber(h, e.threshold),
      ),
    );
  }
  if (e.scores !== undefined) {
    for (const { field, score } of e.scores) {
      parts.push(h.span.key(`score-${field}`).children(`${nameWords(field)} `, scoreNumber(h, score)));
    }
    if (e.threshold !== undefined) parts.push(h.span.children("threshold ", scoreNumber(h, e.threshold)));
  }
  if (e.passed !== undefined) parts.push(e.passed ? "passed" : "failed");
  for (const { check, passed } of e.checks ?? []) parts.push(`${nameWords(check)} ${passed ? "passed" : "failed"}`);
  if (e.trigger !== undefined) parts.push(`trigger: ${triggerWords(e.trigger)}`);
  if (e.triggers !== undefined && e.triggers.length > 0) {
    parts.push(`fixed triggers fired: ${e.triggers.map(nameWords).join(", ")}`);
  }
  if (e.earned !== undefined) parts.push(e.earned ? "kind earned" : "kind not earned");
  if (e.shadow !== undefined) parts.push(e.shadow ? "a shadow run follows" : "no shadow run");
  if (e.outcome !== undefined) parts.push(outcomeWords(e.outcome));
  if (e.failure !== undefined) parts.push(`failed: ${failureWords(e.failure)}`);
  if (e.budgetLimit !== undefined) {
    parts.push(
      h.span.children(
        "budget limit ",
        LabelledNumber(h, { text: `${groupDigits(e.budgetLimit.value)} µUSD`, label: e.budgetLimit.label, word: true }),
      ),
    );
  }
  return parts.flatMap((part, i) => (i === 0 ? [part] : ["; ", part]));
};

const labelsOf = (e: TraceEntry): ReadonlyArray<TrustLabel> => [
  ...(e.inputTokens === undefined ? [] : [e.inputTokens.label]),
  ...(e.outputTokens === undefined ? [] : [e.outputTokens.label]),
  ...(e.cost === undefined ? [] : [e.cost.label]),
  ...(e.score === undefined ? [] : [e.score.label]),
  ...(e.threshold === undefined ? [] : [e.threshold.label]),
  ...(e.scores ?? []).map(({ score }) => score.label),
];

/** `section.walk-detail`: the chosen box's entries, one row each, as the export sent them. */
const detailView = <M>(h: H<M>, walk: Walk, id: BoxId) => {
  const box = boxOf(walk, id);
  const n = nodeOf(id);
  const look = lookOf(box, walk.ending);
  const level = box.lines.at(-1)?.level;
  const priceList = box.entries.find((e) => e.cost?.label === "converted")?.cost?.priceListVersionId;
  return h.section
    .class("walk-detail")
    .attr("aria-label", "The chosen step")
    .children(
      h.h3
        .class("walk-detail-title")
        .children(
          h.span.children(n.num === "" ? null : [h.b.children(n.num), " "], n.name),
          level === undefined ? null : levelMark(h, level, `${level} level`),
          h.span.class("status").attr("data-tone", lookTone[look]).children(iconFor(h, look), box.words.short),
        ),
      box.entries.length === 0
        ? h.p.class("small muted").attr("data-absent", "").children("No event of the trace moved this step.")
        : Table(h, {
            caption: `Events of ${n.name}`,
            columns: detailColumns,
            rows: box.entries,
            rowKey: (e) => e.eventId,
            legend: legendFor(box.entries.flatMap(labelsOf), priceList, convertedBasis(box.entries.map((e) => e.cost))),
            cell: (e, column) => {
              switch (column.key) {
                case "time":
                  return utcText(e.at);
                case "step":
                  return e.step === undefined ? "" : h.code.children(e.step);
                case "event":
                  return h.span.class("event").children(e.event);
                case "model":
                  return e.model === undefined ? "" : modelCell(h, e.model);
                case "in":
                  return e.inputTokens === undefined ? "" : LabelledNumber(h, tokenNumber(e.inputTokens));
                case "out":
                  return e.outputTokens === undefined ? "" : LabelledNumber(h, tokenNumber(e.outputTokens));
                case "cost":
                  return e.cost === undefined ? "" : moneyCell(h, e.cost);
                default:
                  return h.span.children(saysOf(h, e));
              }
            },
          }),
    );
};

// THE CARD

export type WalkMode = "graph" | "list";

export type WalkCardOptions<M> = Readonly<{
  /** The walk of the shown entries; of none while waiting for the next receipt. */
  walk: Walk;
  /** Following new jobs with none chosen: every box not reached, and the line says it waits. */
  waiting: boolean;
  mode: WalkMode;
  /** The box the operator chose; the default box when none. */
  chosen: BoxId | undefined;
  freshness: Freshness | undefined;
  /** A finished job, not in a replay: "Replay" is offered. */
  canReplay: boolean;
  onMode: (mode: WalkMode) => M;
  onChoose: (box: BoxId) => M;
  onReplay: M;
}>;

const modeSwitch = <M>(h: H<M>, mode: WalkMode, onMode: (mode: WalkMode) => M) =>
  h.div
    .class("seg walk-view")
    .attrs({ role: "radiogroup", "aria-label": "Show the walk as" })
    .children(
      (["graph", "list"] as const).map((m) =>
        h.button
          .key(m)
          .class("seg-item")
          .attrs({ type: "button", role: "radio", "aria-checked": m === mode ? "true" : "false" })
          .on("click", onMode(m))
          .children(m === "graph" ? "Graph" : "List"),
      ),
    );

/** `article.card.walk`: the walk of the shown job, or of none yet while following new jobs. */
export const walkCard = <M>(h: H<M>, options: WalkCardOptions<M>) => {
  const { walk, waiting } = options;
  const chosen = waiting ? undefined : (options.chosen ?? defaultBox(walk));
  return h.article
    .class("card walk")
    .attrs({ "data-card": "walk", "data-view": options.mode })
    .children(
      h.header
        .class("card-head")
        .children(
          h.h2.class("card-title").children("Walk"),
          h.span.class("muted small").children("one box per durable step"),
          options.canReplay
            ? h.button
                .class("btn btn--secondary")
                .attr("type", "button")
                .on("click", options.onReplay)
                .children("Replay")
            : null,
          modeSwitch(h, options.mode, options.onMode),
        ),
      nowLine(h, waiting ? undefined : walk, options.freshness),
      graphView(h, walk, chosen, options.onChoose),
      listView(h, walk, options.onChoose),
      kindLegend(h),
      stateLegend(h),
      chosen === undefined ? null : detailView(h, walk, chosen),
    );
};
