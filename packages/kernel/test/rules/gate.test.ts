import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { BundleVersionId, JobId } from "@kernel/domain/ids";
import {
  type GateAnswer,
  type GateReceipt,
  type GateReplay,
  gate,
  gateLooks,
  gateOrder,
  pastThree,
  worseThanLive,
} from "@kernel/kernel/rules/gate";
import type { OutcomeSet } from "@kernel/kernel/rules/outcome";
import { binomialAtMost } from "@kernel/kernel/rules/stats";
import { stubPack } from "@kernel/test-utils/stubPack";

// A neutral two-outcome set, local to this test: the counted error is "up" issued, "down" judged.
const twoOutcomes: OutcomeSet<"up" | "down"> = {
  outcomes: ["up", "down"],
  countedError: { issued: "up", judged: "down" },
};

const job = (n: number): JobId => JobId.make(`0190a5c0-0000-7000-8000-${n.toString().padStart(12, "0")}`);
const newVersion = BundleVersionId.make("0190a5c0-0000-7000-8000-aaaaaaaaaaaa");
const liveVersion = BundleVersionId.make("0190a5c0-0000-7000-8000-bbbbbbbbbbbb");
const versions = { version: newVersion, liveVersion };

const receipt = <O extends string>(n: number, verdict: O, judgedDay = 10_000 - n): GateReceipt<O> => ({
  jobId: job(n),
  verdict,
  judgedDay,
});
const replay = <O extends string>(
  n: number,
  bundleVersionId: BundleVersionId,
  result: O | "would-pass-up",
): GateReplay<O> => ({ jobId: job(n), bundleVersionId, result });

interface Walk<O extends string> {
  readonly order: ReadonlyArray<GateReceipt<O>>;
  readonly replays: ReadonlyArray<GateReplay<O>>;
}

/**
 * An order of `size` receipts at positions 1..size, newest verdict first, with replay results of both versions.
 * A receipt in `errors` is a counted error of the new version; one in `liveErrors` (by default the same) is one of the
 * live version. Every other receipt is judged as the new version issued it. A receipt that only the live version gets
 * wrong is one the new version replays to the judged side, so it stays out of the population. `missing` positions get
 * no result of either version.
 */
const walkOf = <O extends string>(
  set: OutcomeSet<O>,
  size: number,
  options: {
    readonly errors?: ReadonlyArray<number>;
    readonly liveErrors?: ReadonlyArray<number>;
    readonly missing?: ReadonlyArray<number>;
  } = {},
): Walk<O> => {
  const { issued, judged } = set.countedError;
  const errors = new Set(options.errors ?? []);
  const liveErrors = new Set(options.liveErrors ?? options.errors ?? []);
  const missing = new Set(options.missing ?? []);
  const order: Array<GateReceipt<O>> = [];
  const replays: Array<GateReplay<O>> = [];
  for (let n = 1; n <= size; n++) {
    const wrong = errors.has(n) || liveErrors.has(n);
    order.push(receipt(n, wrong ? judged : issued));
    if (missing.has(n)) continue;
    replays.push(replay(n, newVersion, !wrong || errors.has(n) ? issued : judged));
    replays.push(replay(n, liveVersion, !wrong || liveErrors.has(n) ? issued : judged));
  }
  return { order, replays };
};

const run = <O extends string>(set: OutcomeSet<O>, walk: Walk<O>): GateAnswer =>
  gate(set, versions, walk.order, walk.replays);

/** The answer without the job id lists, for compact assertions. */
const counts = (answer: GateAnswer) => {
  const { walked: _walked, population: _population, ...rest } = answer;
  return rest;
};

