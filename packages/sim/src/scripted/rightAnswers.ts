/**
 * The right answers of the scripted provider (story 9). One row per synthetic receipt: its receipt number, the
 * fingerprint of its image, its kind and sub-kind, the right (and optionally a wrong) answer for each step, and the
 * scripted test cases that change how a step answers.
 *
 * `RightAnswers` is the contract the provider reads. This story gives it an in-memory layer; story 34 implements it
 * over the `sim` schema of the simulation database. Every read of a request goes through the `Readers` the table
 * supplies, so the provider knows no receipt-specific prompt format.
 */
import { ImageId } from "@kernel/domain/ids";
import { Precedent } from "@kernel/domain/proposals";
import { Kind } from "@kernel/domain/vocabulary";
import { Context, Effect, Layer, Option, Ref, Schema } from "effect";
import type { AiError } from "effect/ai";

/** A test case scripted on one step of one row. */
export const ScriptedCase = Schema.TaggedUnion({
  /** The answer is given, but the finish part reports no token totals. */
  MissingUsage: {},
  /** No answer: no text for a structured output, the key omitted for a decision. */
  NoAnswer: {},
  /** The first `failures` attempts fail with a retryable error; later attempts give the right answer. */
  TransientError: { failures: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)) },
  /** Text that fails the output Schema, or a decision answer out of range. */
  MalformedOutput: {},
  /** The answer stored here, which holds a precedent. */
  UnclearClause: { answer: Schema.Json },
  /** The answer stored here when the request contains `marker`, the right answer otherwise. */
  PrecedentDependent: { marker: Schema.NonEmptyString, answer: Schema.Json },
});
export type ScriptedCase = typeof ScriptedCase.Type;

/** The answers stored for one step. With no `wrong` stored, a weak model id gives the right one. */
export const StoredAnswer = Schema.Struct({ right: Schema.Json, wrong: Schema.optionalKey(Schema.Json) });
export type StoredAnswer = typeof StoredAnswer.Type;

export const RightAnswerRow = Schema.Struct({
  receiptNumber: Schema.NonEmptyString,
  imageId: ImageId,
  kind: Kind,
  subKind: Schema.NonEmptyString,
  /** By step: a structured output's name (mapped through `Readers.steps`) or a decision key. */
  answers: Schema.Record(Schema.String, StoredAnswer),
  cases: Schema.optionalKey(Schema.Record(Schema.String, ScriptedCase)),
  /**
   * Story 108: the receipt's clause is unclear. A call of `step` whose prompt holds no example turn (every teacher
   * call, REQ-065) gets the stored answer with `precedent` added. A prompt with example turns gets the stored answer.
   */
  unclear: Schema.optionalKey(Schema.Struct({ step: Schema.NonEmptyString, precedent: Precedent })),
});
export type RightAnswerRow = typeof RightAnswerRow.Type;

/** An original statement the distiller is asked to merge, with its precedent id. */
export interface Original {
  readonly id: string;
  readonly text: string;
}

/** How the provider reads a request. The table supplies them; the provider has no prompt format of its own. */
export interface Readers {
  /** The lookup key (the receipt number) in a request without an image, if any. */
  readonly key: (text: string) => string | undefined;
  /** The originals in a distiller request. */
  readonly originals: (text: string) => ReadonlyArray<Original>;
  /** The question in a planning request. */
  readonly question: (text: string) => string;
  /** Maps a structured output's name to the step it answers. Unmapped names are their own step. */
  readonly steps?: Readonly<Record<string, string>>;
}

const ORIGINAL_LINE = /^\[([^\]\s]+)\]\s+(.+)$/;

/** Originals are lines `[<id>] <statement>`; the question is the whole text; there is no key. */
export const defaultReaders: Readers = {
  key: () => undefined,
  originals: (text) =>
    text.split("\n").flatMap((line) => {
      const match = ORIGINAL_LINE.exec(line.trim());
      return match === null ? [] : [{ id: match[1] ?? "", text: (match[2] ?? "").trim() }];
    }),
  question: (text) => text,
};

export interface RightAnswersShape {
  /** The row whose image has this SHA-256 (64 lower-case hex digits). */
  readonly byImage: (imageId: string) => Effect.Effect<Option.Option<RightAnswerRow>, AiError.AiError>;
  /** The row with this receipt number. */
  readonly byKey: (key: string) => Effect.Effect<Option.Option<RightAnswerRow>, AiError.AiError>;
  readonly readers: Readers;
  /** Counts one more attempt of a call and returns the count, starting at 1. */
  readonly attempt: (callKey: string) => Effect.Effect<number>;
}

export class RightAnswers extends Context.Service<RightAnswers, RightAnswersShape>()("sim/scripted/RightAnswers") {
  /** An in-memory table. Each built layer has its own attempt counter. */
  static inMemory = (
    rows: ReadonlyArray<RightAnswerRow>,
    readers: Readers = defaultReaders,
  ): Layer.Layer<RightAnswers> =>
    Layer.effect(
      RightAnswers,
      Effect.gen(function* () {
        const attempts = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
        const images = new Map(rows.map((row) => [row.imageId as string, row]));
        const keys = new Map(rows.map((row) => [row.receiptNumber, row]));
        return RightAnswers.of({
          byImage: (imageId) => Effect.succeed(Option.fromNullishOr(images.get(imageId))),
          byKey: (key) => Effect.succeed(Option.fromNullishOr(keys.get(key))),
          readers,
          attempt: (callKey) =>
            Ref.modify(attempts, (counts) => {
              const count = (counts.get(callKey) ?? 0) + 1;
              return [count, new Map(counts).set(callKey, count)];
            }),
        });
      }),
    );
}
