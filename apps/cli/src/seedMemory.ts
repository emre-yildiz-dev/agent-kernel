/**
 * The seed's review of precedent proposals (story 108; REQ-654, REQ-655, REQ-656, REQ-657; INV-3, INV-11, INV-12,
 * INV-17). After the weak version is published (it pins the bootstrap's memory version, INV-12) and its promotion is
 * requested, the seed reviews the proposals the scripted teacher made, as the finance user, through the Inbox only, so
 * memory has versions, precedents, a refusal, pending proposals and one committed merge to show.
 *
 * - `reviewPlanOf` is pure: per kind, with the proposals ordered by proposal id (creation order), n proposals:
 *   - pending: 0 when n is 1, else `clamp(round(n / 10), 1, 3)`, the last ones;
 *   - one refusal in total: the first proposal of the kind with the most proposals, when that kind has 3 or more;
 *   - every other proposal is approved, up to a cap: `capacity` for every kind but the largest; the largest may go
 *     past capacity once and then approves at most `capacity - 2` more, so a second distillation never starts.
 *     Proposals over a cap stay pending.
 * - `reviewMemory` reads finance's `memory` export, plans, and sends one review at a time. An approval refused as
 *   `MemoryAtCapacity` has started the kind's distillation: it waits for that kind's merge to commit, approving a merge
 *   that awaits a person's review, then sends the refused approval again. No merge in time is `MergeNotCommitted`.
 *
 * It imports neither `@kernel/kernel` nor `@kernel/agents`, and writes no table: the principal is the session's.
 */
import type { ProposalId } from "@kernel/domain/ids";
import type { MemoryExport } from "@kernel/domain/messages/out/exports/memory";
import type { SimClient } from "@kernel/sim/sender/client";
import { narrow } from "@kernel/sim/sender/send";
import { Clock, Duration, Effect, Schema } from "effect";

/** The largest kind's merge was not committed within the wait. */
export class MergeNotCommitted extends Schema.TaggedError<MergeNotCommitted>()("MergeNotCommitted", {}) {}

/** A proposal as the plan reads it. */
export interface PlannedProposal {
  readonly proposalId: ProposalId;
  readonly kind: string;
}

/** What the seed does with one kind's proposals, each list in proposal-id order. */
export interface KindPlan {
  readonly kind: string;
  /** Approved in this order. For the largest kind, those after the first `capacity` come after its merge. */
  readonly approve: ReadonlyArray<ProposalId>;
  readonly refuse: ReadonlyArray<ProposalId>;
  readonly pending: ReadonlyArray<ProposalId>;
  /** The kind with the most proposals: the only one that may go past capacity. */
  readonly largest: boolean;
}

/** Proposals left pending in a kind of `n`. */
export const pendingCountOf = (n: number): number => (n <= 1 ? 0 : Math.min(3, Math.max(1, Math.round(n / 10))));

/** The plan per kind: other kinds by name, the largest kind last. Pure. */
export const reviewPlanOf = (proposals: ReadonlyArray<PlannedProposal>, capacity: number): ReadonlyArray<KindPlan> => {
  const byKind = new Map<string, Array<ProposalId>>();
  for (const proposal of proposals) {
    const ids = byKind.get(proposal.kind) ?? [];
    ids.push(proposal.proposalId);
    byKind.set(proposal.kind, ids);
  }
  const kinds = [...byKind.entries()].map(([kind, ids]) => ({ kind, ids: [...ids].sort() }));
  // The largest kind: the most proposals, ties broken by the kind's name.
  const largest = [...kinds].sort((a, b) => b.ids.length - a.ids.length || (a.kind < b.kind ? -1 : 1))[0]?.kind;
  const ordered = [
    ...kinds.filter((k) => k.kind !== largest).sort((a, b) => (a.kind < b.kind ? -1 : 1)),
    ...kinds.filter((k) => k.kind === largest),
  ];
  return ordered.map(({ kind, ids }): KindPlan => {
    const isLargest = kind === largest;
    const tail = pendingCountOf(ids.length);
    const head = ids.slice(0, ids.length - tail);
    const refuse = isLargest && ids.length >= 3 ? head.slice(0, 1) : [];
    const approvable = head.slice(refuse.length);
    const cap = isLargest ? capacity + Math.max(0, capacity - 2) : capacity;
    const cut = Math.max(0, cap);
    return {
      kind,
      approve: approvable.slice(0, cut),
      refuse,
      pending: [...approvable.slice(cut), ...ids.slice(ids.length - tail)],
      largest: isLargest,
    };
  });
};

