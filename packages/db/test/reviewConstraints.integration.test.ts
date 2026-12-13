import { randomUUID } from "node:crypto";
import { assert, layer } from "@effect/vitest";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { Cause, Effect, Exit } from "effect";
import { SqlClient } from "effect/sql/SqlClient";

/**
 * REQ-038 to REQ-042 (INV-11, INV-12, INV-13, INV-17): PostgreSQL itself refuses a self-review, a precedent, merge or
 * promotion without an approving review of its own subject, a self-confirmation, an unknown role, and a bundle version
 * that pins a missing memory version. Each refused row stands beside a control row that differs in one value and is
 * accepted.
 *
 * Plain SQL only: no schema module is imported, so the test reads what the migration created.
 */

const sqlStatePattern = /^[0-9A-Z]{5}$/;

/**
 * The SQLSTATE and the constraint name an error carries, searched along its `reason` and `cause` chain as
 * `sqlStateOf` does. A NOT NULL violation names no constraint.
 */
const refusalOf = (error: unknown): string => {
  const seen = new Set<unknown>();
  let queue: Array<unknown> = [error];
  while (queue.length > 0) {
    const next: Array<unknown> = [];
    for (const value of queue) {
      if (typeof value !== "object" || value === null || seen.has(value)) continue;
      seen.add(value);
      if (Cause.isCause(value)) {
        next.push(Cause.squash(value));
        continue;
      }
      const record = value as { code?: unknown; constraint?: unknown; reason?: unknown; cause?: unknown };
      if (typeof record.code === "string" && sqlStatePattern.test(record.code)) {
        return typeof record.constraint === "string" ? `${record.code} ${record.constraint}` : record.code;
      }
      next.push(record.reason, record.cause);
    }
    queue = next;
  }
  return "no-sqlstate";
};

/** Runs one statement and returns `"ok"`, or the SQLSTATE and constraint name that refused it. */
const outcome = (statement: string, params: ReadonlyArray<unknown> = []) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const exit = yield* Effect.exit(sql.unsafe(statement, params));
    return Exit.isSuccess(exit) ? "ok" : refusalOf(Cause.squash(exit.cause));
  });

/** Runs every case in order and returns `label -> outcome`, for one assertion. */
const runCases = (cases: ReadonlyArray<{ label: string; statement: string; params: ReadonlyArray<unknown> }>) =>
  Effect.gen(function* () {
    const outcomes: Record<string, string> = {};
    for (const item of cases) outcomes[item.label] = yield* outcome(item.statement, item.params);
    return outcomes;
  });

const user = () => `user:${randomUUID()}`;
const run = () => `run:${randomUUID()}`;

let lastNumber = 0;
/** A version number no other row of this file holds. */
const nextNumber = () => ++lastNumber;

/** Inserts a row the cases need, failing the test if it is refused. */
const given = (statement: string, params: ReadonlyArray<unknown>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe(statement, params);
  });

const insertReview = `INSERT INTO memory.reviews (id, subject, subject_id, producer, reviewer, approve)
  VALUES ($1, $2, $3, $4, $5, $6)`;

/** A review of `subject`/`subjectId` by a second person, approving or rejecting. Returns its id. */
const givenReview = (subject: string, subjectId: string, approve: boolean) =>
  Effect.gen(function* () {
    const id = randomUUID();
    yield* given(insertReview, [id, subject, subjectId, run(), user(), approve]);
    return id;
  });

const givenMemoryVersion = Effect.gen(function* () {
  const id = randomUUID();
  yield* given(`INSERT INTO memory.versions (id, number, working_day) VALUES ($1, $2, 1)`, [id, nextNumber()]);
  return id;
});

const insertChange = `INSERT INTO settings.operator_changes (id, setting, value, proposer, why, loosens, working_day)
  VALUES ($1, 'teacher-model', '{"v":1}', $2, 'a reason', false, 1)`;

const givenChange = (proposer: string) =>
  Effect.gen(function* () {
    const id = randomUUID();
    yield* given(insertChange, [id, proposer]);
    return id;
  });

const otherKind = { precedent: "merge", merge: "precedent", promotion: "merge" } as const;

