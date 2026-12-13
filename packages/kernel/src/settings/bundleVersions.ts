/**
 * The bundle versions' writer and the operator-change rows the bootstrap alone writes (story 73, story 48; REQ-126,
 * REQ-178, REQ-179, REQ-267, REQ-473, REQ-507; INV-11, INV-13).
 *
 * `bundle` and `user` are not setting names, so `propose` refuses them and `Settings.values` ignores them. Their
 * changes mirror `OperatorChanges`: `loosens` false, the Calendar's working day, applied at once, with
 * `OperatorChangeProposed` and `OperatorChangeApplied` through Record.
 *
 * A bundle version is written in one transaction (a savepoint inside the caller's): its applied `bundle` change, the
 * `settings.bundle_versions` row that names it, and `BundleVersionPublished`. The bootstrap writes version 1 as
 * `bootstrap`; an operator publishes every later one (`publishBundleVersion`). Publishing changes nothing live: the
 * gate and a signed promotion do. The record's `BundleVersionPublished` by `bootstrap` is what `Settings` serves as live
 * before any signing.
 */
import { Db } from "@kernel/db/Db";
import { memoryVersions } from "@kernel/db/schema/memory";
import { bundleVersions, operatorChanges } from "@kernel/db/schema/settings";
import { BundleVersionId, type JobId, type MemoryVersionId, OperatorChangeId, type UserId } from "@kernel/domain/ids";
import { bundleDraftOf } from "@kernel/domain/messages/in/operatorChange";
import type { Actor, ModelReference } from "@kernel/domain/vocabulary";
import { eq, sql } from "drizzle-orm";
import { Cause, DateTime, Effect, Schema } from "effect";
import { Calendar } from "../calendar/Calendar.js";
import { Pack } from "../pack.js";
import { EventRefused, RecordUnavailable } from "../record/errors.js";
import { Record } from "../record/Record.js";
import { bundleContentOf, type ExamplePair, resolvePair } from "./bundleContent.js";
import { BundleValuesRefused, ExampleRefused, SettingsUnavailable, ValueRefused } from "./errors.js";
import { currentPolicyRow } from "./Settings.js";
import type { BootstrapOnlySettingName } from "./settingNames.js";
import { settingCodecOf } from "./settingNames.js";

const BOOTSTRAP = "bootstrap";

/** The party key of an actor: `user:<uuid>` for a person, `bootstrap` for the bootstrap command. */
const partyOf = (by: Actor): string => (by === BOOTSTRAP ? BOOTSTRAP : `user:${by}`);

/**
 * Stores an applied operator change of a bootstrap-only name, by `by` with `why`, and appends its two events, in one
 * transaction (a savepoint inside the caller's). The value is JSON already encoded; for `user` it holds a name and a
 * role, never a password. Fails with the driver's error or Record's tags; the caller narrows the former.
 */
const appendAppliedChange = (setting: BootstrapOnlySettingName, value: Schema.Json, by: Actor, why: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const record = yield* Record;
    const calendar = yield* Calendar;
    const changeId = OperatorChangeId.make(Bun.randomUUIDv7());
    yield* db.transaction(() =>
      Effect.gen(function* () {
        const workingDay = yield* calendar.workingDay;
        const now = DateTime.toDateUtc(yield* calendar.now);
        yield* db.insert(operatorChanges).values({
          id: changeId,
          setting,
          value,
          proposer: partyOf(by),
          why,
          loosens: false,
          workingDay,
          proposedAt: now,
          appliedAt: now,
        });
        yield* record.append({ event: { _tag: "OperatorChangeProposed", changeId, setting, value, who: by, why } });
        yield* record.append({ event: { _tag: "OperatorChangeApplied", changeId, setting, value } });
      }),
    );
    return changeId;
  });

/** The bootstrap's applied change of a bootstrap-only name: proposer and why `bootstrap`. */
export const appendBootstrapChange = (setting: BootstrapOnlySettingName, value: Schema.Json) =>
  appendAppliedChange(setting, value, BOOTSTRAP, BOOTSTRAP);

/**
 * Writes bundle version `number` by `by`: the applied `bundle` change holding the encoded content, the row that names
 * it and pins `memoryVersionId` (the content names the same one), and `BundleVersionPublished` with the draft, in one
 * transaction. Returns the version's id.
 */
const writeBundleVersion = (a: {
  readonly number: number;
  readonly memoryVersionId: MemoryVersionId;
  readonly content: Schema.Json;
  readonly by: Actor;
  readonly why: string;
}) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const record = yield* Record;
    const pack = yield* Pack;
    // A documented narrowing: a pack's Schemas need no services. The draft codec drops `pairs`.
    const bundle = yield* Schema.decodeUnknownEffect(
      Schema.toCodecJson(bundleDraftOf(pack)) as unknown as Schema.ConstraintCodec<unknown, unknown>,
    )(a.content);
    const id = BundleVersionId.make(Bun.randomUUIDv7());
    yield* db.transaction(() =>
      Effect.gen(function* () {
        const changeId = yield* appendAppliedChange("bundle", a.content, a.by, a.why);
        yield* db
          .insert(bundleVersions)
          .values({ id, number: a.number, memoryVersionId: a.memoryVersionId, changeId, content: a.content });
        yield* record.append({
          event: { _tag: "BundleVersionPublished", bundleVersionId: id, by: a.by, bundle } as never,
        });
      }),
    );
    return id;
  });

