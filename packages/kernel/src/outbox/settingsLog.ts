/**
 * The `settingsLog` export (story 74, REQ-232, INV-13, AD-10, AD-13, capability map 7): what the operator's settings
 * screen reads. It is built from the settings tables through `Db` and the pack only, as the Outbox provides.
 *
 * - `current`: every `SettingValues` key, folded from the applied operator changes (else its PoC default), as JSON.
 *   Reserved names are not listed: the model references are typed in `models`, and the policy is its own message.
 * - `changes`: every operator-change row, oldest first. `at` is the applied time when applied, else the proposed time.
 *   `state` is applied, else confirmed (a `settings.confirmations` row exists), else proposed; `confirmer` from that
 *   row. `who` and `confirmer` are the stored parties: a user id, or `bootstrap`. `whoName` and `confirmerName`
 *   (story 62) are those users' `auth.users.name`; absent for `bootstrap` and for an id no user has.
 * - `bundles`: every bundle version by number, with the student's model and pinned memory version; `at` is its
 *   published time.
 * - `models`: the teacher's, the scoring model's and the analyst's references from the latest applied change of each,
 *   with `maxOutputTokens` from the current price list when it holds an entry for the reference, labelled `reported`
 *   (the provider's published figure, AD-8). Absent when the list holds none.
 * - `policy` (story 41, REQ-545): the newest `settings.policy_versions` row by (`received_at`, id), as `number`, the
 *   count of stored versions (the newest one's rank, labelled counted), and `hash`, the SHA-256, lower hex, of `canonicalJson` of its
 *   stored JSON content. Absent before the first `PolicyVersion` is stored (the bootstrap's fixture policy is an
 *   operator change, not a version).
 *
 * Its statements, in order: each current setting's value (`currentValueJson`); the confirmations; the operator changes;
 * the users the changes name, in ONE statement (`id in (...)`, skipped when no change names a user); the bundle
 * versions; the latest applied model references; the current price list; the newest policy version; the run and call
 * events of the suggested budgets.
 *
 * Every failure, a database error or a stored row that does not decode, is `RecordUnavailable`, with its cause dropped.
 */
import { createHash } from "node:crypto";
import { Db, type DbShape } from "@kernel/db/Db";
import { authUsers } from "@kernel/db/schema/auth";
import { bundleVersions, confirmations, operatorChanges, policyVersions, priceLists } from "@kernel/db/schema/settings";
import type { Principal } from "@kernel/domain/api/session";
import { BundleVersionId, MemoryVersionId, OperatorChangeId, UserId } from "@kernel/domain/ids";
import { bundleDraftOf } from "@kernel/domain/messages/in/operatorChange";
import {
  type CurrentSetting,
  canonicalJson,
  type ModelListing,
  type PolicyListing,
  type SettingChange,
  type SettingsLogExport,
} from "@kernel/domain/messages/out/exports/settingsLog";
import type { Actor, ModelReference, WorkingDay } from "@kernel/domain/vocabulary";
import { asc, desc, inArray, sql } from "drizzle-orm";
import { DateTime, Effect, Schema } from "effect";
import type { Price } from "../gateway/priceList.js";
import { Pack } from "../pack.js";
import { RecordUnavailable, unavailable } from "../record/errors.js";
import { currentValueJson, latestApplied } from "../settings/Settings.js";
import { SettingValues } from "../settings/SettingValues.js";
import { isValueName, PriceListValue, settingCodecOf, type ValueName } from "../settings/settingNames.js";
import { suggestedBudgets } from "../settings/suggestedBudgets.js";

/** The actor of a stored party key: `user:<uuid>` is the user, `bootstrap` the bootstrap. */
const actorOf = (party: string): Actor =>
  party.startsWith("user:") ? UserId.make(party.slice("user:".length)) : "bootstrap";

/** The current price list's entries: the newest `settings.price_lists` row, or none before one is stored. */
const currentPrices = (db: DbShape) =>
  Effect.gen(function* () {
    const rows = yield* db
      .select({ content: priceLists.content })
      .from(priceLists)
      .orderBy(desc(priceLists.createdAt), desc(priceLists.id))
      .limit(1);
    const row = rows[0];
    if (row === undefined) return [] as ReadonlyArray<Price>;
    return yield* Schema.decodeUnknownEffect(Schema.toCodecJson(PriceListValue))(row.content);
  });

/** The current policy version's number and content hash, or undefined before the first version is stored. */
const currentPolicy = (db: DbShape) =>
  Effect.gen(function* () {
    // One statement, so the number and the hash describe the same version even while another is being stored.
    const [row] = yield* db
      .select({ content: policyVersions.content, versions: sql<number>`count(*) over ()`.mapWith(Number) })
      .from(policyVersions)
      .orderBy(desc(policyVersions.receivedAt), desc(policyVersions.id))
      .limit(1);
    if (row === undefined) return undefined;
    const listing: PolicyListing = {
      number: { value: row.versions, label: "counted" },
      hash: createHash("sha256").update(canonicalJson(row.content)).digest("hex"),
    };
    return listing;
  });

