/**
 * The energy screen's views (story 44, REQ-249, REQ-243, INV-9, INV-20): its three states, the regions in the mockup's
 * order, every number with the label it was sent with, the line drawn only for one row per working day, and the
 * tables beside the sums present only when the export sends them. Nothing is summed or derived.
 */
import { describe, expect, it } from "@effect/vitest";
import { PriceListVersionId } from "@kernel/domain/ids";
import { Kind } from "@kernel/domain/vocabulary";
import { AsyncResult } from "effect/reactivity";
import { Failure } from "../src/api/failure.js";
import type { EnergyExport } from "../src/page/energy/queries.js";
import {
  allRows,
  drawsOneLine,
  type EnergyFilters,
  energyView,
  filterRows,
  lineChart,
  oneRowPerDay,
} from "../src/page/energy/view.js";
import {
  bareEnergy,
  emptyEnergy,
  energy,
  listPriceEnergy,
  mixedBasisEnergy,
  PRICE_LIST,
  PRICE_LIST_B,
  QUESTION,
} from "./energyFixtures.js";
import { render } from "./support/render.js";

const ANCHOR = "2026-12-01";

const view = (result: AsyncResult.AsyncResult<EnergyExport, Failure>, filters: EnergyFilters = allRows) =>
  render((h) =>
    energyView(h, {
      energy: result,
      filters,
      anchorDate: ANCHOR,
      onKind: () => undefined as never,
      onLevel: () => undefined as never,
      onPurpose: () => undefined as never,
      onRetry: undefined as never,
    }),
  );

const card = (root: HTMLElement, name: string) => root.querySelector<HTMLElement>(`[data-card="${name}"]`);
const texts = (root: ParentNode, selector: string) =>
  [...root.querySelectorAll(selector)].map((node) => node.textContent?.trim() ?? "");

const fuelTeacherLive: EnergyFilters = { kind: "fuel", level: "teacher", purpose: "live" };

describe("the energy screen's states (REQ-243)", () => {
  it("loading: the title and filters, then skeleton cards", async () => {
    const root = await view(AsyncResult.initial());
    expect(root.querySelector("h1")?.textContent).toBe("Energy per decision");
    expect(root.querySelectorAll("select")).toHaveLength(3);
    expect(root.querySelector("[aria-busy=true]")?.querySelectorAll(".card")).toHaveLength(2);
    expect(root.querySelectorAll(".skeleton").length).toBeGreaterThan(0);
  });

  it("could not load: a reject banner with Try again, the filters still there", async () => {
    const root = await view(AsyncResult.fail(Failure.Offline()));
    const alert = root.querySelector<HTMLElement>("[role=alert]");
    expect(alert?.dataset.tone).toBe("reject");
    expect(alert?.textContent).toContain("Energy could not be loaded.");
    expect(texts(root, "button")).toEqual(["Try again"]);
    expect(root.querySelectorAll("select")).toHaveLength(3);
  });

  it("an empty export: the bolt icon and one sentence; no card", async () => {
    const root = await view(AsyncResult.success(emptyEnergy));
    const empty = root.querySelector(".empty");
    expect(empty?.querySelector("h2")?.textContent).toBe("No decisions in this range.");
    expect(empty?.querySelector("p")?.textContent).toBe("Energy per decision appears here once a receipt is decided.");
    expect(empty?.querySelector("svg.icon path")?.getAttribute("d")).toBe("M13 3.5L5.5 13.5H11L10 20.5l7.5-10H12z");
    expect(root.querySelectorAll(".card")).toHaveLength(0);
  });
});

