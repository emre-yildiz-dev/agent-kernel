/**
 * The `Question` in message (story 4, AD-21): a question in natural language. The asker is the principal.
 */
import { Schema } from "effect";

export const Question = Schema.TaggedStruct("Question", {
  text: Schema.NonEmptyString.check(Schema.isMaxLength(2000)),
});
export type Question = typeof Question.Type;
