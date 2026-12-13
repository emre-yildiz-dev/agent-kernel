/**
 * The seed's review of precedent proposals (story 108, REQ-654 to REQ-657): the pure plan, and the review loop against
 * a client double that keeps a memory layer per kind with a capacity, refuses an approval at capacity as the Inbox does
 * (409 `MemoryAtCapacity`, nothing stored), and commits a merge once finance approves it.
 */
import { describe, expect, it } from "@effect/vitest";
import { MemoryAtCapacity, MergeNotAwaitingReview } from "@kernel/domain/errors";
import { DistillationId, ProposalId } from "@kernel/domain/ids";
import type { SimClient } from "@kernel/sim/sender/client";
import { Effect, Exit } from "effect";
import {
  MergeNotCommitted,
  memoryLine,
  type PlannedProposal,
  pendingCountOf,
  reviewMemory,
  reviewPlanOf,
} from "../src/seedMemory.js";

/** Proposal ids that sort in creation order, as UUID v7 ids do. */
const idOf = (kind: string, i: number) =>
  ProposalId.make(
    `0190${Buffer.from(kind.slice(0, 2)).toString("hex").padStart(4, "0")}-0000-7000-8000-${String(i).padStart(12, "0")}`,
  );

const proposalsOf = (kind: string, n: number, from = 0): Array<PlannedProposal> =>
  Array.from({ length: n }, (_, i) => ({ proposalId: idOf(kind, from + i), kind }));

describe("pendingCountOf", () => {
  it("is 0 for one proposal, else round(n / 10) clamped to 1..3", () => {
    expect([1, 2, 5, 14, 15, 24, 25, 34, 35, 100].map(pendingCountOf)).toEqual([0, 1, 1, 1, 2, 2, 3, 3, 3, 3]);
  });
});

describe("reviewPlanOf (REQ-655)", () => {
  it("leaves the last proposals of each kind pending and refuses one, the first of the largest kind", () => {
    const plan = reviewPlanOf([...proposalsOf("b", 5), ...proposalsOf("aaa", 12), ...proposalsOf("c", 1)], 20);
    expect(plan.map((k) => k.kind)).toEqual(["b", "c", "aaa"]);
    const [b, c, largest] = plan;
    expect(b).toEqual({
      kind: "b",
      approve: [0, 1, 2, 3].map((i) => idOf("b", i)),
      refuse: [],
      pending: [idOf("b", 4)],
      largest: false,
    });
    expect(c).toEqual({ kind: "c", approve: [idOf("c", 0)], refuse: [], pending: [], largest: false });
    expect(largest?.refuse).toEqual([idOf("aaa", 0)]);
    expect(largest?.pending).toEqual([idOf("aaa", 11)]);
    expect(largest?.approve).toEqual(Array.from({ length: 10 }, (_, i) => idOf("aaa", i + 1)));
  });

  it("orders each kind by proposal id, whatever order the export gave", () => {
    const plan = reviewPlanOf([...proposalsOf("k", 4)].reverse(), 20);
    expect(plan[0]?.approve).toEqual([idOf("k", 1), idOf("k", 2)]);
    expect(plan[0]?.refuse).toEqual([idOf("k", 0)]);
  });

  it("refuses nothing when the largest kind has fewer than 3 proposals; breaks a tie by the kind's name", () => {
    const plan = reviewPlanOf([...proposalsOf("y", 2), ...proposalsOf("x", 2)], 20);
    expect(plan.map((k) => [k.kind, k.largest, k.refuse.length])).toEqual([
      ["y", false, 0],
      ["x", true, 0],
    ]);
  });

  it("caps every other kind at capacity; the largest at capacity plus capacity minus 2", () => {
    const plan = reviewPlanOf([...proposalsOf("big", 60), ...proposalsOf("mid", 30)], 20);
    const mid = plan.find((k) => k.kind === "mid");
    const big = plan.find((k) => k.kind === "big");
    // mid: 3 pending, 27 approvable, 20 approved, 7 more stay pending.
    expect(mid?.approve).toHaveLength(20);
    expect(mid?.pending).toHaveLength(10);
    // big: 3 pending, 1 refused, 56 approvable, 38 approved, 18 more stay pending.
    expect(big?.approve).toHaveLength(38);
    expect(big?.refuse).toHaveLength(1);
    expect(big?.pending).toHaveLength(21);
    for (const k of plan) {
      expect(new Set([...k.approve, ...k.refuse, ...k.pending]).size).toBe(k.kind === "big" ? 60 : 30);
    }
  });

  it("plans nothing for no proposals", () => {
    expect(reviewPlanOf([], 20)).toEqual([]);
  });
});

/** A review as the double reads it. */
interface Sent {
  readonly approve: boolean;
  readonly subject:
    | { readonly _tag: "Merge"; readonly distillationId: DistillationId }
    | { readonly _tag: "Precedent"; readonly proposalId: ProposalId };
}

