/**
 * The question rows of the `energy` export (story 71, REQ-320, INV-9, AD-21 rule 8), over hand-built rows: one row per
 * question with all its calls, a sum over two price lists, unpriced calls counted apart, a question with no priced call
 * left out; and INV-24: no catalogue offers question metering (metering lines operator-only, no question purpose).
 */
import { describe, expect, it } from "@effect/vitest";
import { PriceListVersionId } from "@kernel/domain/ids";
import type { Money } from "@kernel/domain/numbers";
import { ExportName, PlannedQuery } from "@kernel/domain/query";
import { catalogueOf, questionCatalogue } from "@kernel/kernel/outbox/catalogue";
import { exportTable } from "@kernel/kernel/outbox/exports";
import { type QuestionCallRow, questionCostsOf } from "@kernel/kernel/outbox/questionCost";
import { Schema } from "effect";

const uuid = (prefix: string, n: number) => `01937a00-0000-7000-8${prefix}-${n.toString(16).padStart(12, "0")}`;
const Q1 = uuid("071", 1);
const Q2 = uuid("071", 2);
const Q3 = uuid("071", 3);
const PRICES_1 = PriceListVersionId.make(uuid("072", 1));
const PRICES_2 = PriceListVersionId.make(uuid("072", 2));

const money = (microUsd: number, priceListVersionId = PRICES_1, label: Money["label"] = "converted"): Money => ({
  microUsd,
  label,
  priceListVersionId,
});

const priced = (questionId: string, workingDay: number, cost: Money): QuestionCallRow => ({
  questionId,
  workingDay,
  metered: { cost, providerReported: true },
});

describe("questionCostsOf (REQ-320)", () => {
  it("one row per question, in question order, each the sum of its own priced calls", () => {
    const rows = [priced(Q1, 3, money(100)), priced(Q1, 3, money(250)), priced(Q2, 4, money(40))];
    expect(questionCostsOf(rows)).toEqual({
      perQuestion: [
        { questionId: Q1, workingDay: 3, cost: money(350) },
        { questionId: Q2, workingDay: 4, cost: money(40) },
      ],
      unpricedCalls: 0,
    });
  });

  it("INV-9: two price lists name the first and list both; the least trusted label wins", () => {
    const rows = [priced(Q1, 3, money(100, PRICES_1, "reported")), priced(Q1, 3, money(5, PRICES_2, "estimated"))];
    expect(questionCostsOf(rows).perQuestion).toEqual([
      {
        questionId: Q1,
        workingDay: 3,
        cost: money(105, PRICES_1, "estimated"),
        priceListVersionIds: [PRICES_1, PRICES_2],
      },
    ]);
  });

  it("an unpriced call (never metered, no cost, not provider-reported) is counted apart and in no sum", () => {
    const rows: Array<QuestionCallRow> = [
      priced(Q1, 3, money(100)),
      { questionId: Q1, workingDay: 3, metered: null },
      { questionId: Q1, workingDay: 3, metered: { providerReported: true } },
      { questionId: Q1, workingDay: 3, metered: { cost: money(9), providerReported: false } },
    ];
    expect(questionCostsOf(rows)).toEqual({
      perQuestion: [{ questionId: Q1, workingDay: 3, cost: money(100) }],
      unpricedCalls: 3,
    });
  });

  it("a question with no priced call has no row; its calls are counted", () => {
    const rows: Array<QuestionCallRow> = [
      { questionId: Q3, workingDay: 3, metered: null },
      { questionId: Q3, workingDay: 3, metered: { providerReported: false } },
      priced(Q2, 3, money(1)),
    ];
    expect(questionCostsOf(rows)).toEqual({
      perQuestion: [{ questionId: Q2, workingDay: 3, cost: money(1) }],
      unpricedCalls: 2,
    });
  });

  it("no rows, no question cost", () => {
    expect(questionCostsOf([])).toEqual({ perQuestion: [], unpricedCalls: 0 });
  });
});

describe("INV-24, AD-21 rule 8: the catalogue never offers question metering", () => {
  // Both metering exports are operator-only lines. `energy` (story 44) reads `perDecision` rows only, never
  // `perQuestion`; `cost` (story 45) reads the cost export, which leaves out purpose `question`. The integration tests
  // of both show their rows hold no question purpose.
  const metering: ReadonlyArray<ExportName> = ["energy", "cost"];

  it("employee and finance catalogues hold no metering export; each metering entry present is operator-only", () => {
    expect(catalogueOf("employee")).toEqual(["jobs"]);
    expect(catalogueOf("finance")).toEqual([]);
    for (const name of metering) {
      expect(ExportName.literals).toContain(name);
      if (questionCatalogue[name] === undefined) continue;
      expect(exportTable[name].roles, name).toEqual(["operator"]);
    }
  });

  it("no catalogue entry's planned query lets the purpose question through", () => {
    const decode = Schema.decodeUnknownExit(PlannedQuery);
    for (const name of Object.keys(questionCatalogue) as Array<ExportName>) {
      const decoded = decode({ _tag: name, filters: { purpose: "question" }, rowCap: 5 });
      if (decoded._tag === "Failure") continue;
      // A query that decodes did not keep the purpose `question`.
      const filters = (decoded.value as { readonly filters?: { readonly purpose?: string } }).filters;
      expect(filters?.purpose, name).not.toBe("question");
    }
    // The control: a metered purpose decodes on the cost line, so the refusal above is the purpose's.
    expect(decode({ _tag: "cost", filters: { purpose: "live" }, rowCap: 5 })._tag).toBe("Success");
  });
});
