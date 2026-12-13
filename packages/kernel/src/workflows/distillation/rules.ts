/**
 * The pure rules of `distillation@1` (story 59, REQ-220, REQ-222, REQ-556; AD-12, AD-14): values in, values out. No
 * service, no model.
 *
 * - {@link citationCheck}: the citation check, both ways (REQ-556).
 * - {@link mergedPrecedentOf}: the content of the merged precedent, as a decider reads it and the export shows it.
 * - {@link outcomeChanged}: whether the candidate changed a replayed outcome, case by case, conservatively.
 */
import type { Precedent } from "@kernel/domain/proposals";

/** One statement of a merged entry, as the rules read it. */
export interface Statement {
  readonly text: string;
  readonly sourceIds: ReadonlyArray<string>;
}

/**
 * The citation check: the entry has a statement; every statement cites at least one source; every source is one of the
 * originals; and every original is cited by some statement. Otherwise the distillation is abandoned as
 * `citation-failed`.
 */
export const citationCheck = (
  entry: { readonly statements: ReadonlyArray<Statement> },
  originalIds: ReadonlyArray<string>,
): boolean => {
  if (entry.statements.length === 0) return false;
  const originals = new Set(originalIds);
  const cited = new Set<string>();
  for (const statement of entry.statements) {
    if (statement.sourceIds.length === 0) return false;
    for (const id of statement.sourceIds) {
      if (!originals.has(id)) return false;
      cited.add(id);
    }
  }
  return originalIds.every((id) => cited.has(id));
};

/** The merged precedent's stored content: one precedent a decider reads, with the statements the export traces. */
export interface MergedPrecedent {
  readonly policyRef: string;
  readonly ruling: string;
  readonly statements: ReadonlyArray<{ readonly text: string; readonly sourceIds: ReadonlyArray<string> }>;
}

/**
 * The merged precedent: `policyRef` the originals' distinct clause references in their order, joined with ", ";
 * `ruling` the statements' texts in order, joined with a line break; and the statements themselves.
 */
export const mergedPrecedentOf = (
  statements: ReadonlyArray<Statement>,
  originals: ReadonlyArray<{ readonly precedent: Precedent }>,
): MergedPrecedent => ({
  policyRef: [...new Set(originals.map((original) => original.precedent.policyRef))].join(", "),
  ruling: statements.map((statement) => statement.text).join("\n"),
  statements: statements.map((statement) => ({ text: statement.text, sourceIds: [...statement.sourceIds] })),
});

/** The replay's result, case by case. */
export interface OutcomeChange {
  readonly cases: number;
  readonly changedCases: number;
  readonly outcomeChanged: boolean;
}

/**
 * Whether the candidate changed an outcome. A case is a job; it changed when its replay result differs from the job's
 * issued outcome. Conservative by design (a person sees more merges, a dropped condition never commits silently): a
 * replay that would pass up, a missing replay (no `ReplayEnded` after the poll limit) and a job with no issued outcome
 * all count as changed. No case: nothing changed.
 */
export const outcomeChanged = (
  jobIds: ReadonlyArray<string>,
  replayed: ReadonlyMap<string, string>,
  issued: ReadonlyMap<string, string>,
): OutcomeChange => {
  const changedCases = jobIds.filter((jobId) => {
    const result = replayed.get(jobId);
    const outcome = issued.get(jobId);
    return result === undefined || outcome === undefined || result !== outcome;
  }).length;
  return { cases: jobIds.length, changedCases, outcomeChanged: changedCases > 0 };
};
