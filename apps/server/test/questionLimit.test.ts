/**
 * The question endpoint declares the daily limit (story 71, REQ-322): `QuestionPastDailyLimit` leaves as its declared
 * class, answered 429, never as a tag-only 500.
 */
import { describe, expect, it } from "@effect/vitest";
import { QuestionPastDailyLimit } from "@kernel/domain/errors";
import { ReceiptApi } from "@kernel/receipts/api";
import { Effect, Exit, Option } from "effect";
import { OpenApi } from "effect/http-api";
import { declaredErrorOf, toDeclared } from "../src/errors.js";

const question = ReceiptApi.groups.inbox.endpoints.question;

describe("QuestionPastDailyLimit on the question endpoint (REQ-322)", () => {
  it("is a declared error of the endpoint", () => {
    const declared = declaredErrorOf(question)("QuestionPastDailyLimit");
    expect(Option.isSome(declared) && declared.value).toBeInstanceOf(QuestionPastDailyLimit);
  });

  it.effect("toDeclared passes it through as the declared class, not a server fault", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(Effect.fail(new QuestionPastDailyLimit()).pipe(toDeclared(question)));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
        expect(failure && "error" in failure ? failure.error : undefined).toBeInstanceOf(QuestionPastDailyLimit);
      }
    }),
  );

  it("is answered 429", () => {
    const spec = OpenApi.fromApi(ReceiptApi);
    const path = Object.keys(spec.paths).find((p) => p.endsWith("/inbox/question"));
    expect(path).toBeDefined();
    const responses = (spec.paths as Record<string, { post?: { responses: Record<string, unknown> } }>)[path ?? ""]
      ?.post?.responses;
    expect(JSON.stringify(responses?.["429"] ?? null)).toContain("QuestionPastDailyLimit");
    expect(JSON.stringify(responses?.["500"] ?? null)).not.toContain("QuestionPastDailyLimit");
  });
});
