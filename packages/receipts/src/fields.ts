/**
 * The receipt item and its fields (story 76, AD-23). The item is what a `Job` carries: one receipt image. The fields
 * are what an extraction proposes from the image and the field check verifies; the decider reads them, never the
 * image.
 */
import { ImageId } from "@kernel/domain/ids";
import { Schema } from "effect";
import { Amount } from "./amount.js";

/** The content of a `Job`: the image's bytes, as received (AD-22). */
export const ReceiptItem = Schema.Struct({ image: Schema.Uint8Array });
export type ReceiptItem = typeof ReceiptItem.Type;

/** What `JobReceived` holds for the item: the image's id, never its bytes. */
export const ReceiptItemRecord = Schema.Struct({ imageId: ImageId });
export type ReceiptItemRecord = typeof ReceiptItemRecord.Type;

/** Whether a `YYYY-MM-DD` string names a day that exists, such as not 2026-02-31. */
const isRealDay = (value: string) => {
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1));
  return date.getUTCFullYear() === year && date.getUTCMonth() + 1 === month && date.getUTCDate() === day;
};

/** The receipt's calendar date as a normalised value, `YYYY-MM-DD`, whatever form the receipt prints it in. */
export const ReceiptDate = Schema.String.check(
  Schema.isPattern(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/),
  Schema.makeFilter((value) => isRealDay(value) || "no such day"),
);
export type ReceiptDate = typeof ReceiptDate.Type;

/** The merchant's registered class, as the policy maps it to a clause. */
export const MerchantClass = Schema.NonEmptyString;
export type MerchantClass = typeof MerchantClass.Type;

export const Merchant = Schema.Struct({
  name: Schema.NonEmptyString,
  /**
   * The merchant's tax number, as printed. The unseen-merchant trigger reads it. An optional key (AD-23 rule 11): left
   * out when the receipt prints none, never an empty string.
   */
  taxNumber: Schema.optionalKey(Schema.NonEmptyString),
  merchantClass: MerchantClass,
});
export type Merchant = typeof Merchant.Type;

export const ReceiptFields = Schema.Struct({
  /**
   * The receipt number the receipt prints. A synthetic receipt prints a unique one. An optional key (AD-23 rule 11):
   * left out when the receipt prints none, never an empty string.
   */
  receiptNumber: Schema.optionalKey(Schema.NonEmptyString),
  merchant: Merchant,
  date: ReceiptDate,
  amount: Amount,
});
export type ReceiptFields = typeof ReceiptFields.Type;

/** The bytes the kernel stores for an item, in a fixed order: the one image (AD-22). */
export const itemImages = (item: ReceiptItem): ReadonlyArray<Uint8Array> => [item.image];

/** The item as the record holds it, from the ids of `itemImages`' bytes, in the same order. */
export const recordItem = (_item: ReceiptItem, imageIds: ReadonlyArray<ImageId>): ReceiptItemRecord => {
  const [imageId] = imageIds;
  if (imageIds.length !== 1 || imageId === undefined) throw new RangeError("a receipt has exactly one image");
  return { imageId };
};

/** The image ids an item record names. */
export const recordImages = (itemRecord: ReceiptItemRecord): ReadonlyArray<ImageId> => [itemRecord.imageId];
