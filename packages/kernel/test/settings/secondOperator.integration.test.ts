/**
 * A loosening change needs a second operator (story 60, REQ-228, REQ-230, REQ-231, INV-13, INV-17, AD-10, AD-13),
 * against a fresh database bootstrapped with the stub pack, driven through `Inbox.accept` and `Outbox.export` over the
 * live Record, Settings and Calendar. The tests run in order on one database.
 *
 * Record is wrapped so that a test can make the append of `OperatorChangeApplied` fail: that is how a failed apply is
 * forced inside a Propose's and a Confirm's one transaction.
 */
import { assert, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import { confirmations, operatorChanges } from "@kernel/db/schema/settings";
import type { Principal } from "@kernel/domain/api/session";
import { UserId } from "@kernel/domain/ids";
import type { SettingsLogExport } from "@kernel/domain/messages/out/exports/settingsLog";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Gateway } from "@kernel/kernel/gateway/Gateway";
import { PriceLists } from "@kernel/kernel/gateway/priceList";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { Reviews } from "@kernel/kernel/memory/Reviews";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { packLayer } from "@kernel/kernel/pack";
import { EventRefused } from "@kernel/kernel/record/errors";
import { Record } from "@kernel/kernel/record/Record";
import { bootstrapDatabase } from "@kernel/kernel/settings/bootstrap";
import { Settings } from "@kernel/kernel/settings/Settings";
import { type DbServices, freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { defaultReaders, RightAnswers, layer as scriptedLayer } from "@kernel/test-utils/scriptedProvider";
import { stubBundleVersion, stubModels, stubPack } from "@kernel/test-utils/stubPack";
import { asc, count, eq, inArray } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { principalOf, walk } from "../inbox/support.js";
import { engineFor, ladderEarning, memoryHolding, noPrices, uuid7 } from "../workflows/support.js";

const pack = packLayer(stubPack);

/** While `on`, Record refuses the append of `OperatorChangeApplied`: the apply fails inside its transaction. */
const failingApply = { on: false };

const recordFailingApply = Layer.effect(
  Record,
  Effect.gen(function* () {
    const real = yield* Record;
    return Record.of({
      ...real,
      append: (input) =>
        failingApply.on && (input.event as { readonly _tag: string })._tag === "OperatorChangeApplied"
          ? Effect.fail(new EventRefused())
          : real.append(input),
    });
  }),
).pipe(Layer.provide(Record.layer));

const kernel = Gateway.layer({ mode: "simulation", scripted: scriptedLayer }).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      recordFailingApply,
      Settings.layer,
      PriceLists.fixed(noPrices),
      RightAnswers.inMemory([], defaultReaders),
      ladderEarning([]),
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

const accept = (message: unknown, principal: Principal) =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    return yield* inbox.accept(message, principal);
  });

/** A `Propose`; a `who` in the payload is dropped (INV-17). */
const propose = (setting: string, value: unknown, why: string, principal = one) =>
  accept({ _tag: "Propose", setting, value, why, who: UserId.make(uuid7()) }, principal);

/** A `Confirm`; a `confirmer` in the payload is dropped (INV-17). */
const confirm = (changeId: string, why: string, principal: Principal) =>
  accept({ _tag: "Confirm", changeId, why, confirmer: UserId.make(uuid7()) }, principal);

const refusalOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error._tag);

/** The rows of one setting proposed by a person, oldest first. */
const rowsOf = (setting: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db
      .select()
      .from(operatorChanges)
      .where(eq(operatorChanges.setting, setting))
      .orderBy(asc(operatorChanges.proposedAt), asc(operatorChanges.id));
    return rows.filter((row) => row.proposer !== "bootstrap");
  });

const confirmationOf = (changeId: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    return yield* db.select().from(confirmations).where(eq(confirmations.changeId, changeId));
  });

/** The operator-change events of one change, in append order. */
const changeEvents = (changeId: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db
      .select({ type: events.type, payload: events.payload })
      .from(events)
      .where(inArray(events.type, ["OperatorChangeProposed", "OperatorChangeConfirmed", "OperatorChangeApplied"]))
      .orderBy(asc(events.position));
    return rows.filter((row) => (row.payload as { readonly changeId?: string }).changeId === changeId);
  });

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

const valuesNow = Effect.gen(function* () {
  const settings = yield* Settings;
  return yield* settings.values;
});

/** The one pending row of a setting after a loosening `Propose`. */
const pendingOf = (setting: string) =>
  Effect.gen(function* () {
    const pending = (yield* rowsOf(setting)).filter((row) => row.appliedAt === null);
    assert.strictEqual(pending.length, 1);
    const [row] = pending;
    if (row === undefined) return assert.fail("no pending row");
    return row;
  });

