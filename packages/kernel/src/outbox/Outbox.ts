/**
 * The Outbox (story 22, INV-3, INV-17, AD-3, AD-16, AD-17, AD-22 rule 6): the one way out. It writes nothing. Each
 * read checks the principal's role against the read's line (`RoleRefused`), then the principal's scope against the
 * job (`NotVisible`: a job that does not exist and another person's job are the same answer), and checks every value
 * it hands out by encoding it with its out message's Schema. A value its Schema refuses is `RecordUnavailable`: a
 * stored row that does not read back.
 *
 * - `decision(jobId, p)`, `handOff(jobId, p)`: the job's out message, or `NotYetIssued` for a visible job without it.
 * - `image(imageId, p)`: the stored bytes with their media type, for an image of a job the principal sees: finance
 *   sees the images of jobs in its queue and of jobs it has judged.
 * - `export(name, p, params)`: one record export; `jobs`, `trace`, `energy`, `cost`, `session`, `settingsLog`,
 *   `financeQueue`, `updates` and `memory` are built.
 */
import { Db } from "@kernel/db/Db";
import { queue } from "@kernel/db/schema/projection";
import { events } from "@kernel/db/schema/record";
import { ImageMediaType as ImageMediaTypeSchema } from "@kernel/domain/api/api";
import { RoleRefused } from "@kernel/domain/api/errors";
import type { Principal } from "@kernel/domain/api/session";
import type { NotBuiltYet } from "@kernel/domain/errors";
import type { ImageId, JobId, UserId } from "@kernel/domain/ids";
import { decisionOf } from "@kernel/domain/messages/out/decision";
import { recordExportOf } from "@kernel/domain/messages/out/exports/index";
import { HandOff } from "@kernel/domain/messages/out/handOff";
import type { DomainPack } from "@kernel/domain/pack";
import { and, eq, inArray, sql } from "drizzle-orm";
import { Context, Effect, Exit, Layer, Option, Schema } from "effect";
import type { Calendar } from "../calendar/Calendar.js";
import { Pack } from "../pack.js";
import { RecordUnavailable, unavailable } from "../record/errors.js";
import { type ImageMediaType, Record } from "../record/Record.js";
import { type Read, scopeOf, sees } from "./access.js";
import { NotVisible, NotYetIssued } from "./errors.js";
import { type ExportName, exportTable } from "./exports.js";
import { type DecisionMessage, decisionMessageOf, handOffMessageOf, receivedOf } from "./jobs.js";

export type { ExportName } from "./exports.js";
export type { DecisionMessage, JobsExport } from "./jobs.js";

/** Every record export of the pack, as a value. */
export type RecordExport = ReturnType<typeof recordExportOf<DomainPack>>["Type"];

/** A stored image as the Outbox hands it out. */
export interface ImageRead {
  readonly mediaType: ImageMediaType;
  readonly bytes: Uint8Array;
}

type Built = ReturnType<(typeof exportTable)[ExportName]["build"]>;

export interface OutboxShape {
  decision(
    jobId: JobId,
    principal: Principal,
  ): Effect.Effect<DecisionMessage, RoleRefused | NotVisible | NotYetIssued | RecordUnavailable>;
  handOff(
    jobId: JobId,
    principal: Principal,
  ): Effect.Effect<HandOff, RoleRefused | NotVisible | NotYetIssued | RecordUnavailable>;
  image(imageId: ImageId, principal: Principal): Effect.Effect<ImageRead, RoleRefused | NotVisible | RecordUnavailable>;
  /**
   * One record export. `params` is for the exports that take one: `trace` a job id, `energy` a range of days, `memory`
   * a run id.
   */
  export<N extends ExportName>(
    name: N,
    principal: Principal,
    params?: unknown,
  ): Effect.Effect<Extract<RecordExport, { readonly _tag: N }>, RoleRefused | NotBuiltYet | Effect.Error<Built>>;
}

/** The scope of a role for a read, or `RoleRefused` for a role the read does not name. */
const scopeFor = (read: Read, principal: Principal) => {
  const scope = scopeOf(read, principal.role);
  return scope === undefined ? Effect.fail(new RoleRefused()) : Effect.succeed(scope);
};