/** A client double over a memory layer per kind; `mergeBy` says who reviews a merge the refusal starts. */
const memoryDouble = (options: {
  readonly proposals: ReadonlyArray<PlannedProposal>;
  readonly capacity: number;
  readonly mergeBy: "finance" | "rule" | "never";
}) => {
  const live = new Map<string, number>();
  const merges: Array<{ kind: string }> = [];
  const pendingMerges: Array<{ distillationId: DistillationId; kind: string; entry: unknown }> = [];
  const sent: Array<string> = [];
  let refusals = 0;
  const kindOf = new Map(options.proposals.map((p) => [p.proposalId as string, p.kind]));
  const exportNow = () => ({
    _tag: "memory",
    precedents: [],
    capacity: [...new Set(options.proposals.map((p) => p.kind))].map((kind) => ({
      kind,
      used: { value: live.get(kind) ?? 0, label: "counted" },
      limit: { value: options.capacity, label: "counted" },
    })),
    versions: [],
    merges: [...merges],
    pendingMerges: [...pendingMerges],
    proposals: [...options.proposals],
    archive: [],
  });
  const commitMerge = (kind: string) => {
    merges.push({ kind });
    live.set(kind, 1);
  };
  const client = {
    recordExport: { memory: () => Effect.sync(exportNow) },
    inbox: {
      humanVerdict: ({ payload }: { readonly payload: Sent }) =>
        Effect.suspend((): Effect.Effect<void, MemoryAtCapacity | MergeNotAwaitingReview> => {
          const subject = payload.subject;
          if (subject._tag === "Merge") {
            const index = pendingMerges.findIndex((m) => m.distillationId === subject.distillationId);
            if (index < 0) return Effect.fail(new MergeNotAwaitingReview());
            const [merge] = pendingMerges.splice(index, 1);
            sent.push(`merge ${payload.approve}`);
            if (merge !== undefined && payload.approve) commitMerge(merge.kind);
            return Effect.void;
          }
          const kind = kindOf.get(subject.proposalId) ?? "";
          if (payload.approve && (live.get(kind) ?? 0) >= options.capacity) {
            refusals += 1;
            if (refusals === 1) {
              if (options.mergeBy === "rule") commitMerge(kind);
              if (options.mergeBy === "finance") {
                pendingMerges.push({
                  distillationId: DistillationId.make("0190aaaa-0000-7000-8000-000000000001"),
                  kind,
                  entry: {},
                });
              }
            }
            return Effect.fail(new MemoryAtCapacity());
          }
          sent.push(`${payload.approve ? "approve" : "refuse"} ${subject.proposalId}`);
          if (payload.approve) live.set(kind, (live.get(kind) ?? 0) + 1);
          return Effect.void;
        }),
    },
  } as unknown as SimClient;
  return { client, sent, live, merges, refusals: () => refusals };
};

describe("reviewMemory (REQ-654, REQ-656)", () => {
  const proposals = [...proposalsOf("fuel", 26), ...proposalsOf("taxi", 3)];

  it.live("approves past capacity once, approves the merge awaiting finance, then stops at capacity minus 2", () =>
    Effect.gen(function* () {
      const double = memoryDouble({ proposals, capacity: 20, mergeBy: "finance" });
      const reviewed = yield* reviewMemory({ finance: double.client, wait: "5 seconds", pollEvery: "10 millis" });
      // taxi: 1 pending, 2 approved. fuel: 3 pending, 1 refused, 22 approved (20, the merge, then 2).
      expect(reviewed).toEqual({ approved: 24, refused: 1, pending: 4, merges: 1 });
      expect(memoryLine(reviewed)).toBe("seed memory approved 24 refused 1 pending 4 merges 1");
      expect(double.refusals()).toBe(1);
      expect(double.merges).toEqual([{ kind: "fuel" }]);
      expect(double.live.get("fuel")).toBe(3);
      expect(double.sent.filter((s) => s.startsWith("merge"))).toEqual(["merge true"]);
      // The refused approval is sent again right after the merge.
      const mergeAt = double.sent.indexOf("merge true");
      expect(double.sent[mergeAt + 1]).toBe(`approve ${idOf("fuel", 21)}`);
      expect(double.sent[mergeAt - 1]).toBe(`approve ${idOf("fuel", 20)}`);
      expect(double.sent).toContain(`refuse ${idOf("fuel", 0)}`);
    }),
  );

  it.live("waits for a merge the kernel rule reviews, and sends no merge review", () =>
    Effect.gen(function* () {
      const double = memoryDouble({ proposals, capacity: 20, mergeBy: "rule" });
      const reviewed = yield* reviewMemory({ finance: double.client, wait: "5 seconds", pollEvery: "10 millis" });
      expect(reviewed.merges).toBe(1);
      expect(double.sent.some((s) => s.startsWith("merge"))).toBe(false);
    }),
  );

  it.live("fails MergeNotCommitted when no merge commits within the wait", () =>
    Effect.gen(function* () {
      const double = memoryDouble({ proposals, capacity: 20, mergeBy: "never" });
      const exit = yield* reviewMemory({ finance: double.client, wait: "100 millis", pollEvery: "10 millis" }).pipe(
        Effect.exit,
      );
      const error = Exit.isFailure(exit) ? Exit.findErrorOption(exit) : undefined;
      expect(error?._tag === "Some" && error.value instanceof MergeNotCommitted).toBe(true);
    }),
  );

  it.live("never waits for a merge while the largest kind stays within capacity", () =>
    Effect.gen(function* () {
      const double = memoryDouble({ proposals: proposalsOf("fuel", 12), capacity: 20, mergeBy: "never" });
      const reviewed = yield* reviewMemory({ finance: double.client, wait: "100 millis", pollEvery: "10 millis" });
      expect(reviewed).toEqual({ approved: 10, refused: 1, pending: 1, merges: 0 });
      expect(double.refusals()).toBe(0);
    }),
  );

  it.live("reviews nothing when there is no proposal", () =>
    Effect.gen(function* () {
      const double = memoryDouble({ proposals: [], capacity: 20, mergeBy: "never" });
      expect(yield* reviewMemory({ finance: double.client, wait: "100 millis" })).toEqual({
        approved: 0,
        refused: 0,
        pending: 0,
        merges: 0,
      });
      expect(double.sent).toEqual([]);
    }),
  );
});
