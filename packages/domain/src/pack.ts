/**
 * The domain pack interface (stories 4 and 12, AD-23). A domain pack holds everything specific to one use case; the
 * kernel reads it only through this interface, through the pack service that `packages/kernel` declares. Its data
 * members and Schemas came with story 4; its function members (the kind function, the named checks, the fixed
 * triggers and the identities' prompt functions) with story 12. Every function is pure.
 */
import { Schema } from "effect";
import type * as Prompt from "effect/ai/Prompt";
import type { ImageId, JobId, PolicyVersionId, PrecedentId } from "./ids.js";
import type { Precedent } from "./proposals.js";
import type { Kind, Level } from "./vocabulary.js";

/** One agent identity a pack declares: its name, its recorded input and its proposal. */
export interface PackIdentity<Name extends string, Input extends Schema.Top, Proposal extends Schema.Top> {
  /** The identity's name, as run events record it. */
  readonly name: Name;
  /** The run input as the record holds it: ids, never bytes or spend. */
  readonly input: Input;
  /** The proposal, annotated by the pack with its stable `identifier`. */
  readonly proposal: Proposal;
}

/** The decided fields every decision proposal carries: one of the pack's outcomes, and maybe a precedent. */
export interface DecisionFields<O extends string = string> {
  readonly outcome: O;
  readonly reason: string;
  readonly confidence: number;
  /** A ruling on an unclear policy rule, read by the generic `propose-precedent` step. */
  readonly precedent?: Precedent;
}

/**
 * The Schemas a pack supplies, generic in the pack's outcomes. The record stores their content as JSON that these
 * Schemas validate. Run events tie each run's input and proposal to its identity's name (see `events/runs.ts`).
 */
export interface PackSchemas<O extends string = string> {
  /** The content of a `Job` message, as submitted. */
  readonly item: Schema.Top;
  /** What `JobReceived` holds for the item: ids, never bytes. */
  readonly itemRecord: Schema.Top;
  /** The content of a `PolicyVersion` message. */
  readonly policy: Schema.Top;
  /** The judge's blind form, sent beside the verdict's outcome. */
  readonly verdictForm: Schema.Top;
  /** The pack's own values in a bundle version, such as thresholds. */
  readonly bundleValues: Schema.Top;
  /** The identity that turns an item into typed fields. */
  readonly extraction: PackIdentity<string, Schema.Top, Schema.Top>;
  /** The identity that decides: its proposal names an outcome, a reason and a confidence. */
  readonly decision: PackIdentity<string, Schema.Top, Schema.Top & { readonly Type: DecisionFields<O> }>;
}

/**
 * The Schemas of any pack. A default for `S` cannot name `O`, which is declared after it, and `PackSchemas<string>`
 * does not satisfy `PackSchemas<O>` for a narrower `O`; `any` in the outcome position does.
 */
// biome-ignore lint/suspicious/noExplicitAny: the widest Schemas a pack may have, used only as the default below
export type AnyPackSchemas = PackSchemas<any>;

/** The submitted item. */
export type PackItem<S extends AnyPackSchemas> = S["item"]["Type"];
/** What the record holds for the item. */
export type PackItemRecord<S extends AnyPackSchemas> = S["itemRecord"]["Type"];
/** The typed fields the extraction identity proposes. */
export type PackFields<S extends AnyPackSchemas> = S["extraction"]["proposal"]["Type"];
/** A policy version's content. */
export type PackPolicy<S extends AnyPackSchemas> = S["policy"]["Type"];
/** The pack's own values in a bundle version. */
export type PackValues<S extends AnyPackSchemas> = S["bundleValues"]["Type"];
/** The extraction identity's recorded input. */
export type PackExtractionInput<S extends AnyPackSchemas> = S["extraction"]["input"]["Type"];
/** The decision identity's recorded input. */
export type PackDecisionInput<S extends AnyPackSchemas> = S["decision"]["input"]["Type"];
/** The decision identity's proposal. */
export type PackRuling<S extends AnyPackSchemas> = S["decision"]["proposal"]["Type"];

/** One scoring-model probability for one field, as `FieldChecked` records it. */
export interface FieldScore {
  readonly field: string;
  readonly probability: number;
}

/**
 * One field the scoring model scores (AD-23 rule 10): the field's name, its normalised value as text, and the
 * statement the scoring model is asked to confirm against the item.
 */
