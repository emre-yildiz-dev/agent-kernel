/**
 * The simulation's own policy (story 34). Synthetic receipts are judged under it: their kinds come from
 * `rules.deriveKind` under this policy, and their right decisions cite its clauses. It decodes as the receipt pack's
 * `Policy`, so it can later be sent as a `PolicyVersion`.
 */
import { Policy } from "@kernel/receipts/policy";
import { Schema } from "effect";

export const simPolicy: Policy = Schema.decodeUnknownSync(Policy)({
  currency: "TRY",
  clauses: [
    { id: "4.1", title: "Local transport", text: "Taxi and public transport fares within the city of work." },
    { id: "4.2", title: "Business meals", text: "Itemised meals with a client or on a business trip." },
    { id: "4.3", title: "Accommodation", text: "Hotel nights on a business trip, up to the nightly limit." },
    { id: "4.4", title: "Fuel and parking", text: "Fuel and parking fees for business use, paid by the employee." },
    { id: "4.5", title: "Office supplies", text: "Stationery and small office supplies." },
    { id: "4.6", title: "Client gifts", text: "Gifts to clients, one a client a year." },
  ],
  classes: {
    taxi: "4.1",
    "public-transport": "4.1",
    restaurant: "4.2",
    cafe: "4.2",
    hotel: "4.3",
    "fuel-station": "4.4",
    parking: "4.4",
    stationery: "4.5",
    "gift-shop": "4.6",
  },
  bands: [
    { id: "up-to-1000", label: "Up to 1,000 TRY", upTo: 100_000 },
    { id: "1000-to-5000", label: "Over 1,000 to 5,000 TRY", upTo: 500_000 },
    { id: "over-5000", label: "Over 5,000 TRY" },
  ],
});
