/**
 * The evals screen's view functions (story 55, REQ-403, REQ-404, REQ-521, REQ-562, REQ-563, INV-20, INV-27): every
 * metered figure drawn is a value of a row as sent, with its own mark; nothing across kinds, no sum; the bound written
 * to three significant digits, never below the kernel's; the ladder's state and alarm; the version card's lines.
 */

import { EvalsExport } from "@kernel/domain/messages/out/exports/evals";
import { dateOfWorkingDay } from "@kernel/domain/workingDay";
import { Schema } from "effect";
import type { View } from "effect/ui";
import { describe, expect, it } from "vitest";
import {
  boundText,
  gateColumns,
  goldenCard,
  ladderCard,
  ladderRows,
  versionCard,
  versionsOf,
} from "../src/page/evals/view.js";
import { groupDigits } from "../src/ui/labelledNumber.js";
import { formatCalendarDate, workingDayText } from "../src/ui/workingDay.js";
import { ANCHOR, awaiting, ELIF, FUEL, MERT, refusedJson, signed, TAXI, V12, V13 } from "./evalsFixtures.js";
import { render } from "./support/render.js";

type Exported = typeof awaiting;

const screen = (exported: Exported, userId = MERT) =>
  render((h) => [
    ladderCard(h, exported, ANCHOR),
    exported.golden === undefined ? null : goldenCard(h, exported.golden, ANCHOR),
    ...versionsOf(exported).map((version) =>
      versionCard(h, {
        version,
        exported,
        bundle: undefined,
        anchorDate: ANCHOR,
        userId,
        action: (): View.Input<never, never> => null,
      }),
    ),
  ]);

/** The bounds of the fixtures' rows, as the screen must write them: literal, not computed by the code under test. */
const BOUND_TEXTS = ["0,00684", "0,0838", "0,00723", "0,0930"];

/** Every count the export sent, grouped as the screen writes it, and the four bounds' texts. */
const sentFigures = (exported: Exported): Set<string> => {
  const figures = new Set<string>(BOUND_TEXTS);
  for (const row of exported.rows) {
    for (const count of [row.judged, row.countedErrors, row.replayed, row.look, row.gate?.countedErrors]) {
      if (count !== undefined) figures.add(groupDigits(count.value));
    }
    if (row.gate !== undefined) figures.add(groupDigits(row.gate.misassignedGolden.value));
  }
  for (const day of exported.golden ?? []) {
    for (const count of [day.judged, day.agree, day.otherKind]) figures.add(groupDigits(count.value));
  }
  return figures;
};

/** Each text node on its own, so two neighbouring cells do not read as one figure. */
const textNodes = (root: HTMLElement): string => {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const parts: Array<string> = [];
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) parts.push(node.textContent ?? "");
  return parts.join(" | ");
};

describe("REQ-404: no figure but a row's own", () => {
  it("every metered number on the screen is a value the export sent", async () => {
    for (const exported of [awaiting, signed]) {
      const root = await screen(exported);
      const nums = [...root.querySelectorAll(".num")].map((el) => el.textContent?.replace(/counted$/, "") ?? "");
      expect(nums.length).toBeGreaterThan(0);
      const sent = sentFigures(exported);
      for (const text of nums) expect(sent, text).toContain(text);
    }
  });

  it("no total across kinds or versions anywhere in the text", async () => {
    const text = textNodes(await screen(awaiting));
    // Judged acceptances and replays: version 12's two kinds, version 13's two kinds, fuel across versions.
    for (const total of ["510", "736", "1.092", "728"]) expect(text).not.toContain(total);
  });
});

describe("REQ-403: the bound, rounded up at three significant digits", () => {
  it("literal cases: one, a round-up across a digit, the kernel's three values", () => {
    expect(boundText(1)).toBe("1,00");
    expect(boundText(0.5)).toBe("0,500");
    expect(boundText(0.0999001)).toBe("0,100");
    expect(boundText(0.0068317791561225295)).toBe("0,00684");
    expect(boundText(0.08374086267128898)).toBe("0,0838");
    expect(boundText(0.09294743944370319)).toBe("0,0930");
    expect(boundText(0)).toBe("0,00");
  });

  it("each row's upperBound with its estimated mark, never the double as sent", async () => {
    const root = await screen(awaiting);
    const bounds = [...root.querySelectorAll(".num")].filter((el) =>
      el.querySelector('.trust[data-trust="estimated"]'),
    );
    expect(bounds.map((el) => el.textContent)).toEqual(BOUND_TEXTS);
    expect(root.textContent).not.toContain("0,0068317");
  });
});

