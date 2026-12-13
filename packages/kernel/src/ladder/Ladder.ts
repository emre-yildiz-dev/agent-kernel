/**
 * The ladder's read interface (story 12, REQ-080): per kind, earned or not. The ladder is a projection of the record,
 * not a setting (AD-13, AD-14): `Ladder.layer` (story 48, REQ-181) reads `projection.ladder`, which Record keeps equal
 * to the `ladder` rule's fold.
 */
import { Db } from "@kernel/db/Db";
import type { Kind } from "@kernel/domain/vocabulary";
import { Context, Effect, Layer } from "effect";
import { RecordUnavailable } from "../record/errors.js";
import { earnedKindsOf } from "../record/ladder.js";

export class Ladder extends Context.Service<
  Ladder,
  {
    /** Whether the live bundle version has earned the kind. */
    earned(kind: Kind): Effect.Effect<boolean>;
    /** Every kind the live bundle version has earned. */
    readonly earnedKinds: Effect.Effect<ReadonlyArray<Kind>>;
  }
>()("@kernel/kernel/ladder/Ladder") {
  /** A ladder with no earned kind. */
  static readonly empty: Layer.Layer<Ladder> = Layer.succeed(
    Ladder,
    Ladder.of({ earned: () => Effect.succeed(false), earnedKinds: Effect.succeed([]) }),
  );

  /**
   * The ladder of the record, read from its projection. Requires `Db`. A database failure is a defect tagged
   * `RecordUnavailable`: the read interface has no error channel, and the driver's text never leaves.
   */
  static readonly layer: Layer.Layer<Ladder, never, Db> = Layer.effect(
    Ladder,
    Effect.gen(function* () {
      const db = yield* Db;
      const earnedKinds = earnedKindsOf.pipe(
        Effect.provideService(Db, db),
        Effect.catchTag("RecordUnavailable", () => Effect.die(new RecordUnavailable())),
      );
      return Ladder.of({
        earned: (kind) => Effect.map(earnedKinds, (kinds) => kinds.includes(kind)),
        earnedKinds,
      });
    }),
  );
}
