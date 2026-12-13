/**
 * The run trace's layout (story 33, REQ-246, AD-20): `cardsOf`, `routeOf` and `callsOf` on two real traces. Grouping
 * keeps every entry in append order and derives no number.
 */
import { describe, expect, it } from "@effect/vitest";
import { CallId } from "@kernel/domain/ids";
import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { TraceExport } from "../src/page/trace/queries.js";
import {
  callsOf,
  cardsOf,
  decimalText,
  routeOf,
  shortId,
  stepWords,
  titleOf,
  toneOf,
  triggerWords,
} from "../src/page/trace/timeline.js";
import {
  callsTable,
  energyCard,
  imageView,
  reversalBody,
  summaryCard,
  timeline,
  traceView,
  verdictBody,
} from "../src/page/trace/view.js";
import { render } from "./support/render.js";
import { decidedTrace, passUpTrace, subscriptionTrace } from "./traceFixtures.js";

describe("cardsOf (REQ-246)", () => {
  it("keeps every entry once, in append order", () => {
    for (const trace of [passUpTrace, decidedTrace]) {
      const cards = cardsOf(trace.entries);
      expect(cards.flatMap((card) => card.entries)).toEqual(trace.entries);
    }
  });

  it("the pass-up job: one card per run of a step; the pass-up and the hand-off stand alone", () => {
    const cards = cardsOf(passUpTrace.entries);
    expect(cards.map((card) => [card.kind, card.step, card.entries.map((entry) => entry.event)])).toEqual([
      ["event", undefined, ["JobReceived"]],
      ["step", "entry", ["DuplicateChecked"]],
      ["step", "intake", ["ModelCallStarted", "ModelCallMetered", "IntakeChecked"]],
      ["step", "extract/student", ["RunStarted", "ModelCallStarted", "ModelCallMetered", "RunEnded"]],
      ["step", "field-check/student", ["ModelCallStarted", "ModelCallMetered", "FieldChecked"]],
      ["pass-up", "extract/teacher", ["PassedUp"]],
      ["step", "extract/teacher", ["RunStarted", "ModelCallStarted", "ModelCallMetered", "RunEnded"]],
      ["step", "field-check/teacher", ["ModelCallStarted", "ModelCallMetered", "FieldChecked"]],
      ["hand-off", "field-check/teacher", ["HandedOff"]],
    ]);
    expect(cards.map(titleOf)).toEqual([
      "Received",
      "Entry",
      "Intake",
      "Extraction run",
      "Field check",
      "Passed up",
      "Extraction run",
      "Field check",
      "Exit: handed off to a person",
    ]);
    expect(cards.map(toneOf)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      "reject",
      "person",
      undefined,
      "reject",
      "person",
    ]);
  });

  it("the decided job: the exit stands alone in the accept tone; the shadow run is its own card", () => {
    const cards = cardsOf(decidedTrace.entries);
    const exit = cards.find((card) => card.kind === "exit");
    expect(exit?.entries.map((entry) => entry.event)).toEqual(["DecisionIssued"]);
    expect(exit === undefined ? undefined : [titleOf(exit), toneOf(exit)]).toEqual(["Exit: accepted", "accept"]);
    expect(cards.at(-1)?.step).toBe("shadow/decide");
    expect(cards.map((card) => card.step)).toEqual([
      undefined,
      "entry",
      "intake",
      "extract/student",
      "field-check/student",
      "kind",
      "level",
      "decide/teacher",
      "reason-check/teacher",
      "exit",
      "shadow/decide",
    ]);
  });
});

