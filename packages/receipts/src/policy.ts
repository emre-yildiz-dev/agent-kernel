/**
 * The policy (story 76, AD-23): its clauses, the map from a merchant's registered class to a clause, and the amount
 * bands. A `PolicyVersion` message carries one. Band and clause follow from verified fields by rule (story 11).
 */
import { Schema } from "effect";
import { Currency, MinorUnits } from "./amount.js";
import { MerchantClass } from "./fields.js";

/** A clause number, such as `4.2`. */
export const ClauseId = Schema.String.check(Schema.isPattern(/^\d+(\.\d+)*$/));
export type ClauseId = typeof ClauseId.Type;

export const Clause = Schema.Struct({ id: ClauseId, title: Schema.NonEmptyString, text: Schema.NonEmptyString });
export type Clause = typeof Clause.Type;

/** A band's name, such as `up-to-1000`. */
export const BandId = Schema.String.check(Schema.isPattern(/^[a-z0-9]+(-[a-z0-9]+)*$/));
export type BandId = typeof BandId.Type;

/** An amount band. Every band but the last has an inclusive upper bound, `upTo`, in the policy currency's minor units. */
export const Band = Schema.Struct({
  id: BandId,
  label: Schema.NonEmptyString,
  upTo: Schema.optionalKey(MinorUnits.check(Schema.isGreaterThan(0))),
});
export type Band = typeof Band.Type;

const unique = (values: ReadonlyArray<string>) => new Set(values).size === values.length;

/** Every band but the last has a bound, the last has none, and the bounds rise. */
const bandsInOrder = (bands: ReadonlyArray<Band>) =>
  bands.every((band, i) => {
    const last = i === bands.length - 1;
    if (last) return band.upTo === undefined;
    const previous = i === 0 ? undefined : bands[i - 1]?.upTo;
    return band.upTo !== undefined && (previous === undefined || band.upTo > previous);
  });

export const Policy = Schema.Struct({
  /** The currency of the bands' bounds. */
  currency: Currency,
  clauses: Schema.NonEmptyArray(Clause),
  /** A merchant's registered class to the clause that covers it. */
  classes: Schema.Record(MerchantClass, ClauseId),
  /** Ordered from the lowest amounts up. */
  bands: Schema.NonEmptyArray(Band),
}).check(
  Schema.makeFilter((policy) => {
    const issues: Array<Schema.FilterIssue> = [];
    const clauseIds = policy.clauses.map((clause) => clause.id);
    if (!unique(clauseIds)) issues.push({ path: ["clauses"], issue: "clause ids must be unique" });
    const known = new Set(clauseIds);
    for (const [merchantClass, clause] of Object.entries(policy.classes)) {
      if (!known.has(clause)) issues.push({ path: ["classes", merchantClass], issue: `no clause ${clause}` });
    }
    if (!unique(policy.bands.map((band) => band.id)))
      issues.push({ path: ["bands"], issue: "band ids must be unique" });
    if (!bandsInOrder(policy.bands)) {
      issues.push({ path: ["bands"], issue: "bounds must rise, and only the last band has none" });
    }
    return issues;
  }),
);
export type Policy = typeof Policy.Type;
