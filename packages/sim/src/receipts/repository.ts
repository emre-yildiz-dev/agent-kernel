/**
 * The simulation's right answers in the `sim` schema (story 34, REQ-155). Only `packages/sim` reads or writes them.
 *
 * A row is stored whole: `answer` holds the encoded `RightAnswerRow`, `kind` its kind. The table has no column for
 * the receipt number, so the row's id is derived from it: the primary key refuses a repeated receipt number as the
 * unique image id refuses a repeated image. A write inserts in chunks inside one transaction, so a repeat fails the
 * whole write and nothing is skipped.
 */
import { createHash } from "node:crypto";
import { Db } from "@kernel/db/Db";
import { simRightAnswers } from "@kernel/db/schema/sim";
import { and, eq, sql } from "drizzle-orm";
import { Cause, Context, Effect, Layer, Option, Schema } from "effect";
import { RightAnswerRow } from "../scripted/rightAnswers.js";

/**
 * The database failed, a write repeated a receipt number or an image, or a stored row did not decode. Field-free: a
 * Drizzle error renders the statement with its parameters, so the cause is dropped.
 */
export class SimStoreFailed extends Schema.TaggedError<SimStoreFailed>()("SimStoreFailed", {}) {}

/**
 * The one narrowing point to the database. A typed failure becomes the failure `SimStoreFailed`, which the provider
 * may retry; a defect (a bug) dies as a field-free `SimStoreFailed`, so it is never retried as transient; an
 * interruption stays one. The cause is dropped either way.
 */
const narrow = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, SimStoreFailed, R> =>
  Effect.catchCause(self, (cause) => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
    return Cause.hasDies(cause) ? Effect.die(new SimStoreFailed()) : Effect.fail(new SimStoreFailed());
  });

/** Rows a single INSERT carries: 4 parameters a row stays far below PostgreSQL's 65,535 bind parameters. */
export const WRITE_CHUNK_ROWS = 1_000;

/** A UUID (version 8, name-based) from the receipt number: the same number always gives the same id. */
export const rowIdOf = (receiptNumber: string): string => {
  const hex = createHash("sha256").update(`sim.right_answers|${receiptNumber}`).digest("hex").slice(0, 32).split("");
  hex[12] = "8";
  hex[16] = ((Number.parseInt(hex[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
  const h = hex.join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};

const encodeRow = Schema.encodeEffect(RightAnswerRow);
const decodeRow = Schema.decodeUnknownEffect(RightAnswerRow);

export interface SimRepositoryShape {
  /** Stores every row, or none: a receipt number or image already stored, or repeated in `rows`, fails the write. */
  readonly write: (rows: ReadonlyArray<RightAnswerRow>) => Effect.Effect<void, SimStoreFailed>;
  /** The row whose image has this SHA-256. */
  readonly byImage: (imageId: string) => Effect.Effect<Option.Option<RightAnswerRow>, SimStoreFailed>;
  /** The row with this receipt number: by its derived id (the primary key's index) and `answer->>'receiptNumber'`. */
  readonly byKey: (receiptNumber: string) => Effect.Effect<Option.Option<RightAnswerRow>, SimStoreFailed>;
}

const makeSimRepository = Effect.gen(function* () {
  const db = yield* Db;

  const write = (rows: ReadonlyArray<RightAnswerRow>) =>
    narrow(
      Effect.gen(function* () {
        if (rows.length === 0) return;
        const values = yield* Effect.forEach(rows, (row) =>
          Effect.map(encodeRow(row), (answer) => ({
            id: rowIdOf(row.receiptNumber),
            imageId: row.imageId,
            kind: row.kind,
            answer,
          })),
        );
        yield* db.transaction((tx) =>
          Effect.forEach(
            Array.from({ length: Math.ceil(values.length / WRITE_CHUNK_ROWS) }, (_, i) =>
              values.slice(i * WRITE_CHUNK_ROWS, (i + 1) * WRITE_CHUNK_ROWS),
            ),
            (chunk) => tx.insert(simRightAnswers).values(chunk),
            { discard: true },
          ),
        );
      }),
    );

  const first = (rows: ReadonlyArray<{ readonly answer: unknown }>) =>
    Option.match(Option.fromNullishOr(rows[0]), {
      onNone: () => Effect.succeed(Option.none<RightAnswerRow>()),
      onSome: (row) => Effect.map(decodeRow(row.answer), Option.some),
    });

  const byImage = (imageId: string) =>
    narrow(
      Effect.flatMap(
        db.select({ answer: simRightAnswers.answer }).from(simRightAnswers).where(eq(simRightAnswers.imageId, imageId)),
        first,
      ),
    );

  const byKey = (receiptNumber: string) =>
    narrow(
      Effect.flatMap(
        db
          .select({ answer: simRightAnswers.answer })
          .from(simRightAnswers)
          .where(
            and(
              eq(simRightAnswers.id, rowIdOf(receiptNumber)),
              sql`${simRightAnswers.answer}->>'receiptNumber' = ${receiptNumber}`,
            ),
          ),
        first,
      ),
    );

  return { write, byImage, byKey } satisfies SimRepositoryShape;
});

/** Row access to `sim.right_answers`. **Requires:** `Db`. */
export class SimRepository extends Context.Service<SimRepository, SimRepositoryShape>()("sim/receipts/SimRepository", {
  make: makeSimRepository,
}) {
  static layer = Layer.effect(SimRepository, makeSimRepository);
}