describe("routeOf (REQ-246)", () => {
  it("the pass-up job: the checks' results as sent, the pass-up and the hand-off in the person tone", () => {
    expect(routeOf(cardsOf(passUpTrace.entries)).map(({ label, tone, level }) => [label, tone, level])).toEqual([
      ["Received", undefined, undefined],
      ["Entry", undefined, undefined],
      ["Intake passed", "accept", undefined],
      ["Extraction run", undefined, "student"],
      ["Field check failed", "reject", "student"],
      ["Passed up", "person", undefined],
      ["Extraction run", undefined, "teacher"],
      ["Field check failed", "reject", "teacher"],
      ["Exit: hand-off", "person", undefined],
    ]);
  });

  it("the decided job: the level chosen, the reason check passed, the exit accepted", () => {
    const route = routeOf(cardsOf(decidedTrace.entries)).map(({ label, tone }) => [label, tone]);
    expect(route).toContainEqual(["Level: teacher", undefined]);
    expect(route).toContainEqual(["Reason check passed", "accept"]);
    expect(route).toContainEqual(["Exit: accepted", "accept"]);
    expect(route.at(-1)).toEqual(["Shadow run", undefined]);
  });
});

describe("callsOf (REQ-246)", () => {
  it("one row per call id, in first-seen order, with the model and the provider's report", () => {
    const cards = cardsOf(passUpTrace.entries);
    const run = cards.find((card) => card.step === "extract/teacher" && card.kind === "step");
    const calls = run === undefined ? [] : callsOf(run);
    expect(calls.map((call) => [call.callId, call.model?.modelId, call.metered?.cost?.microUsd, call.failed])).toEqual([
      ["01a26cee-7b66-7758-a4cc-b3f7bb6812fc", "s33-teacher", 936, false],
    ]);
    expect(cardsOf(passUpTrace.entries).flatMap(callsOf)).toHaveLength(5);
  });

  it("a call with no ModelCallMetered has no report; a failed call keeps its tag", () => {
    const [entry] = passUpTrace.entries;
    if (entry === undefined) throw new Error("empty fixture");
    const callId = Schema.decodeSync(CallId)("01a26cee-0000-7000-8000-000000000001");
    const card = {
      key: "k",
      kind: "step" as const,
      step: "extract/teacher",
      entries: [
        { ...entry, event: "ModelCallStarted", callId },
        { ...entry, event: "ModelCallFailed", callId, failure: "timeout" as const },
      ] as typeof passUpTrace.entries,
    };
    expect(callsOf(card)).toEqual([
      { callId, purpose: undefined, model: undefined, metered: undefined, failure: "timeout", failed: true },
    ]);
    expect(callsOf({ ...card, entries: [] })).toEqual([]);
  });
});

describe("words", () => {
  it("steps, triggers, decimals and ids", () => {
    expect(stepWords("decide/student")).toBe("Decision run");
    expect(stepWords("reason-check/teacher")).toBe("Reason check");
    expect(stepWords("shadow/decide")).toBe("Shadow run");
    expect(stepWords("replay/decide")).toBe("replay/decide");
    expect(triggerWords({ _tag: "CheckFailed", check: "field-check" })).toBe("the field check failed");
    expect(triggerWords({ _tag: "DailyCap" })).toBe("the daily cap was reached");
    expect(decimalText(0.97)).toBe("0,97");
    expect(decimalText(0.4)).toBe("0,40");
    expect(decimalText(1)).toBe("1,00");
    expect(decimalText(0.955)).toBe("0,955");
    expect(decimalText(1e-7)).toBe("0,0000001");
    expect(decimalText(2.5e-8)).toBe("0,000000025");
    expect(shortId("01a26cee-76f6-7155-8ce3-4ab4aa3201d1")).toBe("01a26cee…01d1");
  });
});

/**
 * The pieces neither real trace carries (a failed call, a verdict, a reversal, calls in none of the energy sums),
 * drawn from entries decoded through the API's own Schema, so a shape the server could not send fails first.
 */
