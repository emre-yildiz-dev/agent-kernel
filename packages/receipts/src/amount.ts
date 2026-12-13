/**
 * A receipt's amount (story 76, REQ-025): an integer count of the currency's minor units, with its currency. No
 * floating point: 1,250.00 TRY is `{ minorUnits: 125000, currency: "TRY" }`.
 */
import { NonNegativeInt } from "@kernel/domain/numbers";
import { Schema } from "effect";

/** An ISO 4217 currency code, such as `TRY`. */
export const Currency = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/));
export type Currency = typeof Currency.Type;

/** A count of minor units (kuruş for TRY): a non-negative integer. */
export const MinorUnits = NonNegativeInt;
export type MinorUnits = typeof MinorUnits.Type;

export const Amount = Schema.Struct({ minorUnits: MinorUnits, currency: Currency });
export type Amount = typeof Amount.Type;
