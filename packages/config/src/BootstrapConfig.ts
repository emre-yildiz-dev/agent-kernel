import { readFileSync } from "node:fs";
import { Config, Context, Effect, Layer, Option, Schema } from "effect";

/**
 * What the bootstrap command reads from the environment (story 73, REQ-441, REQ-483, AD-25 rule 5): `MODE`,
 * `ANCHOR_DATE` and the models file `MODELS_FILE` names. All three are optional: the command's flags win over them.
 * The values are handed over as read; the command decides what it refuses, so a malformed file is a value here
 * (`Refused`), never a defect.
 */

/**
 * One level's model in the models file: `<provider>:<model-id>`, decimal USD per 1,000,000 tokens, and the model's own
 * maximum output in tokens as a JSON number (architecture 1.6.10, REQ-515). Every field is required: a file without
 * `maxOutputTokens` is `Refused`. The command refuses a maximum that is not a positive integer. `basis` (story 63) is
 * optional: `billed` or `list-price equivalent`, absent meaning `billed`; the command refuses any other value.
 */
export const ModelEntry = Schema.Struct({
  reference: Schema.String,
  inputPrice: Schema.String,
  outputPrice: Schema.String,
  maxOutputTokens: Schema.Number,
  basis: Schema.optionalKey(Schema.String),
});
export type ModelEntry = typeof ModelEntry.Type;

/** The models file: one entry per level. */
export const ModelsFile = Schema.Struct({ student: ModelEntry, teacher: ModelEntry, scoring: ModelEntry });
export type ModelsFile = typeof ModelsFile.Type;

export type ModelsSource =
  | { readonly _tag: "None" }
  | { readonly _tag: "Read"; readonly models: ModelsFile }
  | { readonly _tag: "Refused" };

export interface BootstrapConfigShape {
  /** `MODE` as written; `modeOf` reads it. */
  readonly mode: Option.Option<string>;
  /** `ANCHOR_DATE` as written. */
  readonly anchorDate: Option.Option<string>;
  readonly models: ModelsSource;
}

/** `live`, `simulation`, or `sim` meaning simulation; undefined for anything else. */
export const modeOf = (text: string): "live" | "simulation" | undefined =>
  text === "live" ? "live" : text === "simulation" || text === "sim" ? "simulation" : undefined;

const decimal = /^(\d+)(?:\.(\d{1,6}))?$/;

/**
 * Decimal USD per 1,000,000 tokens to integer micro-USD per 1,000,000 tokens (AD-9): `"0.25"` is 250000, `"3"` is
 * 3000000. Exact string arithmetic: at most 6 decimals, no sign, no exponent, no spaces. Undefined otherwise, or when
 * the result is not a safe integer.
 */
export const microUsdPerMillionOf = (text: string): number | undefined => {
  const match = decimal.exec(text);
  if (match === null) return undefined;
  const whole = BigInt(match[1] ?? "0");
  const fraction = BigInt((match[2] ?? "").padEnd(6, "0"));
  const micro = whole * 1_000_000n + fraction;
  return micro <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(micro) : undefined;
};

const decodeModels = Schema.decodeUnknownOption(ModelsFile);

/** Reads and decodes the models file. `Refused` when it cannot be read, is not JSON or has the wrong shape. */
export const readModelsFile = (path: string): ModelsSource => {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { _tag: "Refused" };
  }
  return Option.match(decodeModels(json), {
    onNone: (): ModelsSource => ({ _tag: "Refused" }),
    onSome: (models): ModelsSource => ({ _tag: "Read", models }),
  });
};

export class BootstrapConfig extends Context.Service<BootstrapConfig, BootstrapConfigShape>()(
  "config/BootstrapConfig",
) {
  static layer = Layer.effect(
    BootstrapConfig,
    Config.all({
      mode: Config.String("MODE").pipe(Config.option),
      anchorDate: Config.String("ANCHOR_DATE").pipe(Config.option),
      modelsFile: Config.String("MODELS_FILE").pipe(Config.option),
    }).pipe(
      Effect.map(
        ({ mode, anchorDate, modelsFile }): BootstrapConfigShape => ({
          mode,
          anchorDate,
          models: Option.match(modelsFile, {
            onNone: (): ModelsSource => ({ _tag: "None" }),
            onSome: readModelsFile,
          }),
        }),
      ),
    ),
  );
}
