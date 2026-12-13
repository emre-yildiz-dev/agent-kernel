/**
 * The scripted provider's right answers from the `sim` schema (story 34, REQ-155): `RightAnswers` over
 * `SimRepository`, with the receipt readers. A store failure reaches the provider as a retryable `AiError`
 * (`InternalProviderError`), field-free like every scripted error. Each built layer has its own attempt counter.
 */
import type { Db } from "@kernel/db/Db";
import { Effect, Layer, Ref } from "effect";
import { AiError } from "effect/ai";
import { SimRepository, type SimStoreFailed } from "../receipts/repository.js";
import { receiptReaders } from "../receipts/steps.js";
import { RightAnswers } from "./rightAnswers.js";

const storeFailure = (method: string) => (_: SimStoreFailed) =>
  AiError.make({
    module: "RightAnswers",
    method,
    reason: new AiError.InternalProviderError({ description: "The simulation's right answers are unavailable" }),
  });

export const rightAnswersFromDatabase: Layer.Layer<RightAnswers, never, Db> = Layer.effect(
  RightAnswers,
  Effect.gen(function* () {
    const repository = yield* SimRepository;
    const attempts = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
    return RightAnswers.of({
      byImage: (imageId) => Effect.mapError(repository.byImage(imageId), storeFailure("byImage")),
      byKey: (key) => Effect.mapError(repository.byKey(key), storeFailure("byKey")),
      readers: receiptReaders,
      attempt: (callKey) =>
        Ref.modify(attempts, (counts) => {
          const count = (counts.get(callKey) ?? 0) + 1;
          return [count, new Map(counts).set(callKey, count)];
        }),
    });
  }),
).pipe(Layer.provide(SimRepository.layer));
