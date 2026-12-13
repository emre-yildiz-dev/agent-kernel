/**
 * Finance's blind queue through the Outbox (stories 39 and 43): REQ-168, INV-16, REQ-284, REQ-340, REQ-454, REQ-552,
 * REQ-553. Jobs are decided
 * on a day, the day is closed with `day-close@1`, and finance reads the export and the images. The export is checked
 * as it leaves: encoded with the export's JSON codec, the same as the HTTP layer. Each test uses its own working days
 * and reads only their rows: the file's database is shared.
 *
 * The builder reads, per export: 3 (the latest `DayClosed`, the queue rows, the verdicts) + one per drawn day (its
 * `QueueDrawn`) + one per open row (the job's events) + 2 when at least one row is open (the policy versions, the
 * applied policy changes; 0 otherwise).
 */

import { createHash } from "node:crypto";
import { expect, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { operatorChanges, policyVersions } from "@kernel/db/schema/settings";
import type { Principal } from "@kernel/domain/api/session";
import { JobId, PolicyVersionId, UserId } from "@kernel/domain/ids";
import { financeQueueExportOf } from "@kernel/domain/messages/out/exports/financeQueue";
import { recordExportOf } from "@kernel/domain/messages/out/exports/index";
import { canonicalJson } from "@kernel/domain/messages/out/exports/settingsLog";
import { Kind, type Role } from "@kernel/domain/vocabulary";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { Record } from "@kernel/kernel/record/Record";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { Effect, Schema } from "effect";
import {
  closeDay,
  closeEnv,
  decidedJobs,
  decisionOf,
  drawsOf,
  judge,
  receiveJob,
  SEEDED_REASON,
  sampledWhole,
  storeStubPolicyVersion,
} from "../workflows/dayCloseSupport.js";
import { pngBytes, receive, uuid7 } from "../workflows/support.js";

const kindA = Kind.make("special/r1");
const kindB = Kind.make("plain/r1");

const principalOf = (role: Role): Principal => ({ userId: UserId.make(Bun.randomUUIDv7()), role });

/** The export as it leaves: finance's read, encoded with the export's JSON codec. */
const encodedExport = Effect.gen(function* () {
  const outbox = yield* Outbox;
  const value = yield* outbox.export("financeQueue", principalOf("finance"));
  const json = yield* Schema.encodeUnknownEffect(Schema.toCodecJson(financeQueueExportOf(stubPack)))(value);
  // The union of every export encodes it the same way.
  expect(yield* Schema.encodeUnknownEffect(Schema.toCodecJson(recordExportOf(stubPack)))(value)).toEqual(json);
  return json as {
    readonly _tag: string;
    readonly rows: ReadonlyArray<{ readonly [key: string]: unknown }>;
    readonly days: ReadonlyArray<{ readonly [key: string]: unknown }>;
    readonly choices: ReadonlyArray<{ readonly key: string; readonly policy: unknown; readonly categories: unknown }>;
    readonly closedThrough?: number;
  };
});

/** A job received under `policyVersionId`, of kind A and decided by a student, as the walk would leave it. */
const jobUnder = (policyVersionId: string) =>
  Effect.gen(function* () {
    const jobId = JobId.make(uuid7());
    yield* receive({
      jobId,
      bytes: pngBytes(`finance-queue-${uuid7()}`),
      item: (imageId) => ({ title: "A book", imageId }),
      policyVersionId: PolicyVersionId.make(policyVersionId),
    });
    const record = yield* Record;
    yield* record.append({ event: { _tag: "KindDerived", jobId, kind: kindA, basis: { category: "special" } } });
    yield* record.append({ event: decisionOf(jobId, { outcome: "no", level: "student" }) });
    return jobId;
  });

/** A policy version stored as a `PolicyVersion` message would store it. */
const storedVersion = (content: unknown) =>
  Effect.gen(function* () {
    const id = uuid7();
    const db = yield* Db;
    yield* db.insert(policyVersions).values({ id, content, sentBy: "bootstrap", workingDay: 1 });
    return id;
  });

/** A policy seeded by an applied operator change, as bootstrap writes the first one. */
const seededVersion = (content: unknown) =>
  Effect.gen(function* () {
    const id = uuid7();
    const db = yield* Db;
    yield* db.insert(operatorChanges).values({
      id,
      setting: "policy",
      value: content,
      proposer: "bootstrap",
      why: "the seed policy",
      loosens: false,
      workingDay: 1,
      appliedAt: new Date(),
    });
    return id;
  });

/** The key a choice set must carry: SHA-256 of the canonical JSON of its encoded policy and categories. */
const keyOf = (set: { readonly policy: unknown; readonly categories: unknown }) =>
  createHash("sha256")
    .update(canonicalJson({ policy: set.policy, categories: set.categories }))
    .digest("hex");

const tagOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error._tag);