export class Outbox extends Context.Service<Outbox, OutboxShape>()("@kernel/kernel/outbox/Outbox") {
  /** Requires `Db`, Record, the pack and the Calendar (the `session` export). */
  static readonly layer: Layer.Layer<Outbox, never, Db | Record | Pack | Calendar> = Layer.effect(
    Outbox,
    Effect.gen(function* () {
      const db = yield* Db;
      const record = yield* Record;
      const pack = yield* Pack;
      const context = yield* Effect.context<Db | Record | Pack | Calendar>();

      // Documented narrowings: a pack's Schemas need no services.
      const checkedBy = <A>(schema: Schema.Top) => {
        const encode = Schema.encodeUnknownEffect(schema as unknown as Schema.ConstraintCodec<A, unknown>);
        return (value: A) =>
          Effect.as(
            Effect.mapError(encode(value), () => new RecordUnavailable()),
            value,
          );
      };
      const checkDecision = checkedBy<DecisionMessage>(decisionOf(pack));
      const checkHandOff = checkedBy<HandOff>(HandOff);
      const checkImage = checkedBy<ImageRead>(
        Schema.Struct({ mediaType: ImageMediaTypeSchema, bytes: Schema.Uint8Array }),
      );
      const checkExport = checkedBy<RecordExport>(recordExportOf(pack));
      const decodeItem = Schema.decodeUnknownExit(
        Schema.toCodecJson(pack.schemas.itemRecord) as unknown as Schema.ConstraintCodec<unknown, unknown>,
      );

      /** The job's events and its submitter, if the principal sees it under `scope`; else `NotVisible`. */
      const visibleJob = (jobId: JobId, principal: Principal, read: "decision" | "handOff") =>
        Effect.gen(function* () {
          const scope = yield* scopeFor(read, principal);
          const stored = yield* record.eventsOfJob(jobId);
          const received = receivedOf(stored);
          const submitter = (received?.event as { readonly submitter?: UserId } | undefined)?.submitter;
          if (submitter === undefined || !sees(scope, submitter, principal)) return yield* new NotVisible();
          return stored;
        });

      const decision = (jobId: JobId, principal: Principal) =>
        Effect.gen(function* () {
          const message = decisionMessageOf(yield* visibleJob(jobId, principal, "decision"));
          if (message === undefined) return yield* new NotYetIssued();
          return yield* checkDecision(message);
        });

      const handOff = (jobId: JobId, principal: Principal) =>
        Effect.gen(function* () {
          const message = handOffMessageOf(yield* visibleJob(jobId, principal, "handOff"));
          if (message === undefined) return yield* new NotYetIssued();
          return yield* checkHandOff(message);
        });

      /** Whether `userId` submitted a job whose recorded item names the image. */
      const submittedImage = (userId: UserId, imageId: ImageId) =>
        unavailable(
          Effect.map(
            db
              .select({ payload: events.payload })
              .from(events)
              .where(and(eq(events.type, "JobReceived"), sql`${events.payload}->>'submitter' = ${userId}`)),
            (rows) =>
              rows.some((row) => {
                const item = decodeItem((row.payload as { readonly item?: unknown }).item);
                return Exit.isSuccess(item) && pack.recordImages(item.value as never).includes(imageId);
              }),
          ),
        );

      /** Whether the image belongs to a job in finance's queue or one finance has judged (REQ-340). */
      const queuedImage = (imageId: ImageId) =>
        unavailable(
          Effect.gen(function* () {
            const queuedJobs = yield* db.selectDistinct({ jobId: queue.jobId }).from(queue);
            const judgedJobs = yield* db
              .selectDistinct({ jobId: events.jobId })
              .from(events)
              .where(eq(events.type, "VerdictReceived"));
            const jobIds = [
              ...new Set([...queuedJobs, ...judgedJobs].flatMap((row) => (row.jobId === null ? [] : [row.jobId]))),
            ];
            if (jobIds.length === 0) return false;
            const rows = yield* db
              .select({ payload: events.payload })
              .from(events)
              .where(and(eq(events.type, "JobReceived"), inArray(events.jobId, jobIds)));
            return rows.some((row) => {
              const item = decodeItem((row.payload as { readonly item?: unknown }).item);
              return Exit.isSuccess(item) && pack.recordImages(item.value as never).includes(imageId);
            });
          }),
        );

      const image = (imageId: ImageId, principal: Principal) =>
        Effect.gen(function* () {
          const scope = yield* scopeFor("image", principal);
          if (scope === "queued" && !(yield* queuedImage(imageId))) return yield* new NotVisible();
          if (scope === "own" && !(yield* submittedImage(principal.userId, imageId))) return yield* new NotVisible();
          const stored = yield* record.readImage(imageId);
          if (Option.isNone(stored)) return yield* new NotVisible();
          return yield* checkImage(stored.value);
        });

      const exportOf = (name: ExportName, principal: Principal, params?: unknown) =>
        Effect.gen(function* () {
          const entry = exportTable[name];
          if (!entry.roles.includes(principal.role)) return yield* new RoleRefused();
          const value = yield* Effect.provideContext(
            entry.build(principal, params) as Effect.Effect<
              RecordExport,
              Effect.Error<Built>,
              Db | Record | Pack | Calendar
            >,
            context,
          );
          return yield* checkExport(value);
        });

      return Outbox.of({
        decision,
        handOff,
        image,
        export: exportOf as OutboxShape["export"],
      });
    }),
  );
}