export interface ScoredValue {
  /** The field's name: the key of the scoring question and of the probability `FieldChecked` records. */
  readonly field: string;
  /** The field's normalised value as text, such as `2474.13 TRY` or `2026-12-09`. */
  readonly text: string;
  /**
   * The statement the scoring model confirms, written by the pack by rule from the value: the value without ambiguity
   * and the forms an item may print it in. The kernel sends it unchanged and adds no words; the record never holds it.
   */
  readonly statement: string;
}

/** The result of one named check, as `ReasonChecked` records it. */
export interface CheckResult {
  readonly check: string;
  readonly passed: boolean;
}

/** What a prompt function reads from a bundle version for one identity: the level, the instructions, the examples. */
export interface PromptBundle<I, O> {
  /** The level the run is at. A teacher-level run gets no examples (REQ-065). */
  readonly level: Level;
  readonly instructions: string;
  /** Inputs with the proposal a person agreed with. */
  readonly examples: ReadonlyArray<{ readonly input: I; readonly proposal: O }>;
}

/** One stored image, handed to the extraction prompt as a file part with its media type (AD-22). */
export interface PromptImage {
  readonly imageId: ImageId;
  readonly mediaType: string;
  readonly bytes: Uint8Array;
}

/**
 * A domain pack: its names, outcome set, counted error, fixed names, Schemas and default content. A pack whose
 * decision proposal may name an outcome outside `outcomes` does not satisfy `S extends PackSchemas<O>`.
 */
export interface DomainPack<S extends PackSchemas<O> = AnyPackSchemas, O extends string = string> {
  /** The pack's name. */
  readonly name: string;
  /** The name of the walk workflow built from the pack, `name@major`. */
  readonly workflow: string;
  /** The outcome set of a decision. */
  readonly outcomes: readonly [O, ...Array<O>];
  /** The error the alarm counts: an issued outcome that the judge's verdict reverses. */
  readonly countedError: { readonly issued: O; readonly judged: O };
  /**
   * The outcome a kernel rule issues when it ends a job without a model: a duplicate, or an unreadable image
   * (architecture 1.6.3, AD-23 rule 1). The walk reads it; nothing else names it.
   */
  readonly ruleOutcome: O;
  /** The fixed trigger names. */
  readonly triggers: ReadonlyArray<string>;
  /** The named verifications. */
  readonly checks: ReadonlyArray<string>;
  readonly schemas: S;
  /** Written by bootstrap as operator changes (AD-23 rule 5). */
  readonly defaults: {
    /** Identity name to default instructions. */
    readonly instructions: Readonly<Record<string, string>>;
    readonly bundleValues: NoInfer<S["bundleValues"]["Type"]>;
    /** The fixture policy of phase 1. */
    readonly policy: NoInfer<S["policy"]["Type"]>;
  };

  // Function members. Method syntax, so that a concrete pack still satisfies the bare `DomainPack`: a method's
  // parameters are compared bivariantly, a function property's would be compared against `unknown`.

