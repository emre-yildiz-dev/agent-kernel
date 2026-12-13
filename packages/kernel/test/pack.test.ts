import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import type { DomainPack } from "@kernel/domain/pack";
import { makeDomainPack, type outcomeOf } from "@kernel/domain/pack";
import { Pack, packLayer, packOf } from "@kernel/kernel/pack";
import { stubPack } from "@kernel/test-utils/stubPack";
import { Effect, Exit, Schema } from "effect";

describe("the pack service (REQ-369)", () => {
  it.effect("yields the stub pack, and a Schema read through it is the stub's", () =>
    Effect.gen(function* () {
      const pack = yield* packOf<typeof stubPack>();
      expect(pack).toBe(stubPack);
      expect(pack.schemas.policy).toBe(stubPack.schemas.policy);
      expect(yield* Pack).toBe(stubPack);
      const policy = Schema.decodeUnknownExit(pack.schemas.policy)({ rules: [{ id: "r2", topic: "maps" }] });
      expect(Exit.isSuccess(policy)).toBe(true);
      expect(Exit.isSuccess(Schema.decodeUnknownExit(pack.schemas.policy)({ rules: [] }))).toBe(false);
      expectTypeOf(pack.schemas.policy).toEqualTypeOf<typeof stubPack.schemas.policy>();
      expectTypeOf<(typeof pack.schemas.policy)["Type"]>().not.toBeAny();
      expectTypeOf<(typeof pack.schemas.policy)["Type"]["rules"][number]["topic"]>().toEqualTypeOf<string>();
      expectTypeOf<ReturnType<typeof outcomeOf<typeof pack>>["Type"]>().toEqualTypeOf<"yes" | "no">();
      expectTypeOf(pack.outcomes[0]).toEqualTypeOf<"yes" | "no">();
    }).pipe(Effect.provide(packLayer(stubPack))),
  );
});

describe("the stub pack (REQ-370)", () => {
  it("satisfies the interface, with neutral names", () => {
    const pack: DomainPack = stubPack;
    expect(pack.name).toBe("stub");
    expect(pack.schemas.extraction.name).toBe("reader");
    expect(pack.schemas.decision.name).toBe("chooser");
  });

  it("counts a wrong refusal, not an issued-positive judged-negative error", () => {
    expect(stubPack.countedError).toEqual({ issued: "no", judged: "yes" });
    expect(stubPack.countedError).not.toEqual({ issued: stubPack.outcomes[0], judged: stubPack.outcomes[1] });
  });

  it("has functions a test can drive: the kind function, two checks, one trigger", () => {
    const policy = stubPack.defaults.policy;
    const values = stubPack.defaults.bundleValues;
    expect(stubPack.deriveKind({ fields: { topic: "books", size: 2 }, policy, category: "plain" })).toEqual({
      kind: "plain/r1",
      basis: { category: "plain", rule: "r1" },
    });
    expect(stubPack.deriveKind({ fields: { topic: "maps", size: 2 }, policy, category: "plain" })).toEqual({
      basis: { category: "plain" },
    });
    const proposal = { outcome: "yes" as const, ruleId: "r1", reason: "A rule says so.", confidence: 0.7 };
    expect(stubPack.reasonCheck({ fields: { topic: "books", size: 2 }, policy, proposal })).toEqual({
      checks: [
        { check: "rule-exists", passed: true },
        { check: "topic-matches", passed: true },
      ],
      passed: true,
    });
    expect(stubPack.reasonCheck({ fields: { topic: "maps", size: 2 }, policy, proposal }).passed).toBe(false);
    expect(
      stubPack.fireTriggers({ fields: { topic: "books", size: 11 }, values, policy, seen: true, policyNewer: false }),
    ).toEqual(["over-limit"]);
    expect(
      stubPack.fireTriggers({ fields: { topic: "books", size: 10 }, values, policy, seen: true, policyNewer: false }),
    ).toEqual([]);
    expect(stubPack.scoredValues({ topic: "books", size: 2 })).toEqual([
      { field: "topic", text: "books", statement: "The item's topic is books, in any spelling." },
      { field: "size", text: "2 units", statement: "The item's size is 2 units, in any form." },
    ]);
    expect(
      stubPack.fieldCheck({
        scores: [
          { field: "topic", probability: 0.95 },
          { field: "size", probability: 0.89 },
        ],
        values,
      }),
    ).toEqual({ threshold: 0.9, passed: false });
  });

  it("drops the examples at the teacher level", () => {
    const input = stubPack.decisionInput({
      jobId: Schema.decodeSync(stubPack.schemas.decision.input.fields.jobId)("01937a00-0000-7000-8000-000000000010"),
      fields: { topic: "books", size: 2 },
      policyVersionId: Schema.decodeSync(stubPack.schemas.decision.input.fields.policyVersionId)(
        "01937a00-0000-7000-8000-000000000011",
      ),
      policy: stubPack.defaults.policy,
      precedents: [],
      budgetLimit: 1_000,
    });
    const proposal = { outcome: "no" as const, ruleId: "r1", reason: "Too big.", confidence: 0.6 };
    const bundle = { instructions: "Say yes or no.", examples: [{ input, proposal }] };
    const student = stubPack.renderDecision(input, { ...bundle, level: "student" });
    const teacher = stubPack.renderDecision(input, { ...bundle, level: "teacher" });
    expect(Array.isArray(student) && student.length).toBe(4);
    expect(Array.isArray(teacher) && teacher.length).toBe(2);
  });
});

describe("the pack functions in the interface (REQ-397)", () => {
  it("compiles the stub and refuses a pack that lacks renderDecision (type level)", () => {
    const { renderDecision, ...withoutRenderDecision } = stubPack;
    // Positive control: every member present.
    makeDomainPack({ ...withoutRenderDecision, renderDecision });
    // @ts-expect-error `renderDecision` is missing
    makeDomainPack({ ...withoutRenderDecision });
    // @ts-expect-error `renderDecision` is missing
    const incomplete: DomainPack<typeof stubPack.schemas, "yes" | "no"> = { ...withoutRenderDecision };
    expect(incomplete.name).toBe("stub");
  });
});
