/**
 * Walk step 4, `kind` (story 16, REQ-106, REQ-119): the category from the scoring model (one label of
 * `pack.categories`), then the pack's kind function on the fields that passed the field check and the job's policy
 * version. `KindDerived` is decoded against its Schema before it is appended: a pack result it refuses fails the step.
 * A scoring call that fails, or answers out of range, hands the job off (`ScoringFailed`).
 */
import { KindDerived } from "@kernel/domain/events/walk";
import type { DomainPack } from "@kernel/domain/pack";
import type { Level } from "@kernel/domain/vocabulary";
import { Effect, Schema } from "effect";
import { Gateway } from "../../gateway/Gateway.js";
import { Settings } from "../../settings/Settings.js";
import { categoryDefinition, imageOf } from "../scoring.js";
import {
  appendKeyed,
  findEvent,
  handOff,
  jobReceived,
  ownEvents,
  PackResultInvalid,
  RunNotRecorded,
  type WalkContext,
} from "./context.js";
import { extractStep } from "./extract.js";

export const kindStep = "kind";

export const KindResult = Schema.Literals(["kind-derived", "handed-off"]);
export type KindResult = typeof KindResult.Type;

/** `level` is the level of the extraction whose fields passed the field check. */
export const kind = (pack: DomainPack, ctx: WalkContext, level: Level) =>
  Effect.gen(function* () {
    const own = yield* ownEvents(ctx, kindStep);
    if (findEvent(own, "HandedOff") !== undefined) return "handed-off" as const;
    if (findEvent(own, "KindDerived") !== undefined) return "kind-derived" as const;
    const ended = findEvent(yield* ownEvents(ctx, extractStep(level)), "RunEnded");
    if (ended?.ending._tag !== "Proposed") return yield* new RunNotRecorded();
    const received = yield* jobReceived(ctx);
    const policyVersion = yield* (yield* Settings).policyVersion(received.event.policyVersionId);
    const gateway = yield* Gateway;
    const answered = yield* gateway
      .score({
        subject: { _tag: "Job", jobId: ctx.jobId },
        step: kindStep,
        purpose: ctx.purpose,
        definition: categoryDefinition(pack.categories),
        images: pack.recordImages(received.event.item).slice(0, 1),
        input: (images) => ({ image: imageOf(images) }),
        key: { executionId: ctx.executionId, stepName: kindStep },
      })
      .pipe(Effect.catchTag(["ScoringFailed", "ScoringOutputInvalid"], () => Effect.succeed(undefined)));
    if (answered === undefined) {
      yield* handOff(ctx, kindStep, { _tag: "ScoringFailed" });
      return "handed-off" as const;
    }
    const derived = pack.deriveKind({
      fields: ended.ending.proposal,
      policy: policyVersion.policy,
      category: answered.answers.category.label,
    });
    const event = yield* Schema.decodeUnknownEffect(KindDerived)({
      _tag: "KindDerived",
      jobId: ctx.jobId,
      ...(derived.kind === undefined ? {} : { kind: derived.kind }),
      basis: derived.basis,
    }).pipe(Effect.mapError(() => new PackResultInvalid()));
    yield* appendKeyed(ctx, kindStep, event);
    return "kind-derived" as const;
  });
