/**
 * The evals export as a question's catalogue line (story 55, REQ-327, INV-24, INV-27), against a fresh database. An
 * evals world is appended through Record as the walk would: judged acceptances of two kinds under two student versions,
 * and one promotion with its final gate. Questions run on the in-memory engine with the Outbox behind a wrapper that
 * counts its `export` calls.
 *
 * The tests run in order on one database: the world, then the questions.
 */
import { assert, expect, layer } from "@effect/vitest";
import type { Principal } from "@kernel/domain/api/session";
import { BundleVersionId, PromotionId, type QuestionId } from "@kernel/domain/ids";
import type { EvalsExport, EvalsRow } from "@kernel/domain/messages/out/exports/evals";
import { Kind } from "@kernel/domain/vocabulary";
import { catalogueOf, runQuery } from "@kernel/kernel/outbox/catalogue";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import type { PackEvent } from "@kernel/kernel/record/projection";
import { Record } from "@kernel/kernel/record/Record";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { fixedQuery } from "@kernel/test-utils/scriptedProvider";
import { Effect } from "effect";
import { capturingProvider } from "../gateway/doubles.js";
import { principalOf } from "../inbox/support.js";
import { decidedJob, judge } from "../workflows/dayCloseSupport.js";
import { analystAnswers, answerOf, ask, questionEnv } from "../workflows/question/support.js";

const uuid7 = (): string => Bun.randomUUIDv7();

const operator = principalOf("operator");
const A = Kind.make("books/a");
const B = Kind.make("books/b");
const V1 = BundleVersionId.make(uuid7());
const V2 = BundleVersionId.make(uuid7());

const append = (event: { readonly [key: string]: unknown }, key?: { executionId: string; stepName: string }) =>
  Effect.gen(function* () {
    return yield* (yield* Record).append({ event: event as PackEvent, ...(key === undefined ? {} : { key }) });
  });

/** A job decided at the student level by `version` as the stub's acceptance, then judged. */
const judgedAcceptance = (kind: Kind, version: string, verdict: "yes" | "no") =>
  Effect.gen(function* () {
    const { jobId } = yield* decidedJob({ outcome: "no", level: "student", kind });
    yield* append({
      _tag: "LevelChosen",
      jobId,
      level: "student",
      earned: false,
      triggers: [],
      shadow: false,
      bundleVersionId: version,
    });
    yield* judge(jobId, verdict);
  });

const evals = (params?: unknown) =>
  Effect.gen(function* () {
    return (yield* (yield* Outbox).export("evals", operator, params)) as EvalsExport;
  });

/** The answer export of a question, as its operator asker reads it. */
const answerFor = (questionId: QuestionId, asker: Principal) =>
  Effect.gen(function* () {
    const exported = yield* (yield* Outbox).export("answer", asker, { questionId });
    if (exported.result._tag !== "Answered") return assert.fail("the question was refused");
    return exported.result;
  });

/** Rows as the answer carries them: the export's row, tagged, with `<version>:<kind>` as the row id. */
const rowsOf = (rows: ReadonlyArray<EvalsRow>) =>
  rows.map((row) => ({ _tag: "evals" as const, rowId: `${row.bundleVersionId}:${row.kind}`, row }));