describe("REQ-187: the population", () => {
  it("holds the jobs whose new replay result is the counted error's issued side, without examples, newest first", () => {
    const pool = [1, 2, 3, 4, 5, 6].map((n) => receipt(n, "up" as const, 100 - n));
    const order = gateOrder(twoOutcomes, pool, [], [job(2)]);
    expect(order.map((r) => r.jobId)).toStrictEqual([job(1), job(3), job(4), job(5), job(6)]);
    const replays: Array<GateReplay<"up" | "down">> = [
      replay(1, newVersion, "up"),
      replay(2, newVersion, "up"),
      replay(3, newVersion, "down"),
      replay<"up" | "down">(4, newVersion, "would-pass-up"),
      replay(5, newVersion, "up"),
      replay(6, newVersion, "up"),
      ...[1, 2, 3, 4, 5, 6].map((n) => replay(n, liveVersion, "up")),
    ];
    const answer = gate(twoOutcomes, versions, order, replays);
    expect(answer.population).toStrictEqual([job(1), job(5), job(6)]);
    expect(answer.walked).toStrictEqual([job(1), job(3), job(4), job(5), job(6)]);
    expect(answer.judged).toBe(3);
  });

  it("orders by judged day, newest first, whatever order the pool comes in", () => {
    const pool = [receipt(1, "up" as const, 3), receipt(2, "up" as const, 7), receipt(3, "up" as const, 5)];
    expect(gateOrder(twoOutcomes, pool, [], []).map((r) => r.jobId)).toStrictEqual([job(2), job(3), job(1)]);
  });

  it("never counts a would-pass-up or other-outcome replay as a counted error", () => {
    const order = [receipt(1, "down" as const), receipt(2, "down" as const)];
    const replays: Array<GateReplay<"up" | "down">> = [
      replay<"up" | "down">(1, newVersion, "would-pass-up"),
      replay(2, newVersion, "down"),
      replay(1, liveVersion, "up"),
      replay(2, liveVersion, "up"),
    ];
    const answer = gate(twoOutcomes, versions, order, replays);
    expect(counts(answer)).toStrictEqual({
      _tag: "NotEnoughEvidence",
      judged: 0,
      countedErrors: 0,
      liveCountedErrors: 2,
    });
  });
});

describe("REQ-188: the looks", () => {
  it("passes 0 counted errors in 437 at look 437", () => {
    expect(counts(run(twoOutcomes, walkOf(twoOutcomes, 437)))).toStrictEqual({
      _tag: "Passed",
      look: 437,
      judged: 437,
      countedErrors: 0,
      liveCountedErrors: 0,
    });
  });

  it("gives not enough evidence for 1 counted error in 437", () => {
    expect(counts(run(twoOutcomes, walkOf(twoOutcomes, 437, { errors: [10] })))).toStrictEqual({
      _tag: "NotEnoughEvidence",
      judged: 437,
      countedErrors: 1,
      liveCountedErrors: 1,
    });
  });

  it("passes 1 counted error in 636, the error within the first 437, at look 636", () => {
    const answer = run(twoOutcomes, walkOf(twoOutcomes, 700, { errors: [10] }));
    expect(counts(answer)).toStrictEqual({
      _tag: "Passed",
      look: 636,
      judged: 636,
      countedErrors: 1,
      liveCountedErrors: 1,
    });
    expect(answer.walked).toHaveLength(636);
  });

  it("passes at look 437 when the first counted error sits at position 438", () => {
    const answer = run(twoOutcomes, walkOf(twoOutcomes, 500, { errors: [438] }));
    expect(counts(answer)).toStrictEqual({
      _tag: "Passed",
      look: 437,
      judged: 437,
      countedErrors: 0,
      liveCountedErrors: 0,
    });
    expect(answer.walked).toHaveLength(437);
  });

  it("passes 2 counted errors in 810 at look 810", () => {
    expect(run(twoOutcomes, walkOf(twoOutcomes, 900, { errors: [10, 500] }))).toMatchObject({
      _tag: "Passed",
      look: 810,
      judged: 810,
      countedErrors: 2,
    });
  });

  it("passes 3 counted errors in 971 at look 971", () => {
    expect(run(twoOutcomes, walkOf(twoOutcomes, 1000, { errors: [10, 500, 700] }))).toMatchObject({
      _tag: "Passed",
      look: 971,
      judged: 971,
      countedErrors: 3,
    });
  });

  it("fails 4 counted errors in 971 as past three", () => {
    expect(counts(run(twoOutcomes, walkOf(twoOutcomes, 971, { errors: [100, 300, 500, 971] })))).toStrictEqual({
      _tag: "Failed",
      reason: "past-three",
      judged: 971,
      countedErrors: 4,
      liveCountedErrors: 4,
    });
  });
});

