/**
 * A labelled number (story 31, REQ-240, INV-9, AD-9, AD-20): a metered number as the out message sent it, with the
 * trust mark of the label it was sent with. The screen never chooses a label and computes nothing: the formatters
 * below only write an integer in the Turkish format and add its unit. DESIGN.md, "Trust mark"; kernel.css section 4.
 */
import type { LabelledCount, Money, MoneyBasis, TokenCount, TrustLabel } from "@kernel/domain/numbers";
import type { Html } from "effect/ui/html";

/** The label in words, as the legend and the mark's `title` say it (mockups/04-energy.html). */
export const trustWords: Readonly<Record<TrustLabel, string>> = {
  counted: "counted by the kernel",
  reported: "reported by the provider",
  converted: "converted",
  estimated: "estimated",
};

/**
 * A money basis in words (story 63, REQ-592), as the legend and the money's `title` say it after the price list. Billed
 * money carries no basis and gets no words.
 */
export const basisWords: Readonly<Record<MoneyBasis, string>> = {
  "list-price equivalent": "list-price equivalent: subscription",
  "includes list-price equivalent": "includes list-price equivalent: subscription",
};

/** `, <basis in words>` for money that carries a basis; nothing for billed money. */
export const basisSuffix = (basis: MoneyBasis | undefined): string =>
  basis === undefined ? "" : `, ${basisWords[basis]}`;

/**
 * The basis a legend entry says for several sums as they were sent: none when none carries one, `list-price
 * equivalent` when every one does, otherwise `includes list-price equivalent`. Choosing words, not computing a figure.
 */
export const basisOfAll = (bases: ReadonlyArray<MoneyBasis | undefined>): MoneyBasis | undefined =>
  bases.every((basis) => basis === undefined)
    ? undefined
    : bases.every((basis) => basis === "list-price equivalent")
      ? "list-price equivalent"
      : "includes list-price equivalent";

/** The order the legend lists the labels in: from the most direct to the least. */
export const trustOrder: ReadonlyArray<TrustLabel> = ["counted", "reported", "converted", "estimated"];

export type LabelledNumberOptions = Readonly<{
  /** The number as text, already formatted. */
  text: string;
  /** The label the number was sent with. */
  label: TrustLabel;
  /**
   * `true` in a card: the label's word follows the disc. Left out in a table cell: the disc stands alone, with
   * `role="img"` and the label as its name, and the table's legend says the words.
   */
  word?: boolean;
  /** The label in words for the mark's `title`. Defaults to `trustWords[label]`. */
  title?: string;
}>;

/** `span.num` holding the text and its `span.trust` mark. */
export const LabelledNumber = <M>(h: Html.H<M>, options: LabelledNumberOptions) => {
  const title = options.title ?? trustWords[options.label];
  const mark =
    options.word === true
      ? h.span.class("trust").attrs({ "data-trust": options.label, title }).children(options.label)
      : h.span.class("trust").attrs({ "data-trust": options.label, role: "img", "aria-label": options.label, title });
  return h.span.class("num").children(options.text, mark);
};

/**
 * Writes a non-negative integer with a dot between groups of three digits, as Turkish does: `7290` is `7.290`. Done
 * on the digits of the integer, so the result is the same in every browser. Not an integer: refused, since a metered
 * number is always one.
 */
export const groupDigits = (value: number): string => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`groupDigits takes a non-negative integer, got ${value}`);
  }
  const digits = String(value);
  const head = digits.length % 3;
  const groups = head === 0 ? [] : [digits.slice(0, head)];
  for (let at = head; at < digits.length; at += 3) groups.push(digits.slice(at, at + 3));
  return groups.join(".");
};

/** A labelled count: the value, grouped. */
export const countNumber = (count: LabelledCount): LabelledNumberOptions => ({
  text: groupDigits(count.value),
  label: count.label,
});

/** A token count: the value, grouped; the title names the source of the count. */
export const tokenNumber = (tokens: TokenCount): LabelledNumberOptions => ({
  text: groupDigits(tokens.value),
  label: tokens.label,
  title: `${trustWords[tokens.label]}, ${tokens.source === "provider" ? "from the provider" : "scripted"}`,
});

/** Metered money: integer micro-USD with its unit, and the price list it was priced from in the title. */
export const moneyNumber = (money: Money): LabelledNumberOptions => ({
  text: `${groupDigits(money.microUsd)} µUSD`,
  label: money.label,
  title: `${trustWords[money.label]}, price list ${money.priceListVersionId}`,
});
