import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { BundleVersionId, MemoryVersionId, PolicyVersionId } from "@kernel/domain/ids";
import { Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Ladder } from "@kernel/kernel/ladder/Ladder";
import { Memory } from "@kernel/kernel/memory/Memory";
import { BundleVersionNotFound, PolicyVersionNotFound, Settings, settingsOf } from "@kernel/kernel/settings/Settings";
import { defaultSettingValues, SettingValues } from "@kernel/kernel/settings/SettingValues";
import { stubBundleVersion, stubModels, type stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { DateTime, Effect, Exit, Layer, Schema } from "effect";

const fixedSettings = Settings.fixed<typeof stubPack>({
  bundle: stubBundleVersion,
  policy: stubPolicyVersion,
  models: stubModels,
});

const fixedLayers = Layer.mergeAll(Calendar.fixed(WorkingDay.make(3)), fixedSettings, Ladder.empty, Memory.empty);

const OTHER_ID = "01937a00-0000-7000-8000-0000000000ff";

describe("the four fixed layers (REQ-080)", () => {
  it.effect("give working day 3 and a UTC time", () =>
    Effect.gen(function* () {
      const calendar = yield* Calendar;
      expect(yield* calendar.workingDay).toBe(3);
      const now = yield* calendar.now;
      expect(DateTime.isDateTime(now) && DateTime.isUtc(now)).toBe(true);
    }).pipe(Effect.provide(fixedLayers)),
  );

  it.effect("give every setting of the PoC defaults", () =>
    Effect.gen(function* () {
      const settings = yield* Settings;
      const values = yield* settings.values;
      expect(values).toEqual(defaultSettingValues);
      expect(Exit.isSuccess(Schema.decodeUnknownExit(SettingValues)(values))).toBe(true);
      expect(Object.keys(values).sort()).toEqual(
        [
          "intakeThreshold",
          "burnIn",
          "queueCapacity",
          "kindsBeingEarned",
          "mixedInPercent",
          "goldenSet",
          "earnedKindsCap",
          "precedentCapacity",
          "rollingWindowDays",
          "runBudgets",
          "callTimeouts",
          "transientRetries",
          "watchdogMinutes",
          "dailyCapMicroUsd",
          "imageMaxBytes",
          "imageEstimateTokens",
          "questionRowCap",
          "questionsPerDay",
        ].sort(),
      );
      expect(values.intakeThreshold).toBe(0.8);
      expect(values.burnIn).toEqual({
        steps: [
          { untilJudged: 300, percent: 25 },
          { untilJudged: 600, percent: 10 },
        ],
        thenPercent: 5,
      });
      expect(values.queueCapacity).toBe(90);
      expect(values.mixedInPercent).toBe(25);
      expect(values.earnedKindsCap).toBe(6);
      expect(values.precedentCapacity).toBe(20);
      expect(values.rollingWindowDays).toBe(126);
      expect(values.callTimeouts).toEqual({ studentMs: 60_000, teacherMs: 120_000, scoringMs: 20_000 });
      expect(values.transientRetries).toBe(2);
      expect(values.watchdogMinutes).toBe(10);
      expect(values.dailyCapMicroUsd).toBe(20_000_000);
      expect(values.imageMaxBytes).toBe(3_000_000);
      expect(values.imageEstimateTokens).toBe(3_300);
      expect(values.questionRowCap).toBe(50);
      expect(values.questionsPerDay).toBe(30);
      expect(values.runBudgets.byIdentity.analyst).toBe(50_000);
    }).pipe(Effect.provide(fixedLayers)),
  );

  it.effect("serve handed values in place of the defaults", () => {
    const values = { ...defaultSettingValues, queueCapacity: 400 };
    return Effect.gen(function* () {
      const settings = yield* Settings;
      expect(yield* settings.values).toBe(values);
    }).pipe(
      Effect.provide(
        Settings.fixed<typeof stubPack>({
          bundle: stubBundleVersion,
          policy: stubPolicyVersion,
          models: stubModels,
          values,
        }),
      ),
    );
  });

  it.effect("give an empty ladder", () =>
    Effect.gen(function* () {
      const ladder = yield* Ladder;
      expect(yield* ladder.earned(Kind.make("plain/r1"))).toBe(false);
      expect(yield* ladder.earnedKinds).toEqual([]);
    }).pipe(Effect.provide(fixedLayers)),
  );

  it.effect("give no precedents for any memory version", () =>
    Effect.gen(function* () {
      const memory = yield* Memory;
      const memoryVersionId = stubBundleVersion.bundle.memoryVersionId;
      expect(yield* memory.precedents({ memoryVersionId })).toEqual([]);
      expect(yield* memory.precedents({ memoryVersionId, kind: Kind.make("plain/r1") })).toEqual([]);
      expect(yield* memory.precedents({ memoryVersionId: MemoryVersionId.make(OTHER_ID) })).toEqual([]);
    }).pipe(Effect.provide(fixedLayers)),
  );
});

describe("the fixed Settings layer, handed the stub pack's content (REQ-081)", () => {
  it.effect("returns the bundle version, the policy and the model references it was handed", () =>
    Effect.gen(function* () {
      const settings = yield* settingsOf<typeof stubPack>();
      expect(yield* settings.liveBundle).toBe(stubBundleVersion);
      expect(yield* settings.bundleVersion(stubBundleVersion.bundleVersionId)).toBe(stubBundleVersion);
      expect(yield* settings.policy).toBe(stubPolicyVersion);
      expect(yield* settings.policyVersion(stubPolicyVersion.policyVersionId)).toBe(stubPolicyVersion);
      expect(yield* settings.models).toBe(stubModels);
      const bundle = yield* settings.liveBundle;
      expectTypeOf(bundle.bundle.values).toEqualTypeOf<{ readonly limit: number; readonly threshold: number }>();
      expectTypeOf<(typeof bundle.bundle.examples)[number]["answer"]>().toEqualTypeOf<"yes" | "no">();
      const policy = yield* settings.policy;
      expectTypeOf<(typeof policy.policy.rules)[number]["topic"]>().toEqualTypeOf<string>();
    }).pipe(Effect.provide(fixedSettings)),
  );

  it.effect("fails with a field-free tagged error for an unknown bundle or policy id", () =>
    Effect.gen(function* () {
      const settings = yield* Settings;
      const bundleError = yield* Effect.flip(settings.bundleVersion(BundleVersionId.make(OTHER_ID)));
      expect(bundleError).toBeInstanceOf(BundleVersionNotFound);
      expect(bundleError._tag).toBe("BundleVersionNotFound");
      expect(Object.keys(BundleVersionNotFound.fields)).toEqual(["_tag"]);
      const policyError = yield* Effect.flip(settings.policyVersion(PolicyVersionId.make(OTHER_ID)));
      expect(policyError).toBeInstanceOf(PolicyVersionNotFound);
      expect(policyError._tag).toBe("PolicyVersionNotFound");
      expect(Object.keys(PolicyVersionNotFound.fields)).toEqual(["_tag"]);
    }).pipe(Effect.provide(fixedSettings)),
  );
});
