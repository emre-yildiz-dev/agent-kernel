/**
 * Closed out-message Schemas (story 18). Encoding refuses a key the Schema does not name, whatever parse options the
 * caller passes: the blind finance queue (AD-16) and the ids-only update stream (AD-20) rest on it.
 */
import { Schema } from "effect";
import { Probability, TrustLabel } from "../../numbers.js";

/** Refuses any own key of the value that `fields` does not name. Runs on the value before it is encoded. */
const onlyKeys = (fields: Schema.Struct.Fields) =>
  Schema.makeFilter<object>(
    (input) => {
      const unnamed = Object.keys(input).filter((key) => !Object.hasOwn(fields, key));
      return unnamed.length === 0 ? undefined : `keys the Schema does not name: ${unnamed.join(", ")}`;
    },
    { expected: "only the named keys" },
  );

/** A struct that refuses a key it does not name. */
export const closed = <const Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.Struct(fields).check(onlyKeys(fields));

/** A tagged struct that refuses a key it does not name. */
export const closedTagged = <const Tag extends string, const Fields extends Schema.Struct.Fields>(
  tag: Tag,
  fields: Fields,
) => {
  const schema = Schema.TaggedStruct(tag, fields);
  return schema.check(onlyKeys(schema.fields));
};

/** A probability with its trust label (AD-9): a score or an upper bound. */
export const LabelledScore = Schema.Struct({ value: Probability, label: TrustLabel });
export type LabelledScore = typeof LabelledScore.Type;