layer(freshDatabaseLayer("finance_queue"), { timeout: 120_000 })("Finance's blind queue (story 39)", (it) => {
  it.effect("REQ-168/INV-16: the export carries jobs, images and days only, in drawn order, strata unmarked", () =>
    Effect.gen(function* () {
      const day = 10;
      yield* Effect.gen(function* () {
        yield* decidedJobs(6, { outcome: "no", level: "student", kind: kindA });
        yield* decidedJobs(3, { outcome: "yes", level: "student", kind: kindA });
        yield* decidedJobs(3, { outcome: "no", level: "teacher", kind: kindB });
      }).pipe(Effect.provide(closeEnv({ day })));

      const values = sampledWhole({ mixedInPercent: 50 });
      yield* Effect.gen(function* () {
        yield* closeDay(day);
        const [stored] = yield* drawsOf(day);
        const items = stored?.drawn.items ?? [];
        // Solo 6, and a mix of 3: one other-outcome, one teacher-decided, no golden set.
        expect(new Set(items.map((item) => item.stratum))).toEqual(
          new Set(["solo", "other-outcome", "teacher-decided"]),
        );

        const exported = yield* encodedExport;
        // REQ-547, REQ-552: the latest closed day and the choice sets are the export's only other keys.
        expect(Object.keys(exported).sort()).toEqual(["_tag", "choices", "closedThrough", "days", "rows"]);
        expect(exported.closedThrough).toBe(day);
        const rows = exported.rows.filter((row) => row.workingDay === day);
        // In drawn position, never regrouped by stratum.
        expect(rows.map((row) => row.jobId)).toEqual(items.map((item) => item.jobId));
        for (const row of rows) expect(Object.keys(row).sort()).toEqual(["choices", "imageIds", "jobId", "workingDay"]);
        // Two items of different strata share exactly the same key set.
        const solo = rows[items.findIndex((item) => item.stratum === "solo")];
        const other = rows[items.findIndex((item) => item.stratum !== "solo")];
        expect(solo).toBeDefined();
        expect(other).toBeDefined();
        expect(Object.keys(solo ?? {}).sort()).toEqual(Object.keys(other ?? {}).sort());
        expect(exported.days.filter((d) => d.workingDay === day)).toEqual([
          { workingDay: day, drawn: { value: items.length, label: "counted" }, judged: { value: 0, label: "counted" } },
        ]);

        // No decision, reason, level or stratum value anywhere in the text.
        const text = JSON.stringify(exported);
        for (const leak of [
          '"yes"',
          '"no"',
          SEEDED_REASON,
          "student",
          "teacher",
          "solo",
          "other-outcome",
          "teacher-decided",
          "golden",
          "being-earned",
          "stratum",
          "level",
          "decision",
          "reason",
          // The draw's recorded inputs (REQ-525) never reach finance.
          "inputs",
          "queueCapacity",
          "mixedInPercent",
          "burnIn",
          "goldenSet",
          "earnedKinds",
          "rates",
          kindA,
          kindB,
        ]) {
          expect(text, leak).not.toContain(leak);
        }
      }).pipe(Effect.provide(closeEnv({ day: day + 1, earned: [kindA], values })));
    }),
  );

  it.effect("REQ-284: a judged item leaves the queue", () =>
    Effect.gen(function* () {
      const day = 20;
      const jobs = yield* decidedJobs(3, { outcome: "no", level: "student", kind: kindA }).pipe(
        Effect.provide(closeEnv({ day })),
      );
      yield* Effect.gen(function* () {
        expect((yield* closeDay(day)).counts).toEqual({ items: 3, excess: 0 });
        expect((yield* encodedExport).rows.filter((row) => row.workingDay === day)).toHaveLength(3);
        const judged = jobs[1]?.jobId;
        if (judged === undefined) return expect.unreachable();
        yield* judge(judged);
        const after = yield* encodedExport;
        const rows = after.rows.filter((row) => row.workingDay === day);
        expect(rows).toHaveLength(2);
        expect(rows.map((row) => row.jobId)).not.toContain(judged);
        // REQ-553: the day still counts the judged item among the drawn ones.
        expect(after.days.filter((d) => d.workingDay === day)).toEqual([
          { workingDay: day, drawn: { value: 3, label: "counted" }, judged: { value: 1, label: "counted" } },
        ]);
      }).pipe(Effect.provide(closeEnv({ day: day + 1, earned: [kindA], values: sampledWhole() })));
    }),
  );

  it.effect("REQ-340: finance gets the bytes of a queued or judged job's image, and NotVisible for any other", () =>
    Effect.gen(function* () {
      const day = 30;
      const { queued, unqueued } = yield* Effect.gen(function* () {
        const [queued] = yield* decidedJobs(1, { outcome: "no", level: "student", kind: kindA });
        const unqueued = yield* receiveJob("unqueued");
        return { queued, unqueued };
      }).pipe(Effect.provide(closeEnv({ day })));
      if (queued === undefined) return expect.unreachable();

      yield* Effect.gen(function* () {
        const outbox = yield* Outbox;
        const finance = principalOf("finance");
        expect(yield* tagOf(outbox.image(queued.imageId, finance))).toBe("NotVisible");
        yield* closeDay(day);
        const read = yield* outbox.image(queued.imageId, finance);
        expect([...read.bytes]).toEqual([...queued.bytes]);
        expect(read.mediaType).toBe("image/png");
        expect(yield* tagOf(outbox.image(unqueued.imageId, finance))).toBe("NotVisible");
        // A judged job's image stays visible after it left the queue.
        yield* judge(queued.jobId);
        expect([...(yield* outbox.image(queued.imageId, finance)).bytes]).toEqual([...queued.bytes]);
      }).pipe(Effect.provide(closeEnv({ day: day + 1, earned: [kindA], values: sampledWhole() })));
    }),
  );

  it.effect("REQ-454: a day over the capacity shows its counted excess; a day within it has no excess key", () =>
    Effect.gen(function* () {
      const over = 40;
      const within = 50;
      yield* decidedJobs(35, { outcome: "no", level: "student", kind: kindA }).pipe(
        Effect.provide(closeEnv({ day: over })),
      );
      yield* decidedJobs(2, { outcome: "no", level: "student", kind: kindA }).pipe(
        Effect.provide(closeEnv({ day: within })),
      );
      yield* closeDay(over).pipe(
        Effect.provide(closeEnv({ day: over + 1, earned: [kindA], values: sampledWhole({ queueCapacity: 0 }) })),
      );
      yield* Effect.gen(function* () {
        yield* closeDay(within);
        const days = (yield* encodedExport).days.filter((d) => d.workingDay === over || d.workingDay === within);
        const drawnOver = (yield* drawsOf(over))[0]?.drawn.items.length ?? -1;
        const counted = (value: number) => ({ value, label: "counted" });
        expect(days).toEqual([
          { workingDay: over, drawn: counted(drawnOver), judged: counted(0), excess: counted(35) },
          { workingDay: within, drawn: counted(2), judged: counted(0) },
        ]);
      }).pipe(Effect.provide(closeEnv({ day: within + 1, earned: [kindA], values: sampledWhole() })));
    }),
  );
});

