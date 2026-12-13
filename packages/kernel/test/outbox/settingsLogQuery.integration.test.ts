/**
 * The settings log as a question's catalogue line, and the names of its people (story 62, REQ-327, REQ-252, INV-24),
 * against a fresh database bootstrapped with the stub pack and two seed operators. Changes are sent through the Inbox;
 * questions run on the in-memory engine with the Outbox behind a wrapper that counts its `export` calls.
 *
 * The tests run in order on one database: the bootstrap, the changes and their names, then the questions.
 */
import { assert, expect, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { authUsers } from "@kernel/db/schema/auth";
import type { Principal } from "@kernel/domain/api/session";
import type { QuestionId } from "@kernel/domain/ids";
import type { SettingChange, SettingsLogExport } from "@kernel/domain/messages/out/exports/settingsLog";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { runQuery } from "@kernel/kernel/outbox/catalogue";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { settingsLogExport } from "@kernel/kernel/outbox/settingsLog";
import { packLayer } from "@kernel/kernel/pack";
import { bootstrapDatabase } from "@kernel/kernel/settings/bootstrap";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { fixedQuery } from "@kernel/test-utils/scriptedProvider";
import { stubBundleVersion, stubModels, stubPack } from "@kernel/test-utils/stubPack";
import { Effect } from "effect";
import { capturingProvider } from "../gateway/doubles.js";
import { principalOf } from "../inbox/support.js";
import { analystAnswers, answerOf, ask, questionEnv } from "../workflows/question/support.js";

const pack = packLayer(stubPack);

const one = principalOf("operator");
const two = principalOf("operator");
/** An operator with no `auth.users` row: its change carries no name. */
const stranger = principalOf("operator");

const ONE_NAME = "Elif Şahin";
const TWO_NAME = "Mert Kaya";

const bootstrap = bootstrapDatabase(
  {
    mode: "simulation",
    anchorDate: "2026-11-26",
    student: stubBundleVersion.bundle.model,
    teacher: stubModels.teacher,
    scoring: stubModels.scoring,
    prices: [],
    users: [
      { name: ONE_NAME, role: "operator" },
      { name: TWO_NAME, role: "operator" },
    ],
  },
  Effect.gen(function* () {
    const db = yield* Db;
    yield* db.insert(authUsers).values([
      { id: one.userId, name: ONE_NAME, role: "operator", passwordHash: "x" },
      { id: two.userId, name: TWO_NAME, role: "operator", passwordHash: "x" },
    ]);
    return 2;
  }),
).pipe(Effect.provide(pack));

const accept = (message: unknown, principal: Principal) =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    return yield* inbox.accept(message, principal);
  });

const settingsLog = Effect.gen(function* () {
  const outbox = yield* Outbox;
  return (yield* outbox.export("settingsLog", one)) as SettingsLogExport;
});

/** The answer export of a question, as its operator asker reads it. */
const answerFor = (questionId: QuestionId, asker: Principal) =>
  Effect.gen(function* () {
    const outbox = yield* Outbox;
    const exported = yield* outbox.export("answer", asker, { questionId });
    if (exported.result._tag !== "Answered") return assert.fail("the question was refused");
    return exported.result;
  });

/** Rows as the answer carries them: the export's change, tagged, with its change id as the row id. */
const rowsOf = (changes: ReadonlyArray<SettingChange>) =>
  changes.map((change) => ({ _tag: "settingsLog" as const, rowId: change.changeId, row: change }));