/** Publishes bundle version `number` as the bootstrap (story 73). Returns the bundle version's id. */
export const insertBundleVersion = (a: {
  readonly number: number;
  readonly memoryVersionId: MemoryVersionId;
  readonly content: Schema.Json;
}) => writeBundleVersion({ ...a, by: BOOTSTRAP, why: BOOTSTRAP });

/** Every refusal or failure a publication may end in, each a field-free tag. */
export type PublishBundleError =
  | ValueRefused
  | ExampleRefused
  | BundleValuesRefused
  | EventRefused
  | RecordUnavailable
  | SettingsUnavailable;

/**
 * The writer's one narrowing point: the refusals and Record's tags pass through, an interruption stays one, and every
 * other failure or defect becomes `SettingsUnavailable` with its cause dropped (a Drizzle error holds bound parameters).
 * A publication that loses the version number's unique key to a concurrent one ends here: a resend is safe.
 */
const seal = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, PublishBundleError, R> =>
  Effect.catchCause(self, (cause): Effect.Effect<never, PublishBundleError> => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
    for (const reason of cause.reasons) {
      if (
        Cause.isFailReason(reason) &&
        (reason.error instanceof ValueRefused ||
          reason.error instanceof ExampleRefused ||
          reason.error instanceof BundleValuesRefused ||
          reason.error instanceof EventRefused ||
          reason.error instanceof RecordUnavailable)
      ) {
        return Effect.fail(reason.error);
      }
    }
    return Effect.fail(new SettingsUnavailable());
  });

/** A bundle draft as the `PublishBundle` message decodes it. */
export interface BundleDraft {
  readonly model: ModelReference;
  readonly memoryVersionId: MemoryVersionId;
  readonly instructions: { readonly [identity: string]: string };
  readonly examples: ReadonlyArray<{ readonly jobId: JobId; readonly answer: string }>;
  readonly values: unknown;
}

/**
 * Publishes `draft` as a new bundle version by operator `by` with `why` (REQ-178), in one transaction, after its
 * checks, each read inside it:
 *
 * - its pinned memory version exists, it holds instructions for each of the pack's identities, and no example job is
 *   named twice, else `ValueRefused`;
 * - the pack accepts its values under the current policy (REQ-473), else `BundleValuesRefused`;
 * - each example resolves into an agreeing pair (REQ-179, REQ-507), else `ExampleRefused`.
 *
 * The version's number is the highest stored plus one; its content is the draft with the pairs. A refusal writes no row
 * and no event. Returns the new version's id.
 */
export const publishBundleVersion = (draft: BundleDraft, by: UserId, why: string) =>
  seal(
    Effect.gen(function* () {
      const db = yield* Db;
      const record = yield* Record;
      const pack = yield* Pack;
      return yield* db.transaction(() =>
        Effect.gen(function* () {
          const pinned = yield* db
            .select({ id: memoryVersions.id })
            .from(memoryVersions)
            .where(eq(memoryVersions.id, draft.memoryVersionId));
          if (pinned.length === 0) return yield* new ValueRefused();
          for (const identity of [pack.schemas.extraction.name, pack.schemas.decision.name]) {
            if (!Object.hasOwn(draft.instructions, identity)) return yield* new ValueRefused();
          }
          const jobIds = draft.examples.map((example) => example.jobId);
          if (new Set(jobIds).size !== jobIds.length) return yield* new ValueRefused();

          const current = yield* currentPolicyRow(db);
          if (current === undefined) return yield* new SettingsUnavailable();
          const policy = yield* Schema.decodeUnknownEffect(settingCodecOf(pack, "policy"))(
            current._tag === "Stored" ? current.row.content : current.row.value,
          );
          if (pack.bundleRefusal({ values: draft.values, policy }) !== undefined) {
            return yield* new BundleValuesRefused();
          }

          const pairs: Array<ExamplePair> = [];
          for (const example of draft.examples) {
            const pair = resolvePair(pack, example, yield* record.eventsOfJob(example.jobId));
            if (pair instanceof ExampleRefused) return yield* pair;
            pairs.push(pair);
          }

          // A documented narrowing: a pack's Schemas need no services.
          const content = (yield* Schema.encodeUnknownEffect(
            Schema.toCodecJson(bundleContentOf(pack)) as unknown as Schema.ConstraintCodec<unknown, unknown>,
          )({ ...draft, pairs })) as Schema.Json;
          const [highest] = yield* db
            .select({ number: sql<number>`coalesce(max(${bundleVersions.number}), 0)`.mapWith(Number) })
            .from(bundleVersions);
          return yield* writeBundleVersion({
            number: (highest?.number ?? 0) + 1,
            memoryVersionId: draft.memoryVersionId,
            content,
            by,
            why,
          });
        }),
      );
    }),
  );
