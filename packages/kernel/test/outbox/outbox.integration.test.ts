/**
 * The Outbox against a fresh database (story 22): one test per row of the plan's I/O matrix that the Outbox answers
 * (REQ-339 the image read, REQ-136 the jobs export, REQ-124 the exports not built; story 24: the session export), and the decision and hand-off
 * reads with their visibility. Jobs enter through the Inbox and are walked on the in-memory engine with the stub pack.
 */
import { expect, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { authUsers } from "@kernel/db/schema/auth";
import { events } from "@kernel/db/schema/record";
import { ImageId, JobId } from "@kernel/domain/ids";
import { decisionOf } from "@kernel/domain/messages/out/decision";
import { jobsExportOf } from "@kernel/domain/messages/out/exports/jobs";
import { SessionExport } from "@kernel/domain/messages/out/exports/session";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { Settings } from "@kernel/kernel/settings/Settings";
import { defaultSettingValues } from "@kernel/kernel/settings/SettingValues";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { count } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";
import { syntheticPng } from "../inbox/fixtures.js";
import { envFor, principalOf, submit, walk } from "../inbox/support.js";
import { sha256, uuid7, walkEnd } from "../workflows/support.js";

const eventCount = Effect.gen(function* () {
  const db = yield* Db;
  const [row] = yield* db.select({ n: count() }).from(events);
  return row?.n ?? -1;
});

/** Submits and walks one job to its end; the next job starts only after it. */
const walked = (bytes: Uint8Array, principal: ReturnType<typeof principalOf>) =>
  Effect.gen(function* () {
    const jobId = yield* submit(bytes, principal);
    const { end } = yield* walkEnd(walk, jobId);
    return { jobId, end };
  });

const tagOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error._tag);

