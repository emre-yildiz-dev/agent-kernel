/**
 * The `drill` fold over hand-built rows (story 54, REQ-211, REQ-404, INV-9): one row per working day of the range with
 * energy per decision from the live rows, the judged sample and its counted errors, the demoted kinds and the alarm,
 * and the version live that day; the kind filter; and a Schema walk that shows the export carries no rate or bound.
 */
import { describe, expect, it } from "@effect/vitest";
import { PriceListVersionId } from "@kernel/domain/ids";
import { DrillExport } from "@kernel/domain/messages/out/exports/drill";
import type { EnergyPerDecision } from "@kernel/domain/messages/out/exports/energy";
import { Probability } from "@kernel/domain/numbers";
import { Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { type DrillEventRow, drillOf, energyPerDecisionOf } from "@kernel/kernel/outbox/drill";
import { Schema, type SchemaAST } from "effect";

const uuid = (prefix: string, n: number) => `01937a00-0000-7000-8${prefix}-${n.toString(16).padStart(12, "0")}`;
const V1 = uuid("001", 1);
const V2 = uuid("001", 2);
const PRICES_1 = PriceListVersionId.make(uuid("002", 1));
const PRICES_2 = PriceListVersionId.make(uuid("002", 2));
const A = "books/a";
const B = "books/b";

const counted = (value: number) => ({ value, label: "counted" });

const energyRow = (
  day: number,
  purpose: EnergyPerDecision["purpose"],
  decisions: number,
  microUsd: number,
  over: Partial<EnergyPerDecision> = {},
): EnergyPerDecision => ({
  workingDay: WorkingDay.make(day),
  purpose,
  decisions: counted(decisions) as EnergyPerDecision["decisions"],
  energy: { microUsd, label: "converted", priceListVersionId: PRICES_1 },
  ...over,
});

let position = 0;
const ev = (type: string, payload: Record<string, unknown>, day: number, executionId?: string): DrillEventRow => ({
  type,
  workingDay: day,
  executionId: executionId ?? null,
  position: ++position,
  payload: { _tag: type, ...payload },
});

describe("drillOf (story 54)", () => {
  it("REQ-211: one row per working day: energy per decision, judged, counted errors, alarm, demoted, version", () => {
    const value = drillOf({
      fromDay: 1,
      toDay: 4,
      perDecision: [
        energyRow(2, "live", 3, 100),
        energyRow(2, "live", 1, 51, { kind: Kind.make(A) }),
        energyRow(2, "shadow", 4, 9_999),
        energyRow(3, "replay", 2, 50),
      ],
      pool: [
        { kind: A, outcome: "agree", judgedDay: 2, acceptance: true },
        { kind: A, outcome: "counted-error", judgedDay: 3, acceptance: true },
        // Not judged acceptances: a wrong rejection, and a job judged without an issued decision.
        { kind: B, outcome: "reversed", judgedDay: 3, acceptance: false },
        { kind: B, outcome: null, judgedDay: 3, acceptance: false },
      ],
      events: [
        ev("PromotionSigned", { bundleVersionId: V1, kinds: [A] }, 2),
        ev("KindDemoted", { kind: A, bundleVersionId: V1 }, 4, "day-close@1/3"),
        ev("PromotionSigned", { bundleVersionId: V2, kinds: [A] }, 4),
      ],
      decided: [
        { decidedDay: 2, kind: A, n: 3 },
        { decidedDay: 2, kind: null, n: 1 },
      ],
    });
    expect(value.rows).toEqual([
      {
        workingDay: 1,
        judged: counted(0),
        countedErrors: counted(0),
        alarm: false,
        demoted: [],
        decisions: counted(0),
      },
      {
        workingDay: 2,
        energyPerDecision: { microUsd: 38, label: "converted", priceListVersionId: PRICES_1 },
        judged: counted(1),
        countedErrors: counted(0),
        alarm: false,
        demoted: [],
        bundleVersionId: V1,
        // Story 56: every decision of the day, a job with no kind included; the totals from V1's signing day (2).
        decisions: counted(4),
        sinceSigning: { judged: counted(1), countedErrors: counted(0) },
      },
      {
        workingDay: 3,
        judged: counted(1),
        countedErrors: counted(1),
        alarm: true,
        demoted: [A],
        bundleVersionId: V1,
        decisions: counted(0),
        sinceSigning: { judged: counted(2), countedErrors: counted(1) },
      },
      {
        workingDay: 4,
        judged: counted(0),
        countedErrors: counted(0),
        alarm: false,
        demoted: [],
        bundleVersionId: V2,
        // V2 is signed on day 4: the totals start again.
        decisions: counted(0),
        sinceSigning: { judged: counted(0), countedErrors: counted(0) },
      },
    ]);
    // Story 56: no overturned job and no settings change given.
    expect(value.overturned).toEqual([]);
    expect(value.secondOperatorChanges).toEqual(counted(0));
    expect(Schema.decodeUnknownSync(DrillExport)(value)).toBeDefined();
  });

  it("the kind filter narrows judged, errors, demotions and decisions; the energy stays for every kind", () => {
    const value = drillOf({
      fromDay: 3,
      toDay: 3,
      kind: B,
      perDecision: [energyRow(3, "live", 2, 10, { kind: Kind.make(A) })],
      pool: [
        { kind: A, outcome: "counted-error", judgedDay: 3, acceptance: true },
        { kind: B, outcome: "agree", judgedDay: 3, acceptance: true },
      ],
      events: [ev("KindDemoted", { kind: A, bundleVersionId: V1 }, 3, "day-close@1/3")],
      decided: [
        { decidedDay: 3, kind: A, n: 2 },
        { decidedDay: 3, kind: B, n: 5 },
      ],
    });
    expect(value.rows).toEqual([
      {
        workingDay: 3,
        energyPerDecision: { microUsd: 5, label: "converted", priceListVersionId: PRICES_1 },
        judged: counted(1),
        countedErrors: counted(0),
        alarm: false,
        demoted: [],
        decisions: counted(5),
      },
    ]);
  });

  it("REQ-565: the totals of a range that starts after the signing day still sum from it", () => {
    const value = drillOf({
      fromDay: 3,
      toDay: 4,
      perDecision: [],
      pool: [
        { kind: A, outcome: "counted-error", judgedDay: 1, acceptance: true },
        { kind: A, outcome: "agree", judgedDay: 2, acceptance: true },
        { kind: A, outcome: "counted-error", judgedDay: 3, acceptance: true },
        { kind: A, outcome: "agree", judgedDay: 4, acceptance: true },
      ],
      events: [ev("PromotionSigned", { bundleVersionId: V1, kinds: [A] }, 2)],
    });
    expect(value.rows.map((row) => [row.workingDay, row.judged.value, row.sinceSigning])).toEqual([
      [3, 1, { judged: counted(2), countedErrors: counted(1) }],
      [4, 1, { judged: counted(3), countedErrors: counted(1) }],
    ]);
  });

  it("REQ-566, REQ-567: the overturned jobs in order with their version, by kind; the count of second-operator changes", () => {
    const J1 = uuid("003", 1);
    const J2 = uuid("003", 2);
    const J3 = uuid("003", 3);
    const input = {
      fromDay: 1,
      toDay: 1,
      perDecision: [],
      pool: [],
      events: [],
      overturned: [
        { jobId: J1, workingDay: 1, kind: A, bundleVersionId: V1 },
        { jobId: J2, workingDay: 1, kind: B, bundleVersionId: null },
        { jobId: J3, workingDay: 1, kind: A, bundleVersionId: V2 },
      ],
      secondOperatorChanges: 2,
    };
    const all = drillOf(input);
    expect(all.overturned).toEqual([
      { jobId: J1, workingDay: 1, bundleVersionId: V1 },
      { jobId: J2, workingDay: 1 },
      { jobId: J3, workingDay: 1, bundleVersionId: V2 },
    ]);
    expect(all.secondOperatorChanges).toEqual(counted(2));
    expect(drillOf({ ...input, kind: A }).overturned?.map((job) => job.jobId)).toEqual([J1, J3]);
    expect(Schema.decodeUnknownSync(DrillExport)(all)).toBeDefined();
  });

  it("REQ-559: each day carries the attempt of its DayClosed, by the payload's day; a later close of a day wins", () => {
    const value = drillOf({
      fromDay: 1,
      toDay: 3,
      perDecision: [],
      pool: [],
      events: [
        // Day 1's close, stamped on day 2 (a close is stamped with a later day), then a retry of it.
        ev("DayClosed", { workingDay: 1, attempt: 1 }, 2, "day-close@1/1"),
        ev("DayClosed", { workingDay: 1, attempt: 2 }, 2, "day-close@1/1"),
        ev("DayClosed", { workingDay: 2, attempt: 1 }, 3, "day-close@1/2"),
      ],
    });
    expect(value.rows.map((row) => [row.workingDay, row.closeAttempt?.value])).toEqual([
      [1, 2],
      [2, 1],
      [3, undefined],
    ]);
    expect(Object.hasOwn(value.rows[2] ?? {}, "closeAttempt")).toBe(false);
    expect(value.rows.every((row) => !row.alarm && row.demoted.length === 0)).toBe(true);
    expect(Schema.decodeUnknownSync(DrillExport)(value)).toBeDefined();
  });

  it("energy per decision: the least trusted label and the first price list; none without a priced decision", () => {
    expect(
      energyPerDecisionOf([
        energyRow(1, "live", 1, 10, { energy: { microUsd: 10, label: "reported", priceListVersionId: PRICES_2 } }),
        energyRow(1, "live", 2, 20, { priceListVersionIds: [PRICES_1, PRICES_2] }),
      ]),
    ).toEqual({ microUsd: 10, label: "converted", priceListVersionId: PRICES_2 });
    expect(energyPerDecisionOf([energyRow(1, "shadow", 1, 10)])).toBeUndefined();
    expect(energyPerDecisionOf([])).toBeUndefined();
  });
});

/** Every property of the Schema whose type is a probability, or whose name says rate or bound. */
const ratesAndBounds = (ast: SchemaAST.AST, found: Array<string> = [], seen = new Set<SchemaAST.AST>()) => {
  if (seen.has(ast)) return found;
  seen.add(ast);
  switch (ast._tag) {
    case "Objects":
      for (const property of ast.propertySignatures) {
        const name = String(property.name);
        if (/rate|bound/i.test(name) || property.type === Probability.ast) found.push(name);
        ratesAndBounds(property.type, found, seen);
      }
      break;
    case "Union":
      for (const member of ast.types) ratesAndBounds(member, found, seen);
      break;
    case "Arrays":
      for (const element of [...ast.elements, ...ast.rest]) ratesAndBounds(element, found, seen);
      break;
  }
  return found;
};

describe("REQ-404: the drill shows counts, never a rate or a bound", () => {
  it("the drill export holds no rate, bound or probability field", () => {
    expect(ratesAndBounds(DrillExport.ast)).toEqual([]);
  });

  it("control: the walk finds a bound", () => {
    expect(ratesAndBounds(Schema.Struct({ upperBound: Probability }).ast)).toEqual(["upperBound"]);
  });
});