describe("REQ-189: no look met, at most 3 counted errors", () => {
  it("gives not enough evidence for 436 with none counted", () => {
    expect(counts(run(twoOutcomes, walkOf(twoOutcomes, 436)))).toStrictEqual({
      _tag: "NotEnoughEvidence",
      judged: 436,
      countedErrors: 0,
      liveCountedErrors: 0,
    });
  });

  it("gives not enough evidence for 500 with 1 counted", () => {
    expect(counts(run(twoOutcomes, walkOf(twoOutcomes, 500, { errors: [5] })))).toStrictEqual({
      _tag: "NotEnoughEvidence",
      judged: 500,
      countedErrors: 1,
      liveCountedErrors: 1,
    });
  });

  it("gives not enough evidence between looks with 3 counted", () => {
    expect(run(twoOutcomes, walkOf(twoOutcomes, 900, { errors: [5, 6, 7] }))).toMatchObject({
      _tag: "NotEnoughEvidence",
      judged: 900,
      countedErrors: 3,
    });
  });
});

describe("REQ-190: no kind worse than before", () => {
  it("fails kind A at a look met when the new version is worse than live, and leaves kind B passed", () => {
    const kindA = walkOf(twoOutcomes, 700, { errors: [5], liveErrors: [] });
    const kindB = walkOf(twoOutcomes, 437);
    const answerB = run(twoOutcomes, kindB);
    const answerA = run(twoOutcomes, kindA);
    expect(counts(answerA)).toStrictEqual({
      _tag: "Failed",
      reason: "worse-than-live",
      judged: 636,
      countedErrors: 1,
      liveCountedErrors: 0,
    });
    expect(counts(answerB)).toStrictEqual({
      _tag: "Passed",
      look: 437,
      judged: 437,
      countedErrors: 0,
      liveCountedErrors: 0,
    });
    expect(run(twoOutcomes, kindB)).toStrictEqual(answerB);
  });

  it("compares over the receipts walked so far only", () => {
    // The live version's counted error at 700 lies past the stop at look 636, so it is not counted.
    const walk = walkOf(twoOutcomes, 800, { errors: [5], liveErrors: [700] });
    expect(counts(run(twoOutcomes, walk))).toStrictEqual({
      _tag: "Failed",
      reason: "worse-than-live",
      judged: 636,
      countedErrors: 1,
      liveCountedErrors: 0,
    });
  });

  it("passes a new version better than live", () => {
    expect(run(twoOutcomes, walkOf(twoOutcomes, 500, { errors: [], liveErrors: [3] }))).toMatchObject({
      _tag: "Passed",
      look: 437,
      countedErrors: 0,
      liveCountedErrors: 1,
    });
  });

  it("is not read where no look is met", () => {
    expect(run(twoOutcomes, walkOf(twoOutcomes, 300, { errors: [5], liveErrors: [] }))).toMatchObject({
      _tag: "NotEnoughEvidence",
      countedErrors: 1,
      liveCountedErrors: 0,
    });
  });

  it("states its rule: the new version has more counted errors than the live version", () => {
    expect(worseThanLive(1, 0)).toBe(true);
    expect(worseThanLive(2, 1)).toBe(true);
    expect(worseThanLive(1, 1)).toBe(false);
    expect(worseThanLive(0, 1)).toBe(false);
  });
});

