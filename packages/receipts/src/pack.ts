/**
 * The receipt pack (story 76, AD-23): the one `DomainPack` value of `packages/receipts`. The worker and the server
 * provide it to the kernel; kernel tests get it through `@kernel/test-utils/receiptPack`.
 *
 * Two slots are provisional and filled by replacing a file, with no change here: `rules.ts` (story 11: the field
 * check, the reason check, the kind function, the categories and the fixed triggers) and `identities.ts` (story 77:
 * the extractor and the decider). The item members are this story's own, in `fields.ts`.
 */
import { makeDomainPack } from "@kernel/domain/pack";
import { BundleValues, bundleRefusal } from "./bundle.js";
import { bundleValues, fixturePolicy, instructions } from "./defaults.js";
import { itemImages, ReceiptItem, ReceiptItemRecord, recordImages, recordItem } from "./fields.js";
import { identities, identitySchemas } from "./identities.js";
import { Policy } from "./policy.js";
import { rules } from "./rules.js";
import { VerdictForm } from "./verdictForm.js";

export const receiptPack = makeDomainPack({
  name: "receipts",
  workflow: "receipt-job@1",
  outcomes: ["accept", "reject"],
  /** A wrong acceptance: an issued accept that the judge's verdict rejects. */
  countedError: { issued: "accept", judged: "reject" },
  /** A duplicate or an unreadable image is rejected by rule (architecture 1.6.9, AD-23 rule 1). */
  ruleOutcome: "reject",
  ...rules,
  schemas: {
    item: ReceiptItem,
    itemRecord: ReceiptItemRecord,
    policy: Policy,
    verdictForm: VerdictForm,
    bundleValues: BundleValues,
    ...identitySchemas,
  },
  defaults: { instructions, bundleValues, policy: fixturePolicy },
  itemImages,
  recordItem,
  recordImages,
  bundleRefusal,
  ...identities,
});
