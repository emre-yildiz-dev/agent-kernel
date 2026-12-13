/**
 * The drill's evidence (story 53, REQ-206, REQ-208, REQ-291, REQ-292): the promotion awaiting a signature, the
 * demotion's day and version, energy per decision before and after the signing day, the overturned jobs' version, the
 * ONE loosening definition, and the lines.
 */
import { describe, expect, it } from "@effect/vitest";
import type { BundleVersionId, JobId, PromotionId } from "@kernel/domain/ids";
import type { DrillExport, DrillRow } from "@kernel/domain/messages/out/exports/drill";
import type { EvalsExport, LadderChange } from "@kernel/domain/messages/out/exports/evals";
import type { SettingChange, SettingsLogExport } from "@kernel/domain/messages/out/exports/settingsLog";
import { WorkingDay } from "@kernel/domain/vocabulary";
import {
  awaitingPromotion,
  dayLine,
  demotedLine,
  demotedVersionOf,
  demotionOf,
  energyBeforeAfter,
  energyLine,
  gateLine,
  loosenedCount,
  looseningLine,
  overturnedLine,
  overturnedOf,
  promotionStateOf,
  signedLine,
} from "@kernel/sim/drill/evidence";
import { DRILL_KIND } from "@kernel/sim/seed/history";

