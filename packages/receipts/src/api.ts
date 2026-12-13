/**
 * The concrete API (story 76, REQ-377, AD-23 rule 4): built once from domain's generic constructor and the receipt
 * pack. The server and the web app import this one value, so they cannot build two different APIs.
 */
import { apiOf } from "@kernel/domain/api/api";
import { receiptPack } from "./pack.js";

export const ReceiptApi = apiOf(receiptPack);
export type ReceiptApi = typeof ReceiptApi;