layer(freshDatabaseLayer("settings_log_query_s62"), { timeout: 180_000 })(
  "The settings log, its names and its catalogue line (story 62)",
  (it) => {
    it.effect("the database is bootstrapped with two seed operators", () =>
      Effect.gen(function* () {
        assert.strictEqual((yield* bootstrap)._tag, "Seeded");
      }),
    );

    it.effect("REQ-252: a change names its proposer and confirmer; bootstrap and an unknown id carry no name", () => {
      const env = questionEnv();
      return Effect.gen(function* () {
        // A loosening change waits; the second operator confirms it.
        const refused = yield* Effect.flip(
          accept({ _tag: "Propose", setting: "intakeThreshold", value: 0.5, why: "let more through" }, one),
        );
        assert.strictEqual(refused._tag, "ConfirmationMissing");
        const waiting = (yield* settingsLog).changes.find(
          (change) => change.setting === "intakeThreshold" && change.state === "proposed",
        );
        if (waiting === undefined) return assert.fail("no proposed change");
        assert.strictEqual(waiting.whoName, ONE_NAME);
        assert.isUndefined(waiting.confirmerName);
        yield* accept({ _tag: "Confirm", changeId: waiting.changeId, why: "checked the rate" }, two);
        // A change by an operator no user row names.
        yield* accept({ _tag: "Propose", setting: "teacherModel", value: stubModels.teacher, why: "same" }, stranger);

        const log = yield* settingsLog;
        const confirmed = log.changes.find((change) => change.changeId === waiting.changeId);
        expect(confirmed).toMatchObject({
          state: "applied",
          who: one.userId,
          whoName: ONE_NAME,
          confirmer: two.userId,
          confirmerName: TWO_NAME,
        });
        const strangers = log.changes.filter((change) => change.who === stranger.userId);
        assert.lengthOf(strangers, 1);
        assert.isUndefined(strangers[0]?.whoName);
        const bootstrapped = log.changes.filter((change) => change.who === "bootstrap");
        assert.isAbove(bootstrapped.length, 0);
        for (const change of bootstrapped) {
          assert.isUndefined(change.whoName);
          assert.isUndefined(change.confirmerName);
        }
        // The seed users' rows name them, by name and role.
        expect(bootstrapped.filter((change) => change.setting === "user").map((change) => change.value)).toEqual([
          { name: ONE_NAME, role: "operator" },
          { name: TWO_NAME, role: "operator" },
        ]);
      }).pipe(Effect.provide(env.layer));
    });

    it.effect("REQ-252: the export reads the users its changes name in ONE statement, however many they are", () =>
      Effect.gen(function* () {
        const db = yield* Db;
        let usersReads = 0;
        // A `Db` that counts each `select ... from auth.users` and otherwise is the real one.
        const counting = new Proxy(db, {
          get(target, key) {
            const value = Reflect.get(target, key);
            if (typeof value !== "function") return value;
            if (key !== "select") return value.bind(target);
            return (...args: ReadonlyArray<unknown>) => {
              const builder = value.apply(target, args);
              const from = builder.from.bind(builder);
              builder.from = (table: unknown, ...rest: ReadonlyArray<unknown>) => {
                if (table === authUsers) usersReads++;
                return from(table, ...rest);
              };
              return builder;
            };
          },
        });
        const log = yield* settingsLogExport(one).pipe(Effect.provideService(Db, counting), Effect.provide(pack));
        const named = new Set(log.changes.flatMap((change) => [change.whoName, change.confirmerName]));
        named.delete(undefined);
        // Both seed operators are named (the test above), each in several changes: still one read of the users.
        assert.deepStrictEqual([...named].sort(), [ONE_NAME, TWO_NAME].sort());
        assert.strictEqual(usersReads, 1);
      }),
    );

    it.effect("REQ-327: an operator asks about the settings log; the rows are the export's changes", () => {
      const env = questionEnv();
      return Effect.gen(function* () {
        const { questionId, result } = yield* ask("What is in the settings log?", one);
        assert.strictEqual(result, "answered");
        const answer = yield* answerFor(questionId, one);
        const changes = (yield* settingsLog).changes;
        assert.deepStrictEqual(answer.query, fixedQuery("settingsLog"));
        // The newest 50 rows, in the export's order; the count is over every change.
        assert.deepStrictEqual(answer.rows, rowsOf(changes.slice(Math.max(0, changes.length - 50))));
        assert.deepStrictEqual(answer.figures, [
          { name: "setting changes", value: { value: changes.length, label: "counted" } },
        ]);
        // INV-24: fetched under the asker's own principal.
        for (const call of env.calls) assert.deepStrictEqual(call.principal, one);
        assert.include(
          env.calls.map((call) => call.name),
          "settingsLog",
        );
      }).pipe(Effect.provide(env.layer));
    });

    it.effect("REQ-327: the planned filters fromDay, toDay and setting are applied, in export order", () =>
      Effect.gen(function* () {
        const plans = [
          {
            filters: { fromDay: 1, setting: "intakeThreshold" },
            keep: (c: SettingChange) => c.workingDay >= 1 && c.setting === "intakeThreshold",
          },
          { filters: { toDay: 0 }, keep: (c: SettingChange) => c.workingDay <= 0 },
          { filters: { fromDay: 3, toDay: 3 }, keep: (c: SettingChange) => c.workingDay === 3 },
        ];
        for (const { filters, keep } of plans) {
          const planning = answerOf({ _tag: "settingsLog", filters, rowCap: 500 });
          const interpreting = answerOf({ text: "The changes above.", citedRowIds: [] });
          const double = capturingProvider({ generateText: analystAnswers({ planning, interpreting }) });
          const env = questionEnv({ slot: double.slot });
          yield* Effect.gen(function* () {
            const { questionId, result } = yield* ask("Which settings changed?", two);
            assert.strictEqual(result, "answered");
            const answer = yield* answerFor(questionId, two);
            const expected = (yield* settingsLog).changes.filter(keep);
            assert.isAbove(expected.length, 0, JSON.stringify(filters));
            assert.deepStrictEqual(answer.rows, rowsOf(expected.slice(Math.max(0, expected.length - 50))));
          }).pipe(Effect.provide(env.layer));
        }
      }),
    );

    it.effect(
      "REQ-327: an employee's and finance's settings-log query is QuestionOutsideCatalogue, nothing fetched",
      () => {
        const env = questionEnv();
        return Effect.gen(function* () {
          for (const role of ["employee", "finance"] as const) {
            const refused = yield* Effect.flip(runQuery(fixedQuery("settingsLog"), principalOf(role)));
            assert.strictEqual(refused._tag, "QuestionOutsideCatalogue", role);
          }
          // Through the question workflow: the scripted planner plans the settings log; the kernel refuses it.
          const { result } = yield* ask("Show me the settings log", principalOf("employee"));
          assert.strictEqual(result, "refused");
          assert.deepStrictEqual(env.calls, []);
        }).pipe(Effect.provide(env.layer));
      },
    );
  },
);