const uuid = (n: number) => `01937a00-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const WEAK = uuid(1) as BundleVersionId;
const OTHER = uuid(2) as BundleVersionId;
const PRICES = uuid(3);
const counted = (value: number) => ({ value, label: "counted" as const });

const row = (workingDay: number, microUsd: number | undefined, demoted: ReadonlyArray<string> = []): DrillRow =>
  ({
    workingDay,
    ...(microUsd === undefined
      ? {}
      : { energyPerDecision: { microUsd, label: "converted", priceListVersionId: PRICES } }),
    judged: counted(0),
    countedErrors: counted(0),
    alarm: demoted.length > 0,
    demoted,
  }) as unknown as DrillRow;

const evals = (over: Partial<EvalsExport>): EvalsExport => ({ _tag: "evals", rows: [], promotions: [], ...over });
const promotion = (n: number, state: EvalsExport["promotions"][number]["state"]) => ({
  promotionId: uuid(100 + n) as PromotionId,
  bundleVersionId: WEAK,
  state,
  kinds: [],
});

describe("awaitingPromotion and promotionStateOf", () => {
  it("the latest promotion awaiting a signature; none when none awaits", () => {
    const value = evals({
      promotions: [promotion(1, "refused"), promotion(2, "awaiting-signature"), promotion(3, "signed")],
    });
    expect(awaitingPromotion(value)?.promotionId).toBe(uuid(102));
    expect(awaitingPromotion(evals({ promotions: [promotion(3, "signed")] }))).toBeUndefined();
    expect(promotionStateOf(value, uuid(103) as PromotionId)).toBe("signed");
    expect(promotionStateOf(value, uuid(104) as PromotionId)).toBeUndefined();
  });
});

describe("demotionOf and demotedVersionOf (REQ-206)", () => {
  it("the first row whose demoted names the drill's kind; another kind's demotion is not it", () => {
    const drill: DrillExport = {
      _tag: "drill",
      rows: [row(1, 10), row(2, 10, ["100-to-200/1.1/taxi"]), row(3, 10, [DRILL_KIND]), row(4, 10)],
    };
    expect(demotionOf(drill, 1)).toEqual({ workingDay: 3 });
    expect(demotionOf({ _tag: "drill", rows: [row(1, 1)] }, 0)).toBeUndefined();
    // A demotion before the signing day belongs to an earlier grant.
    expect(demotionOf(drill, 4)).toBeUndefined();
  });

  it("the version the evals history names for the demotion, else the weak version", () => {
    const history: ReadonlyArray<LadderChange> = [
      { workingDay: WorkingDay.make(1), kind: DRILL_KIND, change: "signed", bundleVersionId: OTHER },
      { workingDay: WorkingDay.make(3), kind: DRILL_KIND, change: "demoted", bundleVersionId: OTHER },
    ];
    expect(demotedVersionOf(evals({ history }), 3, WEAK)).toBe(OTHER);
    expect(demotedVersionOf(evals({}), 3, WEAK)).toBe(WEAK);
  });
});

describe("energyBeforeAfter (REQ-292)", () => {
  it("means over days before the signing day and after it up to the end; the signing day is in neither", () => {
    const rows = [row(0, 100), row(1, 80), row(2, 40), row(3, 20), row(4, 30), row(5, 1)];
    expect(energyBeforeAfter(rows, 1, 4)).toEqual({ before: 100, after: 30 });
    expect(energyLine(energyBeforeAfter(rows, 1, 4))).toBe("drill energy per decision before 100 after 30");
  });

  it("a side without energy is n/a", () => {
    const rows = [row(0, undefined), row(1, 80), row(2, 41), row(3, 40)];
    expect(energyBeforeAfter(rows, 1, 3)).toEqual({ before: undefined, after: 41 });
    expect(energyLine(energyBeforeAfter(rows, 1, 3))).toBe("drill energy per decision before n/a after 41");
    expect(energyLine({ before: undefined, after: undefined })).toBe("drill energy per decision before n/a after n/a");
  });
});

describe("overturnedOf (REQ-208)", () => {
  const trace = (n: number, version: BundleVersionId | undefined, reversed: boolean) => ({
    jobId: uuid(200 + n) as JobId,
    entries: [{ event: "DecisionIssued" }, ...(reversed ? [{ event: "DecisionReversed" }] : [])],
    ...(version === undefined ? {} : { summary: { bundleVersionId: version } }),
  });

  it("every overturned job names the weak version: the first is named, with the count", () => {
    expect(overturnedOf([trace(1, OTHER, false), trace(2, WEAK, true), trace(3, WEAK, true)], WEAK)).toEqual({
      _tag: "Weak",
      jobId: uuid(202),
      count: 2,
    });
  });

  it("an overturned job naming another version, or none, is AnotherVersion; none overturned is None", () => {
    expect(overturnedOf([trace(2, WEAK, true), trace(3, OTHER, true)], WEAK)).toEqual({
      _tag: "AnotherVersion",
      jobId: uuid(203),
    });
    expect(overturnedOf([trace(4, undefined, true)], WEAK)._tag).toBe("AnotherVersion");
    expect(overturnedOf([trace(1, WEAK, false)], WEAK)).toEqual({ _tag: "None" });
    expect(overturnedOf([], WEAK)).toEqual({ _tag: "None" });
  });
});

describe("loosenedCount: the one loosening definition", () => {
  const change = (state: SettingChange["state"], confirmer?: string): SettingChange =>
    ({
      changeId: uuid(300),
      setting: "queueCapacity",
      value: 1,
      who: { _tag: "User", userId: uuid(301) },
      why: "w",
      at: new Date(0),
      workingDay: 0,
      state,
      ...(confirmer === undefined ? {} : { confirmer }),
    }) as unknown as SettingChange;
  const log = (changes: ReadonlyArray<SettingChange>) => ({ changes }) as unknown as SettingsLogExport;

  it("counts a change that needed a second operator: not applied at once, or confirmed", () => {
    expect(loosenedCount(log([change("applied"), change("applied")]))).toBe(0);
    expect(loosenedCount(log([change("applied"), change("proposed")]))).toBe(1);
    expect(loosenedCount(log([change("confirmed", uuid(302)), change("applied", uuid(302))]))).toBe(2);
  });
});

describe("the lines", () => {
  it("prints each line as the ticket names it", () => {
    expect(signedLine("p", "v")).toBe("drill signed p version v");
    expect(
      dayLine({ day: 2, receipts: 400, share: 7, rejectDeserving: 5, drawn: 80, verdicts: 79, closeAttempt: 1 }),
    ).toBe("drill day 2 receipts 400 sub-kind 7% reject-deserving 5 drawn 80 verdicts 79 close-attempt 1");
    expect(
      dayLine({ day: 2, receipts: 1, share: 7, rejectDeserving: 0, drawn: 0, verdicts: 0, closeAttempt: undefined }),
    ).toBe("drill day 2 receipts 1 sub-kind 7% reject-deserving 0 drawn 0 verdicts 0 close-attempt n/a");
    expect(gateLine(437, 0)).toBe("drill gate look 437 wrong 0");
    expect(demotedLine(9, "v")).toBe("drill demoted 1000-to-5000/4.4/fuel on working day 9 version v");
    expect(overturnedLine("j", "v")).toBe("drill overturned j decided by version v");
    expect(looseningLine(0)).toBe("drill settings changes that loosen a check 0");
  });
});
