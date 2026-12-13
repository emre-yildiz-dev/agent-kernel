/**
 * An operator overrides the ladder (story 87; REQ-202, REQ-465, REQ-466, REQ-467; INV-11, INV-13, INV-17; AD-11,
 * AD-13), against a fresh database bootstrapped with the stub pack, driven through `Inbox.accept`, read back through
 * `Ladder.layer` (the ladder projection) and the `Outbox` settings log. The tests run in order on one database.
 */
import { assert, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import { bundleVersions, confirmations, operatorChanges } from "@kernel/db/schema/settings";
import type { Principal } from "@kernel/domain/api/session";
import { UserId } from "@kernel/domain/ids";
import type { SettingsLogExport } from "@kernel/domain/messages/out/exports/settingsLog";
import { Kind } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Gateway } from "@kernel/kernel/gateway/Gateway";
import { PriceLists } from "@kernel/kernel/gateway/priceList";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { Ladder } from "@kernel/kernel/ladder/Ladder";
import { Reviews } from "@kernel/kernel/memory/Reviews";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { bootstrapDatabase } from "@kernel/kernel/settings/bootstrap";
import { Settings } from "@kernel/kernel/settings/Settings";
import { type DbServices, freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { defaultReaders, RightAnswers, layer as scriptedLayer } from "@kernel/test-utils/scriptedProvider";
import { stubBundleVersion, stubModels, stubPack } from "@kernel/test-utils/stubPack";
import { asc, count, eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { demoteKind, signPromotion } from "../settings/ladderEvents.js";
import { engineFor, memoryHolding, noPrices, uuid7 } from "../workflows/support.js";
import { principalOf, walk } from "./support.js";

const pack = packLayer(stubPack);

const kernel = Gateway.layer({ mode: "simulation", scripted: scriptedLayer }).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Record.layer,
      Settings.layer,
      PriceLists.fixed(noPrices),
      RightAnswers.inMemory([], defaultReaders),
      Ladder.layer,
      memoryHolding([]),
    ).pipe(Layer.provideMerge(Layer.mergeAll(Calendar.layer, pack))),
  ),
);

const env = () =>
  Layer.mergeAll(Inbox.layer(walk.workflow).pipe(Layer.provide(Reviews.layer)), Outbox.layer).pipe(
    Layer.provideMerge(engineFor(walk, kernel)),
  );

const bootstrap = bootstrapDatabase(
  {
    mode: "simulation",
    anchorDate: "2026-11-26",
    student: stubBundleVersion.bundle.model,
    teacher: stubModels.teacher,
    scoring: stubModels.scoring,
    prices: [],
    users: [],
  },
  Effect.succeed(0),
).pipe(Effect.provide(pack));

const one = principalOf("operator");
const two = principalOf("operator");

const earnedKind = Kind.make("special/r1");
const demotedKind = Kind.make("special/r2");
const unsignedKind = Kind.make("special/r3");

const accept = (message: unknown, principal: Principal) =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    return yield* inbox.accept(message, principal);
  });

/** An `Override`; a `by` in the payload is dropped (INV-17). */
const override = (kind: Kind, earned: boolean, reason: string, principal = one) =>
  accept({ _tag: "Override", kind, earned, reason, by: UserId.make(uuid7()) }, principal);

/** A `Confirm`; a `confirmer` in the payload is dropped (INV-17). */
const confirm = (changeId: string, why: string, principal: Principal) =>
  accept({ _tag: "Confirm", changeId, why, confirmer: UserId.make(uuid7()) }, principal);

const refusalOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error._tag);

const isEarned = (kind: Kind) =>
  Effect.gen(function* () {
    const ladder = yield* Ladder;
    return yield* ladder.earned(kind);
  });

/** The bootstrap's bundle version: the version the test's promotions sign. */
const liveVersion = Effect.gen(function* () {
  const db = yield* Db;
  const [row] = yield* db.select({ id: bundleVersions.id }).from(bundleVersions).where(eq(bundleVersions.number, 1));
  if (row === undefined) return assert.fail("no bundle version 1");
  return row.id;
});

const overrideRows = Effect.gen(function* () {
  const db = yield* Db;
  return yield* db
    .select()
    .from(operatorChanges)
    .where(eq(operatorChanges.setting, "override"))
    .orderBy(asc(operatorChanges.proposedAt), asc(operatorChanges.id));
});

/** The one override row still proposed. */
const pendingOverride = Effect.gen(function* () {
  const pending = (yield* overrideRows).filter((row) => row.appliedAt === null);
  assert.strictEqual(pending.length, 1);
  const [row] = pending;
  if (row === undefined) return assert.fail("no pending row");
  return row;
});

const confirmationOf = (changeId: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    return yield* db.select().from(confirmations).where(eq(confirmations.changeId, changeId));
  });