describe("REQ-191: golden receipts", () => {
  it("puts all five golden receipts in the order and the population, the one shared with the pool once", () => {
    const pool = [1, 2, 3].map((n) => receipt(n, "up" as const, 50 - n));
    const golden = [3, 15, 11, 14, 12].map((n) => receipt(n, "up" as const, 40));
    const order = gateOrder(twoOutcomes, pool, golden, []);
    expect(order.map((r) => r.jobId)).toStrictEqual([job(1), job(2), job(3), job(11), job(12), job(14), job(15)]);
    const ids = [1, 2, 3, 11, 12, 14, 15];
    const replays = ids.flatMap((n) => [replay(n, newVersion, "up" as const), replay(n, liveVersion, "up" as const)]);
    const answer = gate(twoOutcomes, versions, order, replays);
    expect(answer.population).toStrictEqual(order.map((r) => r.jobId));
    for (const n of [3, 11, 12, 14, 15]) {
      expect(answer.population.filter((id) => id === job(n))).toHaveLength(1);
    }
  });

  it("puts golden receipts after the pool on the same judged day, by job id", () => {
    const pool = [receipt(5, "up" as const, 9), receipt(2, "up" as const, 9)];
    const golden = [receipt(7, "up" as const, 9), receipt(1, "up" as const, 9), receipt(8, "up" as const, 10)];
    expect(gateOrder(twoOutcomes, pool, golden, []).map((r) => r.jobId)).toStrictEqual([
      job(8),
      job(5),
      job(2),
      job(1),
      job(7),
    ]);
  });

  it("REQ-519: a pooled golden receipt keeps its pool place and day and carries its known answer, not the verdict", () => {
    // Job 2 is in the pool, judged "down" by finance on day 48; its known answer is "up".
    const pool = [receipt(1, "up" as const, 49), receipt(2, "down" as const, 48), receipt(3, "up" as const, 47)];
    const golden = [receipt(2, "up" as const, 30)];
    expect(gateOrder(twoOutcomes, pool, golden, [])).toStrictEqual([
      receipt(1, "up" as const, 49),
      receipt(2, "up" as const, 48),
      receipt(3, "up" as const, 47),
    ]);
    // Replayed "up": against finance's "down" a counted error, against the known answer none.
    const order = gateOrder(twoOutcomes, pool, golden, []);
    const replays = [1, 2, 3].flatMap((n) => [
      replay(n, newVersion, "up" as const),
      replay(n, liveVersion, "up" as const),
    ]);
    expect(gate(twoOutcomes, versions, order, replays).countedErrors).toBe(0);
    expect(gate(twoOutcomes, versions, gateOrder(twoOutcomes, pool, [], []), replays).countedErrors).toBe(1);
  });

  it("REQ-519: a handed-off golden receipt, with no pool entry, enters the order with its known answer", () => {
    const pool = [receipt(1, "up" as const, 20)];
    const handedOff = receipt(9, "down" as const, 25);
    expect(gateOrder(twoOutcomes, pool, [handedOff], [])).toStrictEqual([handedOff, receipt(1, "up" as const, 20)]);
  });

  it("leaves a golden receipt out when it is one of the version's examples", () => {
    const order = gateOrder(twoOutcomes, [receipt(1, "up" as const)], [receipt(2, "up" as const)], [job(2)]);
    expect(order.map((r) => r.jobId)).toStrictEqual([job(1)]);
  });
});

