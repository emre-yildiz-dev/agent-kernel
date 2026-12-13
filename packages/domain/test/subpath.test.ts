import { describe, expect, it } from "@effect/vitest";
import { DuplicateChecked as ViaSubpath } from "@kernel/domain/events/walk";
import { JobId as JobIdViaSubpath } from "@kernel/domain/ids";
import { Question as QuestionViaSubpath } from "@kernel/domain/messages/in/question";
import { DuplicateChecked } from "../src/events/walk.js";
import { JobId } from "../src/ids.js";
import { Question } from "../src/messages/in/question.js";

describe("subpath imports", () => {
  it("resolve to the same modules without index.ts", () => {
    expect(ViaSubpath).toBe(DuplicateChecked);
    expect(JobIdViaSubpath).toBe(JobId);
    expect(QuestionViaSubpath).toBe(Question);
  });
});
