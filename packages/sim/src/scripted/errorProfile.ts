/**
 * Error profiles of scripted model ids (story 9). A scripted model id is a name followed by zero or more profiles:
 *
 *   <name>(+<kind>/<subKind>/<step>@<percent>)*
 *
 * A kind id holds slashes itself (`band/clause/category`), so a profile is parsed from the right (architecture,
 * "How a weak student is expressed"; story 52): the percent after the last `@`, then the step after the last `/`, then
 * the sub-kind after the next, and the rest is the kind, or `*`. `*` in a scope position matches anything. A profile makes the given percentage of the matching rows answer wrong
 * at that step. Which rows is a fixed function of model id, step and receipt number, so a rerun gives the same
 * answer. No model id appears in this file: ids live in settings, bundle versions and tests (AD-10).
 */
import { Option } from "effect";
import type { RightAnswerRow } from "./rightAnswers.js";

export interface ErrorProfile {
  readonly kind: string;
  readonly subKind: string;
  readonly step: string;
  /** 0 to 100. */
  readonly percent: number;
}

export interface ParsedModelId {
  readonly name: string;
  readonly profiles: ReadonlyArray<ErrorProfile>;
}

const SCOPE_PART = /^[^/@+\s]+$/;
const PERCENT = /^[0-9]{1,3}$/;

const parseProfile = (text: string): Option.Option<ErrorProfile> => {
  const at = text.lastIndexOf("@");
  if (at < 0) return Option.none();
  const parts = text.slice(0, at).split("/");
  const percentText = text.slice(at + 1);
  // From the right: step, sub-kind, and every part before them is the kind (one part, or a slashed kind id).
  if (parts.length < 3 || !parts.every((part) => SCOPE_PART.test(part)) || !PERCENT.test(percentText)) {
    return Option.none();
  }
  const step = parts[parts.length - 1] ?? "";
  const subKind = parts[parts.length - 2] ?? "";
  const kindParts = parts.slice(0, -2);
  // `*` stands alone: a slashed kind with a wildcard part is not a kind.
  if (kindParts.length > 1 && kindParts.includes("*")) return Option.none();
  const percent = Number(percentText);
  if (percent > 100) return Option.none();
  return Option.some({ kind: kindParts.join("/"), subKind, step, percent });
};

/** Parses a scripted model id; `None` when it does not follow the grammar. */
export const parseModelId = (modelId: string): Option.Option<ParsedModelId> => {
  const [name = "", ...rest] = modelId.split("+");
  if (name.length === 0 || /[\s@/]/.test(name)) return Option.none();
  const profiles: Array<ErrorProfile> = [];
  for (const text of rest) {
    const profile = parseProfile(text);
    if (Option.isNone(profile)) return Option.none();
    profiles.push(profile.value);
  }
  return Option.some({ name, profiles });
};

/** FNV-1a over the UTF-8 bytes: a stable 32-bit hash. */
const stableHash = (text: string): number => {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(text)) {
    hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  }
  return hash;
};

const matches = (pattern: string, value: string) => pattern === "*" || pattern === value;

/** Whether the parsed model answers this row wrong at this step. */
export const isWrongFor = (
  parsed: ParsedModelId,
  modelId: string,
  step: string,
  row: Pick<RightAnswerRow, "receiptNumber" | "kind" | "subKind">,
): boolean => {
  const draw = stableHash(`${modelId}|${step}|${row.receiptNumber}`) % 100;
  return parsed.profiles.some(
    (profile) =>
      matches(profile.kind, row.kind) &&
      matches(profile.subKind, row.subKind) &&
      matches(profile.step, step) &&
      draw < profile.percent,
  );
};

/** Whether `modelId` answers this row wrong at this step; `None` when the model id is unparsable. */
export const isWrong = (
  modelId: string,
  step: string,
  row: Pick<RightAnswerRow, "receiptNumber" | "kind" | "subKind">,
): Option.Option<boolean> => Option.map(parseModelId(modelId), (parsed) => isWrongFor(parsed, modelId, step, row));
