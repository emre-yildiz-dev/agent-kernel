/**
 * Finance judges blind of the golden set (story 58, REQ-538, AD-16, H21): every export finance may read, as
 * `exportTable` names its roles, encodes with no golden key, flag, stratum or known answer, while golden jobs sit in
 * finance's queue. The golden set carries an `answer` sentinel cast into the setting (story 72 adds the field), so a
 * leak of the setting's entries would show. `updates` is fed every stored event id. The draw holding a `golden` item
 * and the queue projection holding the golden job make the check non-vacuous.
 */
import { expect, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { authUsers } from "@kernel/db/schema/auth";
import { events } from "@kernel/db/schema/record";
import type { Principal } from "@kernel/domain/api/session";
import { UserId } from "@kernel/domain/ids";
import { recordExportOf } from "@kernel/domain/messages/out/exports/index";
import { Kind } from "@kernel/domain/vocabulary";
import { propose } from "@kernel/kernel/memory/proposals";
import { type ExportName, exportTable } from "@kernel/kernel/outbox/exports";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import type { SettingValues } from "@kernel/kernel/settings/SettingValues";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubPack } from "@kernel/test-utils/stubPack";
import { asc } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  closeDay,
  closeEnv,
  decidedJob,
  decidedJobs,
  drawsOf,
  queueRowsOf,
  sampledWhole,
} from "../workflows/dayCloseSupport.js";

const uuid7 = (): string => Bun.randomUUIDv7();
const SENTINEL = "golden-answer-sentinel-58";
const FORBIDDEN_KEYS = new Set(["golden", "goldenSet", "stratum", "answer"]);

/** Every key of a JSON value, at any depth. */
const keysOf = (value: unknown): ReadonlyArray<string> => {
  if (Array.isArray(value)) return value.flatMap(keysOf);
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, inner]) => [key, ...keysOf(inner)]);
  }
  return [];
};

const encodeExport = Schema.encodeUnknownEffect(Schema.toCodecJson(recordExportOf(stubPack)));

layer(freshDatabaseLayer("finance_blind"), { timeout: 180_000 })(
  "finance is blind of the golden set (REQ-538)",
  (it) => {
    it.effect("no export finance may read carries a golden key, flag, stratum or answer", () =>
      Effect.gen(function* () {
        const day = 5;
        const earned = Kind.make("special/r1");
        const goldenKind = Kind.make("plain/r1");

        const golden = yield* Effect.gen(function* () {
          yield* decidedJobs(6, { outcome: "no", level: "student", kind: earned });
          const jobs = yield* Effect.forEach([1, 2, 3], () =>
            decidedJob({ outcome: "no", level: "teacher", kind: goldenKind }),
          );
          // A proposal from a golden job, so the memory export has a row to hold back or show.
          yield* propose({
            jobId: jobs[0]?.jobId ?? (uuid7() as never),
            runId: uuid7() as never,
            kind: goldenKind,
            precedent: { policyRef: "r1", ruling: "Second-hand books count." },
            key: { executionId: uuid7(), stepName: "propose-precedent" },
          });
          return jobs.map((job) => job.jobId);
        }).pipe(Effect.provide(closeEnv({ day })));

        // The golden set with the known answer story 72 adds, cast in.
        const values = sampledWhole({
          mixedInPercent: 100,
          goldenSet: golden.map((jobId) => ({
            jobId,
            kind: goldenKind,
            answer: SENTINEL,
          })) as unknown as SettingValues["goldenSet"],
        });

        yield* Effect.gen(function* () {
          yield* closeDay(day);

          // Non-vacuity: the draw holds a golden item, and the queue (as an operator-side read of the projection shows)
          // holds that golden job.
          const [stored] = yield* drawsOf(day);
          const goldenItems = (stored?.drawn.items ?? []).filter((item) => item.stratum === "golden");
          expect(goldenItems.length).toBeGreaterThan(0);
          const queued = (yield* queueRowsOf(day)).map((row) => row.jobId);
          for (const item of goldenItems) expect(queued).toContain(item.jobId);

          const db = yield* Db;
          const userId = UserId.make(uuid7());
          yield* db
            .insert(authUsers)
            .values({ id: userId, name: `finance-${userId}`, role: "finance", passwordHash: "x" });
          const finance: Principal = { userId, role: "finance" };

          const outbox = yield* Outbox;
          const names = (Object.keys(exportTable) as Array<ExportName>).filter((name) =>
            exportTable[name].roles.includes("finance"),
          );
          expect(new Set(names)).toEqual(new Set(["financeQueue", "memory", "session", "updates"]));

          const encoded: Array<unknown> = [];
          for (const name of names) {
            if (name === "updates") {
              const stored = yield* db
                .select({ id: events.id, jobId: events.jobId })
                .from(events)
                .orderBy(asc(events.position));
              let heard = 0;
              for (const row of stored) {
                const payload = JSON.stringify(
                  row.jobId === null ? { eventId: row.id } : { eventId: row.id, jobId: row.jobId },
                );
                const result = yield* Effect.result(outbox.export("updates", finance, payload));
                if (result._tag === "Failure") {
                  // Only NotVisible is skipped; any other failure fails the test.
                  expect(result.failure._tag).toBe("NotVisible");
                  continue;
                }
                heard++;
                encoded.push(yield* encodeExport(result.success));
              }
              // The queue draw and the proposal are notices finance hears.
              expect(heard).toBeGreaterThan(0);
              continue;
            }
            const value = yield* outbox.export(name, finance);
            encoded.push(yield* encodeExport(value));
          }

          // The golden jobs are in finance's queue export: it shows them, unmarked.
          const queueExport = encoded.find((e) => (e as { readonly _tag?: string })._tag === "financeQueue") as {
            readonly rows: ReadonlyArray<{ readonly jobId: string }>;
          };
          for (const item of goldenItems) expect(queueExport.rows.map((r) => r.jobId)).toContain(item.jobId);

          for (const value of encoded) {
            const text = JSON.stringify(value);
            expect(text).not.toContain(SENTINEL);
            expect(text.toLowerCase()).not.toContain("golden");
            for (const key of keysOf(value)) expect(FORBIDDEN_KEYS.has(key), key).toBe(false);
          }
        }).pipe(Effect.provide(closeEnv({ day: day + 1, earned: [earned], values })));
      }),
    );
  },
);
