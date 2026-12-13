/**
 * The ladder projection and the live version against a fresh database seeded by the real bootstrap (story 48,
 * REQ-180, REQ-181): after each ladder event the projection's earned kinds equal the `ladder` rule's fold of the
 * record, `Ladder.layer` serves them, and `Settings.liveBundle` names the rule's live version: the seeded one before
 * any signing, then the signed one, after a demotion and after a second signing. A rebuild gives the same rows. The
 * events are appended through test helpers, never a production function.
 */
import { assert, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { ladder as ladderTable } from "@kernel/db/schema/projection";
import { events } from "@kernel/db/schema/record";
import { bundleVersions } from "@kernel/db/schema/settings";
import { MemoryVersionId, UserId } from "@kernel/domain/ids";
import { Kind } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Ladder } from "@kernel/kernel/ladder/Ladder";
import { packLayer } from "@kernel/kernel/pack";
import { ladderEventTypes } from "@kernel/kernel/record/ladder";
import { Record } from "@kernel/kernel/record/Record";
import { ladder } from "@kernel/kernel/rules/ladder";
import { bootstrapDatabase } from "@kernel/kernel/settings/bootstrap";
import { publishBundleVersion } from "@kernel/kernel/settings/bundleVersions";
import { Settings } from "@kernel/kernel/settings/Settings";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubPack } from "@kernel/test-utils/stubPack";
import { asc, desc, eq, inArray } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { demoteKind, overrideKind, signPromotion } from "../settings/ladderEvents.js";

const ref = { provider: "scripted", modelId: "student" } as const;
const kindA = "kind-a";
const kindB = "kind-b";

const services = Layer.mergeAll(Record.layer, Settings.layer, Ladder.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(Calendar.layer, packLayer(stubPack))),
);

const bootstrap = bootstrapDatabase(
  {
    mode: "simulation",
    anchorDate: "2026-11-26",
    student: ref,
    teacher: { provider: "scripted", modelId: "teacher" },
    scoring: { provider: "scripted", modelId: "scoring" },
    prices: [],
    users: [],
  },
  Effect.succeed(0),
).pipe(Effect.provide(packLayer(stubPack)));

/** The rule's fold of every ladder event in the record, as of the newest working day. */
const ruleNow = Effect.gen(function* () {
  const db = yield* Db;
  const rows = yield* db
    .select({ workingDay: events.workingDay, payload: events.payload })
    .from(events)
    .where(inArray(events.type, [...ladderEventTypes]))
    .orderBy(asc(events.position));
  const asOf = Math.max(0, ...rows.map((row) => row.workingDay));
  return ladder(
    rows.map((row) => ({ workingDay: row.workingDay, event: row.payload as { readonly _tag: string } })),
    asOf,
  );
});

const projectionRows = Effect.gen(function* () {
  const db = yield* Db;
  return yield* db.select().from(ladderTable).orderBy(asc(ladderTable.kind));
});

/** Asserts that the projection, `Ladder` and `Settings.liveBundle` agree with the rule; returns the live version. */
const agree = (expected: { readonly live: string; readonly earned: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const rule = yield* ruleNow;
    assert.deepStrictEqual([...rule.earned].sort(), [...expected.earned].sort());
    const served = yield* (yield* Ladder).earnedKinds;
    assert.deepStrictEqual([...served].sort(), [...expected.earned].sort());
    for (const kind of [kindA, kindB]) {
      assert.strictEqual(yield* (yield* Ladder).earned(Kind.make(kind)), expected.earned.includes(kind), kind);
    }
    const live = yield* (yield* Settings).liveBundle;
    assert.strictEqual<string>(live.bundleVersionId, expected.live);
    if (rule.liveVersion !== undefined) assert.strictEqual<string>(rule.liveVersion, live.bundleVersionId);
  });

layer(freshDatabaseLayer("ladder_story48"), { timeout: 120_000 })(
  "the ladder and the live version (story 48)",
  (it) => {
    it.effect("REQ-180, REQ-181: Settings and the ladder agree through signing, demotion and a second signing", () =>
      TestClock.withLive(
        Effect.gen(function* () {
          yield* bootstrap;
          const db = yield* Db;
          const [seeded] = yield* db.select().from(bundleVersions);
          if (seeded === undefined) return assert.fail("no seeded version");
          const draft = {
            model: ref,
            memoryVersionId: MemoryVersionId.make(seeded.memoryVersionId),
            instructions: stubPack.defaults.instructions,
            examples: [],
            values: stubPack.defaults.bundleValues,
          };
          const operator = UserId.make(Bun.randomUUIDv7());
          const v2 = yield* publishBundleVersion(draft, operator, "version 2");
          const v3 = yield* publishBundleVersion(draft, operator, "version 3");

          // Before any signing: the seeded version is live and nothing is earned.
          yield* agree({ live: seeded.id, earned: [] });
          assert.deepStrictEqual(yield* projectionRows, []);

          yield* signPromotion(v2, [kindA, kindB]);
          yield* agree({ live: v2, earned: [kindA, kindB] });

          yield* demoteKind(v2, kindA);
          yield* agree({ live: v2, earned: [kindB] });

          // An override never earns a kind the live promotion did not name.
          yield* overrideKind("kind-c", true);
          yield* agree({ live: v2, earned: [kindB] });

          yield* signPromotion(v3, [kindA]);
          yield* agree({ live: v3, earned: [kindA] });

          // A second signing that names a kind still earned is a fresh grant: its row moves to that signing.
          yield* signPromotion(v3, [kindA]);
          yield* agree({ live: v3, earned: [kindA] });
          const [latest] = yield* db
            .select({ position: events.position, workingDay: events.workingDay })
            .from(events)
            .where(eq(events.type, "PromotionSigned"))
            .orderBy(desc(events.position))
            .limit(1);
          const rowA = (yield* projectionRows).find((row) => row.kind === kindA);
          assert.strictEqual(rowA?.lastPosition, latest?.position);
          assert.strictEqual(rowA?.changedDay, latest?.workingDay);

          const rows = yield* projectionRows;
          assert.deepStrictEqual(
            rows.map((row) => [row.kind, row.earned]),
            [
              [kindA, true],
              [kindB, false],
            ],
          );

          // A rebuild from the record gives the same rows.
          yield* (yield* Record).rebuild;
          assert.deepStrictEqual(yield* projectionRows, rows);
          yield* agree({ live: v3, earned: [kindA] });
        }).pipe(Effect.provide(services)),
      ),
    );
  },
);
