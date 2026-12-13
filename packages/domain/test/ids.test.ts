import { describe, expect, it } from "@effect/vitest";
import { Exit, Schema } from "effect";
import { AllIds, ImageId, JobId, RunId } from "../src/ids.js";

const UUID7 = "01890a5d-ac96-774b-bcce-b302099a8057";
const UUID4 = "f47ac10b-58cc-4372-a567-0e02b2c3d479";
const SHA256 = "a".repeat(64);

const takesRunId = (id: RunId): RunId => id;

describe("ids (REQ-027)", () => {
  it("decodes a UUID v7 into every uuid id", () => {
    for (const [name, schema] of Object.entries(AllIds)) {
      if (name === "ImageId") continue;
      expect(Exit.isSuccess(Schema.decodeUnknownExit(schema)(UUID7)), name).toBe(true);
    }
  });

  it("refuses a UUID v4 for every uuid id", () => {
    for (const [name, schema] of Object.entries(AllIds)) {
      if (name === "ImageId") continue;
      expect(Exit.isFailure(Schema.decodeUnknownExit(schema)(UUID4)), name).toBe(true);
    }
  });

  it("decodes a 64-hex image id and refuses 63 hex digits, upper case and a UUID", () => {
    expect(Exit.isSuccess(Schema.decodeUnknownExit(ImageId)(SHA256))).toBe(true);
    expect(Exit.isFailure(Schema.decodeUnknownExit(ImageId)("a".repeat(63)))).toBe(true);
    expect(Exit.isFailure(Schema.decodeUnknownExit(ImageId)("A".repeat(64)))).toBe(true);
    expect(Exit.isFailure(Schema.decodeUnknownExit(ImageId)(UUID7))).toBe(true);
  });

  it("keeps a job id from standing where a run id is expected (type level)", () => {
    const jobId = Schema.decodeUnknownSync(JobId)(UUID7);
    const runId = Schema.decodeUnknownSync(RunId)(UUID7);
    // Positive control: a run id is accepted.
    expect(takesRunId(runId)).toBe(UUID7);
    // @ts-expect-error a JobId is not a RunId
    takesRunId(jobId);
  });
});