layer(freshDatabaseLayer("finance_queue_closed"), { timeout: 120_000 })(
  "The finance queue's latest closed day (story 94)",
  (it) => {
    it.effect(
      "REQ-547: absent before any close; 2 after day 2 closed; 3 after day 3 closed with nothing to judge",
      () =>
        Effect.gen(function* () {
          // A fresh database with no close: the key is absent, never 0.
          const fresh = yield* encodedExport.pipe(Effect.provide(closeEnv({ day: 2 })));
          expect(Object.keys(fresh).sort()).toEqual(["_tag", "choices", "days", "rows"]);
          expect(fresh.choices).toEqual([]);

          const [queued] = yield* decidedJobs(1, { outcome: "no", level: "student", kind: kindA }).pipe(
            Effect.provide(closeEnv({ day: 2 })),
          );
          yield* closeDay(2).pipe(Effect.provide(closeEnv({ day: 3, earned: [kindA], values: sampledWhole() })));
          const before = yield* encodedExport.pipe(Effect.provide(closeEnv({ day: 3 })));
          expect(before.closedThrough).toBe(2);
          expect(before.rows.map((row) => row.jobId)).toEqual([queued?.jobId]);

          // Day 3 has no decision: its close draws nothing, and the export says it is closed all the same.
          yield* closeDay(3).pipe(Effect.provide(closeEnv({ day: 4, earned: [kindA], values: sampledWhole() })));
          const after = yield* encodedExport.pipe(Effect.provide(closeEnv({ day: 4 })));
          expect(after.closedThrough).toBe(3);
          expect(after.rows.filter((row) => row.workingDay === 3)).toEqual([]);
          expect(after.days.filter((d) => d.workingDay === 3)).toEqual([]);
          expect(after.rows.map((row) => row.jobId)).toEqual([queued?.jobId]);
        }),
      30_000,
    );
  },
);