layer(freshDatabaseLayer("second_operator_story60"), { timeout: 120_000 })(
  "A loosening change needs a second operator (story 60)",
  (it) => {
    const real = <A, E>(name: string, body: () => Effect.Effect<A, E, DbServices>) =>
      it.effect(name, () => TestClock.withLive(body()));

    real("the database is bootstrapped", () =>
      Effect.gen(function* () {
        assert.strictEqual((yield* bootstrap)._tag, "Seeded");
      }),
    );

    real("REQ-228: operator one lowers the intake threshold; it is pending until operator two confirms", () =>
      Effect.gen(function* () {
        assert.strictEqual((yield* valuesNow).intakeThreshold, 0.8);
        assert.strictEqual(
          yield* refusalOf(propose("intakeThreshold", 0.5, "let more through")),
          "ConfirmationMissing",
        );

        // A loosening Propose leaves exactly one proposed row, committed, and the value unchanged.
        const row = yield* pendingOf("intakeThreshold");
        assert.isTrue(row.loosens);
        assert.strictEqual(row.proposer, `user:${one.userId}`);
        assert.strictEqual((yield* valuesNow).intakeThreshold, 0.8);
        const pending = (yield* settingsLog).changes.find((change) => change.changeId === row.id);
        assert.strictEqual(pending?.state, "proposed");

        // The proposer cannot confirm: PostgreSQL refuses it, and nothing is stored.
        const before = yield* counts;
        assert.strictEqual(yield* refusalOf(confirm(row.id, "my own", one)), "ConfirmerIsProposer");
        assert.deepStrictEqual(yield* counts, before);
        assert.strictEqual((yield* valuesNow).intakeThreshold, 0.8);

        // Operator two confirms: the confirmer is the principal, not the payload's field, and the change applies.
        assert.deepStrictEqual(yield* confirm(row.id, "checked the unreadable rate", two), {});
        assert.strictEqual((yield* valuesNow).intakeThreshold, 0.5);
        const [stored] = yield* confirmationOf(row.id);
        assert.strictEqual(stored?.confirmer, `user:${two.userId}`);
        assert.strictEqual(stored?.why, "checked the unreadable rate");
        const appended = yield* changeEvents(row.id);
        assert.deepStrictEqual(
          appended.map((e) => e.type),
          ["OperatorChangeProposed", "OperatorChangeConfirmed", "OperatorChangeApplied"],
        );
        assert.strictEqual(
          (appended[1]?.payload as { readonly confirmer?: string } | undefined)?.confirmer,
          two.userId,
        );

        const listed = (yield* settingsLog).changes.find((change) => change.changeId === row.id);
        assert.strictEqual(listed?.state, "applied");
        assert.strictEqual(listed?.who, one.userId);
        assert.strictEqual(listed?.confirmer, two.userId);
      }).pipe(Effect.provide(env())),
    );

    real("REQ-228: a confirm of an applied change or of an unknown id is refused and stores nothing", () =>
      Effect.gen(function* () {
        const [row] = yield* rowsOf("intakeThreshold");
        if (row === undefined) return assert.fail("no row");
        const before = yield* counts;
        assert.strictEqual(yield* refusalOf(confirm(row.id, "again", two)), "ChangeAlreadyApplied");
        assert.strictEqual(yield* refusalOf(confirm(uuid7(), "nothing", two)), "ChangeNotFound");
        assert.deepStrictEqual(yield* counts, before);
      }).pipe(Effect.provide(env())),
    );

    real("a failed apply inside Confirm leaves the change proposed and unconfirmed", () =>
      Effect.gen(function* () {
        assert.strictEqual(yield* refusalOf(propose("intakeThreshold", 0.3, "even more")), "ConfirmationMissing");
        const row = yield* pendingOf("intakeThreshold");
        const before = yield* counts;

        failingApply.on = true;
        const refused = yield* refusalOf(confirm(row.id, "fine by me", two)).pipe(
          Effect.ensuring(Effect.sync(() => (failingApply.on = false))),
        );
        assert.strictEqual(refused, "EventRefused");
        assert.deepStrictEqual(yield* counts, before);
        assert.lengthOf(yield* confirmationOf(row.id), 0);
        assert.deepStrictEqual(
          (yield* changeEvents(row.id)).map((e) => e.type),
          ["OperatorChangeProposed"],
        );
        assert.isNull((yield* pendingOf("intakeThreshold")).appliedAt);
        assert.strictEqual((yield* valuesNow).intakeThreshold, 0.5);

        // The same confirm, sent again, is taken.
        assert.deepStrictEqual(yield* confirm(row.id, "fine by me", two), {});
        assert.strictEqual((yield* valuesNow).intakeThreshold, 0.3);
      }).pipe(Effect.provide(env())),
    );

    real("a failed apply of a change that loosens nothing leaves nothing, and a resend is taken", () =>
      Effect.gen(function* () {
        const before = yield* counts;
        failingApply.on = true;
        const refused = yield* refusalOf(propose("queueCapacity", 120, "more judgements")).pipe(
          Effect.ensuring(Effect.sync(() => (failingApply.on = false))),
        );
        assert.strictEqual(refused, "EventRefused");
        assert.deepStrictEqual(yield* counts, before);
        assert.lengthOf(yield* rowsOf("queueCapacity"), 0);

        assert.deepStrictEqual(yield* propose("queueCapacity", 120, "more judgements"), {});
        assert.strictEqual((yield* valuesNow).queueCapacity, 120);
        assert.lengthOf(yield* rowsOf("queueCapacity"), 1);
      }).pipe(Effect.provide(env())),
    );

    real("REQ-230: one operator changes the teacher's and the scoring model's reference; applied at once, logged", () =>
      Effect.gen(function* () {
        const teacher = { provider: "opencode-go", modelId: "teacher-two" } as const;
        const scoring = { provider: "scripted", modelId: "scoring-two" } as const;
        assert.deepStrictEqual(yield* propose("teacherModel", teacher, "move the teacher"), {});
        assert.deepStrictEqual(yield* propose("scoringModel", scoring, "a better scorer"), {});

        for (const [setting, why] of [
          ["teacherModel", "move the teacher"],
          ["scoringModel", "a better scorer"],
        ] as const) {
          const [row] = yield* rowsOf(setting);
          if (row === undefined) return assert.fail(`no ${setting} row`);
          assert.isFalse(row.loosens);
          assert.isNotNull(row.appliedAt);
          assert.lengthOf(yield* confirmationOf(row.id), 0);
          // The log shows who, when and why.
          const listed = (yield* settingsLog).changes.find((change) => change.changeId === row.id);
          assert.strictEqual(listed?.state, "applied");
          assert.strictEqual(listed?.who, one.userId);
          assert.strictEqual(listed?.why, why);
          assert.strictEqual(listed?.at.epochMilliseconds, row.appliedAt?.getTime());
          assert.isUndefined(listed?.confirmer);
        }
        const log = yield* settingsLog;
        assert.deepStrictEqual(log.models.teacher, teacher);
        assert.deepStrictEqual(log.models.scoring, scoring);
      }).pipe(Effect.provide(env())),
    );

    real(
      "REQ-231: ten runs of one identity; the suggestion is three times the median, and the limit is unchanged",
      () =>
        Effect.gen(function* () {
          assert.deepStrictEqual((yield* settingsLog).suggestedBudgets, []);
          const db = yield* Db;
          const at = new Date();
          const rows: Array<typeof events.$inferInsert> = [];
          const event = (type: string, payload: object, callId?: string) =>
            rows.push({ id: uuid7(), type, workingDay: 0, recordedAt: at, payload, ...(callId ? { callId } : {}) });
          const run = (identity: string, costs: ReadonlyArray<number | undefined>, ended = true) => {
            const runId = uuid7();
            event("RunStarted", { runId, identity, purpose: "live", subject: { _tag: "Job", jobId: uuid7() } });
            for (const microUsd of costs) {
              const callId = uuid7();
              event("ModelCallStarted", { callId, runId }, callId);
              event(
                "ModelCallMetered",
                microUsd === undefined ? { callId } : { callId, cost: { microUsd, label: "converted" } },
                callId,
              );
            }
            if (ended) event("RunEnded", { runId, identity });
          };
          // Ten runs of 100 to 1,000 micro-USD, the last one in two calls: the median is 550.
          for (let i = 1; i <= 9; i++) run("extractor", [i * 100]);
          run("extractor", [400, 600]);
          // Left out: a run with a call metered without cost, and a run that has not ended.
          run("extractor", [5_000, undefined]);
          run("decider", [9_000], false);
          yield* db.insert(events).values(rows);

          const limitBefore = (yield* valuesNow).runBudgets;
          const changesBefore = (yield* counts).changes;
          const log = yield* settingsLog;
          assert.deepStrictEqual(log.suggestedBudgets, [
            {
              identity: "extractor",
              microUsd: { value: 1650, label: "estimated" },
              runs: { value: 10, label: "counted" },
            },
          ]);
          // Showing the suggestion changes nothing: only an operator change applies it.
          assert.deepStrictEqual((yield* valuesNow).runBudgets, limitBefore);
          assert.strictEqual((yield* counts).changes, changesBefore);
        }).pipe(Effect.provide(env())),
    );
  },
);
