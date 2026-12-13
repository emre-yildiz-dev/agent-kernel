/**
 * The measure-seconds command's pure parts (story 65, REQ-153, INV-17): the flag parser, the pick of the newest
 * decided job, `secondsOf` over hand-made trace entries, the line it prints, the refusal sentences and the password
 * check.
 */
import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SEED_PASSWORD, type SeedConfigShape } from "@kernel/config/SeedConfig";
import type { JobId } from "@kernel/domain/ids";
import { DateTime, Effect, Exit, Redacted } from "effect";
import {
  DEFAULT_OPERATOR,
  type JobsRow,
  newestDecided,
  operatorPassword,
  parseMeasureSecondsArguments,
  refusalLine,
  secondsLine,
  secondsOf,
  type TraceEntry,
} from "../src/commands/measure-seconds.js";

const JOB_A = "019b1c2e-0000-7000-8000-00000000000a" as JobId;
const JOB_B = "019b1c2e-0000-7000-8000-00000000000b" as JobId;
const JOB_C = "019b1c2e-0000-7000-8000-00000000000c" as JobId;

const at = (millis: number) => DateTime.makeUnsafe(millis);
const T0 = 1_765_000_000_000;

const entry = (event: string, millis: number): TraceEntry => ({ event, at: at(millis) });

describe("parseMeasureSecondsArguments", () => {
  it("REQ-153: defaults: no job, the operator mert.kaya, the server from configuration", () => {
    expect(parseMeasureSecondsArguments([])).toEqual({ job: undefined, operator: DEFAULT_OPERATOR, server: undefined });
    expect(DEFAULT_OPERATOR).toBe("mert.kaya");
  });

  it("REQ-153: reads --name value and --name=value", () => {
    expect(
      parseMeasureSecondsArguments(["--job", JOB_A, "--operator=selin.aksoy", "--server", "https://example.test"]),
    ).toEqual({ job: JOB_A, operator: "selin.aksoy", server: "https://example.test" });
    expect(parseMeasureSecondsArguments([`--job=${JOB_B}`])).toEqual({
      job: JOB_B,
      operator: DEFAULT_OPERATOR,
      server: undefined,
    });
  });

  it.each([
    [["--count", "2"]],
    [["--job", JOB_A, "--job", JOB_B]],
    [["--job"]],
    [["--job="]],
    [["--server"]],
    [["word"]],
    [["--job", "not-a-uuid"]],
    // A UUID, but version 4: the job id is a UUID version 7.
    [["--job", "3b241101-e2bb-4255-8caf-4136c566a962"]],
    [["--password", "secret"]],
    // A valueless flag never takes the next flag as its value.
    [["--operator", "--server", "x"]],
    [["--server", "--job", JOB_A]],
  ])("REQ-153: %j is refused", (argv) => {
    expect(parseMeasureSecondsArguments(argv)).toBeUndefined();
  });
});

describe("newestDecided", () => {
  it("REQ-153: the last decided row, past later open and handed-off rows", () => {
    const rows: ReadonlyArray<JobsRow> = [
      { jobId: JOB_A, status: "decided" },
      { jobId: JOB_B, status: "decided" },
      { jobId: JOB_C, status: "open" },
    ];
    expect(newestDecided(rows)).toBe(JOB_B);
    expect(newestDecided([...rows, { jobId: JOB_C, status: "handed-off" }])).toBe(JOB_B);
  });

  it("REQ-153: none when no row is decided", () => {
    expect(newestDecided([])).toBeUndefined();
    expect(
      newestDecided([
        { jobId: JOB_A, status: "open" },
        { jobId: JOB_B, status: "handed-off" },
      ]),
    ).toBeUndefined();
  });
});

describe("secondsOf", () => {
  it("REQ-153: a decided job: DecisionIssued's stamp less JobReceived's, in seconds", () => {
    const entries = [
      entry("JobReceived", T0),
      entry("DuplicateChecked", T0 + 40),
      entry("LevelChosen", T0 + 900),
      entry("DecisionIssued", T0 + 12_345),
    ];
    expect(secondsOf(JOB_A, entries)).toBe(12.345);
  });

  it("REQ-153: a handed-off job is refused: a hand-off is not a decision", () => {
    const result = secondsOf(JOB_A, [entry("JobReceived", T0), entry("HandedOff", T0 + 5_000)]);
    expect(typeof result === "number" ? result : result._tag).toBe("HandedOff");
    expect(typeof result === "number" ? undefined : result.jobId).toBe(JOB_A);
  });

  it("REQ-153: an open job is refused: no DecisionIssued yet", () => {
    const result = secondsOf(JOB_B, [entry("JobReceived", T0), entry("DuplicateChecked", T0 + 10)]);
    expect(typeof result === "number" ? result : result._tag).toBe("NoDecisionYet");
    expect(typeof result === "number" ? undefined : result.jobId).toBe(JOB_B);
  });

  it("REQ-153: a trace with a decision and no JobReceived is refused, never measured from nothing", () => {
    const result = secondsOf(JOB_C, [entry("DecisionIssued", T0)]);
    expect(typeof result === "number" ? result : result._tag).toBe("NoJobReceived");
  });
});

