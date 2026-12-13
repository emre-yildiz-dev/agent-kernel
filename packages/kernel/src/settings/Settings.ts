/**
 * Settings (story 12, REQ-080, REQ-081, AD-10, AD-13): the setting values, the model references of the teacher, the
 * scoring model and the analyst, the live bundle version and the policy. Read only here: settings change by operator
 * change (`OperatorChanges`, story 23), the policy by `PolicyVersion` message (`policyVersions.ts`, story 36). The
 * fixed layer serves what it is handed; the live layer (story 23) serves the fold of applied operator changes and the
 * published bundle versions.
 */
import { Db, type DbShape } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import { bundleVersions, operatorChanges, type policyVersions } from "@kernel/db/schema/settings";
import { BundleVersionId, PolicyVersionId } from "@kernel/domain/ids";
import { bundleDraftOf } from "@kernel/domain/messages/in/operatorChange";
import type { DomainPack, PackPolicy } from "@kernel/domain/pack";
import type { ModelReference } from "@kernel/domain/vocabulary";
import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { Cause, Context, DateTime, Effect, Layer, Schema } from "effect";
import { Pack } from "../pack.js";
import { type ExamplePair, examplePairsOf } from "./bundleContent.js";
import { SettingsUnavailable } from "./errors.js";
import { latestPolicyVersionRow, policyVersionRow } from "./policyVersions.js";
import { defaultSettingValues, SettingValues } from "./SettingValues.js";
import { isValueName, type SettingName, settingCodecOf, type ValueName } from "./settingNames.js";

/**
 * A bundle version: its id, when its promotion was signed or it was published, its content, and the pairs its examples
 * were resolved into at publication (story 48, REQ-507). The bootstrap's version has no pairs.
 */
export interface BundleVersion<P extends DomainPack = DomainPack> {
  readonly bundleVersionId: BundleVersionId;
  readonly approvedAt: DateTime.Utc;
  readonly bundle: ReturnType<typeof bundleDraftOf<P>>["Type"];
  readonly pairs?: ReadonlyArray<ExamplePair<P>>;
}

/** A policy version: its id, when it was stored, and the pack's policy content. */
export interface PolicyVersion<P extends DomainPack = DomainPack> {
  readonly policyVersionId: PolicyVersionId;
  readonly storedAt: DateTime.Utc;
  readonly policy: PackPolicy<P["schemas"]>;
}

/** The model references that are settings (AD-10). The student's is part of its bundle version. */
export interface ModelReferences {
  readonly teacher: ModelReference;
  readonly scoring: ModelReference;
  readonly analyst: ModelReference;
}

/** No bundle version has the id asked for. */
export class BundleVersionNotFound extends Schema.TaggedError<BundleVersionNotFound>()("BundleVersionNotFound", {}) {}

/** No policy version has the id asked for. */
export class PolicyVersionNotFound extends Schema.TaggedError<PolicyVersionNotFound>()("PolicyVersionNotFound", {}) {}

/** What Settings answers, with the pack's content types. */
export interface SettingsShape<P extends DomainPack = DomainPack> {
  readonly values: Effect.Effect<SettingValues>;
  readonly models: Effect.Effect<ModelReferences>;
  /** The one live bundle version of the database. */
  readonly liveBundle: Effect.Effect<BundleVersion<P>>;
  bundleVersion(id: BundleVersionId): Effect.Effect<BundleVersion<P>, BundleVersionNotFound>;
  /** The current policy version: the newest one stored, else the bootstrap's seed. */
  readonly policy: Effect.Effect<PolicyVersion<P>>;
  policyVersion(id: PolicyVersionId): Effect.Effect<PolicyVersion<P>, PolicyVersionNotFound>;
}

/** The not-found errors a read may fail with; every other failure is a defect. */
type NotFound = BundleVersionNotFound | PolicyVersionNotFound;

/**
 * Keeps `BundleVersionNotFound` and `PolicyVersionNotFound` and an interruption; every other failure or defect dies
 * as `SettingsUnavailable`, with its cause dropped.
 */
