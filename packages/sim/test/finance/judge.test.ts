/**
 * The simulated finance user and the policy hash (story 41): REQ-173 (each verdict is its row's right answer, the form
 * joins back to the kind), REQ-545's key order (the hash does not depend on how the stored JSON orders its keys), and
 * the poll's closed test (`dayClosed`) on story 94's `closedThrough`.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import { ImageId, JobId } from "@kernel/domain/ids";
import type { FinanceQueueExport, FinanceQueueRow } from "@kernel/domain/messages/out/exports/financeQueue";
import { canonicalJson } from "@kernel/domain/messages/out/exports/settingsLog";
import { Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { Policy } from "@kernel/receipts/policy";
import { VerdictForm } from "@kernel/receipts/verdictForm";
import { dayClosed } from "@kernel/sim/finance/day";
import { judgeQueue, verdictOf } from "@kernel/sim/finance/judge";
import { generateReceipts } from "@kernel/sim/receipts/generate";
import { simPolicy } from "@kernel/sim/receipts/policy";
import { SimRepository } from "@kernel/sim/receipts/repository";
import { stepNames } from "@kernel/sim/receipts/steps";
import type { SimClient } from "@kernel/sim/sender/client";
import { policyHashOf } from "@kernel/sim/sender/send";
import { Effect, Exit, Layer, Option, Schema } from "effect";

const receipts = generateReceipts({ seed: 41, count: 200, prefix: "T41", from: "2026-12-14", days: 1 });
const rightOf = (row: (typeof receipts)[number]["row"]) =>
  row.answers[stepNames.decide]?.right as { readonly outcome: string; readonly reason: string };

/** The value with every object's keys in reverse order, arrays kept in order. */
const shuffled = (value: unknown): unknown => {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(shuffled);
  return Object.fromEntries(
    Object.keys(value)
      .reverse()
      .map((key) => [key, shuffled((value as Record<string, unknown>)[key])]),
  );
};

describe("verdictOf", () => {
  it("REQ-173: gives each generated row its right outcome and reason, and a form that decodes and joins to the kind", () => {
    const outcomes = new Set<string>();
    for (const { row } of receipts) {
      const judgement = verdictOf(row);
      if (judgement === undefined) return expect.fail(`no verdict for ${row.receiptNumber}`);
      expect(judgement.verdict).toBe(rightOf(row).outcome);
      expect(judgement.form.reason).toBe(rightOf(row).reason);
      expect(Exit.isSuccess(Schema.decodeUnknownExit(VerdictForm)(judgement.form))).toBe(true);
      expect(`${judgement.form.band}/${judgement.form.clause}/${judgement.form.category}`).toBe(row.kind);
      outcomes.add(judgement.verdict);
    }
    // Both outcomes occur, so accept and reject are both covered.
    expect([...outcomes].sort()).toEqual(["accept", "reject"]);
  });

  it("gives nothing for a row with no right decision, or a kind that is not band/clause/category", () => {
    const [first] = receipts;
    if (first === undefined) return expect.fail("no receipt");
    const { [stepNames.decide]: _decide, ...withoutDecide } = first.row.answers;
    expect(verdictOf({ ...first.row, answers: withoutDecide })).toBeUndefined();
    expect(verdictOf({ ...first.row, kind: Kind.make("up-to-1000/4.1") })).toBeUndefined();
    expect(verdictOf({ ...first.row, kind: Kind.make("up-to-1000/4.1/taxi/extra") })).toBeUndefined();
    expect(verdictOf({ ...first.row, kind: Kind.make("Up To/4.1/taxi") })).toBeUndefined();
  });
});

describe("judgeQueue", () => {
  it.effect("REQ-173: sends one FinanceVerdict per row with a right answer; a row without one is Unknown", () =>
    Effect.gen(function* () {
      const [a, b] = receipts;
      if (a === undefined || b === undefined) return expect.fail("no receipts");
      const sent: Array<unknown> = [];
      const finance = {
        inbox: {
          humanVerdict: (request: { readonly payload: unknown }) =>
            Effect.sync(() => {
              sent.push(request.payload);
              return {};
            }),
        },
      } as unknown as SimClient;
      const rowOf = (imageId: string, jobId: string): FinanceQueueRow => ({
        jobId: JobId.make(jobId),
        imageIds: [ImageId.make(imageId)],
        workingDay: WorkingDay.make(3),
        choices: "c".repeat(64),
      });
      const jobA = "01900000-0000-7000-8000-00000000000a";
      const jobX = "01900000-0000-7000-8000-00000000000b";
      const repository = Layer.succeed(SimRepository)({
        write: () => Effect.void,
        byImage: (imageId) => Effect.succeed(Option.fromNullishOr([a.row].find((row) => row.imageId === imageId))),
        byKey: () => Effect.succeed(Option.none()),
      });
      const judged = yield* judgeQueue({ finance, rows: [rowOf(a.imageId, jobA), rowOf(b.imageId, jobX)] }).pipe(
        Effect.provide(repository),
      );
      expect(judged.map((row) => row._tag)).toEqual(["Accepted", "Unknown"]);
      expect(sent).toEqual([{ _tag: "FinanceVerdict", jobId: jobA, ...verdictOf(a.row) }]);
    }),
  );
});

describe("canonicalJson and policyHashOf", () => {
  it("REQ-545: sorts object keys recursively and keeps array order", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }, 1], e: "x" })).toBe('{"a":[{"c":3,"d":2},1],"b":1,"e":"x"}');
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
    expect(canonicalJson([3, 1, 2])).toBe("[3,1,2]");
    expect(canonicalJson(null)).toBe("null");
  });

  it("REQ-545: the sim policy's hash equals SHA-256 of canonicalJson of a key-shuffled copy of its encoding", () => {
    const encoded = Schema.encodeSync(Schema.toCodecJson(Policy))(simPolicy);
    const copy = shuffled(encoded);
    expect(JSON.stringify(copy)).not.toBe(JSON.stringify(encoded));
    const expected = createHash("sha256").update(canonicalJson(copy)).digest("hex");
    expect(policyHashOf(simPolicy)).toBe(expected);
    expect(policyHashOf(simPolicy)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("dayClosed", () => {
  const row = (day: number): FinanceQueueRow => ({
    jobId: JobId.make("01900000-0000-7000-8000-00000000000a"),
    imageIds: [ImageId.make("a".repeat(64))],
    workingDay: WorkingDay.make(day),
    choices: "c".repeat(64),
  });
  const queue = (rows: ReadonlyArray<FinanceQueueRow>, closedThrough?: number): FinanceQueueExport => ({
    _tag: "financeQueue",
    rows,
    days: [],
    choices: [],
    ...(closedThrough === undefined ? {} : { closedThrough: WorkingDay.make(closedThrough) }),
  });
  const day = WorkingDay.make(4);

  it("without closedThrough (no day closed yet), no day is closed, whatever rows are open", () => {
    expect(dayClosed(queue([]), day)).toBe(false);
    expect(dayClosed(queue([row(3), row(4)]), day)).toBe(false);
  });

  it("with closedThrough, a day is closed when closedThrough reaches it, rows or none", () => {
    expect(dayClosed(queue([row(4)], 3), day)).toBe(false);
    expect(dayClosed(queue([], 4), day)).toBe(true);
    expect(dayClosed(queue([], 5), day)).toBe(true);
  });
});
