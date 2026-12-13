/**
 * The walk card's view (story 107, REQ-639, REQ-640, REQ-642, REQ-643, REQ-645): `walkCard` over `walkStatesOf` of
 * recorded traces (`walkFixtures.ts`), rendered to HTML and read in happy-dom. The card draws each box's state as the
 * story 106 function gives it: category by fill, stripe and word, state by outline, icon and word.
 */
import { describe, expect, it } from "@effect/vitest";
import type { TraceEntry, TraceExport } from "../src/page/trace/queries.js";
import { type BoxId, walkStatesOf } from "../src/page/trace/walk.js";
import { type Freshness, walkCard, walkEdges, walkNodes } from "../src/page/trace/walkView.js";
import { render } from "./support/render.js";
import { passUpTrace } from "./traceFixtures.js";
import {
  cutAt,
  duplicateTrace,
  fieldCheckPassUpTrace,
  indexOf,
  inProgressTrace,
  studentDecisionTrace,
  watchdogHandOffTrace,
} from "./walkFixtures.js";

const card = (
  trace: TraceExport | undefined,
  options?: Readonly<{ chosen?: BoxId; freshness?: Freshness; mode?: "graph" | "list"; canReplay?: boolean }>,
) =>
  render((h) =>
    walkCard(h, {
      walk: walkStatesOf(trace?.entries ?? []),
      waiting: trace === undefined,
      mode: options?.mode ?? "graph",
      chosen: options?.chosen,
      freshness: options?.freshness,
      canReplay: options?.canReplay ?? false,
      onMode: () => undefined as never,
      onChoose: () => undefined as never,
      onReplay: undefined as never,
    }),
  );

const nodeOf = (root: HTMLElement, box: BoxId) => {
  const node = root.querySelector<HTMLElement>(`button.walk-node[data-box="${box}"]`);
  if (node === null) throw new Error(`no node ${box}`);
  return node;
};

const texts = (root: ParentNode, selector: string) =>
  [...root.querySelectorAll(selector)].map((node) => node.textContent ?? "");

