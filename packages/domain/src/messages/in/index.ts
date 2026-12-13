/**
 * The five in messages (story 4, AD-3). Messages that carry pack content are built from the pack.
 */
import { Schema } from "effect";
import type { DomainPack } from "../../pack.js";
import { humanVerdictOf } from "./humanVerdict.js";
import { jobOf } from "./job.js";
import { operatorChangeOf } from "./operatorChange.js";
import { policyVersionOf } from "./policyVersion.js";
import { Question } from "./question.js";

export * from "./humanVerdict.js";
export * from "./job.js";
export * from "./operatorChange.js";
export * from "./policyVersion.js";
export * from "./question.js";

/** Every in message of a pack. Inbox decodes with the default options: an identity key a caller adds is dropped. */
export const inMessageOf = <P extends DomainPack>(pack: P) =>
  Schema.Union([jobOf(pack), humanVerdictOf(pack), policyVersionOf(pack), Question, operatorChangeOf(pack)]);
