/**
 * The settings screen's pure pieces (story 62, REQ-252, INV-20): values in words, the form's rules, the list of
 * settings it may propose, the refusals in words, and the `SendOperatorChange` body against a fake server, so each
 * answer of the endpoint is read by its decoded tag.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { Failure } from "../src/api/failure.js";
import { Refusal, SendOperatorChange, SendResult } from "../src/page/settings/commands.js";
import {
  currentValueOf,
  draftFor,
  missingOf,
  parsedValue,
  proposableSettings,
  refusalWords,
  settingLabel,
  valueView,
} from "../src/page/settings/fields.js";
import { SettingsLogExport } from "../src/page/settings/queries.js";
import { QUEUE_BY_ELIF, settingsLogJson } from "./settingsFixtures.js";
import { fakeServer, json, type Seen } from "./support/fakeServer.js";

const exported = Schema.decodeUnknownSync(Schema.toCodecJson(SettingsLogExport))(settingsLogJson());

describe("values in words (INV-20)", () => {
  it("numbers with grouped digits and a decimal comma, strings as sent, structured values as compact JSON", () => {
    expect(valueView(90)).toEqual({ text: "90", code: false });
    expect(valueView(20000000)).toEqual({ text: "20.000.000", code: false });
    expect(valueView(0.85)).toEqual({ text: "0,85", code: false });
    expect(valueView(-3)).toEqual({ text: "-3", code: false });
    expect(valueView("simulation")).toEqual({ text: "simulation", code: false });
    expect(valueView({ a: [1, 2] })).toEqual({ text: '{"a":[1,2]}', code: true });
    expect(valueView(true)).toEqual({ text: "true", code: true });
    expect(valueView(undefined).text).toBe("not in the settings export");
  });

  it("known names in words, unknown names as sent", () => {
    expect(settingLabel("queueCapacity")).toBe("Queue capacity");
    expect(settingLabel("teacherModel")).toBe("Teacher's model reference");
    expect(settingLabel("somethingNew")).toBe("somethingNew");
  });
});

describe("the form (REQ-252)", () => {
  it("lists the current settings and the three model references, never a rule, a bundle or the database's own", () => {
    expect(proposableSettings(exported)).toEqual([
      "intakeThreshold",
      "queueCapacity",
      "runBudgets",
      "teacherModel",
      "scoringModel",
      "analystModel",
    ]);
    const withForbidden = {
      ...exported,
      current: [
        ...exported.current,
        ...["policy", "mode", "bundle", "user", "priceList"].map((setting) => ({ setting, value: 1 })),
      ],
    };
    expect(proposableSettings(withForbidden)).toEqual(proposableSettings(exported));
  });

  it("prefills the current value as JSON; a model reference as its provider and model id only", () => {
    expect(draftFor(exported, "intakeThreshold", "kept").value).toBe("0.85");
    expect(draftFor(exported, "intakeThreshold", "kept").why).toBe("kept");
    expect(currentValueOf(exported, "teacherModel")).toEqual({ provider: "opencode-go", modelId: "kimi-k3.1-pro" });
  });

  it("a value that is not JSON or an empty why is missing; the value is JSON.parse of the field", () => {
    expect(parsedValue("60")).toEqual({ value: 60 });
    expect(parsedValue('{"a":1}')).toEqual({ value: { a: 1 } });
    expect(parsedValue("0,90")).toBeUndefined();
    expect(parsedValue("")).toBeUndefined();
    expect(missingOf({ setting: "", value: "x", why: " " })).toEqual(["setting", "value", "why"]);
    expect(missingOf({ setting: "queueCapacity", value: "60", why: "Why." })).toEqual([]);
  });

  it("names each refusal in words, by the button's verb", () => {
    expect(refusalWords("propose", Refusal.UnknownSetting())).toBe(
      "Not proposed. The kernel has no setting of this name.",
    );
    expect(refusalWords("confirm", Refusal.ConfirmerIsProposer())).toBe(
      "Not confirmed. The proposer of a change cannot confirm it.",
    );
    expect(refusalWords("confirm", Refusal.NotSent({ failure: Failure.Offline() }))).toContain(
      "The server could not be reached.",
    );
  });
});

describe("SendOperatorChange (REQ-241)", () => {
  const send = (response: () => Response) => {
    const server = fakeServer(() => response());
    return Effect.gen(function* () {
      const result = yield* SendOperatorChange.make({
        message: { _tag: "Confirm", changeId: QUEUE_BY_ELIF as never, why: "Checked." },
      }).effect;
      return { result, seen: server.seen as ReadonlyArray<Seen> };
    }).pipe(Effect.provide(SendOperatorChange.layer.pipe(Layer.provide(server.layer))));
  };

  it.effect(
    "a 202 is recorded; each declared refusal is read by its tag; one POST to the operator-change endpoint",
    () =>
      Effect.gen(function* () {
        const ok = yield* send(() => new Response(null, { status: 202 }));
        expect(ok.result).toEqual(SendResult.SucceededSendOperatorChange({ action: "confirm", waits: false }));
        expect(ok.seen.map((s) => `${s.method} ${s.path}`)).toEqual(["POST /api/inbox/operator-change"]);
        for (const [tag, status] of [
          ["ConfirmerIsProposer", 409],
          ["ChangeAlreadyApplied", 409],
          ["ChangeNotFound", 404],
        ] as const) {
          const refused = yield* send(() => json(status, { _tag: tag }));
          expect(refused.result).toEqual(
            SendResult.FailedSendOperatorChange({ action: "confirm", refusal: Refusal[tag]() }),
          );
        }
        const broken = yield* send(() => new Response("boom", { status: 500 }));
        expect(broken.result).toEqual(
          SendResult.FailedSendOperatorChange({
            action: "confirm",
            refusal: Refusal.NotSent({ failure: Failure.Unexpected() }),
          }),
        );
      }),
  );
});