const defect = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, Extract<E, NotFound>, R> =>
  Effect.catchCause(self, (cause): Effect.Effect<never, Extract<E, NotFound>> => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
    const kept = cause.reasons.find(
      (reason) =>
        Cause.isFailReason(reason) &&
        (reason.error instanceof BundleVersionNotFound || reason.error instanceof PolicyVersionNotFound),
    );
    return kept !== undefined && Cause.isFailReason(kept)
      ? Effect.fail(kept.error as Extract<E, NotFound>)
      : Effect.die(new SettingsUnavailable());
  });

/**
 * The latest applied operator change of a setting, by `applied_at` then id, or undefined. Read inside
 * a caller's transaction, it reads that transaction's connection.
 */
export const latestApplied = (db: DbShape, setting: SettingName) =>
  Effect.map(
    db
      .select()
      .from(operatorChanges)
      .where(and(eq(operatorChanges.setting, setting), isNotNull(operatorChanges.appliedAt)))
      .orderBy(desc(operatorChanges.appliedAt), desc(operatorChanges.id))
      .limit(1),
    (rows) => rows[0],
  );

/** The current fold value of a setting as JSON: its latest applied change's value, else its PoC default encoded. */
export const currentValueJson = (db: DbShape, pack: DomainPack, name: ValueName) =>
  Effect.gen(function* () {
    const row = yield* latestApplied(db, name);
    if (row !== undefined) return row.value as unknown;
    return yield* Schema.encodeUnknownEffect(settingCodecOf(pack, name))(defaultSettingValues[name]);
  });

/**
 * The current policy's source by the one-writer rule (story 36): the newest stored policy version once one exists,
 * else the bootstrap's applied `policy` operator change, else undefined. Read inside a caller's transaction, it reads
 * that transaction's connection.
 */
export const currentPolicyRow = (db: DbShape) =>
  Effect.gen(function* () {
    const stored = yield* latestPolicyVersionRow(db);
    if (stored !== undefined) return { _tag: "Stored", row: stored } as const;
    const seeded = yield* latestApplied(db, "policy");
    if (seeded !== undefined) return { _tag: "Seeded", row: seeded } as const;
    return undefined;
  });

/** The bundle version a `PromotionSigned` or `BundleVersionPublished` payload names. */
const namedVersion = (payload: unknown) =>
  Effect.gen(function* () {
    const id = (payload as { readonly bundleVersionId?: unknown } | null)?.bundleVersionId;
    if (typeof id !== "string") return yield* Effect.die(new SettingsUnavailable());
    return BundleVersionId.make(id);
  });

/**
 * The live bundle version, read from the record (story 48, REQ-180, AD-2): the version of the latest `PromotionSigned`
 * by record position, with its signing time; else, before any signing, the bootstrap's own `BundleVersionPublished`
 * (by `bootstrap`, the earliest), with no signing time. A database with neither dies `SettingsUnavailable`. The one
 * place the live version is decided.
 */
export const liveVersionRow = (db: DbShape) =>
  Effect.gen(function* () {
    const [signed] = yield* db
      .select({ payload: events.payload, recordedAt: events.recordedAt })
      .from(events)
      .where(eq(events.type, "PromotionSigned"))
      .orderBy(desc(events.position))
      .limit(1);
    if (signed !== undefined) {
      return { bundleVersionId: yield* namedVersion(signed.payload), signedAt: signed.recordedAt as Date | undefined };
    }
    const [seeded] = yield* db
      .select({ payload: events.payload })
      .from(events)
      .where(and(eq(events.type, "BundleVersionPublished"), sql`${events.payload}->>'by' = 'bootstrap'`))
      .orderBy(asc(events.position))
      .limit(1);
    if (seeded === undefined) return yield* Effect.die(new SettingsUnavailable());
    return { bundleVersionId: yield* namedVersion(seeded.payload), signedAt: undefined as Date | undefined };
  });

/** When a bundle version's latest `PromotionSigned` was recorded, or undefined when none names it. */
const signedAtOf = (db: DbShape, id: BundleVersionId) =>
  Effect.map(
    db
      .select({ recordedAt: events.recordedAt })
      .from(events)
      .where(and(eq(events.type, "PromotionSigned"), sql`${events.payload}->>'bundleVersionId' = ${id}`))
      .orderBy(desc(events.position))
      .limit(1),
    (rows) => rows[0]?.recordedAt,
  );