describe("REQ-383: the stub pack", () => {
  it("counts the stub's error and keeps the looks 437, 636, 810 and 971", () => {
    const answers = [
      run(stubPack, walkOf(stubPack, 437)),
      run(stubPack, walkOf(stubPack, 700, { errors: [10] })),
      run(stubPack, walkOf(stubPack, 900, { errors: [10, 20] })),
      run(stubPack, walkOf(stubPack, 1000, { errors: [10, 20, 30] })),
    ];
    expect(answers.map(counts)).toStrictEqual([
      { _tag: "Passed", look: 437, judged: 437, countedErrors: 0, liveCountedErrors: 0 },
      { _tag: "Passed", look: 636, judged: 636, countedErrors: 1, liveCountedErrors: 1 },
      { _tag: "Passed", look: 810, judged: 810, countedErrors: 2, liveCountedErrors: 2 },
      { _tag: "Passed", look: 971, judged: 971, countedErrors: 3, liveCountedErrors: 3 },
    ]);
  });

  it("does not count the opposite reversal", () => {
    // "yes" issued and "no" judged is a reversal, but not the stub's counted error, and "yes" is not its issued side.
    const order = [receipt(1, "no" as const), receipt(2, "yes" as const)];
    const replays = [
      replay(1, newVersion, "yes" as const),
      replay(1, liveVersion, "yes" as const),
      replay(2, newVersion, "no" as const),
      replay(2, liveVersion, "no" as const),
    ];
    expect(counts(gate(stubPack, versions, order, replays))).toStrictEqual({
      _tag: "NotEnoughEvidence",
      judged: 1,
      countedErrors: 1,
      liveCountedErrors: 1,
    });
  });
});

describe("REQ-388: arrival order", () => {
  it("gives the same answer, population and look for the same results shuffled", () => {
    const walk = walkOf(twoOutcomes, 800, { errors: [10] });
    const forward = run(twoOutcomes, walk);
    const reversed = run(twoOutcomes, { order: walk.order, replays: [...walk.replays].reverse() });
    const interleaved = run(twoOutcomes, {
      order: walk.order,
      replays: [...walk.replays.filter((_, i) => i % 3 === 2), ...walk.replays.filter((_, i) => i % 3 !== 2)],
    });
    expect(forward).toMatchObject({ _tag: "Passed", look: 636 });
    expect(reversed).toStrictEqual(forward);
    expect(interleaved).toStrictEqual(forward);
  });

  it("allows an identical duplicate result", () => {
    const walk = walkOf(twoOutcomes, 437);
    expect(run(twoOutcomes, { order: walk.order, replays: [...walk.replays, ...walk.replays] })).toStrictEqual(
      run(twoOutcomes, walk),
    );
  });

  it("throws a RangeError for two different results of one job and version", () => {
    const walk = walkOf(twoOutcomes, 10);
    expect(() =>
      run(twoOutcomes, {
        order: walk.order,
        replays: [...walk.replays, replay<"up" | "down">(3, newVersion, "would-pass-up")],
      }),
    ).toThrow(RangeError);
  });
});

describe("REQ-400: no arithmetic of its own", () => {
  const source = readFileSync(resolve(import.meta.dirname, "../../src/rules/gate.ts"), "utf8");
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

  it("makes no Math call and uses no power operator", () => {
    expect(code).not.toMatch(/\bMath\./);
    expect(code).not.toContain("**");
  });

  it("imports only domain ids and the outcome rule, never the statistics module", () => {
    const imports = [...code.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports).toStrictEqual(["@kernel/domain/ids", "./outcome.js"]);
  });

  it("holds the looks as constants", () => {
    expect(gateLooks).toStrictEqual([
      { judged: 437, most: 0 },
      { judged: 636, most: 1 },
      { judged: 810, most: 2 },
      { judged: 971, most: 3 },
    ]);
    for (const { judged, most } of gateLooks) {
      expect(code).toMatch(new RegExp(`judged:\\s*${judged},\\s*most:\\s*${most}\\b`));
    }
  });
});

describe("REQ-400: the alarm takes every tail and bound from rules/stats", () => {
  const source = readFileSync(resolve(import.meta.dirname, "../../src/rules/alarm.ts"), "utf8");
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

  it("makes no Math call and uses no power operator", () => {
    expect(code).not.toMatch(/\bMath\./);
    expect(code).not.toContain("**");
  });

  it("imports its statistics from rules/stats only, and only functions the module exports", () => {
    const statsImports = [...code.matchAll(/import\s*\{([^}]*)\}\s*from\s*"([^"]+)"/g)].filter(
      (m) => m[2] === "./stats.js" || m[2] === "@kernel/kernel/rules/stats",
    );
    expect(statsImports.length).toBe(1);
    const names = (statsImports[0]?.[1] ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name.length > 0);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      expect(["binomialAtMost", "binomialAtLeast", "clopperPearsonUpper"]).toContain(name);
    }
    const otherStatistics = [...code.matchAll(/from\s+"([^"]+)"/g)]
      .map((m) => m[1])
      .filter((spec) => spec !== "./stats.js" && /stat|math|binom/i.test(spec ?? ""));
    expect(otherStatistics).toStrictEqual([]);
  });
});

