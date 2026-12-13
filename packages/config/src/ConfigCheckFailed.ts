import { Data } from "effect";

/**
 * A configuration rule across several keys refused the settings, for example a secret that is too short or
 * explicit Bedrock credentials with a key missing. Raised as a defect by the layer that owns the rule: the process
 * must not start.
 *
 * `keys` and `message` are constants written where the error is raised. They name keys and never quote a value.
 */
export class ConfigCheckFailed extends Data.TaggedError("ConfigCheckFailed")<{
  /** The configuration keys the rule is about. */
  readonly keys: ReadonlyArray<string>;
  /** What the rule requires. Quotes no value. */
  readonly message: string;
}> {}