layer(freshDatabaseLayer("evals_query_s55"), { timeout: 180_000 })(
  "The evals export as a question (story 55)",
  (it) => {
    it.effect("an evals world: two kinds under two versions, one promotion with its final gate", () => {
      const env = questionEnv();
      return Effect.gen(function* () {
        yield* judgedAcceptance(A, V1, "no");
        yield* judgedAcceptance(A, V1, "yes");
        yield* judgedAcceptance(B, V1, "no");
        yield* judgedAcceptance(A, V2, "no");
        const promotionId = PromotionId.make(uuid7());
        yield* append({ _tag: "PromotionRequested", promotionId, bundleVersionId: V2, by: operator.userId });
        yield* append(
          {
            _tag: "GateComputed",
            promotionId,
            missingResults: 0,
            kinds: [{ kind: A, countedErrors: 0, passed: false, notEnoughEvidence: true, misassignedGolden: 0 }],
          },
          { executionId: `promotion@1/${promotionId}`, stepName: "gate/final" },
        );
        const exported = yield* evals();
        assert.isAtLeast(exported.rows.length, 3);
        assert.lengthOf(exported.promotions, 1);
      }).pipe(Effect.provide(env.layer));
    });

    it.effect("REQ-327: an operator asks about the evals; the rows are the export's rows, under the asker", () => {
      const env = questionEnv();
      return Effect.gen(function* () {
        const { questionId, result } = yield* ask("What do the evals say?", operator);
        assert.strictEqual(result, "answered");
        const answer = yield* answerFor(questionId, operator);
        const rows = (yield* evals()).rows;
        assert.deepStrictEqual(answer.query, fixedQuery("evals"));
        assert.deepStrictEqual(answer.rows, rowsOf(rows.slice(Math.max(0, rows.length - 50))));
        assert.deepStrictEqual(answer.figures, [
          { name: "evals rows", value: { value: rows.length, label: "counted" } },
        ]);
        // INV-27: the bound is the export's, as sent.
        for (const [i, row] of rows.entries()) {
          assert.deepStrictEqual((answer.rows[i]?.row as EvalsRow | undefined)?.upperBound, row.upperBound);
        }
        // INV-24: fetched under the asker's own principal, through the evals export.
        for (const call of env.calls) assert.deepStrictEqual(call.principal, operator);
        assert.include(
          env.calls.map((call) => call.name),
          "evals",
        );
      }).pipe(Effect.provide(env.layer));
    });

    it.effect("REQ-327: the planned filters kind and bundleVersionId narrow the rows, in export order", () =>
      Effect.gen(function* () {
        const plans = [
          { filters: { kind: A }, keep: (row: EvalsRow) => row.kind === A },
          { filters: { bundleVersionId: V1 }, keep: (row: EvalsRow) => row.bundleVersionId === V1 },
          {
            filters: { kind: B, bundleVersionId: V1 },
            keep: (row: EvalsRow) => row.kind === B && row.bundleVersionId === V1,
          },
        ];
        for (const { filters, keep } of plans) {
          const planning = answerOf({ _tag: "evals", filters, rowCap: 500 });
          const interpreting = answerOf({ text: "The rows above.", citedRowIds: [] });
          const double = capturingProvider({ generateText: analystAnswers({ planning, interpreting }) });
          const env = questionEnv({ slot: double.slot });
          yield* Effect.gen(function* () {
            const { questionId, result } = yield* ask("Which kinds passed?", operator);
            assert.strictEqual(result, "answered");
            const answer = yield* answerFor(questionId, operator);
            const all = (yield* evals()).rows;
            const expected = all.filter(keep);
            assert.isAbove(expected.length, 0, JSON.stringify(filters));
            assert.isBelow(expected.length, all.length, JSON.stringify(filters));
            assert.deepStrictEqual(answer.rows, rowsOf(expected));
          }).pipe(Effect.provide(env.layer));
        }
      }),
    );

    it.effect(
      "REQ-327: the employee's and finance's catalogues hold no evals; their evals query fetches nothing",
      () => {
        const env = questionEnv();
        return Effect.gen(function* () {
          expect(catalogueOf("operator")).toContain("evals");
          for (const role of ["employee", "finance"] as const) {
            expect(catalogueOf(role)).not.toContain("evals");
            const refused = yield* Effect.flip(runQuery(fixedQuery("evals"), principalOf(role)));
            assert.strictEqual(refused._tag, "QuestionOutsideCatalogue", role);
          }
          assert.deepStrictEqual(env.calls, []);
        }).pipe(Effect.provide(env.layer));
      },
    );
  },
);