layer(freshDatabaseLayer("outbox_story22"), { timeout: 120_000 })("The Outbox (story 22)", (it) => {
  it.effect("REQ-339: the image: bytes and media type to the submitter and an operator; refused to the others", () => {
    const bytes = syntheticPng(200, 320, 300);
    return Effect.gen(function* () {
      const submitter = principalOf("employee");
      yield* walked(bytes, submitter);
      const outbox = yield* Outbox;
      const imageId = sha256(bytes);

      const own = yield* outbox.image(imageId, submitter);
      expect(own.mediaType).toBe("image/png");
      expect([...own.bytes]).toEqual([...bytes]);
      const operator = yield* outbox.image(imageId, principalOf("operator"));
      expect([...operator.bytes]).toEqual([...bytes]);

      expect(yield* tagOf(outbox.image(imageId, principalOf("employee")))).toBe("NotVisible");
      // Not in finance's queue and not judged: finance does not see it (story 39, REQ-340).
      expect(yield* tagOf(outbox.image(imageId, principalOf("finance")))).toBe("NotVisible");
      // An image that does not exist is the same answer as another person's.
      const unknown = ImageId.make("ab".repeat(32));
      expect(yield* tagOf(outbox.image(unknown, submitter))).toBe("NotVisible");
      expect(yield* tagOf(outbox.image(unknown, principalOf("operator")))).toBe("NotVisible");
    }).pipe(Effect.provide(envFor([bytes])));
  });

  it.effect(
    "REQ-136: two employees, three jobs: each sees their own rows, the operator all three; finance refused",
    () => {
      const images = [syntheticPng(210, 300, 300), syntheticPng(211, 300, 300), syntheticPng(212, 300, 300)];
      // The third image has no scripted answer: its walk hands off.
      return Effect.gen(function* () {
        const first = principalOf("employee");
        const second = principalOf("employee");
        const a = yield* walked(images[0] as Uint8Array, first);
        const b = yield* walked(images[1] as Uint8Array, first);
        const c = yield* walked(syntheticPng(213, 300, 300), second);
        expect([a.end, b.end, c.end]).toEqual(["decided", "decided", "handed-off"]);
        const outbox = yield* Outbox;

        const own = yield* outbox.export("jobs", first);
        expect(own._tag).toBe("jobs");
        expect(own.rows.map((row) => row.jobId)).toEqual([a.jobId, b.jobId]);
        for (const row of own.rows) {
          expect(row.status).toBe("decided");
          expect(row.decision).toEqual({
            _tag: "Decision",
            jobId: row.jobId,
            outcome: "yes",
            reason: "Rule r1 covers books.",
            provisional: true,
          });
          expect(row.handOff).toBeUndefined();
          expect(row.imageIds).toHaveLength(1);
        }
        expect(own.rows[0]?.imageIds).toEqual([sha256(images[0] as Uint8Array)]);

        const theirs = yield* outbox.export("jobs", second);
        expect(theirs.rows.map((row) => [row.jobId, row.status])).toEqual([[c.jobId, "handed-off"]]);
        expect(theirs.rows[0]?.handOff).toEqual({ _tag: "HandOff", jobId: c.jobId });
        expect(theirs.rows[0]?.decision).toBeUndefined();

        const all = yield* outbox.export("jobs", principalOf("operator"));
        const listed = all.rows.map((row) => row.jobId);
        expect(listed).toEqual(expect.arrayContaining([a.jobId, b.jobId, c.jobId]));
        // Oldest first.
        expect(listed.indexOf(a.jobId)).toBeLessThan(listed.indexOf(b.jobId));
        expect(listed.indexOf(b.jobId)).toBeLessThan(listed.indexOf(c.jobId));
        // The export is a value its out message's Schema encodes.
        expect(() => Schema.encodeUnknownSync(jobsExportOf(stubPack))(all)).not.toThrow();

        expect(yield* tagOf(outbox.export("jobs", principalOf("finance")))).toBe("RoleRefused");
      }).pipe(Effect.provide(envFor(images.slice(0, 2))));
    },
  );

  it.effect("the decision: to the submitter and an operator; not visible to another employee; finance refused", () => {
    const bytes = syntheticPng(220, 300, 300);
    return Effect.gen(function* () {
      const submitter = principalOf("employee");
      const { jobId } = yield* walked(bytes, submitter);
      const outbox = yield* Outbox;
      const decision = yield* outbox.decision(jobId, submitter);
      expect(decision).toEqual({
        _tag: "Decision",
        jobId,
        outcome: "yes",
        reason: "Rule r1 covers books.",
        provisional: true,
      });
      expect(() => Schema.encodeUnknownSync(decisionOf(stubPack))(decision)).not.toThrow();
      expect(yield* outbox.decision(jobId, principalOf("operator"))).toEqual(decision);
      expect(yield* tagOf(outbox.decision(jobId, principalOf("employee")))).toBe("NotVisible");
      expect(yield* tagOf(outbox.decision(jobId, principalOf("finance")))).toBe("RoleRefused");
      expect(yield* tagOf(outbox.decision(JobId.make(uuid7()), submitter))).toBe("NotVisible");
      // Own job, decided: it has no hand-off.
      expect(yield* tagOf(outbox.handOff(jobId, submitter))).toBe("NotYetIssued");
    }).pipe(Effect.provide(envFor([bytes])));
  });

  it.effect("the hand-off: to the submitter, finance and an operator; not visible to another employee", () => {
    const bytes = syntheticPng(230, 300, 300);
    return Effect.gen(function* () {
      const submitter = principalOf("employee");
      const { jobId, end } = yield* walked(bytes, submitter);
      expect(end).toBe("handed-off");
      const outbox = yield* Outbox;
      const handOff = { _tag: "HandOff", jobId };
      expect(yield* outbox.handOff(jobId, submitter)).toEqual(handOff);
      expect(yield* outbox.handOff(jobId, principalOf("finance"))).toEqual(handOff);
      expect(yield* outbox.handOff(jobId, principalOf("operator"))).toEqual(handOff);
      expect(yield* tagOf(outbox.handOff(jobId, principalOf("employee")))).toBe("NotVisible");
      expect(yield* tagOf(outbox.decision(jobId, submitter))).toBe("NotYetIssued");
    }).pipe(Effect.provide(envFor([])));
  });

  it.effect("REQ-274, REQ-478: the session export names the user from auth.users and the Calendar's mode and day", () =>
    Effect.gen(function* () {
      const db = yield* Db;
      const principal = principalOf("finance");
      yield* db.insert(authUsers).values({ id: principal.userId, name: "zeynep", role: "finance", passwordHash: "x" });
      const before = yield* eventCount;
      const outbox = yield* Outbox;
      const session = yield* outbox.export("session", principal);
      expect(session).toEqual({
        _tag: "session",
        userId: principal.userId,
        name: "zeynep",
        role: "finance",
        mode: "simulation",
        anchorDate: "2026-12-01",
        workingDay: 4,
      });
      expect(() => Schema.encodeUnknownSync(SessionExport)(session)).not.toThrow();
      // A principal whose user row does not exist reads back nothing.
      expect(yield* tagOf(outbox.export("session", principalOf("employee")))).toBe("RecordUnavailable");
      expect(yield* eventCount).toBe(before);
    }).pipe(
      Effect.provide(
        // Its own Outbox over a Calendar with a mode (the walk's fixed Calendar has none); `Db` is the file's.
        Outbox.layer.pipe(
          Layer.provideMerge(Record.layer),
          Layer.provideMerge(
            Layer.mergeAll(
              Calendar.fixed(WorkingDay.make(4), { mode: "simulation", anchorDate: "2026-12-01" }),
              packLayer(stubPack),
            ),
          ),
        ),
      ),
    ),
  );

  it.effect(
    "story 70: the session export carries the daily question limit for employee and operator, never finance",
    () =>
      Effect.gen(function* () {
        const db = yield* Db;
        const outbox = yield* Outbox;
        for (const role of ["employee", "operator", "finance"] as const) {
          const principal = principalOf(role);
          yield* db.insert(authUsers).values({ id: principal.userId, name: role, role, passwordHash: "x" });
          const session = yield* outbox.export("session", principal);
          if (role === "finance") expect(session).not.toHaveProperty("questionsPerDay");
          else expect(session).toMatchObject({ role, questionsPerDay: 12 });
          expect(() => Schema.encodeUnknownSync(SessionExport)(session)).not.toThrow();
        }
      }).pipe(
        Effect.provide(
          // The Outbox is built over Settings, as the server's composition builds it.
          Outbox.layer.pipe(
            Layer.provideMerge(Record.layer),
            Layer.provideMerge(
              Layer.mergeAll(
                Calendar.fixed(WorkingDay.make(4), { mode: "simulation", anchorDate: "2026-12-01" }),
                packLayer(stubPack),
                Settings.fixed({
                  bundle: stubBundleVersion,
                  policy: stubPolicyVersion,
                  models: stubModels,
                  values: { ...defaultSettingValues, questionsPerDay: 12 },
                }),
              ),
            ),
          ),
        ),
      ),
  );

  it.effect(
    "REQ-124: every export is built (evals and drill by story 54, answer by story 69): an answer read naming no question is not visible, the role check comes first, and nothing is appended",
    () =>
      Effect.gen(function* () {
        const outbox = yield* Outbox;
        const before = yield* eventCount;
        // The answer export is built (story 69): params naming no question are NotVisible.
        expect(yield* tagOf(outbox.export("answer", principalOf("employee")))).toBe("NotVisible");
        // The role check comes first.
        expect(yield* tagOf(outbox.export("financeQueue", principalOf("operator")))).toBe("RoleRefused");
        expect(yield* eventCount).toBe(before);
      }).pipe(Effect.provide(envFor([]))),
  );
});