describe("REQ-521: golden receipts", () => {
  it("a working day with its date, 'golden: 5 of 6 agree' with counted marks, and other kind 0", async () => {
    const root = await render((h) => goldenCard(h, awaiting.golden ?? [], ANCHOR));
    const row = root.querySelector("tbody tr");
    // The number, then the date on its own line (EXPERIENCE.md: `.cell-sub`).
    const day = row?.querySelector("td:first-child");
    expect(day?.firstChild?.textContent).toBe("working day 10");
    expect(day?.querySelector(".cell-sub")?.textContent).toBe(formatCalendarDate(dateOfWorkingDay(ANCHOR, 10)));
    expect(row?.textContent).toContain("golden: 5 of 6 agree");
    const marks = [...(row?.querySelectorAll(".trust") ?? [])].map((el) => el.getAttribute("data-trust"));
    expect(marks).toEqual(["counted", "counted", "counted"]);
    expect(row?.querySelector("td:last-child")?.textContent).toBe("0");
  });

  it("absent golden: no card", async () => {
    const { golden: _golden, ...rest } = awaiting;
    const root = await screen(rest);
    expect(root.querySelector('[data-card="golden"]')).toBeNull();
  });
});

// THE LADDER

const decode = Schema.decodeUnknownSync(Schema.toCodecJson(EvalsExport));
const counted = (value: number) => ({ value, label: "counted" });

/** A row of fuel under `version`, with its earned and alarm flags. */
const fuelRow = (version: string, flags: { readonly earned?: boolean; readonly alarm?: boolean } = {}) => ({
  bundleVersionId: version,
  kind: FUEL,
  judged: counted(437),
  countedErrors: counted(0),
  replayed: counted(437),
  earned: flags.earned ?? false,
  alarm: flags.alarm ?? false,
  upperBound: { value: 0.0068317791561225295, label: "estimated" },
});

const signedBy = (day: number, version: string) => ({
  workingDay: day,
  kind: FUEL,
  change: "signed",
  bundleVersionId: version,
  by: MERT,
});
const demotedOf = (day: number, version: string) => ({
  workingDay: day,
  kind: FUEL,
  change: "demoted",
  bundleVersionId: version,
});
const overridden = (day: number, earned: boolean) => ({
  workingDay: day,
  kind: FUEL,
  change: "overridden",
  by: ELIF,
  reason: "Checked by hand.",
  earned,
});

const fuelOf = (rows: ReadonlyArray<unknown>, history: ReadonlyArray<unknown>) =>
  ladderRows(decode({ _tag: "evals", rows, promotions: [], history }))[0];

const V14 = "01890a5d-ac96-774b-bcce-b30209964014";

describe("the ladder: state and alarm", () => {
  it("never earned: Not earned, no alarm", () => {
    expect(fuelOf([fuelRow(V12)], [])).toEqual({
      kind: FUEL,
      state: "not-earned",
      version: undefined,
      since: undefined,
      alarm: false,
    });
  });

  it("earned with no alarm", () => {
    expect(fuelOf([fuelRow(V12, { earned: true })], [signedBy(6, V12)])).toEqual({
      kind: FUEL,
      state: "earned",
      version: V12,
      since: 6,
      alarm: false,
    });
  });

  it("demoted with no later signing: Demoted, the demoted version's alarm", () => {
    expect(fuelOf([fuelRow(V12, { alarm: true })], [signedBy(6, V12), demotedOf(11, V12)])).toEqual({
      kind: FUEL,
      state: "demoted",
      version: V12,
      since: 11,
      alarm: true,
    });
  });

  it("re-earned by a new version: the earned row's alarm, not the old version's", () => {
    const rows = [fuelRow(V12, { alarm: true }), fuelRow(V13, { earned: true })];
    expect(fuelOf(rows, [signedBy(6, V12), demotedOf(11, V12), signedBy(13, V13)])).toEqual({
      kind: FUEL,
      state: "earned",
      version: V13,
      since: 13,
      alarm: false,
    });
  });

  it("restored on the same version: Earned, its alarm cleared", () => {
    const history = [signedBy(6, V12), demotedOf(11, V12), overridden(12, true)];
    expect(fuelOf([fuelRow(V12, { earned: true })], history)).toEqual({
      kind: FUEL,
      state: "earned",
      version: V12,
      since: 12,
      alarm: false,
    });
  });

  it("un-earn override after a demotion: Not earned since the override, no alarm", () => {
    const history = [signedBy(6, V12), demotedOf(11, V12), overridden(12, false)];
    expect(fuelOf([fuelRow(V12, { alarm: true })], history)).toEqual({
      kind: FUEL,
      state: "not-earned",
      version: undefined,
      since: 12,
      alarm: false,
    });
  });

  it("a later signing that drops the kind: Not earned, no alarm from the old version", () => {
    const rows = [fuelRow(V12, { alarm: true }), fuelRow(V13), fuelRow(V14)];
    const history = [signedBy(6, V12), demotedOf(11, V12), signedBy(13, V13)];
    // Version 14 is signed without fuel: the history's latest fuel change is still version 13's signing.
    expect(fuelOf(rows, history)).toEqual({
      kind: FUEL,
      state: "not-earned",
      version: undefined,
      since: undefined,
      alarm: false,
    });
  });

  it("the signed fixture: fuel Earned with its alarm not fired, though version 12's row keeps its alarm", async () => {
    expect(signed.rows.find((row) => row.bundleVersionId === V12 && row.kind === FUEL)?.alarm).toBe(true);
    const root = await render((h) => ladderCard(h, signed, ANCHOR));
    const fuel = [...root.querySelectorAll("tbody tr")].find((tr) => tr.textContent?.includes(FUEL));
    expect(fuel?.textContent).toContain("Earned");
    expect(fuel?.textContent).toContain("not fired");
    expect(fuel?.textContent).not.toContain("Fired");
    expect(ladderRows(awaiting).map((row) => row.kind)).toEqual([FUEL, TAXI]);
  });

  it("versions newest last", () => {
    expect(versionsOf(awaiting)).toEqual([V12, V13]);
  });
});

