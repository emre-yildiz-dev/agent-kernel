import { describe, expect, it } from "@effect/vitest";
import * as errors from "../src/errors.js";
import { AllErrors } from "../src/errors.js";

const tagOf = (error: (typeof AllErrors)[number]): string => new error()._tag;

describe("field-free errors (REQ-028)", () => {
  it("lists every error class the module exports", () => {
    const exported = Object.entries(errors)
      .filter(([name]) => name !== "AllErrors")
      .map(([, value]) => value);
    expect(new Set(exported)).toEqual(new Set(AllErrors));
  });

  it("gives no error a field besides its tag", () => {
    for (const error of AllErrors) {
      expect(Object.keys(error.fields), error.name).toEqual(["_tag"]);
      expect(Object.keys(new error()), error.name).toEqual(["_tag"]);
    }
  });
});

describe("image errors (REQ-348)", () => {
  it("defines one error for a refused type and one for a refused size", () => {
    const tags = AllErrors.map(tagOf);
    expect(tags).toContain("ImageTypeRefused");
    expect(tags).toContain("ImageTooLarge");
  });
});

describe("question refusals (REQ-356)", () => {
  it("defines the four refusal tags (story 69 adds QuestionNoQueryFits, REQ-548)", () => {
    const tags = AllErrors.map(tagOf);
    expect(tags).toEqual(
      expect.arrayContaining([
        "QuestionOutsideCatalogue",
        "QuestionPlanningFailed",
        "QuestionNoQueryFits",
        "QuestionPastDailyLimit",
      ]),
    );
  });
});
