/**
 * The operator-change store's errors (story 23, AD-18): field-free tags. No setting value, SQL or driver text leaves
 * Settings: a Drizzle query error renders the statement with its bound parameters.
 */
import { Schema } from "effect";

/** The operator change's refusals: moved to `@kernel/domain/errors` (story 25), so the API declares them. */
/**
 * The confirmer is the change's proposer (story 60, AD-13): PostgreSQL refused the confirmation row. Nothing was
 * stored.
 */
export {
  ChangeAlreadyApplied,
  ChangeNotFound,
  ConfirmationMissing,
  ConfirmerIsProposer,
  SettingIsFixed,
  UnknownSetting,
  ValueRefused,
} from "@kernel/domain/errors";

/** The database failed, or a stored row did not decode. Nothing of the failed call was stored. */
export class SettingsUnavailable extends Schema.TaggedError<SettingsUnavailable>()("SettingsUnavailable", {}) {}

/** The database was bootstrapped in the other mode (story 73, REQ-125). Nothing was written. */
/**
 * A bundle example is no agreeing pair (AD-11, H9): its job has no issued decision by a decision run, its verdict is
 * missing or disagrees, it was reversed, or its answer is not the issued outcome. Nothing was stored.
 */
/** The pack refused the bundle's values under the current policy (REQ-473). Nothing was stored. */
export { BundleValuesRefused, ExampleRefused, ModeMismatch } from "@kernel/domain/errors";