export class Settings extends Context.Service<Settings, SettingsShape>()("@kernel/kernel/settings/Settings") {
  /**
   * Settings fixed on one bundle version, one policy version and the model references it is handed, with the PoC
   * defaults unless other values are handed.
   */
  static readonly fixed = <P extends DomainPack>(a: {
    readonly bundle: BundleVersion<P>;
    readonly policy: PolicyVersion<P>;
    readonly models: ModelReferences;
    readonly values?: SettingValues;
  }): Layer.Layer<Settings> => {
    const shape: SettingsShape<P> = {
      values: Effect.succeed(a.values ?? defaultSettingValues),
      models: Effect.succeed(a.models),
      liveBundle: Effect.succeed(a.bundle),
      bundleVersion: (id) =>
        id === a.bundle.bundleVersionId ? Effect.succeed(a.bundle) : Effect.fail(new BundleVersionNotFound()),
      policy: Effect.succeed(a.policy),
      policyVersion: (id) =>
        id === a.policy.policyVersionId ? Effect.succeed(a.policy) : Effect.fail(new PolicyVersionNotFound()),
    };
    return Layer.succeed(Settings, shape);
  };

  /**
   * Settings as the fold of applied operator changes (story 23, AD-13), with the published bundle versions; the
   * live one is read from the record (`liveVersionRow`, story 48). The policy
   * is the newest stored policy version (story 36) once one exists, else the bootstrap's `policy` operator change;
   * `policyVersion(id)` finds an id in either. Requires `Db` and `Pack`. Every read goes to the database. A database
   * or decode failure, or a model reference, policy or bundle version that was never written, is a defect tagged
   * `SettingsUnavailable`: the read interface has no error channel, and the Drizzle error, whose text holds bound
   * parameters, never leaves.
   */
  static readonly layer: Layer.Layer<Settings, never, Db | Pack> = Layer.effect(
    Settings,
    Effect.gen(function* () {
      const db = yield* Db;
      const pack = yield* Pack;
      const decode = (name: SettingName, value: unknown) =>
        Schema.decodeUnknownEffect(settingCodecOf(pack, name))(value);
      // A documented narrowing: a pack's Schemas need no services.
      const bundleCodec = Schema.toCodecJson(bundleDraftOf(pack)) as unknown as Schema.ConstraintCodec<
        BundleVersion["bundle"],
        unknown
      >;
      const decodeBundle = Schema.decodeUnknownEffect(bundleCodec);
      // The same narrowing for the pairs.
      const decodePairs = Schema.decodeUnknownEffect(
        Schema.toCodecJson(examplePairsOf(pack)) as unknown as Schema.ConstraintCodec<
          ReadonlyArray<ExamplePair>,
          unknown
        >,
      );

      const valueNames = Object.keys(SettingValues.fields);

      const values = defect(
        Effect.gen(function* () {
          const rows = yield* db
            .select({ setting: operatorChanges.setting, value: operatorChanges.value })
            .from(operatorChanges)
            .where(and(isNotNull(operatorChanges.appliedAt), inArray(operatorChanges.setting, valueNames)))
            .orderBy(asc(operatorChanges.appliedAt), asc(operatorChanges.id));
          const folded: Record<string, unknown> = { ...defaultSettingValues };
          for (const row of rows) {
            if (isValueName(row.setting)) folded[row.setting] = yield* decode(row.setting, row.value);
          }
          return folded as SettingValues;
        }),
      );

      const model = (name: "teacherModel" | "scoringModel" | "analystModel") =>
        Effect.gen(function* () {
          const row = yield* latestApplied(db, name);
          if (row === undefined) return yield* Effect.die(new SettingsUnavailable());
          return (yield* decode(name, row.value)) as ModelReference;
        });

      const models = defect(
        Effect.gen(function* () {
          return {
            teacher: yield* model("teacherModel"),
            scoring: yield* model("scoringModel"),
            analyst: yield* model("analystModel"),
          } satisfies ModelReferences;
        }),
      );

      /** The bootstrap's fixture policy: an applied `policy` operator change (REQ-270). */
      const seededPolicyOf = (row: typeof operatorChanges.$inferSelect) =>
        Effect.gen(function* () {
          if (row.appliedAt === null) return yield* Effect.die(new SettingsUnavailable());
          return {
            policyVersionId: PolicyVersionId.make(row.id),
            storedAt: DateTime.fromDateUnsafe(row.appliedAt),
            policy: yield* decode("policy", row.value),
          } satisfies PolicyVersion;
        });

      /** A policy version sent in a `PolicyVersion` message (story 36). */
      const storedPolicyOf = (row: typeof policyVersions.$inferSelect) =>
        Effect.gen(function* () {
          return {
            policyVersionId: PolicyVersionId.make(row.id),
            storedAt: DateTime.fromDateUnsafe(row.receivedAt),
            policy: yield* decode("policy", row.content),
          } satisfies PolicyVersion;
        });

      // One writer (story 36): once a policy version is stored, the newest one serves; the bootstrap's seed serves only
      // while none exists. The two sources are never compared by time.
      const policy = defect(
        Effect.gen(function* () {
          const current = yield* currentPolicyRow(db);
          if (current === undefined) return yield* Effect.die(new SettingsUnavailable());
          return current._tag === "Stored" ? yield* storedPolicyOf(current.row) : yield* seededPolicyOf(current.row);
        }),
      );

      // Both sources mint UUIDv7 ids, so an id names at most one of them.
      const policyVersion = (id: PolicyVersionId) =>
        defect(
          Effect.gen(function* () {
            const stored = yield* policyVersionRow(db, id);
            if (stored !== undefined) return yield* storedPolicyOf(stored);
            const rows = yield* db
              .select()
              .from(operatorChanges)
              .where(
                and(
                  eq(operatorChanges.id, id),
                  eq(operatorChanges.setting, "policy"),
                  isNotNull(operatorChanges.appliedAt),
                ),
              );
            const row = rows[0];
            if (row === undefined) return yield* Effect.fail(new PolicyVersionNotFound());
            return yield* seededPolicyOf(row);
          }),
        );

      const bundleOf = (row: typeof bundleVersions.$inferSelect, approvedAt: Date) =>
        Effect.gen(function* () {
          const bundle = yield* decodeBundle(row.content);
          const stored = (row.content as { readonly pairs?: unknown } | null)?.pairs;
          const version: BundleVersion = {
            bundleVersionId: BundleVersionId.make(row.id),
            approvedAt: DateTime.fromDateUnsafe(approvedAt),
            bundle,
          };
          return stored === undefined ? version : { ...version, pairs: yield* decodePairs(stored) };
        });

      const liveBundle = defect(
        Effect.gen(function* () {
          const live = yield* liveVersionRow(db);
          const rows = yield* db.select().from(bundleVersions).where(eq(bundleVersions.id, live.bundleVersionId));
          const row = rows[0];
          if (row === undefined) return yield* Effect.die(new SettingsUnavailable());
          return yield* bundleOf(row, live.signedAt ?? row.publishedAt);
        }),
      );

      const bundleVersion = (id: BundleVersionId) =>
        defect(
          Effect.gen(function* () {
            const rows = yield* db.select().from(bundleVersions).where(eq(bundleVersions.id, id));
            const row = rows[0];
            if (row === undefined) return yield* Effect.fail(new BundleVersionNotFound());
            return yield* bundleOf(row, (yield* signedAtOf(db, id)) ?? row.publishedAt);
          }),
        );

      const shape: SettingsShape = {
        values,
        models,
        liveBundle,
        bundleVersion,
        policy,
        policyVersion,
      };
      return Settings.of(shape);
    }),
  );
}

/** Reads Settings with the content types of the pack the process serves; the same narrowing as `packOf`. */
export const settingsOf = <P extends DomainPack>(): Effect.Effect<SettingsShape<P>, never, Settings> =>
  Settings.useSync((settings) => settings as SettingsShape<P>);