  /** The image bytes of an item, to store before the job starts (AD-22), in a fixed order. */
  itemImages(item: NoInfer<PackItem<S>>): ReadonlyArray<Uint8Array>;
  /** What the record holds for an item, given the ids of its stored images in the order `itemImages` gave them. */
  recordItem(item: NoInfer<PackItem<S>>, imageIds: ReadonlyArray<ImageId>): NoInfer<PackItemRecord<S>>;
  /** The ids of the images a recorded item names, in the order `itemImages` gave them. */
  recordImages(itemRecord: NoInfer<PackItemRecord<S>>): ReadonlyArray<ImageId>;
  /** The labels the scoring model picks a category from. */
  readonly categories: readonly [string, ...Array<string>];
  /**
   * What the scoring model is asked to confirm against the item in the field check: per scored field, its normalised
   * value as text and the statement the pack writes for it (AD-23 rule 10). The pack owns the words: the kernel sends
   * `statement` unchanged as the question and records each probability under `field` (`FieldChecked`).
   */
  scoredValues(fields: NoInfer<PackFields<S>>): readonly [ScoredValue, ...Array<ScoredValue>];
  /** What the "unseen" trigger asks the kernel about, or undefined when the fields name nothing to look up. */
  seenKey(fields: NoInfer<PackFields<S>>): string | undefined;
  /**
   * The kind function: the kind of verified fields under a policy, with the category the scoring model picked. No
   * kind when it cannot be derived. `basis` names what each part was derived from (`KindDerived`).
   */
  deriveKind(a: {
    readonly fields: NoInfer<PackFields<S>>;
    readonly policy: NoInfer<PackPolicy<S>>;
    readonly category: string;
  }): { readonly kind?: Kind; readonly basis: Readonly<Record<string, string>> };
  /**
   * The check of a bundle version's values against the current policy (AD-23 rule 1): a refusal tag, never text, when
   * the values cannot serve under that policy, else undefined. Settings refuses a bundle the pack refuses.
   */
  bundleRefusal(a: {
    readonly values: NoInfer<PackValues<S>>;
    readonly policy: NoInfer<PackPolicy<S>>;
  }): string | undefined;
  /** The field check: the scoring model's scores against the bundle's threshold (`FieldChecked`). */
  fieldCheck(a: { readonly scores: ReadonlyArray<FieldScore>; readonly values: NoInfer<PackValues<S>> }): {
    readonly threshold: number;
    readonly passed: boolean;
  };
  /**
   * The reason check: the named checks of a decision proposal against the verified fields and the policy. Each result
   * names one of `checks`.
   */
  reasonCheck(a: {
    readonly fields: NoInfer<PackFields<S>>;
    readonly policy: NoInfer<PackPolicy<S>>;
    readonly proposal: NoInfer<PackRuling<S>>;
  }): { readonly checks: ReadonlyArray<CheckResult>; readonly passed: boolean };
  /**
   * The fixed triggers that fire for verified fields under a policy, each named in `triggers` (`LevelChosen.triggers`).
   * `seen` is the kernel's answer for `seenKey`; `policyNewer` says whether the policy is newer than the live bundle
   * version's approval.
   */
  fireTriggers(a: {
    readonly fields: NoInfer<PackFields<S>>;
    readonly values: NoInfer<PackValues<S>>;
    readonly policy: NoInfer<PackPolicy<S>>;
    readonly seen: boolean;
    readonly policyNewer: boolean;
  }): ReadonlyArray<string>;
  /** The extraction identity's input: ids and the run's budget limit in micro-USD, never bytes or spend. */
  extractionInput(a: {
    readonly jobId: JobId;
    readonly item: NoInfer<PackItemRecord<S>>;
    readonly budgetLimit: number;
  }): NoInfer<PackExtractionInput<S>>;
  /**
   * The decision identity's input: the verified fields, the policy and the precedents of the bundle's pinned memory
   * version (AD-12), with the run's budget limit in micro-USD.
   */
  decisionInput(a: {
    readonly jobId: JobId;
    readonly fields: NoInfer<PackFields<S>>;
    readonly policyVersionId: PolicyVersionId;
    readonly policy: NoInfer<PackPolicy<S>>;
    readonly precedents: ReadonlyArray<{ readonly precedentId: PrecedentId; readonly precedent: Precedent }>;
    readonly budgetLimit: number;
  }): NoInfer<PackDecisionInput<S>>;
  /**
   * The extraction identity's prompt, from its input, the bundle and the item's images. At the teacher level it
   * leaves the bundle's examples out itself (REQ-065).
   */
  renderExtraction(
    input: NoInfer<PackExtractionInput<S>>,
    bundle: PromptBundle<NoInfer<PackExtractionInput<S>>, NoInfer<PackFields<S>>>,
    images: ReadonlyArray<PromptImage>,
  ): Prompt.RawInput;
  /**
   * The decision identity's prompt, from its input and the bundle. At the teacher level it leaves the bundle's
   * examples out itself (REQ-065).
   */
  renderDecision(
    input: NoInfer<PackDecisionInput<S>>,
    bundle: PromptBundle<NoInfer<PackDecisionInput<S>>, NoInfer<PackRuling<S>>>,
  ): Prompt.RawInput;
}

/**
 * Checks a pack against the interface while keeping its literal types (its outcomes, its Schemas). Returns the pack
 * unchanged.
 */
export const makeDomainPack = <const S extends PackSchemas<O>, const O extends string>(
  pack: DomainPack<S, O>,
): DomainPack<S, O> => pack;

/** The pack's outcome set as a Schema. */
export const outcomeOf = <P extends DomainPack>(pack: P): Schema.Literals<P["outcomes"]> =>
  Schema.Literals(pack.outcomes);
