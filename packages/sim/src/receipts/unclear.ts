/**
 * Synthetic receipts whose clause is unclear (story 108, REQ-650, REQ-652): about 6 in 100 receipts are marked, by
 * their receipt number only, and each marked receipt gets one fixed ruling on its clause. The scripted teacher adds
 * that ruling to its decision as `precedent` (`scripted/provider.ts`), so the walk proposes a precedent.
 *
 * Nothing here draws from the generator's random sequence or reads the receipt's fields: the same receipt number is
 * marked, with the same ruling, whatever else the generator does, and the images stay as they are.
 *
 * Each ruling is one short line: the scripted distiller reads its originals one per line (`[<id>] <text>`). Each
 * keeps every condition its clause states (REQ-652): city of work; itemised, with a client or on a business trip;
 * business trip and nightly limit; business use and paid by the employee; stationery or small supplies; one a client a
 * year.
 */
import type { Precedent } from "@kernel/domain/proposals";

/** Receipts marked in every 100, on average. */
export const UNCLEAR_PER_HUNDRED = 6;

/** FNV-1a, 32 bits, over the UTF-16 code units of `text`. Integer arithmetic only. */
const fnv1a = (text: string): number => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
};

/** Whether the receipt with this number has an unclear clause: a fixed function of the number. */
export const isUnclear = (receiptNumber: string): boolean =>
  fnv1a(`unclear|${receiptNumber}`) % 100 < UNCLEAR_PER_HUNDRED;

/** Two or three rulings for each clause of the simulation's policy, each one line. */
export const rulingsByClause: Readonly<Record<string, readonly [string, ...Array<string>]>> = {
  "4.1": [
    "A taxi to or from an airport within the city of work counts as a local transport fare.",
    "A transit card top-up counts as a fare only when the card is used within the city of work.",
    "A shared taxi within the city of work is reimbursed to the employee who paid the fare.",
  ],
  "4.2": [
    "A team coffee with no client counts as a business meal only on a business trip, with an itemised receipt.",
    "An itemised meal with a client also needs the client's company named in the reason.",
    "Drinks without food count as a meal with a client when a client was present and the receipt is itemised.",
  ],
  "4.3": [
    "A hotel night before an early meeting counts as a night of the business trip, up to the nightly limit.",
    "A breakfast billed with the room on a business trip counts as part of the night, within the nightly limit.",
  ],
  "4.4": [
    "Fuel paid with the employee's own card bonus points counts as paid by the employee, for business use only.",
    "Parking at the airport for a business trip counts as business use when the employee paid the fee.",
    "Fuel counts as business use when the trip is in the employee's calendar and the employee paid it.",
  ],
  "4.5": [
    "Printer paper and toner count as stationery and small office supplies.",
    "A notebook for a client workshop counts as stationery.",
  ],
  "4.6": [
    "Flowers sent to a client count as a gift to that client, within one gift a client a year.",
    "A gift shared by a client's team counts as that client's one gift of the year.",
  ],
};

/**
 * The ruling a marked receipt carries on its clause: one of the clause's rulings, chosen by the receipt number. Undefined
 * for a clause with no rulings, so a receipt under another policy stays unmarked.
 */
export const rulingFor = (receiptNumber: string, clause: string): Precedent | undefined => {
  const rulings = Object.hasOwn(rulingsByClause, clause) ? rulingsByClause[clause] : undefined;
  if (rulings === undefined) return undefined;
  const ruling = rulings[fnv1a(`ruling|${receiptNumber}`) % rulings.length];
  return ruling === undefined ? undefined : { policyRef: clause, ruling };
};