/** Builds the export. The Outbox has checked the role (operator); the principal names no scope here. */
export const settingsLogExport = (_principal: Principal) =>
  unavailable(
    Effect.gen(function* () {
      const db = yield* Db;
      const pack = yield* Pack;

      const current: Array<CurrentSetting> = [];
      for (const setting of Object.keys(SettingValues.fields)) {
        if (!isValueName(setting)) continue;
        const value = yield* currentValueJson(db, pack, setting as ValueName);
        current.push({ setting, value: value as Schema.Json });
      }

      const confirmed = new Map(
        (yield* db
          .select({ changeId: confirmations.changeId, confirmer: confirmations.confirmer })
          .from(confirmations)).map((row) => [row.changeId, row.confirmer] as const),
      );
      const rows = yield* db
        .select()
        .from(operatorChanges)
        .orderBy(asc(operatorChanges.proposedAt), asc(operatorChanges.id));
      // The users the changes name, read in one statement: a party key `user:<uuid>` is the user's id.
      const userIds = [
        ...new Set(
          [...rows.map((row) => row.proposer), ...confirmed.values()]
            .filter((party) => party.startsWith("user:"))
            .map((party) => party.slice("user:".length)),
        ),
      ];
      const names = new Map(
        userIds.length === 0
          ? []
          : (yield* db
              .select({ id: authUsers.id, name: authUsers.name })
              .from(authUsers)
              .where(inArray(authUsers.id, userIds))).map((user) => [user.id, user.name] as const),
      );
      /** The name of a stored party: a user's non-empty name, else nothing. */
      const nameOf = (party: string | undefined): string | undefined => {
        if (party === undefined || !party.startsWith("user:")) return undefined;
        const name = names.get(party.slice("user:".length));
        return name === undefined || name === "" ? undefined : name;
      };
      const changes = rows.map((row): SettingChange => {
        const confirmer = confirmed.get(row.id);
        const whoName = nameOf(row.proposer);
        const confirmerName = nameOf(confirmer);
        const state = row.appliedAt !== null ? "applied" : confirmer !== undefined ? "confirmed" : "proposed";
        return {
          changeId: OperatorChangeId.make(row.id),
          setting: row.setting,
          value: row.value as Schema.Json,
          who: actorOf(row.proposer),
          why: row.why,
          at: DateTime.fromDateUnsafe(row.appliedAt ?? row.proposedAt),
          workingDay: row.workingDay as WorkingDay,
          state,
          // A confirmer is always a user (`confirmations_confirmer_party`).
          ...(confirmer === undefined ? {} : { confirmer: UserId.make(confirmer.slice("user:".length)) }),
          ...(whoName === undefined ? {} : { whoName }),
          ...(confirmerName === undefined ? {} : { confirmerName }),
        };
      });

      // A documented narrowing: a pack's Schemas need no services.
      const decodeBundle = Schema.decodeUnknownEffect(
        Schema.toCodecJson(bundleDraftOf(pack)) as unknown as Schema.ConstraintCodec<
          { readonly model: ModelReference },
          unknown
        >,
      );
      const bundles = [];
      for (const row of yield* db.select().from(bundleVersions).orderBy(asc(bundleVersions.number))) {
        const bundle = yield* decodeBundle(row.content);
        bundles.push({
          bundleVersionId: BundleVersionId.make(row.id),
          model: bundle.model,
          memoryVersionId: MemoryVersionId.make(row.memoryVersionId),
          at: DateTime.fromDateUnsafe(row.publishedAt),
        });
      }

      const prices = yield* currentPrices(db);
      const listing = (name: "teacherModel" | "scoringModel" | "analystModel") =>
        Effect.gen(function* () {
          const row = yield* latestApplied(db, name);
          if (row === undefined) return yield* new RecordUnavailable();
          const reference = (yield* Schema.decodeUnknownEffect(settingCodecOf(pack, name))(
            row.value,
          )) as ModelReference;
          const price = prices.find((p) => p.provider === reference.provider && p.modelId === reference.modelId);
          const out: ModelListing =
            price === undefined
              ? { provider: reference.provider, modelId: reference.modelId }
              : {
                  provider: reference.provider,
                  modelId: reference.modelId,
                  maxOutputTokens: { value: price.maxOutputTokens, label: "reported" },
                };
          return out;
        });
      const models = {
        teacher: yield* listing("teacherModel"),
        scoring: yield* listing("scoringModel"),
        analyst: yield* listing("analystModel"),
      };

      const policy = yield* currentPolicy(db);
      const value: SettingsLogExport = {
        _tag: "settingsLog",
        current,
        changes,
        bundles,
        models,
        suggestedBudgets: yield* suggestedBudgets(db),
        ...(policy === undefined ? {} : { policy }),
      };
      return value;
    }),
  );
