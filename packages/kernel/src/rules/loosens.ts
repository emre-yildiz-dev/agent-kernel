/**
 * Whether a settings change loosens a check (REQ-229, H23, AD-13).
 *
 * Each setting declares its direction. A change that loosens a check needs a second person; Settings asks this rule.
 * The table from setting name to direction is not here: Settings owns it.
 *
 * - `stricter-when-higher`: a threshold. Lowering it loosens.
 * - `stricter-when-lower`: a cap or a limit. Raising it loosens.
 * - `never-loosens`: no change to it loosens a check, such as a list an operator names.
 *
 * Values travel as JSON. A number compares directly. Arrays and objects of the same shape (the same length, the same
 * keys, in any order) compare leaf by leaf: any numeric leaf moving the loosening way loosens, and equal non-numeric
 * leaves are ignored. Any other difference on a directional setting (a step or key added or removed, a leaf changing
 * type, a non-numeric leaf changing) cannot be compared and counts as loosening, so a second person sees it. A first
 * value, with no old value, loosens nothing.
 *
 * Pure (INV-14): values in, a boolean out, no import.
 *
 * @module
 */

/** How a setting's value relates to the strictness of its check. */
export type Direction = "stricter-when-higher" | "stricter-when-lower" | "never-loosens";

export const directions: ReadonlyArray<Direction> = ["stricter-when-higher", "stricter-when-lower", "never-loosens"];

/** What a setting declares to this rule. */
export interface SettingDeclaration {
  readonly direction: Direction;
}

/** The result of comparing two values leaf by leaf. */
type Comparison = "equal" | "stricter" | "loosens";

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const join = (a: Comparison, b: Comparison): Comparison =>
  a === "loosens" || b === "loosens" ? "loosens" : a === "stricter" || b === "stricter" ? "stricter" : "equal";

const compare = (direction: "stricter-when-higher" | "stricter-when-lower", from: unknown, to: unknown): Comparison => {
  if (typeof from === "number" && typeof to === "number") {
    if (!Number.isFinite(from) || !Number.isFinite(to)) return Object.is(from, to) ? "equal" : "loosens";
    if (from === to) return "equal";
    const lowered = to < from;
    return lowered === (direction === "stricter-when-higher") ? "loosens" : "stricter";
  }
  if (Array.isArray(from) && Array.isArray(to)) {
    if (from.length !== to.length) return "loosens";
    let result: Comparison = "equal";
    for (let i = 0; i < from.length; i++) result = join(result, compare(direction, from[i], to[i]));
    return result;
  }
  if (isRecord(from) && isRecord(to)) {
    const fromKeys = Object.keys(from);
    const toKeys = Object.keys(to);
    if (fromKeys.length !== toKeys.length || fromKeys.some((key) => !Object.hasOwn(to, key))) return "loosens";
    let result: Comparison = "equal";
    for (const key of fromKeys) result = join(result, compare(direction, from[key], to[key]));
    return result;
  }
  const leaf = (value: unknown) => value === null || ["string", "boolean"].includes(typeof value);
  if (leaf(from) && leaf(to) && from === to) return "equal";
  return "loosens";
};

/** Whether changing a setting from `oldValue` to `newValue` loosens its check. */
export const loosens = (declaration: SettingDeclaration, oldValue: unknown, newValue: unknown): boolean => {
  if (declaration.direction === "never-loosens") return false;
  if (oldValue === undefined) return false;
  return compare(declaration.direction, oldValue, newValue) === "loosens";
};
