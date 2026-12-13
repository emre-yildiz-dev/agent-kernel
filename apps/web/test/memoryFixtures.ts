/**
 * `memory` exports as the server encodes them (story 61): two kinds against a capacity of 20 (one at capacity), two
 * live precedents, two memory versions, a committed merge with its archived originals, one proposal waiting, and for
 * the operator's run read an analyst's handed input. Checked against the domain's own Schema in `memory.play.test.ts`.
 */

export const KIND_MEAL = "meal/500-to-5000/4.2";
export const KIND_GIFT = "gift/up-to-1000/4.6";

export const PRECEDENT_A = "01a26cee-76f6-7155-8ce3-4ab4aa32b001";
export const PRECEDENT_B = "01a26cee-76f6-7155-8ce3-4ab4aa32b002";
export const ORIGINAL_A = "01a26cee-76f6-7155-8ce3-4ab4aa32b003";
export const ORIGINAL_B = "01a26cee-76f6-7155-8ce3-4ab4aa32b004";
export const MERGE = "01a26cee-76f6-7155-8ce3-4ab4aa32c001";
export const VERSION_1 = "01a26cee-76f6-7155-8ce3-4ab4aa32d001";
export const VERSION_2 = "01a26cee-76f6-7155-8ce3-4ab4aa32d002";
export const PROPOSAL_A = "01a26cee-76f6-7155-8ce3-4ab4aa32e001";
export const PROPOSAL_B = "01a26cee-76f6-7155-8ce3-4ab4aa32e002";
export const RUN = "01a26cee-76f6-7155-8ce3-4ab4aa32f001";
export const PRODUCER_RUN = "01a26cee-76f6-7155-8ce3-4ab4aa32f002";
export const REVIEWER = "01a26cee-76f6-7155-8ce3-4ab4aa32f003";
export const REVIEW_A = "01a26cee-76f6-7155-8ce3-4ab4aa32f004";
export const REVIEW_B = "01a26cee-76f6-7155-8ce3-4ab4aa32f005";
export const QUESTION = "01a26cee-76f6-7155-8ce3-4ab4aa32f006";

const counted = (value: number) => ({ value, label: "counted" });

export const precedentA = {
  precedentId: PRECEDENT_A,
  kind: KIND_MEAL,
  memoryVersionId: VERSION_1,
  precedent: { policyRef: "4.2", ruling: "A meal receipt that lists alcohol is rejected as a whole." },
  review: {
    reviewId: REVIEW_A,
    producer: { _tag: "Run", runId: PRODUCER_RUN },
    reviewer: { _tag: "User", userId: REVIEWER },
  },
};

export const precedentB = {
  precedentId: PRECEDENT_B,
  kind: KIND_MEAL,
  memoryVersionId: VERSION_2,
  precedent: { policyRef: "4.2", ruling: "Breakfast on a travel day is a business meal." },
  review: {
    reviewId: REVIEW_B,
    producer: { _tag: "Run", runId: PRODUCER_RUN },
    reviewer: { _tag: "Rule", rule: "citation-check" },
  },
};

export const proposalA = {
  proposalId: PROPOSAL_A,
  kind: KIND_MEAL,
  precedent: { policyRef: "4.2", ruling: "A meal delivered to the office for a client meeting is a business meal." },
};

export const proposalB = {
  proposalId: PROPOSAL_B,
  kind: KIND_GIFT,
  precedent: { policyRef: "4.6", ruling: "A gift is acceptable when the note names the client who received it." },
};

/** The export, with `overrides` for its top-level keys. */
export const memoryJson = (overrides: { readonly [key: string]: unknown } = {}) => ({
  _tag: "memory",
  precedents: [precedentA, precedentB],
  capacity: [
    { kind: KIND_MEAL, used: counted(3), limit: counted(20) },
    { kind: KIND_GIFT, used: counted(20), limit: counted(20) },
  ],
  versions: [
    { memoryVersionId: VERSION_1, number: counted(1), at: "2026-12-01T16:20:00.000Z" },
    { memoryVersionId: VERSION_2, number: counted(2), at: "2026-12-02T09:48:00.000Z" },
  ],
  merges: [
    {
      distillationId: MERGE,
      memoryVersionId: VERSION_2,
      kind: KIND_MEAL,
      review: {
        reviewId: "01a26cee-76f6-7155-8ce3-4ab4aa32f007",
        producer: { _tag: "Run", runId: PRODUCER_RUN },
        reviewer: { _tag: "Rule", rule: "replay-unchanged" },
      },
      replay: { cases: counted(2), changedCases: counted(0) },
      entry: { statements: [{ text: "A service charge is part of the meal.", sourceIds: [ORIGINAL_A, ORIGINAL_B] }] },
    },
  ],
  pendingMerges: [],
  proposals: [proposalA],
  archive: [
    {
      precedentId: ORIGINAL_A,
      kind: KIND_MEAL,
      precedent: { policyRef: "4.2", ruling: "A service charge printed on the receipt is part of the meal." },
      mergeId: MERGE,
      memoryVersionId: VERSION_1,
    },
    {
      precedentId: ORIGINAL_B,
      kind: KIND_MEAL,
      precedent: { policyRef: "4.2", ruling: "A tip printed on the receipt is part of the meal." },
      mergeId: MERGE,
      memoryVersionId: VERSION_1,
    },
  ],
  ...overrides,
});

/** The operator's read naming `RUN`: the same export with the analyst's handed input. */
export const memoryWithRunJson = () =>
  memoryJson({
    handedInput: {
      identity: "analyst",
      input: { _tag: "Planning", questionId: QUESTION, exports: ["jobs", "trace", "memory"], budgetLimit: 50_000 },
    },
  });

export const emptyMemoryJson = () =>
  memoryJson({ precedents: [], capacity: [], versions: [], merges: [], proposals: [], archive: [] });