describe("the energy screen's content (REQ-249)", () => {
  it("regions in the mockup's order: title and filters, lede, chart card, the table by working day", async () => {
    const root = await view(AsyncResult.success(energy));
    const order = [
      ".view-title",
      ".view-tools",
      ".view-lede",
      '[data-card="energy-chart"]',
      '[data-card="energy-days"]',
    ];
    const all = [...root.querySelectorAll("*")];
    const at = order.map((selector) => all.indexOf(root.querySelector(selector) as Element));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it("the table holds every perDecision row as sent, in its order, each number with its own mark", async () => {
    const root = await view(AsyncResult.success(energy));
    const days = card(root, "energy-days") as HTMLElement;
    const rows = [...days.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(energy.perDecision.length);
    const first = [...(rows[0]?.querySelectorAll("td") ?? [])].map((cell) => cell.textContent?.trim());
    expect(first).toEqual(["working day 3, Thu 3 Dec 2026", "fuel", "Teacher level", "Live", "268", "9.153"]);
    // The row without a kind or a level says so.
    expect(rows[5]?.textContent).toContain("no kind");
    expect(rows[5]?.textContent).toContain("no level");
    // Marks as sent: decisions counted; energy converted, and the estimated one stays estimated.
    const marks = (column: number) =>
      rows.map((row) => row.querySelectorAll("td")[column]?.querySelector(".trust")?.getAttribute("data-trust"));
    expect(marks(4)).toEqual(energy.perDecision.map((row) => row.decisions.label));
    expect(marks(5)).toEqual(energy.perDecision.map((row) => row.energy.label));
    // No total row: these are per-group figures.
    expect(days.querySelector("tfoot")).toBeNull();
    // The legend names both price lists the money names.
    const legend = days.querySelector(".legend")?.textContent ?? "";
    expect(legend).toContain("counted by the kernel");
    // Each label names only the price lists of the values sent with it.
    expect(legend).toContain(`converted, price list ${PRICE_LIST}`);
    expect(legend).toContain(`estimated, price list ${PRICE_LIST_B}`);
    expect(legend).not.toContain(`converted, price lists`);
    expect(legend).not.toContain(`estimated, price lists`);
  });

  it("filters keep the matching rows; with one row per day the energy line is drawn from the sent values", async () => {
    const root = await view(AsyncResult.success(energy), fuelTeacherLive);
    const rows = card(root, "energy-days")?.querySelectorAll("tbody tr") ?? [];
    expect(rows).toHaveLength(3);
    const chart = card(root, "energy-chart") as HTMLElement;
    const svg = chart.querySelector("svg.spark");
    expect(svg?.getAttribute("aria-label")).toBe(
      "Energy by working day, micro-USD: working day 1, 9.149; working day 2, 11.057; working day 3, 9.153.",
    );
    expect(svg?.querySelector("polyline")?.getAttribute("points")?.split(" ")).toHaveLength(3);
    // Two ticks: 0 and the largest sent value.
    expect(texts(svg as Element, "text")).toEqual(expect.arrayContaining(["0", "11.057"]));
    // The caption carries the labels the plotted values were sent with.
    expect(texts(chart.querySelector("figcaption") as Element, ".trust").join(" | ")).toContain("estimated");
    expect(chart.querySelector("[data-line=not-drawn]")).toBeNull();
  });

  it("with several rows on a day the card says which filters draw the line, and draws none", async () => {
    const root = await view(AsyncResult.success(energy), { ...allRows, kind: "fuel" });
    const chart = card(root, "energy-chart") as HTMLElement;
    expect(chart.querySelectorAll("svg.spark")).toHaveLength(1); // human minutes only
    expect(chart.querySelector("[data-line=not-drawn]")?.textContent).toBe(
      "The energy line is drawn for one kind, one level and one purpose, one row per working day. Choose one level and one purpose to draw it.",
    );
  });

  it("rows of different kinds, levels or purposes, one per day, are never joined into one line", async () => {
    const mixed: EnergyExport = {
      ...energy,
      perDecision: [energy.perDecision[1], energy.perDecision[4], energy.perDecision[5]].filter(
        (row): row is EnergyExport["perDecision"][number] => row !== undefined,
      ),
    };
    expect(oneRowPerDay(mixed.perDecision)).toBe(true);
    expect(drawsOneLine(mixed.perDecision)).toBe(false);
    const root = await view(AsyncResult.success(mixed));
    const chart = card(root, "energy-chart") as HTMLElement;
    expect([...chart.querySelectorAll("svg.spark")].map((svg) => svg.getAttribute("aria-label"))).not.toContainEqual(
      expect.stringMatching(/^Energy by working day/),
    );
    expect(chart.querySelector("[data-line=not-drawn]")?.textContent).toContain(
      "Choose one kind, one level and one purpose to draw it.",
    );
  });

  it("no perDecision row while human minutes and the side figures are sent: the screen says there is no decision", async () => {
    const root = await view(AsyncResult.success({ ...energy, perDecision: [] }));
    const said = root.querySelector("[data-empty=export]");
    expect(said?.querySelector("h2")?.textContent).toBe("No decisions in this range.");
    expect(said?.querySelector("p")?.textContent).toBe("Energy per decision appears here once a receipt is decided.");
    expect(card(root, "energy-days")).toBeNull();
    expect(card(root, "energy-minutes")).not.toBeNull();
    expect(card(root, "energy-without-decision")).not.toBeNull();
  });

  it("filters that keep no row: the filters stay, and the screen says so", async () => {
    const root = await view(AsyncResult.success(energy), { kind: "taxi", level: "teacher", purpose: "" });
    expect(root.querySelector("[data-empty=filters] h2")?.textContent).toBe("No decisions in this range.");
    expect(card(root, "energy-days")).toBeNull();
    expect(root.querySelectorAll("select")).toHaveLength(3);
    // The chart card keeps human minutes and says nothing about the energy line.
    expect(card(root, "energy-chart")?.querySelector("[data-line=not-drawn]")).toBeNull();
  });

  it("all three filters set and no row matches: no sentence about choosing filters", async () => {
    const root = await view(AsyncResult.success(energy), { kind: "taxi", level: "teacher", purpose: "live" });
    expect(root.querySelector("[data-empty=filters]")).not.toBeNull();
    expect(root.textContent).not.toContain("Choose  to draw");
    expect(root.querySelector("[data-line=not-drawn]")).toBeNull();
  });

  it("the filter options are the values the rows hold", async () => {
    const root = await view(AsyncResult.success(energy));
    const [kind, level, purpose] = [...root.querySelectorAll("select")];
    expect(texts(kind as Element, "option")).toEqual(["All kinds", "fuel", "taxi"]);
    expect(texts(level as Element, "option")).toEqual(["All levels", "Teacher level", "Student level"]);
    expect(texts(purpose as Element, "option")).toEqual(["All purposes", "Live", "Shadow"]);
  });

  it("human minutes: their own table and their own line, estimated as sent", async () => {
    const root = await view(AsyncResult.success(energy));
    const minutes = card(root, "energy-minutes") as HTMLElement;
    expect(texts(minutes, "tbody tr")).toEqual(["working day 2, Wed 2 Dec 2026120", "working day 1, Tue 1 Dec 202638"]);
    expect(texts(minutes, ".legend .trust")).toEqual(["estimated"]);
    const lines = card(root, "energy-chart")?.querySelectorAll("svg.spark") ?? [];
    expect(lines[lines.length - 1]?.getAttribute("aria-label")).toBe(
      "Human minutes by working day: working day 1, 38; working day 2, 120.",
    );
  });

  it("beside the sums: each in its own labelled table or figure", async () => {
    const root = await view(AsyncResult.success(energy));
    expect(card(root, "energy-without-decision")?.querySelector("caption")?.textContent).toBe(
      "Energy of jobs without a decision",
    );
    expect(texts(card(root, "energy-without-decision") as Element, "tbody td")).toEqual([
      "working day 2, Wed 2 Dec 2026",
      "fuel",
      "Live",
      "3",
      "1.907",
    ]);
    expect(texts(card(root, "energy-unallocated") as Element, "tbody td")).toEqual([
      "working day 3, Thu 3 Dec 2026",
      "meal",
      "412",
    ]);
    expect(texts(card(root, "energy-decisions-without-energy") as Element, "tbody td")).toEqual([
      "working day 1, Tue 1 Dec 2026",
      "taxi",
      "Teacher level",
      "5",
    ]);
    expect(card(root, "energy-unpriced")?.textContent).toBe(
      "Calls without a provider report, in none of the sums: 4counted",
    );
  });

  it("distillation energy by kind (REQ-285): its own card beside energy per decision, as sent; absent when empty", async () => {
    const value: EnergyExport = {
      ...energy,
      distillation: [
        {
          kind: Kind.make("fuel"),
          energy: { microUsd: 2048, label: "converted", priceListVersionId: PriceListVersionId.make(PRICE_LIST) },
        },
      ],
    };
    const root = await view(AsyncResult.success(value));
    const distillation = card(root, "energy-distillation") as Element;
    expect(distillation.querySelector("caption")?.textContent).toBe(
      "Distillation energy by kind, beside energy per decision",
    );
    expect(texts(distillation, "tbody td")).toEqual(["fuel", "2.048"]);
    expect(distillation.querySelector("tbody .trust")?.getAttribute("data-trust")).toBe("converted");
    expect(texts(distillation, ".legend .trust")).toEqual([`converted, price list ${PRICE_LIST}`]);
    expect(card(await view(AsyncResult.success(energy)), "energy-distillation")).toBeNull();
  });

  it("absent when the export omits them; no question's cost is ever shown", async () => {
    const root = await view(AsyncResult.success(bareEnergy));
    for (const name of ["energy-without-decision", "energy-unallocated", "energy-decisions-without-energy"]) {
      expect(card(root, name), name).toBeNull();
    }
    expect(card(root, "energy-unpriced")).toBeNull();
    expect(card(root, "energy-minutes")).toBeNull();
    const full = await view(AsyncResult.success(energy));
    expect(full.textContent).not.toContain(QUESTION);
    expect(full.textContent).not.toContain("7.100");
  });
});

describe("the energy screen's money basis (story 63, REQ-592)", () => {
  const moneyTitles = (days: Element) =>
    [...days.querySelectorAll("tbody tr")].map((row) =>
      row.querySelectorAll("td")[5]?.querySelector(".trust")?.getAttribute("title"),
    );

  it("all list-price equivalent: the legend, each money cell's title and the chart's caption say so", async () => {
    const root = await view(AsyncResult.success(listPriceEnergy));
    const days = card(root, "energy-days") as HTMLElement;
    expect(texts(days, ".legend .trust")).toEqual(
      expect.arrayContaining([
        `converted, price list ${PRICE_LIST}, list-price equivalent: subscription`,
        `estimated, price list ${PRICE_LIST_B}, list-price equivalent: subscription`,
      ]),
    );
    expect(days.querySelector(".legend")?.textContent).not.toContain("includes list-price equivalent");
    expect(moneyTitles(days)[0]).toBe(`converted, price list ${PRICE_LIST}, list-price equivalent: subscription`);
    expect(moneyTitles(days)[2]).toBe(`estimated, price list ${PRICE_LIST_B}, list-price equivalent: subscription`);
    const caption = (await view(AsyncResult.success(listPriceEnergy), fuelTeacherLive)).querySelector(
      '[data-card="energy-chart"] figcaption',
    ) as Element;
    expect(texts(caption, ".trust")).toContain(
      `converted, price list ${PRICE_LIST}, list-price equivalent: subscription`,
    );
  });

  it("list-price equivalent and billed rows under one label: the legend says it includes list-price equivalent", async () => {
    const root = await view(AsyncResult.success(mixedBasisEnergy));
    const days = card(root, "energy-days") as HTMLElement;
    expect(texts(days, ".legend .trust")).toEqual(
      expect.arrayContaining([
        `converted, price list ${PRICE_LIST}, includes list-price equivalent: subscription`,
        `estimated, price list ${PRICE_LIST_B}, includes list-price equivalent: subscription`,
      ]),
    );
    // Each cell says its own basis: list-price equivalent, billed (no basis), includes list-price equivalent.
    expect(moneyTitles(days).slice(0, 3)).toEqual([
      `converted, price list ${PRICE_LIST}, list-price equivalent: subscription`,
      `converted, price list ${PRICE_LIST}`,
      `estimated, price list ${PRICE_LIST_B}, includes list-price equivalent: subscription`,
    ]);
    const caption = (await view(AsyncResult.success(mixedBasisEnergy), fuelTeacherLive)).querySelector(
      '[data-card="energy-chart"] figcaption',
    ) as Element;
    expect(texts(caption, ".trust")).toContain(
      `converted, price list ${PRICE_LIST}, includes list-price equivalent: subscription`,
    );
  });

  it("billed money only: no basis anywhere on the screen, in text or in a title", async () => {
    for (const filters of [allRows, fuelTeacherLive]) {
      const root = await view(AsyncResult.success(energy), filters);
      expect(root.innerHTML).not.toContain("subscription");
      expect(root.innerHTML).not.toContain("list-price equivalent");
    }
  });
});

describe("helpers", () => {
  it("filterRows keeps the export's order; a row without a kind or a level never matches that filter", () => {
    expect(filterRows(energy.perDecision, allRows)).toEqual(energy.perDecision);
    expect(filterRows(energy.perDecision, fuelTeacherLive).map((row) => row.workingDay)).toEqual([3, 1, 2]);
    expect(
      filterRows(energy.perDecision, { ...allRows, level: "student" }).every((row) => row.level === "student"),
    ).toBe(true);
  });

  it("oneRowPerDay", () => {
    expect(oneRowPerDay(filterRows(energy.perDecision, fuelTeacherLive))).toBe(true);
    expect(oneRowPerDay(energy.perDecision)).toBe(false);
  });

  it("a line of zeros, or of one day, still draws", async () => {
    const root = await render((h) => lineChart(h, { label: "L", unit: "u", points: [{ workingDay: 4, value: 0 }] }));
    expect(root.querySelector("circle")?.getAttribute("cx")).toBe("460.0");
    expect(root.querySelector("svg")?.getAttribute("aria-label")).toBe("L: working day 4, 0.");
  });
});
