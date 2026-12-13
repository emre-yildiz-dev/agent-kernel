/**
 * The distiller (story 8, AD-6, AD-12): it merges the precedents of one kind into one entry whose every statement
 * cites the precedents it came from. It is handed the kind, the precedents with their ids, and its run's budget limit.
 */

import { PrecedentId } from "@kernel/domain/ids";
import { NonNegativeInt } from "@kernel/domain/numbers";
import { DistillerProposal, Precedent } from "@kernel/domain/proposals";
import { Kind, type SharedIdentity } from "@kernel/domain/vocabulary";
import { Schema } from "effect";
import { type Bundle, renderPrompt } from "./bundle.js";

export const identity = "distiller" satisfies SharedIdentity;

/** What a distiller run is handed. `budgetLimit` is integer micro-USD, read by the gateway and never rendered. */
export const Input = Schema.Struct({
  kind: Kind,
  precedents: Schema.NonEmptyArray(Schema.Struct({ precedentId: PrecedentId, precedent: Precedent })),
  budgetLimit: NonNegativeInt,
});
export type Input = typeof Input.Type;

/**
 * The distiller's answer: statements, each citing its originals; an empty list declines the merge (REQ-557). Decode it
 * with `strict` from `@kernel/domain/decode`.
 */
export const Proposal = DistillerProposal;
export type Proposal = typeof Proposal.Type;

/** One line of text: a line break inside an original would split it into two lines of the prompt. */
const oneLine = (text: string): string => text.replace(/\s*\n\s*/g, " ");

/**
 * The input's content (story 59): the kind, then one original per line as `[<precedent id>] <clause reference>:
 * <ruling text>`, in the order given. The instructions name this form; the scripted distiller reads these lines.
 */
const show = (input: Input): string =>
  [
    `Kind: ${input.kind}`,
    ...input.precedents.map(
      (p) => `[${p.precedentId}] ${oneLine(p.precedent.policyRef)}: ${oneLine(p.precedent.ruling)}`,
    ),
  ].join("\n");

export const render = (input: Input, bundle: Bundle<Input, Proposal>) => renderPrompt(bundle, show, input);