describe("REQ-469: past three", () => {
  it("fails 4 counted errors in 100 as past three, stopping at the fourth", () => {
    const answer = run(twoOutcomes, walkOf(twoOutcomes, 100, { errors: [10, 20, 30, 40] }));
    expect(counts(answer)).toStrictEqual({
      _tag: "Failed",
      reason: "past-three",
      judged: 40,
      countedErrors: 4,
      liveCountedErrors: 4,
    });
    expect(answer.walked).toHaveLength(40);
  });

  it("fails 4 counted errors in 971 as past three", () => {
    expect(run(twoOutcomes, walkOf(twoOutcomes, 971, { errors: [400, 600, 800, 971] }))).toMatchObject({
      _tag: "Failed",
      reason: "past-three",
      judged: 971,
      countedErrors: 4,
    });
  });

  it("fails past three even when the live version is as bad", () => {
    expect(
      run(twoOutcomes, walkOf(twoOutcomes, 50, { errors: [1, 2, 3, 4], liveErrors: [1, 2, 3, 4, 5] })),
    ).toMatchObject({
      _tag: "Failed",
      reason: "past-three",
    });
  });

  it("states its rule: more than 3 counted errors fails at any size", () => {
    expect(pastThree(3)).toBe(false);
    expect(pastThree(4)).toBe(true);
    expect(pastThree(0)).toBe(false);
  });
});

describe("REQ-470: every answer carries its counts", () => {
  it("carries judged and countedErrors on a passed, a failed and a not-enough-evidence answer", () => {
    const answers = [
      run(twoOutcomes, walkOf(twoOutcomes, 437)),
      run(twoOutcomes, walkOf(twoOutcomes, 20, { errors: [1, 2, 3, 4] })),
      run(twoOutcomes, walkOf(twoOutcomes, 12, { errors: [2] })),
    ];
    expect(answers.map((a) => [a._tag, a.judged, a.countedErrors])).toStrictEqual([
      ["Passed", 437, 0],
      ["Failed", 4, 4],
      ["NotEnoughEvidence", 12, 1],
    ]);
    for (const answer of answers) {
      expect(answer.population).toHaveLength(answer.judged);
    }
  });
});

describe("REQ-471: the walk stops at the first missing result", () => {
  it("walks 400 receipts when 401 has no result, and extends once 401 arrives", () => {
    const missing = walkOf(twoOutcomes, 971, { missing: [401] });
    const before = run(twoOutcomes, missing);
    expect(counts(before)).toStrictEqual({
      _tag: "NotEnoughEvidence",
      judged: 400,
      countedErrors: 0,
      liveCountedErrors: 0,
    });
    expect(before.walked).toHaveLength(400);
    expect(run(twoOutcomes, walkOf(twoOutcomes, 971))).toMatchObject({ _tag: "Passed", look: 437 });
  });

  it("stops as well when only the live version's result is missing", () => {
    const walk = walkOf(twoOutcomes, 971);
    const replays = walk.replays.filter((r) => !(r.jobId === job(401) && r.bundleVersionId === liveVersion));
    expect(run(twoOutcomes, { order: walk.order, replays }).walked).toHaveLength(400);
  });

  it("keeps an answer already known once 401 arrives", () => {
    const options = { errors: [10, 20, 30, 40, 450] };
    const before = run(twoOutcomes, walkOf(twoOutcomes, 971, { ...options, missing: [401] }));
    const after = run(twoOutcomes, walkOf(twoOutcomes, 971, options));
    expect(before).toMatchObject({ _tag: "Failed", reason: "past-three", judged: 40 });
    expect(after).toStrictEqual(before);
  });
});