/**
 * The four refusals and the control of REQ-039 for one subject, each with its own review: no review, a rejecting
 * review, an approving review of another subject id, and an approving review of the same id under another subject
 * kind. Returns the cases and the approving review's id.
 */
const reviewedCases = (
  subject: "precedent" | "merge" | "promotion",
  insert: (reviewId: string | null) => { statement: string; params: ReadonlyArray<unknown> },
  subjectId: string,
) =>
  Effect.gen(function* () {
    const rejecting = yield* givenReview(subject, subjectId, false);
    const ofAnother = yield* givenReview(subject, randomUUID(), true);
    const ofAnotherKind = yield* givenReview(otherKind[subject], subjectId, true);
    const approving = yield* givenReview(subject, subjectId, true);
    const cases = [
      { label: `${subject}: no review`, ...insert(null) },
      { label: `${subject}: rejecting review`, ...insert(rejecting) },
      { label: `${subject}: approving review of another subject`, ...insert(ofAnother) },
      { label: `${subject}: approving review of its id as another kind`, ...insert(ofAnotherKind) },
      { label: `${subject}: control, approving review of its own subject`, ...insert(approving) },
    ];
    return { cases, approving };
  });

layer(freshDatabaseLayer("review_constraints"), { timeout: 60_000 })("review constraints", (it) => {
  it.effect("REQ-038, INV-11: refuses a self-review and a reviewer that is a run or not in canonical form", () =>
    Effect.gen(function* () {
      const u1 = user();
      const u2 = user();
      const review = (producer: string, reviewer: string) => ({
        statement: insertReview,
        params: [randomUUID(), "precedent", randomUUID(), producer, reviewer, true],
      });
      const outcomes = yield* runCases([
        { label: "self-review", ...review(u1, u1) },
        { label: "control: another person reviews", ...review(u1, u2) },
        { label: "reviewer is a run", ...review(u1, run()) },
        { label: "reviewer in upper case", ...review(u1, u2.replace("user:", "USER:")) },
        { label: "control: a named rule reviews", ...review(run(), "rule:citation-check") },
      ]);
      assert.deepStrictEqual(outcomes, {
        "self-review": "23514 reviews_reviewer_is_not_producer",
        "control: another person reviews": "ok",
        "reviewer is a run": "23514 reviews_reviewer_party",
        "reviewer in upper case": "23514 reviews_reviewer_party",
        "control: a named rule reviews": "ok",
      });
    }),
  );

  it.effect("REQ-039: refuses a precedent, a merge or a promotion without an approving review of its subject", () =>
    Effect.gen(function* () {
      const versionId = yield* givenMemoryVersion;

      const proposalId = randomUUID();
      const { cases: precedents } = yield* reviewedCases(
        "precedent",
        (reviewId) => ({
          statement: `INSERT INTO memory.precedents (id, kind, content, version_id, review_id, review_subject, source_id)
            VALUES ($1, 'k', '{}', $2, $3, 'precedent', $4)`,
          params: [randomUUID(), versionId, reviewId, proposalId],
        }),
        proposalId,
      );

      const mergeId = randomUUID();
      const { cases: merges, approving: mergeReviewId } = yield* reviewedCases(
        "merge",
        (reviewId) => ({
          statement: `INSERT INTO memory.merges (id, kind, version_id, review_id) VALUES ($1, 'k', $2, $3)`,
          params: [mergeId, versionId, reviewId],
        }),
        mergeId,
      );

      const changeId = yield* givenChange("bootstrap");
      const bundleVersionId = randomUUID();
      yield* given(
        `INSERT INTO settings.bundle_versions (id, number, memory_version_id, change_id, content)
         VALUES ($1, $2, $3, $4, '{}')`,
        [bundleVersionId, nextNumber(), versionId, changeId],
      );
      const promotionId = randomUUID();
      const { cases: promotions } = yield* reviewedCases(
        "promotion",
        (reviewId) => ({
          statement: `INSERT INTO settings.promotions (id, bundle_version_id, kinds, review_id)
            VALUES ($1, $2, ARRAY['k'], $3)`,
          params: [promotionId, bundleVersionId, reviewId],
        }),
        promotionId,
      );

      // A merged entry: a precedent whose source is the merge, approved through the merge's own review.
      const precedentReviewOfMerge = yield* givenReview("precedent", mergeId, true);
      const mergedEntry = (reviewId: string) => ({
        statement: `INSERT INTO memory.precedents (id, kind, content, version_id, review_id, review_subject, source_id)
          VALUES ($1, 'k', '{}', $2, $3, 'merge', $4)`,
        params: [randomUUID(), versionId, reviewId, mergeId],
      });
      const mergedEntries = [
        { label: "merged entry: a precedent review of the merge id", ...mergedEntry(precedentReviewOfMerge) },
        { label: "merged entry: control, the merge's approving review", ...mergedEntry(mergeReviewId) },
      ];

      const outcomes = yield* runCases([...precedents, ...merges, ...promotions, ...mergedEntries]);
      const expected: Record<string, string> = {};
      for (const [subject, constraint] of [
        ["precedent", "precedents_approving_review_fk"],
        ["merge", "merges_approving_review_fk"],
        ["promotion", "promotions_approving_review_fk"],
      ]) {
        expected[`${subject}: no review`] = "23502";
        expected[`${subject}: rejecting review`] = `23503 ${constraint}`;
        expected[`${subject}: approving review of another subject`] = `23503 ${constraint}`;
        expected[`${subject}: approving review of its id as another kind`] = `23503 ${constraint}`;
        expected[`${subject}: control, approving review of its own subject`] = "ok";
      }
      expected["merged entry: a precedent review of the merge id"] = "23503 precedents_approving_review_fk";
      expected["merged entry: control, the merge's approving review"] = "ok";
      assert.deepStrictEqual(outcomes, expected);
    }),
  );

  it.effect("REQ-040: refuses a confirmation by the change's proposer, and a false copy of the proposer", () =>
    Effect.gen(function* () {
      const u1 = user();
      const u2 = user();
      const changeId = yield* givenChange(u1);
      const confirmation = (proposer: string, confirmer: string) => ({
        statement: `INSERT INTO settings.confirmations (change_id, proposer, confirmer, why) VALUES ($1, $2, $3, 'ok')`,
        params: [changeId, proposer, confirmer],
      });
      const outcomes = yield* runCases([
        { label: "self-confirmation", ...confirmation(u1, u1) },
        { label: "false proposer copy", ...confirmation(u2, u1) },
        { label: "control: a second person confirms", ...confirmation(u1, u2) },
      ]);
      assert.deepStrictEqual(outcomes, {
        "self-confirmation": "23514 confirmations_confirmer_is_not_proposer",
        "false proposer copy": "23503 confirmations_change_proposer_fk",
        "control: a second person confirms": "ok",
      });
    }),
  );

  it.effect("REQ-041: refuses a role other than employee, finance or operator", () =>
    Effect.gen(function* () {
      const userRow = (role: string) => ({
        statement: `INSERT INTO auth.users (id, name, role, password_hash) VALUES ($1, $2, $3, 'hash')`,
        params: [randomUUID(), `name-${randomUUID()}`, role],
      });
      const outcomes = yield* runCases(
        ["admin", "employee", "finance", "operator"].map((role) => ({ label: role, ...userRow(role) })),
      );
      assert.deepStrictEqual(outcomes, {
        admin: "23514 users_role",
        employee: "ok",
        finance: "ok",
        operator: "ok",
      });
    }),
  );

  it.effect("REQ-042: refuses a bundle version that pins a missing memory version", () =>
    Effect.gen(function* () {
      const versionId = yield* givenMemoryVersion;
      const changeId = yield* givenChange("bootstrap");
      const bundleVersion = (memoryVersionId: string) => ({
        statement: `INSERT INTO settings.bundle_versions (id, number, memory_version_id, change_id, content)
          VALUES ($1, $2, $3, $4, '{}')`,
        params: [randomUUID(), nextNumber(), memoryVersionId, changeId],
      });
      const outcomes = yield* runCases([
        { label: "missing memory version", ...bundleVersion(randomUUID()) },
        { label: "control: an existing memory version", ...bundleVersion(versionId) },
      ]);
      assert.deepStrictEqual(outcomes, {
        "missing memory version": "23503 bundle_versions_memory_version_fk",
        "control: an existing memory version": "ok",
      });
    }),
  );
});