describe("the graph (REQ-639, REQ-645)", () => {
  it("draws the figure: 16 boxes on the 1,062 by 434 canvas, 16 edges, in the designer's places", async () => {
    const root = await card(studentDecisionTrace);
    expect(root.querySelectorAll("button.walk-node")).toHaveLength(16);
    expect(root.querySelectorAll("path.walk-edge")).toHaveLength(16);
    expect(walkNodes.map((n) => n.box)).toHaveLength(new Set(walkNodes.map((n) => n.box)).size);
    expect(nodeOf(root, "decide").getAttribute("style")).toBe("--x:8px;--y:240px;--w:156px;--h:92px");
    expect(nodeOf(root, "pass-up-fields").getAttribute("data-cat")).toBe("branch");
    expect(nodeOf(root, "hand-off").getAttribute("data-cat")).toBe("end");
    expect(nodeOf(root, "kind").getAttribute("data-cat")).toBe("model");
    expect(nodeOf(root, "level").getAttribute("data-cat")).toBe("rule");
    expect(root.querySelector(".walk-edges")?.getAttribute("viewBox")).toBe("0 0 1062 434");
    expect(walkEdges.filter((e) => e.dashed).map((e) => e.id)).toEqual([
      "pass-up-fields-hand-off",
      "exit-precedent",
      "exit-shadow",
      "pass-up-decision-hand-off",
    ]);
  });

  it("the legends name the kinds and the states in the design's words", async () => {
    const root = await card(watchdogHandOffTrace);
    expect(texts(root, ".walk-legend:not(.walk-legend--states) > span")).toEqual([
      "kernel rule, no model",
      "model call",
      "an ending without a model's decision",
      "pass-up path",
      "Dashed lines: taken only in some cases",
    ]);
    expect(texts(root, ".walk-legend--states > span")).toEqual([
      "Not reached",
      "Running",
      "Passed",
      "Failed",
      "Stopped, not finished",
      "Passed up",
      "Faded: not taken",
      "Heavy outline: where the job ended",
    ]);
  });

  it("the watchdog's stopped box: the stop icon and its words, never running; the line says it never finished", async () => {
    const root = await card(watchdogHandOffTrace, { freshness: "recorded" });
    const decide = nodeOf(root, "decide");
    expect(decide.getAttribute("data-state")).toBe("stopped");
    expect(decide.querySelector(".walk-try[data-state=stopped] svg.icon path")?.getAttribute("d")).toBe(
      "M7.5 7.5h9v9h-9z",
    );
    expect(decide.textContent).toContain("teacher, stopped");
    expect(decide.getAttribute("aria-label")).toBe(
      "Step 6 Decide, accept or reject, model call: Stopped, not finished (teacher, stopped)",
    );
    expect(root.querySelector(".walk-node[data-state=running], .walk-try[data-state=running]")).toBeNull();
    expect(nodeOf(root, "hand-off").getAttribute("data-state")).toBe("ended-person");
    const now = root.querySelector(".walk-now");
    expect(now?.getAttribute("role")).toBe("status");
    expect(now?.getAttribute("aria-live")).toBe("polite");
    expect(now?.textContent).toBe(
      "Ended at Hand-off: Watchdog: Decide6 Decide had started and never finished.recorded run",
    );
  });

  it("the path taken: strong edges between boxes reached in order, the rest thin; the edge into a running box flows", async () => {
    const done = await card(studentDecisionTrace);
    const taken = [...done.querySelectorAll("path.walk-edge.is-taken")].map((p) => p.getAttribute("data-edge"));
    expect(taken).toEqual([
      "entry-intake",
      "intake-extract",
      "extract-field-check",
      "field-check-kind",
      "kind-level",
      "level-decide",
      "decide-reason-check",
      "reason-check-exit",
    ]);
    const running = await card(inProgressTrace);
    expect([...running.querySelectorAll("path.walk-edge.is-running")].map((p) => p.getAttribute("data-edge"))).toEqual([
      "level-decide",
    ]);
    expect(running.querySelector(".walk-now .status")?.textContent).toBe("Now: 6 Decide, running at the student level");
    // The running box's events are open by default.
    expect(nodeOf(running, "decide").getAttribute("aria-pressed")).toBe("true");
  });

  it("category by fill and stripe and its word, state by outline, icon and word: every box names both", async () => {
    const root = await card(fieldCheckPassUpTrace);
    const labels = walkNodes.map((n) => nodeOf(root, n.box).getAttribute("aria-label") ?? "");
    expect(labels[0]).toBe("Step 1 Entry, duplicate lookup, kernel rule: Passed");
    expect(labels).toContain("Reject by rule, a duplicate, ending without a model's decision: Not taken");
    expect(labels).toContain(
      "Pass up, extract and check again at the teacher level, pass-up path: Taken: check failed",
    );
    expect(labels).toContain(
      "Step 4 Field check, amount and date, model call: Passed (student, failed; teacher, passed)",
    );
    for (const label of labels) {
      expect(label).toMatch(/(kernel rule|model call|ending without a model's decision|pass-up path): \S/);
    }
  });
});

describe("the edges into Hand-off", () => {
  const takenOf = async (trace: TraceExport) =>
    [...(await card(trace)).querySelectorAll("path.walk-edge.is-taken")].map((p) => p.getAttribute("data-edge"));
  const handOff = passUpTrace.entries.find((e) => e.event === "HandedOff") as TraceEntry;
  const watchdog = watchdogHandOffTrace.entries.find((e) => e.event === "HandedOff") as TraceEntry;
  const id = (n: number) => `01a27013-ffff-7000-8000-00000000000${n}` as TraceEntry["eventId"];

  it("a hand-off after the teacher's field check: only the edge from the field check's pass-up", async () => {
    const taken = await takenOf(passUpTrace);
    expect(taken).toContain("pass-up-fields-hand-off");
    expect(taken).not.toContain("pass-up-decision-hand-off");
  });

  it("the watchdog after a field-check pass-up: no edge into Hand-off", async () => {
    const cut = cutAt(fieldCheckPassUpTrace, indexOf(fieldCheckPassUpTrace, "decide/teacher", "ModelCallStarted"));
    const taken = await takenOf({ ...cut, entries: [...cut.entries, { ...watchdog, eventId: id(1) }] });
    expect(taken).toContain("field-check-pass-up-fields");
    expect(taken.filter((edge) => edge?.endsWith("-hand-off"))).toEqual([]);
  });

  it("a field-check pass-up, then a reason-check pass-up and a hand-off: only the reason check's edge", async () => {
    const cut = cutAt(fieldCheckPassUpTrace, indexOf(fieldCheckPassUpTrace, "reason-check/teacher", "ReasonChecked"));
    const failed = { _tag: "CheckFailed", check: "reason-check" } as const;
    const entries: ReadonlyArray<TraceEntry> = [
      ...cut.entries,
      { ...handOff, eventId: id(2), event: "PassedUp", step: "reason-check/student", trigger: failed },
      { ...handOff, eventId: id(3), step: "reason-check/teacher", trigger: failed },
    ];
    const taken = await takenOf({ ...cut, entries });
    expect(taken).toContain("field-check-pass-up-fields");
    expect(taken).toContain("reason-check-pass-up-decision");
    expect(taken.filter((edge) => edge?.endsWith("-hand-off"))).toEqual(["pass-up-decision-hand-off"]);
  });
});

describe("the list (REQ-640)", () => {
  it("an ordered list of every reached box with its words, in the order taken, then the rest by name", async () => {
    const root = await card(duplicateTrace, { mode: "list" });
    expect(root.querySelector(".walk")?.getAttribute("data-view")).toBe("list");
    const list = root.querySelector("ol.walk-list");
    expect(list?.getAttribute("aria-label")).toBe("The walk of this job, step by step, in the order taken");
    const items = [...(list?.querySelectorAll(":scope > li[data-box]") ?? [])].map((li) => [
      li.getAttribute("data-box"),
      li.querySelector(".walk-words")?.textContent,
    ]);
    expect(items).toEqual([
      ["entry", "Failed"],
      ["reject-duplicate", "A duplicate"],
    ]);
    const rest = texts(root, "ol.walk-list > li.walk-item--skipped");
    expect(rest[0]).toMatch(/^Not taken: 2 Intake, Reject by rule \(unreadable\), 3 Extract, /);
    expect(texts(root, "ol.walk-list > li.walk-item--empty")).toEqual(["Path taken: 1 Entry, then Reject by rule"]);
  });
});

describe("the details (REQ-643)", () => {
  it("a model box: each entry with its UTC time, step, event, model, tokens and cost with their marks", async () => {
    const root = await card(fieldCheckPassUpTrace, { chosen: "decide" });
    const detail = root.querySelector("section.walk-detail");
    expect(detail?.querySelector(".walk-detail-title")?.textContent).toContain("6 Decide");
    const decide = walkStatesOf(fieldCheckPassUpTrace.entries).boxes.find((b) => b.box === "decide");
    const rows = [...(detail?.querySelectorAll("tbody tr") ?? [])];
    expect(rows.map((tr) => tr.children[2]?.textContent)).toEqual(decide?.entries.map((e) => e.event));
    expect(texts(detail as Element, "thead th")).toEqual([
      "Time, UTC",
      "Step",
      "Event",
      "Model",
      "Tokens in",
      "Tokens out",
      "Cost, µUSD",
      "What it says",
    ]);
    const started = rows.find((tr) => tr.children[2]?.textContent === "ModelCallStarted");
    expect(started?.children[0]?.textContent).toBe("1 Jan 1970, 00:00:00 UTC");
    expect(started?.children[3]?.textContent).toBe("receipt-teacher on scripted");
    const metered = rows.find((tr) => tr.children[2]?.textContent === "ModelCallMetered");
    const entry = decide?.entries.find((e) => e.event === "ModelCallMetered");
    expect(metered?.children[4]?.textContent).toBe(String(entry?.inputTokens?.value));
    expect(metered?.children[4]?.querySelector(".trust")?.getAttribute("data-trust")).toBe(entry?.inputTokens?.label);
    const cost = metered?.children[6];
    expect(cost?.textContent).toBe(String(entry?.cost?.microUsd).replace(/\B(?=(\d{3})+(?!\d))/g, "."));
    expect(cost?.querySelector(".trust")?.getAttribute("data-trust")).toBe(entry?.cost?.label);
    expect(cost?.querySelector(".trust")?.getAttribute("title")).toContain(
      `price list ${entry?.cost?.priceListVersionId}`,
    );
    // The teacher is priced at a list-price-equivalent basis: the title says so after the price list.
    expect(entry?.cost?.basis).toBe("list-price equivalent");
    expect(cost?.querySelector(".trust")?.getAttribute("title")).toMatch(/, list-price equivalent: subscription$/);
    // A legend under the table names the marks used; the converted mark names its price list and its basis.
    const converted = detail?.querySelector("p.legend .trust[data-trust=converted]")?.textContent;
    expect(converted).toMatch(/^converted, price list .+, list-price equivalent: subscription$/);
  });

  it("a check box: the scores against the threshold as sent; a pass-up box: its trigger; a rule box: the level", async () => {
    const field = await card(fieldCheckPassUpTrace, { chosen: "field-check" });
    const says = texts(field, "section.walk-detail tbody td:last-child").join(" | ");
    expect(says).toMatch(/amount 0,\d+/);
    expect(says).toMatch(/threshold 0,\d+/);
    expect(says).toContain("failed");
    const passUp = await card(fieldCheckPassUpTrace, { chosen: "pass-up-fields" });
    expect(texts(passUp, "section.walk-detail tbody td:last-child").join(" ")).toContain(
      "trigger: the field check failed",
    );
    const level = await card(studentDecisionTrace, { chosen: "level" });
    const levelSays = texts(level, "section.walk-detail tbody td:last-child").join(" ");
    expect(levelSays).toContain("student level");
    expect(levelSays).toContain("kind earned");
  });

  it("a box no event moved: one muted line", async () => {
    const root = await card(duplicateTrace, { chosen: "intake" });
    expect(root.querySelector("section.walk-detail p[data-absent]")?.textContent).toBe(
      "No event of the trace moved this step.",
    );
  });
});

describe("the line under the title (REQ-638, REQ-642)", () => {
  const word = (root: HTMLElement) => root.querySelector("[data-freshness]")?.textContent;

  it("says how the trace is kept up to date", async () => {
    expect(word(await card(inProgressTrace, { freshness: "live" }))).toBe("live");
    expect(word(await card(inProgressTrace, { freshness: "polling" }))).toBe("polling every 10 seconds");
    expect(word(await card(studentDecisionTrace, { freshness: "recorded" }))).toBe("recorded run");
    expect(word(await card(studentDecisionTrace, { freshness: "replay" }))).toBe("replay of a recorded run");
  });

  it("a finished job's card never says live, whichever box is open", async () => {
    for (const box of walkNodes.map((n) => n.box)) {
      const root = await card(studentDecisionTrace, { freshness: "recorded", chosen: box, canReplay: true });
      expect(root.textContent ?? "").not.toMatch(/\blive\b/i);
    }
  });

  it("waiting for the next receipt: every box not reached, no details", async () => {
    const root = await card(undefined, { freshness: "live" });
    expect(root.querySelector(".walk-now")?.textContent).toBe(
      "Waiting for the next receiptIt opens here as soon as it is received.live",
    );
    expect([...root.querySelectorAll("button.walk-node")].every((n) => n.getAttribute("data-state") === "idle")).toBe(
      true,
    );
    expect(root.querySelector("section.walk-detail")).toBeNull();
  });
});
