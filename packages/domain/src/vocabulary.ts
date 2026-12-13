/**
 * The kernel's vocabulary as Schemas (story 4): purpose, level, roles, providers, kinds, the working day.
 */
import { Schema } from "effect";
import { UserId } from "./ids.js";

/** Why a run or a call happened. Every run event and call event names one. */
export const Purpose = Schema.Literals(["live", "shadow", "replay", "question"]);
export type Purpose = typeof Purpose.Type;

export const Level = Schema.Literals(["student", "teacher"]);
export type Level = typeof Level.Type;

/** The identities every domain pack shares. A pack names its own; the reviewer is named only. */
export const SharedIdentity = Schema.Literals(["distiller", "analyst"]);
export type SharedIdentity = typeof SharedIdentity.Type;

/** The name of an agent identity: a shared one or one a domain pack declares. */
export const IdentityName = Schema.NonEmptyString;
export type IdentityName = typeof IdentityName.Type;

/** The three roles of a signed-in person (AD-17). */
export const Role = Schema.Literals(["employee", "finance", "operator"]);
export type Role = typeof Role.Type;

export const Provider = Schema.Literals(["bedrock", "opencode-go", "typesafe", "scripted"]);
export type Provider = typeof Provider.Type;

/** A provider and a model id (AD-10). */
export const ModelReference = Schema.Struct({ provider: Provider, modelId: Schema.NonEmptyString });
export type ModelReference = typeof ModelReference.Type;

/** A kind, as the domain pack's kind function names it. */
export const Kind = Schema.NonEmptyString.pipe(Schema.brand("Kind"));
export type Kind = typeof Kind.Type;

/** The Calendar's working day, an integer counted from the database's first day (AD-15). */
export const WorkingDay = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(Schema.brand("WorkingDay"));
export type WorkingDay = typeof WorkingDay.Type;

/** Who caused a change: a signed-in person, or the bootstrap command. */
export const Actor = Schema.Union([UserId, Schema.Literal("bootstrap")]);
export type Actor = typeof Actor.Type;

/** A workflow step name, such as `extract/student`. */
export const StepName = Schema.NonEmptyString;
export type StepName = typeof StepName.Type;