describe("secondsLine", () => {
  it("REQ-153, INV-9: three decimals, labelled (measured), with the job id", () => {
    expect(secondsLine(JOB_A, 12.345)).toBe(`seconds-to-decision 12.345 (measured) job ${JOB_A}`);
    expect(secondsLine(JOB_A, 7)).toBe(`seconds-to-decision 7.000 (measured) job ${JOB_A}`);
    expect(secondsLine(JOB_A, 0.001)).toBe(`seconds-to-decision 0.001 (measured) job ${JOB_A}`);
    const seconds = secondsOf(JOB_A, [entry("JobReceived", T0), entry("DecisionIssued", T0 + 61_007)]);
    expect(secondsLine(JOB_A, seconds as number)).toBe(`seconds-to-decision 61.007 (measured) job ${JOB_A}`);
  });
});

describe("refusalLine", () => {
  it("REQ-153: the refusals about one job say why", () => {
    expect(refusalLine("HandedOff", JOB_A)).toBe(
      `measure-seconds refused: HandedOff (job ${JOB_A} was handed off: a hand-off is not a decision)`,
    );
    expect(refusalLine("NoDecisionYet", JOB_B)).toBe(
      `measure-seconds refused: NoDecisionYet (job ${JOB_B} has no DecisionIssued yet)`,
    );
    expect(refusalLine("NoJobReceived", JOB_C)).toBe(
      `measure-seconds refused: NoJobReceived (job ${JOB_C} has no JobReceived)`,
    );
  });

  it("REQ-153: every other refusal is the tag only", () => {
    for (const tag of ["NoDecidedJob", "NotVisible", "ArgumentsRefused", "SignInFailed", "NotOperator"]) {
      expect(refusalLine(tag)).toBe(`measure-seconds refused: ${tag}`);
    }
  });
});

describe("operatorPassword", () => {
  const shared = (password: string, allowDefaultPassword = false): SeedConfigShape => ({
    allowDefaultPassword,
    passwords: { _tag: "Shared", password: Redacted.make(password) },
  });

  it("INV-17: the shared password is used for any operator", () => {
    const exit = Effect.runSyncExit(operatorPassword(shared("a-long-random-password"), "mert.kaya"));
    expect(Exit.isSuccess(exit) && Redacted.value(exit.value)).toBe("a-long-random-password");
  });

  it("INV-17: the shared default is refused unless ALLOW_DEFAULT_SEED_PASSWORD is true", () => {
    const refused = Effect.runSyncExit(Effect.flip(operatorPassword(shared(DEFAULT_SEED_PASSWORD), "mert.kaya")));
    expect(Exit.isSuccess(refused) && refused.value._tag).toBe("PasswordMissing");
    const allowed = Effect.runSyncExit(operatorPassword(shared(DEFAULT_SEED_PASSWORD, true), "mert.kaya"));
    expect(Exit.isSuccess(allowed)).toBe(true);
  });

  it("INV-17: the passwords file is read by --operator; a name with no line is refused", () => {
    const file: SeedConfigShape = {
      allowDefaultPassword: false,
      passwords: { _tag: "File", byName: new Map([["mert.kaya", Redacted.make("file-password")]]) },
    };
    const found = Effect.runSyncExit(operatorPassword(file, "mert.kaya"));
    expect(Exit.isSuccess(found) && Redacted.value(found.value)).toBe("file-password");
    const missing = Effect.runSyncExit(Effect.flip(operatorPassword(file, "selin.aksoy")));
    expect(Exit.isSuccess(missing) && missing.value._tag).toBe("PasswordMissing");
  });

  it("INV-17: the refusal never carries the password", () => {
    const refused = Effect.runSyncExit(Effect.flip(operatorPassword(shared(DEFAULT_SEED_PASSWORD), "mert.kaya")));
    expect(JSON.stringify(Exit.isSuccess(refused) ? refused.value : null)).not.toContain(DEFAULT_SEED_PASSWORD);
  });
});
