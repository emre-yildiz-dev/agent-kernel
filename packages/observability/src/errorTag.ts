import { Cause } from "effect";

/**
 * A stable, low-cardinality label for a failure, for a metric attribute, a log attribute and a span's
 * `exception.type`.
 *
 * Takes a `Cause` rather than an error value, because a typed failure turned into a defect by `Effect.orDie`
 * is reachable only through the cause. Scans the reasons in order and returns the first one that names itself
 * within the bound below; otherwise `"UnknownError"` (a bare `Effect.die("...")` string carries no type).
 *
 * Every label it returns is at most {@link TAG_MAX_LENGTH} characters matching {@link TAG_SHAPE}, or the
 * `"UnknownError"` sentinel. See {@link errorTagOfValue} for what that does and does not promise.
 */
export const errorTagOf = (cause: Cause.Cause<unknown>): string => {
  for (const reason of cause.reasons) {
    const value = Cause.isDieReason(reason) ? reason.defect : Cause.isFailReason(reason) ? reason.error : undefined;
    const tag = errorTagOfValue(value);
    if (tag !== undefined) return tag;
  }
  return "UnknownError";
};

/**
 * A tag is a type name: a class, `Data.TaggedError` or `Schema.TaggedError` identifier. 64 is about twice the
 * longest such name in use.
 */
const TAG_MAX_LENGTH = 64;
const TAG_SHAPE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const boundedTag = (candidate: unknown): string | undefined =>
  typeof candidate === "string" && candidate.length <= TAG_MAX_LENGTH && TAG_SHAPE.test(candidate)
    ? candidate
    : undefined;

/**
 * The same bound for a span's `exception.type`, which also holds upstream's schema identifiers
 * (`effect/sql/SqlError`, `~effect/cluster/ClusterError/PersistenceError`): identifier segments joined by `/`, with
 * an optional leading `~`, at most {@link TAG_MAX_LENGTH} characters. A space, a colon or a hyphen fails it.
 */
const TYPE_NAME_SHAPE = /^~?[A-Za-z_$][A-Za-z0-9_$]*(?:\/[A-Za-z_$][A-Za-z0-9_$]*)*$/;

export const boundedTypeName = (candidate: unknown): string | undefined =>
  typeof candidate === "string" && candidate.length <= TAG_MAX_LENGTH && TYPE_NAME_SHAPE.test(candidate)
    ? candidate
    : undefined;

/**
 * The single-value half of {@link errorTagOf}, for a site that already holds one error value.
 *
 * Returns `undefined` rather than `"UnknownError"` so {@link errorTagOf} can keep scanning later reasons. A
 * candidate that fails the bound is treated as absent.
 *
 * WHY THE BOUND IS HERE RATHER THAN AT EACH SINK. A defect is an `unknown`, so without it every sink of this
 * label (a span's `exception.type`, a metric label, a log attribute) would take an arbitrary caller-shaped
 * string. Three reads would otherwise pass caller data through verbatim:
 *
 *   - `JSON.parse('{"_tag":"sk-live-…"}')`                  -> `"sk-live-…"`
 *   - `JSON.parse('{"constructor":{"name":"sk-live-…"}}')`  -> `"sk-live-…"`
 *   - `Object.assign(new Error("m"), {name:"sk-live-…"})`   -> `"sk-live-…"`
 *
 * Three conditions close them:
 *
 *  1. **A value with no prototype of its own names nothing.** `JSON.parse`, `structuredClone` and an object
 *     literal produce `Object.prototype` (or `null`), and a parsed payload cannot forge a prototype. Every real
 *     error and class instance has one. `JSON.parse('{"__proto__":{…}}')` does not escape this: `JSON.parse`
 *     sets an own property rather than invoking the setter.
 *  2. **The constructor is read off the prototype, never off the value**, so an own `constructor` key cannot
 *     shadow it.
 *  3. **A label must look like a type name**: {@link TAG_SHAPE}, at most {@link TAG_MAX_LENGTH}. This is what
 *     remains for the third read, a real `Error` whose `name` was overwritten.
 *
 * What this does NOT claim: condition 3 is a shape, not an allowlist. A real error whose `name` or `_tag` our
 * own code assigned from identifier-shaped input would still pass. The label is short, printable and
 * injection-free; the set of labels is not finite. Never derive an error class's tag or `name` from input.
 */
export const errorTagOfValue = (value: unknown): string | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto === null || proto === Object.prototype) return undefined;
  const tag = boundedTag((value as { _tag?: unknown })._tag);
  if (tag !== undefined) return tag;
  const ctor = boundedTag((proto as { constructor?: { readonly name?: unknown } }).constructor?.name);
  if (ctor !== undefined && ctor !== "Object" && ctor !== "Error") return ctor;
  // A pretty error (`Cause.prettyErrors`) is a fresh `globalThis.Error` whose `name` was copied off the
  // original. Read that `name`, but only off a real Error: an arbitrary object must not inject a label.
  if (value instanceof Error) return boundedTag(value.name);
  return undefined;
};
