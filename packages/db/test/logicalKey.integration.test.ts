import { randomUUID } from "node:crypto";
import { assert, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { outcomeOf } from "@kernel/test-utils/sqlState";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";

const event = (fields: {
  executionId: string;
  stepName: string;
  type: string;
  callId?: string;
}): typeof events.$inferInsert => ({
  id: randomUUID(),
  type: fields.type,
  jobId: randomUUID(),
  executionId: fields.executionId,
  stepName: fields.stepName,
  callId: fields.callId ?? null,
  workingDay: 1,
  recordedAt: new Date(),
  payload: {},
});

const insert = (row: typeof events.$inferInsert) =>
  Effect.gen(function* () {
    const db = yield* Db;
    yield* db.insert(events).values(row);
  });

const countFor = (executionId: string) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const rows = yield* db.select({ id: events.id }).from(events).where(eq(events.executionId, executionId));
    return rows.length;
  });

layer(freshDatabaseLayer("logical_key"), { timeout: 60_000 })("record.events logical key", (it) => {
  it.effect("refuses a second event with the same execution, step and type", () =>
    Effect.gen(function* () {
      const executionId = `exec-${randomUUID()}`;
      assert.strictEqual(
        yield* outcomeOf(insert(event({ executionId, stepName: "entry", type: "JobReceived" }))),
        "ok",
      );
      assert.strictEqual(
        yield* outcomeOf(insert(event({ executionId, stepName: "entry", type: "JobReceived" }))),
        "23505",
      );
      assert.strictEqual(yield* countFor(executionId), 1);
    }),
  );

  it.effect("stores two types from one step", () =>
    Effect.gen(function* () {
      const executionId = `exec-${randomUUID()}`;
      assert.strictEqual(
        yield* outcomeOf(insert(event({ executionId, stepName: "entry", type: "JobReceived" }))),
        "ok",
      );
      assert.strictEqual(
        yield* outcomeOf(insert(event({ executionId, stepName: "entry", type: "DuplicateChecked" }))),
        "ok",
      );
      assert.strictEqual(yield* countFor(executionId), 2);
    }),
  );

  it.effect("stores two call events of one step and type under different call ids", () =>
    Effect.gen(function* () {
      const executionId = `exec-${randomUUID()}`;
      const call = (callId: string) => event({ executionId, stepName: "intake", type: "ModelCallStarted", callId });
      assert.strictEqual(yield* outcomeOf(insert(call(randomUUID()))), "ok");
      assert.strictEqual(yield* outcomeOf(insert(call(randomUUID()))), "ok");
      const db = yield* Db;
      const rows = yield* db
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.executionId, executionId), eq(events.type, "ModelCallStarted")));
      assert.strictEqual(rows.length, 2);
    }),
  );

  it.effect("refuses a second event with the same call id and type", () =>
    Effect.gen(function* () {
      const executionId = `exec-${randomUUID()}`;
      const callId = randomUUID();
      const call = () => event({ executionId, stepName: "intake", type: "ModelCallStarted", callId });
      assert.strictEqual(yield* outcomeOf(insert(call())), "ok");
      assert.strictEqual(yield* outcomeOf(insert(call())), "23505");
    }),
  );

  it.effect("refuses an execution id without a step name", () =>
    Effect.gen(function* () {
      const row = { ...event({ executionId: `exec-${randomUUID()}`, stepName: "entry", type: "JobReceived" }) };
      assert.strictEqual(yield* outcomeOf(insert({ ...row, stepName: null })), "23514");
    }),
  );
});
