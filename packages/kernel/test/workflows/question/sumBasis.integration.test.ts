/**
 * A money Sum names its price lists and its bases (story 101, REQ-595, INV-9, INV-20): an operator asks "What was the
 * total energy?" over one billed job, priced from list A, and one list-price-equivalent job, priced from list B (an
 * OpenCode-Go-style subscription entry). The recorded answer and the answer export carry the same figure: still
 * `converted`, its two price-list versions and both bases.
 *
 * Decided jobs with priced live calls are appended as the walk would. The file has its own database.
 */
import { assert, expect, layer } from "@effect/vitest";
import { AnswerRecorded } from "@kernel/domain/events/question";
import { CallId, type JobId, PriceListVersionId, RunId, type UserId } from "@kernel/domain/ids";
import type { EnergyExport } from "@kernel/domain/messages/out/exports/energy";
import type { Money } from "@kernel/domain/numbers";
import type { Level } from "@kernel/domain/vocabulary";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { Record } from "@kernel/kernel/record/Record";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubModels } from "@kernel/test-utils/stubPack";
import { Effect, Schema } from "effect";
import { principalOf } from "../../inbox/support.js";
import { pricesFor } from "../support.js";
import { ask, eventsOfQuestion, ofType, questionEnv, seedJob } from "./support.js";

/** The scripted plan of "What was the total energy?": every recorded working day from the seed day 0. */
const SUM = { _tag: "energy", filters: { fromDay: 0 }, aggregate: { _tag: "Sum", field: "microUsd" }, rowCap: 50 };

/** A billed price list and a list-price-equivalent one. */
const LIST_A = PriceListVersionId.make("01937a00-0000-7000-8000-0000000101a1");
const LIST_B = PriceListVersionId.make("01937a00-0000-7000-8000-0000000101b2");

/** A job of `submitter` with one live call costing `cost` and a decision at `level`, appended as the walk would. */
const seedDecidedJob = (submitter: UserId, cost: Money, level: Level) =>
  Effect.gen(function* () {
    const record = yield* Record;
    const jobId: JobId = yield* seedJob(submitter);
    const callId = CallId.make(Bun.randomUUIDv7());
    yield* record.append({
      jobId,
      event: {
        _tag: "ModelCallStarted",
        callId,
        subject: { _tag: "Job", jobId },
        step: `decide/${level}`,
        purpose: "live",
        model: stubModels.teacher,
        scoring: false,
      } as never,
    });
    yield* record.append({
      jobId,
      event: {
        _tag: "ModelCallMetered",
        callId,
        purpose: "live",
        inputTokens: { value: 1, label: "reported", source: "provider" },
        outputTokens: { value: 1, label: "reported", source: "provider" },
        cost,
        providerReported: true,
      } as never,
    });
    yield* record.append({
      event: {
        _tag: "DecisionIssued",
        jobId,
        outcome: "yes",
        reason: "Rule r1 covers books.",
        provisional: true,
        by: { _tag: "Run", runId: RunId.make(Bun.randomUUIDv7()), level },
      } as never,
    });
    return jobId;
  });

const decodeAnswered = Schema.decodeUnknownSync(Schema.toCodecJson(AnswerRecorded));

layer(freshDatabaseLayer("question_s101_sum_basis"), { timeout: 180_000 })("a money Sum's basis (story 101)", (it) => {
  it.effect("REQ-595: a Sum over billed and list-price-equivalent energy names both versions and both bases", () => {
    const env = questionEnv({ prices: pricesFor(stubModels.analyst.modelId) });
    return Effect.gen(function* () {
      const employee = principalOf("employee");
      const operator = principalOf("operator");
      yield* seedDecidedJob(
        employee.userId,
        { microUsd: 7_000, label: "converted", priceListVersionId: LIST_A },
        "teacher",
      );
      yield* seedDecidedJob(
        employee.userId,
        { microUsd: 5_000, label: "converted", priceListVersionId: LIST_B, basis: "list-price equivalent" },
        "student",
      );

      // The energy export's rows, as the kernel adds them: one billed row of list A, one notional row of list B.
      const outbox = yield* Outbox;
      const exported = (yield* outbox.export("energy", operator, { fromDay: 0 })) as EnergyExport;
      const byLevel = new Map(exported.perDecision.map((row) => [row.level, row.energy]));
      expect(byLevel.get("teacher")).toEqual({ microUsd: 7_000, label: "converted", priceListVersionId: LIST_A });
      expect(byLevel.get("student")).toEqual({
        microUsd: 5_000,
        label: "converted",
        priceListVersionId: LIST_B,
        basis: "list-price equivalent",
      });

      const { questionId, result } = yield* ask("What was the total energy?", operator);
      assert.strictEqual(result, "answered");
      const answered = ofType(yield* eventsOfQuestion(questionId), "AnswerRecorded");
      assert.strictEqual(answered.length, 1);
      const recorded = decodeAnswered(answered[0]);
      expect(recorded.query).toEqual(SUM);
      expect(recorded.figures).toHaveLength(1);
      const [figure] = recorded.figures;
      // INV-9: still `converted`, no fifth label; each version and each basis the sum covers.
      expect(figure?.name).toBe("microUsd");
      expect(figure?.value).toEqual({ value: 12_000, label: "converted" });
      expect([...(figure?.priceListVersionIds ?? [])].sort()).toEqual([LIST_A, LIST_B].sort());
      expect(figure?.bases).toEqual(["billed", "list-price equivalent"]);

      // The answer export sends the recorded figure as it is.
      const answer = yield* outbox.export("answer", operator, { questionId });
      if (answer.result._tag !== "Answered") return assert.fail("the answer was refused");
      expect(answer.result.figures).toEqual(recorded.figures);
    }).pipe(Effect.provide(env.layer));
  });

  it.effect("REQ-595: an energy row already mixed (one level, both bases) gives a figure with both bases", () => {
    const env = questionEnv({ prices: pricesFor(stubModels.analyst.modelId) });
    return Effect.gen(function* () {
      const employee = principalOf("employee");
      const operator = principalOf("operator");
      // Both jobs at the teacher level, on one day: the export adds them into one row.
      yield* seedDecidedJob(
        employee.userId,
        { microUsd: 300, label: "converted", priceListVersionId: LIST_A },
        "teacher",
      );
      yield* seedDecidedJob(
        employee.userId,
        { microUsd: 500, label: "converted", priceListVersionId: LIST_B, basis: "list-price equivalent" },
        "teacher",
      );
      const outbox = yield* Outbox;
      const exported = (yield* outbox.export("energy", operator, { fromDay: 0 })) as EnergyExport;
      const mixed = exported.perDecision.filter((row) => row.energy.basis === "includes list-price equivalent");
      expect(mixed.length).toBeGreaterThan(0);

      const { questionId, result } = yield* ask("What was the total energy?", operator);
      assert.strictEqual(result, "answered");
      const [recorded] = ofType(yield* eventsOfQuestion(questionId), "AnswerRecorded").map((event) =>
        decodeAnswered(event),
      );
      const [figure] = recorded?.figures ?? [];
      expect(figure?.value.label).toBe("converted");
      expect(new Set(figure?.priceListVersionIds)).toEqual(new Set([LIST_A, LIST_B]));
      expect(figure?.bases).toEqual(["billed", "list-price equivalent"]);
    }).pipe(Effect.provide(env.layer));
  });
});