/** What the review did, counted. */
export interface MemoryReviewed {
  readonly approved: number;
  readonly refused: number;
  readonly pending: number;
  readonly merges: number;
}

/** `seed memory approved <a> refused <r> pending <p> merges <m>`. */
export const memoryLine = (reviewed: MemoryReviewed): string =>
  `seed memory approved ${reviewed.approved} refused ${reviewed.refused} pending ${reviewed.pending} merges ${reviewed.merges}`;

const mergesOf = (memory: MemoryExport, kind: string): number => memory.merges.filter((m) => m.kind === kind).length;

/**
 * Reviews the proposals finance may see, as planned. **Requires:** nothing but the signed-in finance client; every
 * wait is bounded by `wait`, and the export is read every `pollEvery` while a merge is awaited.
 */
export const reviewMemory = (options: {
  readonly finance: SimClient;
  readonly wait: Duration.Input;
  readonly pollEvery?: Duration.Input;
}) =>
  Effect.gen(function* () {
    const { finance } = options;
    const pollEvery = options.pollEvery ?? Duration.seconds(2);
    const read = narrow(finance.recordExport.memory({ query: {} }));
    const memory = yield* read;
    const capacity = memory.capacity[0]?.limit.value;
    if (capacity === undefined || memory.proposals.length === 0) {
      return { approved: 0, refused: 0, pending: memory.proposals.length, merges: 0 } satisfies MemoryReviewed;
    }
    const plan = reviewPlanOf(memory.proposals, capacity);

    const review = (proposalId: ProposalId, approve: boolean) =>
      narrow(
        finance.inbox.humanVerdict({
          payload: { _tag: "Review", subject: { _tag: "Precedent", proposalId }, approve },
        }),
      );

    /** Waits until `kind` has more committed merges than `before`; approves its merge if it awaits a person. */
    const awaitMerge = (kind: string, before: number) =>
      Effect.gen(function* () {
        const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(options.wait);
        const reviewed = new Set<string>();
        while (true) {
          const now = yield* read;
          if (mergesOf(now, kind) > before) return;
          for (const pending of now.pendingMerges) {
            if (pending.kind !== kind || reviewed.has(pending.distillationId)) continue;
            reviewed.add(pending.distillationId);
            yield* narrow(
              finance.inbox.humanVerdict({
                payload: {
                  _tag: "Review",
                  subject: { _tag: "Merge", distillationId: pending.distillationId },
                  approve: true,
                },
              }),
            ).pipe(Effect.catchTag("MergeNotAwaitingReview", () => Effect.void));
          }
          if ((yield* Clock.currentTimeMillis) >= deadline) return yield* new MergeNotCommitted();
          yield* Effect.sleep(pollEvery);
        }
      });

    let approved = 0;
    let refused = 0;
    let pending = 0;
    let merges = 0;
    for (const kindPlan of plan) {
      const mergesBefore = mergesOf(memory, kindPlan.kind);
      let merged = false;
      for (const proposalId of kindPlan.refuse) {
        yield* review(proposalId, false);
        refused += 1;
      }
      for (const proposalId of kindPlan.approve) {
        const done = yield* review(proposalId, true).pipe(
          Effect.as(true),
          // Only the largest kind may pass capacity, and only once: anywhere else the refusal stands.
          Effect.catchTag("MemoryAtCapacity", (error) =>
            kindPlan.largest && !merged ? Effect.succeed(false) : Effect.fail(error),
          ),
        );
        if (!done) {
          yield* awaitMerge(kindPlan.kind, mergesBefore);
          merged = true;
          merges += 1;
          yield* review(proposalId, true);
        }
        approved += 1;
      }
      pending += kindPlan.pending.length;
    }
    return { approved, refused, pending, merges } satisfies MemoryReviewed;
  });