// THE VERSION CARD

const card = (root: HTMLElement, version: string) =>
  root.querySelector<HTMLElement>(`[data-version="${version}"]`) as HTMLElement;

describe("the version card (REQ-562, REQ-563)", () => {
  it("published by, with the day and its date; 'Can sign' for another operator; the signer", async () => {
    const root = await screen(awaiting, MERT);
    const v13 = card(root, V13).textContent ?? "";
    expect(v13).toContain(`Published by01890a5d…0001, ${workingDayText(ANCHOR, 12)}`);
    expect(v13).toContain("Can signAny operator other than its publisher");
    expect(card(root, V12).textContent).toContain("Signed byYou");
    // No promotion awaits on version 12: no "Can sign".
    expect(card(root, V12).textContent).not.toContain("Can sign");
  });

  it("seen by its publisher: 'You' and 'Any operator other than you'", async () => {
    const v13 = card(await screen(awaiting, ELIF), V13).textContent ?? "";
    expect(v13).toContain(`Published byYou, ${workingDayText(ANCHOR, 12)}`);
    expect(v13).toContain("Can signAny operator other than you");
  });

  it("the gate table has the mockup's seven columns; replays and misassigned golden are lines, per kind", async () => {
    expect(gateColumns.map((column) => column.header)).toEqual([
      "Kind",
      "Judged acceptances",
      "Wrong acceptances",
      "Upper bound, 95% (estimated)",
      "Wrong on the gate",
      "Look passed",
      "Result",
    ]);
    const v13 = card(await screen(awaiting), V13);
    expect(v13.querySelectorAll("thead th")).toHaveLength(7);
    expect(v13.textContent).toContain(`Replay${FUEL} 655counted, ${TAXI} 73counted`);
    expect(v13.querySelector('[data-part="misassigned"]')?.textContent).toBe(
      `Golden receipts filed under another kind: ${FUEL} 0counted, ${TAXI} 1counted`,
    );
  });

  for (const [reason, words] of [
    ["earned-kinds-cap", "Not signed: more kinds passed than the cap on earned kinds allows."],
    ["no-kind-passed", "Refused by the gate: no kind passed."],
    ["signature-refused", "Refused at the signature."],
  ] as const) {
    it(`a promotion refused ${reason} says why`, async () => {
      const root = await screen(decode(refusedJson(reason)));
      const line = card(root, V13).querySelector(`[data-refusal="${reason}"]`);
      expect(line?.textContent).toContain(words);
      if (reason === "earned-kinds-cap") {
        expect(line?.querySelector("a")?.getAttribute("href")).toBe("/console/settings");
      }
    });
  }

  it("no caption or heading text twice", async () => {
    const root = await screen(awaiting);
    const texts = [...root.querySelectorAll("caption, h2, h3")].map((el) => el.textContent ?? "");
    const perCard = [...root.querySelectorAll("article")].map((article) =>
      [...article.querySelectorAll("caption, h2, h3, .card-head span")].map((el) => el.textContent),
    );
    for (const titles of perCard) expect(new Set(titles).size).toBe(titles.length);
    expect(texts).toContain("The gate, by kind");
    expect(texts).toContain("the kinds the live student version decides alone");
  });
});