/** Every event appended after record position `after`, in order. */
const eventsAfter = (after: number) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db
      .select({ position: events.position, type: events.type, payload: events.payload })
      .from(events)
      .orderBy(asc(events.position));
    return rows.filter((row) => Number(row.position) > after);
  });

const lastPosition = Effect.map(eventsAfter(-1), (rows) => Number(rows.at(-1)?.position ?? -1));

const counts = Effect.gen(function* () {
  const db = yield* Db;
  const [stored] = yield* db.select({ n: count() }).from(events);
  const [changes] = yield* db.select({ n: count() }).from(operatorChanges);
  const [confirmed] = yield* db.select({ n: count() }).from(confirmations);
  return { events: stored?.n ?? -1, changes: changes?.n ?? -1, confirmations: confirmed?.n ?? -1 };
});

const settingsLog = Effect.gen(function* () {
  const outbox = yield* Outbox;
  return (yield* outbox.export("settingsLog", one)) as SettingsLogExport;
});

layer(freshDatabaseLayer("override_story87"), { timeout: 120_000 })(
  "An operator overrides the ladder (story 87)",
  (it) => {
    const real = <A, E>(name: string, body: () => Effect.Effect<A, E, DbServices>) =>
      it.effect(name, () => TestClock.withLive(body()));

    real("the database is bootstrapped", () =>
      Effect.gen(function* () {
        assert.strictEqual((yield* bootstrap)._tag, "Seeded");
      }),
    );

    real("REQ-465: with no signing at all, a restore is refused and stores nothing", () =>
      Effect.gen(function* () {
        const before = yield* counts;
        assert.strictEqual(yield* refusalOf(override(earnedKind, true, "bring it back")), "OverrideNotEarnable");
        assert.deepStrictEqual(yield* counts, before);
      }).pipe(Effect.provide(env())),
    );

    real("REQ-202: an un-earn appends KindOverridden by the principal at once, and stores no operator change", () =>
      Effect.gen(function* () {
        const version = yield* liveVersion;
        yield* signPromotion(version, [earnedKind, demotedKind]);
        assert.isTrue(yield* isEarned(earnedKind));
        const changesBefore = (yield* counts).changes;
        const after = yield* lastPosition;

        assert.deepStrictEqual(yield* override(earnedKind, false, "alarm under review"), {});

        const appended = yield* eventsAfter(after);
        assert.deepStrictEqual(
          appended.map((row) => row.type),
          ["KindOverridden"],
        );
        assert.deepStrictEqual(appended[0]?.payload, {
          _tag: "KindOverridden",
          kind: earnedKind,
          earned: false,
          by: one.userId,
          reason: "alarm under review",
        });
        assert.isFalse(yield* isEarned(earnedKind));
        assert.strictEqual((yield* counts).changes, changesBefore);
        assert.lengthOf(yield* overrideRows, 0);
      }).pipe(Effect.provide(env())),
    );

    real("REQ-465: a restore of a kind the live version's promotion does not name is refused and stores nothing", () =>
      Effect.gen(function* () {
        const before = yield* counts;
        assert.strictEqual(yield* refusalOf(override(unsignedKind, true, "earn it")), "OverrideNotEarnable");
        assert.deepStrictEqual(yield* counts, before);
        assert.isFalse(yield* isEarned(unsignedKind));
      }).pipe(Effect.provide(env())),
    );

    real("REQ-466: a restore is stored as a proposed override row and waits; the ladder still says not earned", () =>
      Effect.gen(function* () {
        yield* demoteKind(yield* liveVersion, demotedKind);
        assert.isFalse(yield* isEarned(demotedKind));
        const after = yield* lastPosition;
        assert.strictEqual(
          yield* refusalOf(override(demotedKind, true, "the alarm was a false one")),
          "ConfirmationMissing",
        );

        const row = yield* pendingOverride;
        assert.isTrue(row.loosens);
        assert.strictEqual(row.proposer, `user:${one.userId}`);
        assert.strictEqual(row.why, "the alarm was a false one");
        assert.deepStrictEqual(row.value, { kind: demotedKind, earned: true });
        assert.lengthOf(yield* confirmationOf(row.id), 0);
        assert.deepStrictEqual(
          (yield* eventsAfter(after)).map((e) => e.type),
          ["OperatorChangeProposed"],
        );
        assert.isFalse(yield* isEarned(demotedKind));

        // The settings log lists it, so operator two finds its change id there.
        const listed = (yield* settingsLog).changes.find((change) => change.changeId === row.id);
        assert.strictEqual(listed?.state, "proposed");
        assert.strictEqual(listed?.setting, "override");
        assert.strictEqual(listed?.who, one.userId);
      }).pipe(Effect.provide(env())),
    );

    real(
      "REQ-467: the proposer cannot confirm their own override; nothing is appended and the kind stays demoted",
      () =>
        Effect.gen(function* () {
          const row = yield* pendingOverride;
          const before = yield* counts;
          assert.strictEqual(yield* refusalOf(confirm(row.id, "my own", one)), "ConfirmerIsProposer");
          assert.deepStrictEqual(yield* counts, before);
          assert.isFalse(yield* isEarned(demotedKind));
          assert.isNull((yield* pendingOverride).appliedAt);
        }).pipe(Effect.provide(env())),
    );

    real("REQ-466: operator two confirms; the override applies in one go and the ladder says earned", () =>
      Effect.gen(function* () {
        const row = yield* pendingOverride;
        const after = yield* lastPosition;

        assert.deepStrictEqual(yield* confirm(row.id, "checked the verdicts", two), {});

        const [stored] = yield* confirmationOf(row.id);
        assert.strictEqual(stored?.confirmer, `user:${two.userId}`);
        assert.strictEqual(stored?.why, "checked the verdicts");
        const appended = yield* eventsAfter(after);
        assert.deepStrictEqual(
          appended.map((e) => e.type),
          ["OperatorChangeConfirmed", "KindOverridden", "OperatorChangeApplied"],
        );
        assert.strictEqual(
          (appended[0]?.payload as { readonly confirmer?: string } | undefined)?.confirmer,
          two.userId,
        );
        assert.deepStrictEqual(appended[1]?.payload, {
          _tag: "KindOverridden",
          kind: demotedKind,
          earned: true,
          by: one.userId,
          reason: "the alarm was a false one",
        });
        assert.isTrue(yield* isEarned(demotedKind));
        const [applied] = (yield* overrideRows).filter((r) => r.id === row.id);
        assert.isNotNull(applied?.appliedAt);

        const listed = (yield* settingsLog).changes.find((change) => change.changeId === row.id);
        assert.strictEqual(listed?.state, "applied");
        assert.strictEqual(listed?.confirmer, two.userId);

        // A second confirm is refused and stores nothing.
        const before = yield* counts;
        assert.strictEqual(yield* refusalOf(confirm(row.id, "again", two)), "ChangeAlreadyApplied");
        assert.deepStrictEqual(yield* counts, before);
      }).pipe(Effect.provide(env())),
    );

    real(
      "REQ-465: when the signing changes before the confirm, the confirm rolls back and the row stays proposed",
      () =>
        Effect.gen(function* () {
          const version = yield* liveVersion;
          // Un-earned by the override of REQ-202.
          assert.isFalse(yield* isEarned(earnedKind));
          assert.strictEqual(yield* refusalOf(override(earnedKind, true, "restore it")), "ConfirmationMissing");
          const row = yield* pendingOverride;

          // A new signing that no longer names the kind.
          yield* signPromotion(version, [demotedKind]);
          const before = yield* counts;
          assert.strictEqual(yield* refusalOf(confirm(row.id, "fine by me", two)), "OverrideNotEarnable");
          assert.deepStrictEqual(yield* counts, before);
          assert.lengthOf(yield* confirmationOf(row.id), 0);
          assert.isNull((yield* pendingOverride).appliedAt);
          assert.isFalse(yield* isEarned(earnedKind));
        }).pipe(Effect.provide(env())),
    );

    real(
      "a Propose with setting override is refused as UnknownSetting; a Confirm of no row keeps story 60's answer",
      () =>
        Effect.gen(function* () {
          const before = yield* counts;
          assert.strictEqual(
            yield* refusalOf(
              accept(
                { _tag: "Propose", setting: "override", value: { kind: earnedKind, earned: true }, why: "sneak" },
                one,
              ),
            ),
            "UnknownSetting",
          );
          assert.strictEqual(yield* refusalOf(confirm(uuid7(), "nothing", two)), "ChangeNotFound");
          assert.deepStrictEqual(yield* counts, before);
        }).pipe(Effect.provide(env())),
    );

    real(
      "a restore confirmed after the alarm demoted the kind again is refused as stale; nothing is appended and the kind stays un-earned",
      () =>
        Effect.gen(function* () {
          const version = yield* liveVersion;
          // Earned anew by the signing of the test before.
          assert.isTrue(yield* isEarned(demotedKind));
          yield* demoteKind(version, demotedKind);
          assert.strictEqual(
            yield* refusalOf(override(demotedKind, true, "the alarm misfired")),
            "ConfirmationMissing",
          );
          const row = (yield* overrideRows).find(
            (r) => r.appliedAt === null && (r.value as { readonly kind?: string }).kind === demotedKind,
          );
          if (row === undefined) return assert.fail("no pending restore");

          // The alarm demotes the kind again before operator two confirms.
          yield* demoteKind(version, demotedKind);
          const before = yield* counts;
          assert.strictEqual(yield* refusalOf(confirm(row.id, "looks fine", two)), "OverrideStale");
          assert.deepStrictEqual(yield* counts, before);
          assert.lengthOf(yield* confirmationOf(row.id), 0);
          assert.isFalse(yield* isEarned(demotedKind));
        }).pipe(Effect.provide(env())),
    );
  },
);