layer(freshDatabaseLayer("finance_queue_choices"), { timeout: 120_000 })(
  "The finance queue's choice sets and day counts (story 43)",
  (it) => {
    it.effect(
      "REQ-552: one opaque, sorted choice set per distinct policy content; each row names its job's; no version id or number",
      () =>
        Effect.gen(function* () {
          const day = 10;
          const other = { rules: [{ id: "r2", topic: "maps" }] };
          const { jobs, versionIds } = yield* Effect.gen(function* () {
            yield* storeStubPolicyVersion;
            // The stub's content twice (a stored version and the stub itself), and another content as a seed.
            const twin = yield* storedVersion(stubPolicyVersion.policy);
            const seeded = yield* seededVersion(other);
            const stub = stubPolicyVersion.policyVersionId;
            const jobs = {
              stub: yield* jobUnder(stub),
              twin: yield* jobUnder(twin),
              seeded: yield* jobUnder(seeded),
            };
            return { jobs, versionIds: [stub, twin, seeded] };
          }).pipe(Effect.provide(closeEnv({ day })));

          const exported = yield* Effect.gen(function* () {
            yield* closeDay(day);
            return yield* encodedExport;
          }).pipe(Effect.provide(closeEnv({ day: day + 1, earned: [kindA], values: sampledWhole() })));

          const rowOf = (jobId: string) => exported.rows.find((row) => row.jobId === jobId);
          expect(exported.rows).toHaveLength(3);
          // Two contents, two sets, sorted by key; each key is the hash of its own content.
          expect(exported.choices).toHaveLength(2);
          const keys = exported.choices.map((set) => set.key);
          expect(keys).toEqual([...keys].sort());
          for (const set of exported.choices) {
            expect(Object.keys(set).sort()).toEqual(["categories", "key", "policy"]);
            expect(set.key).toMatch(/^[0-9a-f]{64}$/);
            expect(set.key).toBe(keyOf(set));
            expect(set.categories).toEqual([...stubPack.categories]);
          }
          const setOf = (jobId: string) => exported.choices.find((set) => set.key === rowOf(jobId)?.choices);
          expect(setOf(jobs.stub)?.policy).toEqual(stubPolicyVersion.policy);
          expect(setOf(jobs.seeded)?.policy).toEqual(other);
          // Same content, one set: both rows name it.
          expect(rowOf(jobs.twin)?.choices).toBe(rowOf(jobs.stub)?.choices);
          expect(rowOf(jobs.seeded)?.choices).not.toBe(rowOf(jobs.stub)?.choices);

          // No version id and no number anywhere in the text.
          const text = JSON.stringify(exported);
          for (const id of versionIds) expect(text, id).not.toContain(id);
          for (const leak of ["policyVersionId", "version", "number", "storedAt"])
            expect(text, leak).not.toContain(leak);
        }),
      60_000,
    );

    it.effect(
      "REQ-553: a day of 12 drawn shows 5 judged after 5 verdicts, and stays, drawn = judged, once all are judged",
      () =>
        Effect.gen(function* () {
          const day = 20;
          const jobs = yield* decidedJobs(12, { outcome: "no", level: "student", kind: kindA }).pipe(
            Effect.provide(closeEnv({ day })),
          );
          yield* Effect.gen(function* () {
            yield* closeDay(day);
            const counted = (value: number) => ({ value, label: "counted" });
            for (const job of jobs.slice(0, 5)) yield* judge(job.jobId);
            const half = yield* encodedExport;
            expect(half.days.filter((d) => d.workingDay === day)).toEqual([
              { workingDay: day, drawn: counted(12), judged: counted(5) },
            ]);
            expect(half.rows.filter((row) => row.workingDay === day)).toHaveLength(7);

            for (const job of jobs.slice(5)) yield* judge(job.jobId);
            const all = yield* encodedExport;
            expect(all.days.filter((d) => d.workingDay === day)).toEqual([
              { workingDay: day, drawn: counted(12), judged: counted(12) },
            ]);
            expect(all.rows.filter((row) => row.workingDay === day)).toEqual([]);
          }).pipe(Effect.provide(closeEnv({ day: day + 1, earned: [kindA], values: sampledWhole() })));
        }),
      60_000,
    );
  },
);

layer(freshDatabaseLayer("finance_queue_lost"), { timeout: 120_000 })(
  "A queued job whose policy version is in no table (story 43)",
  (it) => {
    it.effect("REQ-552: fails the export as RecordUnavailable", () =>
      Effect.gen(function* () {
        const day = 2;
        yield* jobUnder(uuid7()).pipe(Effect.provide(closeEnv({ day })));
        yield* Effect.gen(function* () {
          yield* closeDay(day);
          expect(yield* tagOf(encodedExport)).toBe("RecordUnavailable");
        }).pipe(Effect.provide(closeEnv({ day: day + 1, earned: [kindA], values: sampledWhole() })));
      }),
    );
  },
);