describe("the pieces the fixtures do not carry", () => {
  const AT = "2026-12-13T01:04:57.080Z";
  const id = (n: number) => `01a26cee-0000-7000-8000-00000000000${n}`;
  const PRICE_LIST = "01a26cee-3527-7245-86dd-881854e6ade6";
  const entry = (n: number, fields: Record<string, unknown>) => ({ eventId: id(n), at: AT, workingDay: 4, ...fields });
  const extra = Schema.decodeUnknownSync(TraceExport)({
    _tag: "trace",
    jobId: id(9),
    entries: [
      entry(1, { event: "JobReceived" }),
      entry(2, { event: "ModelCallStarted", step: "extract/teacher", callId: id(8), purpose: "live" }),
      entry(3, {
        event: "ModelCallFailed",
        step: "extract/teacher",
        callId: id(8),
        purpose: "live",
        failure: "timeout",
      }),
      entry(4, {
        event: "VerdictReceived",
        outcome: "reject",
        judge: id(7),
        verdictForm: { band: "up-to-1000", clause: "4.2", category: "meal", reason: "The date is not on the receipt." },
      }),
      entry(5, { event: "DecisionReversed", issued: "accept", judged: "reject" }),
    ],
    energy: {
      live: { money: { microUsd: 1029, label: "converted", priceListVersionId: PRICE_LIST } },
      unpricedCalls: { value: 1, label: "counted" },
    },
  });
  const cards = cardsOf(extra.entries);
  const card = (kind: string) => {
    const found = cards.find((c) => c.kind === kind);
    if (found === undefined) throw new Error(`no ${kind} card`);
    return found;
  };

  it("a failed call: its tag as a chip, and no report for its tokens and cost", async () => {
    const step = cards.find((c) => c.step === "extract/teacher");
    if (step === undefined) throw new Error("no call card");
    const root = await render((h) => callsTable(h, callsOf(step)));
    const cells = [...root.querySelectorAll("tbody td")].map((td) => td.textContent);
    expect(root.querySelector(".chip")?.textContent).toBe("failed: timeout");
    expect(cells.filter((text) => text === "no report")).toHaveLength(3);
    expect(root.querySelector(".legend")).toBeNull();
  });

  it("a verdict: the outcome, the judge's id and the form", async () => {
    const [verdict] = card("verdict").entries;
    if (verdict === undefined) throw new Error("no verdict");
    const root = await render((h) => verdictBody(h, verdict));
    const text = root.textContent ?? "";
    for (const part of ["reject", "01a26cee…0007", "up-to-1000", "4.2", "meal", "The date is not on the receipt."]) {
      expect(text).toContain(part);
    }
    expect([titleOf(card("verdict")), toneOf(card("verdict"))]).toEqual(["Verdict: reject", "reject"]);
  });

  it("a reversal: the issued outcome and finance's", async () => {
    const [reversal] = card("reversal").entries;
    if (reversal === undefined) throw new Error("no reversal");
    const root = await render((h) => reversalBody(h, reversal));
    expect([...root.querySelectorAll("dd")].map((dd) => dd.textContent)).toEqual(["accepted", "rejected"]);
  });

  it("energy: the parts sent, no total row when none is sent, and the calls in none of the sums with their mark", async () => {
    const root = await render((h) => energyCard(h, extra.energy));
    expect([...root.querySelectorAll("tbody tr")].map((tr) => tr.textContent)).toEqual(["Live1.029"]);
    expect(root.querySelector("tfoot")).toBeNull();
    const note = [...root.querySelectorAll("p.small")].map((p) => p.textContent).join(" ");
    expect(note).toContain("1counted calls have no provider report");
    expect(root.querySelector("p.small .trust")?.getAttribute("data-trust")).toBe("counted");
  });

  it("the whole trace of these pieces draws, every entry once", async () => {
    const root = await render((h) =>
      traceView(h, {
        jobId: extra.jobId,
        trace: AsyncResult.success(extra),
        image: { imageId: undefined, lookup: "settled", result: undefined },
        anchorDate: "2026-11-26",
        onRetry: undefined as never,
        walk: () => null,
        waiting: undefined,
      }),
    );
    expect([...root.querySelectorAll(".timeline .event")].map((e) => e.textContent)).toEqual(
      extra.entries.map((e) => e.event),
    );
  });
});

