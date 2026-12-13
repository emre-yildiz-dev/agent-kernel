/**
 * The receipt pack, handed to tests of other packages (story 76, AD-23 rule 6). Kernel tests import it from here,
 * never from `@kernel/receipts`, as they get the scripted provider through test-utils.
 */
export { receiptPack } from "@kernel/receipts/pack";