describe("REQ-401: the looks derived through rules/stats", () => {
  it("finds each look as the smallest population with at most 1.25% chance at a true rate of 1%", () => {
    const derived = gateLooks.map(({ most }) => {
      let n = most + 1;
      while (binomialAtMost(most, n, 0.01) > 0.0125) n++;
      return { judged: n, most };
    });
    expect(derived).toStrictEqual(gateLooks.map(({ judged, most }) => ({ judged, most })));
  });
});

describe("INV-27: the pass rate beyond the criteria", () => {
  it("passes a version at a true 1% 3.0% (2.95%) of the time over gateLooks", () => {
    // First passage: the distribution of counted errors among versions not yet passed, look by look.
    const rate = 0.01;
    const maxErrors = 3;
    let notPassed: Array<number> = [1, 0, 0, 0];
    let passed = 0;
    let judgedSoFar = 0;
    for (const { judged, most } of gateLooks) {
      const added = judged - judgedSoFar;
      const increment = Array.from(
        { length: maxErrors + 1 },
        (_, j) => binomialAtMost(j, added, rate) - binomialAtMost(j - 1, added, rate),
      );
      const next = Array.from({ length: maxErrors + 1 }, (_, x) => {
        let mass = 0;
        for (let j = 0; j <= x; j++) mass += (notPassed[x - j] ?? 0) * (increment[j] ?? 0);
        return mass;
      });
      for (let x = 0; x <= most; x++) {
        passed += next[x] ?? 0;
        next[x] = 0;
      }
      notPassed = next;
      judgedSoFar = judged;
    }
    expect(Math.abs(passed - 0.02953964412476448)).toBeLessThan(1e-9);
    expect((passed * 100).toFixed(2)).toBe("2.95");
    expect((passed * 100).toFixed(1)).toBe("3.0");
  });
});

describe("INV-14: the domain", () => {
  const loose: OutcomeSet<string> = twoOutcomes;

  it("throws a RangeError for a malformed set", () => {
    const same: OutcomeSet<"up" | "down"> = { outcomes: ["up", "down"], countedError: { issued: "up", judged: "up" } };
    const outside = { outcomes: ["up", "down"], countedError: { issued: "up", judged: "sideways" } } as never;
    expect(() => gate(same, versions, [], [])).toThrow(RangeError);
    expect(() => gate(outside, versions, [], [])).toThrow(RangeError);
    expect(() => gateOrder(same, [], [], [])).toThrow(RangeError);
  });

  it("throws a RangeError for a verdict or a replay result outside the set", () => {
    expect(() => gate(loose, versions, [receipt(1, "maybe")], [])).toThrow(RangeError);
    expect(() => gateOrder(loose, [receipt(1, "maybe")], [], [])).toThrow(RangeError);
    expect(() => gateOrder(loose, [], [receipt(1, "maybe")], [])).toThrow(RangeError);
    expect(() => gate(loose, versions, [receipt(1, "up")], [replay(1, newVersion, "maybe")])).toThrow(RangeError);
  });

  it("throws a RangeError for a duplicate job in the order, the pool or the golden receipts", () => {
    const twice = [receipt(1, "up" as const), receipt(1, "up" as const)];
    expect(() => gate(twoOutcomes, versions, twice, [])).toThrow(RangeError);
    expect(() => gateOrder(twoOutcomes, twice, [], [])).toThrow(RangeError);
    expect(() => gateOrder(twoOutcomes, [], twice, [])).toThrow(RangeError);
  });

  it("throws a RangeError for a judged day outside the domain", () => {
    expect(() => gateOrder(twoOutcomes, [receipt(1, "up" as const, -1)], [], [])).toThrow(RangeError);
    expect(() => gateOrder(twoOutcomes, [receipt(1, "up" as const, 1.5)], [], [])).toThrow(RangeError);
  });
});