describe("the image line and the legends of marks outside a table", () => {
  it("the jobs export settled without an image id for the job: a final line, not the pending one", async () => {
    const settled = await render((h) => imageView(h, { imageId: undefined, lookup: "settled", result: undefined }));
    expect(settled.textContent).toContain("No image id for this job in the jobs export.");
    expect(settled.textContent).not.toContain("Looking up the image");
    const pending = await render((h) => imageView(h, { imageId: undefined, lookup: "pending", result: undefined }));
    expect(pending.textContent).toContain("Looking up the image");
  });

  it("scores, thresholds and a budget limit are in the card's legend, with or without a calls table", async () => {
    const noIntakeCalls = passUpTrace.entries.filter(
      (entry) => !(entry.step === "intake" && entry.callId !== undefined),
    );
    const root = await render((h) =>
      timeline(h, cardsOf(noIntakeCalls), { imageId: undefined, lookup: "pending", result: undefined }),
    );
    const legendsOf = (title: string) =>
      [...root.querySelectorAll("article.card")]
        .filter((card) => card.querySelector(".card-title")?.textContent === title)
        .map((card) => [...card.querySelectorAll(".legend .trust")].map((mark) => mark.getAttribute("data-trust")));
    // Intake has no calls left: its score and threshold get a legend of their own.
    expect(legendsOf("Intake")).toEqual([["counted"]]);
    // A run's budget limit and a field check's scores join the calls table's legend.
    expect(legendsOf("Extraction run")).toEqual([
      ["counted", "converted", "estimated"],
      ["counted", "converted", "estimated"],
    ]);
    expect(legendsOf("Field check")).toEqual([
      ["counted", "converted", "estimated"],
      ["counted", "converted", "estimated"],
    ]);
  });
});

describe("the money basis (story 101, REQ-594)", () => {
  const PRICE_LIST = "01a26cee-3527-7245-86dd-881854e6ade6";
  const notionalTitle = `converted, price list ${PRICE_LIST}, list-price equivalent: subscription`;
  const notionalLegend = "converted, price list 01a26cee…ade6, list-price equivalent: subscription";
  const callCard = (trace: typeof decidedTrace) => {
    const card = cardsOf(trace.entries).find((c) => callsOf(c).some((call) => call.metered?.cost !== undefined));
    if (card === undefined) throw new Error("no card with a priced call");
    return card;
  };
  const costTitles = (root: ParentNode) =>
    [...root.querySelectorAll("tbody td .trust[data-trust='converted']")].map((mark) => mark.getAttribute("title"));

  it("a list-price-equivalent call: the basis beside the price list in the cost's title and in the legend", async () => {
    const root = await render((h) => callsTable(h, callsOf(callCard(subscriptionTrace))));
    expect(costTitles(root).length).toBeGreaterThan(0);
    for (const title of costTitles(root)) expect(title).toBe(notionalTitle);
    expect(root.querySelector(".legend")?.textContent).toContain(notionalLegend);
  });

  it("list-price-equivalent energy: the basis in each sum's title and in the energy legend", async () => {
    const root = await render((h) => energyCard(h, subscriptionTrace.energy));
    const titles = [...root.querySelectorAll("td .trust[data-trust='converted']")].map((mark) =>
      mark.getAttribute("title"),
    );
    expect(titles.length).toBeGreaterThan(0);
    for (const title of titles) expect(title).toBe(notionalTitle);
    expect(root.querySelector(".legend")?.textContent).toContain(notionalLegend);
  });

  it("list-price-equivalent energy: the summary's energy total names the basis in its title", async () => {
    const root = await render((h) => summaryCard(h, subscriptionTrace, "2026-11-26"));
    const title = root.querySelector(".trust[data-trust='converted']")?.getAttribute("title") ?? "";
    expect(title.endsWith("list-price equivalent: subscription")).toBe(true);
  });

  it("billed money: no basis words in a title or a legend", async () => {
    const calls = await render((h) => callsTable(h, callsOf(callCard(decidedTrace))));
    for (const title of costTitles(calls)) expect(title).toBe(`converted, price list ${PRICE_LIST}`);
    const energy = await render((h) => energyCard(h, decidedTrace.energy));
    for (const root of [calls, energy]) {
      expect(root.textContent).not.toContain("list-price equivalent");
      expect(root.querySelector(".legend")?.textContent).toContain("converted, price list 01a26cee…ade6");
    }
  });
});
