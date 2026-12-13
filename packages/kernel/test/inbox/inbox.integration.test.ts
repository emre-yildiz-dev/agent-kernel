/**
 * The Inbox against a fresh database (story 22): one test per row of the plan's I/O matrix that the Inbox answers
 * (REQ-100, REQ-263, REQ-118, REQ-332, REQ-333, REQ-334, REQ-511, REQ-124). The stub pack, the walk on the in-memory
 * engine, the scripted provider. Nothing here imports the receipt pack.
 */
import { expect, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { events, images } from "@kernel/db/schema/record";
import type { DuplicateChecked } from "@kernel/domain/events/walk";
import { type JobId, UserId } from "@kernel/domain/ids";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { Record } from "@kernel/kernel/record/Record";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { count } from "drizzle-orm";
import { Effect, Option } from "effect";
import { eventOf, runWalk, sha256, storedOfJob, uuid7, walkEnd } from "../workflows/support.js";
import {
  gifHeader,
  jpegHeader,
  padded,
  pdfHeader,
  pngHeader,
  pngWithoutIhdr,
  syntheticPng,
  webpHeader,
} from "./fixtures.js";
import {
  countingWalk,
  envFor,
  jobMessage,
  principalOf,
  refusedUploads,
  submit,
  walk,
  withFreshMetrics,
} from "./support.js";

/** Rows in `record.events` and `record.images`. */
const tableCounts = Effect.gen(function* () {
  const db = yield* Db;
  const [eventRows] = yield* db.select({ n: count() }).from(events);
  const [imageRows] = yield* db.select({ n: count() }).from(images);
  return { events: eventRows?.n ?? -1, images: imageRows?.n ?? -1 };
});

const refusal = (message: unknown, role: "employee" | "operator" | "finance" = "employee") =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    return (yield* Effect.flip(inbox.accept(message, principalOf(role))))._tag;
  });

const typesOf = (jobId: JobId) => Effect.map(storedOfJob(jobId), (stored) => stored.map((s) => s.type));

layer(freshDatabaseLayer("inbox_story22"), { timeout: 120_000 })("The Inbox (story 22)", (it) => {
  it.effect("REQ-100: one Job is stored, recorded with the principal as submitter, and walked to its end", () => {
    const bytes = syntheticPng(100, 400, 300);
    return Effect.gen(function* () {
      const employee = principalOf("employee");
      const inbox = yield* Inbox;
      // A submitter named in the payload is not a field of the message: the principal is the argument (INV-17).
      const forged = { ...jobMessage(bytes), submitter: uuid7() };
      const accepted = yield* inbox.accept(forged, employee);
      const jobId = accepted.jobId as JobId;
      expect(jobId).toBeDefined();

      // The walk first: a read here while the driver moves the test clock could time out a connection being opened.
      const { executionId, end } = yield* walkEnd(walk, jobId);
      expect(executionId).toBe(yield* walk.workflow.executionId({ jobId }));
      expect(end).toBe("decided");

      const record = yield* Record;
      const stored = yield* record.readImage(sha256(bytes));
      expect(Option.map(stored, (s) => s.mediaType)).toEqual(Option.some("image/png"));
      expect(Option.map(stored, (s) => [...s.bytes])).toEqual(Option.some([...bytes]));

      const events = yield* storedOfJob(jobId);
      const received = events.filter((s) => s.type === "JobReceived");
      expect(received).toHaveLength(1);
      expect(received[0]?.event).toMatchObject({
        jobId,
        item: { title: "A book", imageId: sha256(bytes) },
        submitter: employee.userId,
      });
      expect(received[0]?.executionId).toBeNull();

      // The ticket's Verify: one row in the employee's jobs export, with its decision.
      const outbox = yield* Outbox;
      const thread = yield* outbox.export("jobs", employee);
      expect(thread.rows.map((row) => [row.jobId, row.status])).toEqual([[jobId, "decided"]]);
      expect(thread.rows[0]?.decision?.jobId).toBe(jobId);
      expect((yield* typesOf(jobId)).filter((t) => t === "DecisionIssued")).toHaveLength(1);
    }).pipe(Effect.provide(envFor([bytes])));
  });

  it.effect("REQ-263: the same Job twice makes two jobs; the second is rejected as a duplicate of the first", () => {
    const bytes = syntheticPng(101, 400, 300);
    return Effect.gen(function* () {
      const employee = principalOf("employee");
      // One walk at a time: the driver moves the test clock, which would time out a connection being opened.
      const first = yield* submit(bytes, employee);
      expect((yield* walkEnd(walk, first)).end).toBe("decided");
      const second = yield* submit(bytes, employee);
      expect(second).not.toBe(first);
      expect((yield* walkEnd(walk, second)).end).toBe("rejected");
      const checked = eventOf(yield* storedOfJob(second), "DuplicateChecked") as DuplicateChecked | undefined;
      expect(checked?.duplicateOf).toBe(first);
    }).pipe(Effect.provide(envFor([bytes])));
  });

  it.effect("REQ-118: a second start of the same job id is the same execution, with one DecisionIssued", () => {
    const bytes = syntheticPng(102, 400, 300);
    return Effect.gen(function* () {
      const jobId = yield* submit(bytes, principalOf("employee"));
      const again = yield* walk.workflow.execute({ jobId }, { discard: true });
      const { executionId } = yield* runWalk(walk, jobId);
      expect(again).toBe(executionId);
      yield* walk.workflow.execute({ jobId }, { discard: true });
      yield* runWalk(walk, jobId);
      expect((yield* typesOf(jobId)).filter((t) => t === "DecisionIssued")).toHaveLength(1);
    }).pipe(Effect.provide(envFor([bytes])));
  });

  it.effect("REQ-332: the type comes from the bytes: PNG stored as image/png; WebP and PDF refused", () => {
    const bytes = syntheticPng(103, 300, 300);
    return Effect.gen(function* () {
      const jobId = yield* submit(bytes, principalOf("employee"));
      yield* walkEnd(walk, jobId);
      const record = yield* Record;
      expect(Option.map(yield* record.readImage(sha256(bytes)), (s) => s.mediaType)).toEqual(Option.some("image/png"));
      expect(yield* refusal(jobMessage(webpHeader()))).toBe("ImageTypeRefused");
      expect(yield* refusal(jobMessage(pdfHeader()))).toBe("ImageTypeRefused");
    }).pipe(Effect.provide(envFor([bytes])));
  });

  it.effect("REQ-333: over the limit refused (3,000,001 bytes and 4 MB), the limit exactly taken, GIF refused", () => {
    const exact = padded(jpegHeader(800, 600), 3_000_000);
    return Effect.gen(function* () {
      expect(yield* refusal(jobMessage(padded(jpegHeader(800, 600), 3_000_001)))).toBe("ImageTooLarge");
      expect(yield* refusal(jobMessage(padded(jpegHeader(800, 600), 4_000_000)))).toBe("ImageTooLarge");
      expect(yield* refusal(jobMessage(gifHeader()))).toBe("ImageTypeRefused");
      const jobId = yield* submit(exact, principalOf("employee"));
      yield* runWalk(walk, jobId);
      const record = yield* Record;
      expect(Option.map(yield* record.readImage(sha256(exact)), (s) => s.mediaType)).toEqual(Option.some("image/jpeg"));
    }).pipe(Effect.provide(envFor([exact])));
  });

  it.effect("REQ-334: two refused uploads store nothing, append nothing, start nothing, and count twice", () => {
    const counting = countingWalk();
    return withFreshMetrics(
      Effect.gen(function* () {
        const before = yield* tableCounts;
        expect(yield* refusal(jobMessage(webpHeader()))).toBe("ImageTypeRefused");
        expect(yield* refusal(jobMessage(pngHeader(400, 246)))).toBe("ImageDimensionsRefused");
        expect(yield* tableCounts).toEqual(before);
        expect(yield* refusedUploads).toEqual({ ImageTypeRefused: 1, ImageDimensionsRefused: 1 });
        // A refusal by role or by decode is not a refused upload.
        expect(yield* refusal(jobMessage(syntheticPng(104, 300, 300)), "operator")).toBe("RoleRefused");
        expect(yield* refusal({ _tag: "Job", item: { title: "A book" } })).toBe("MessageRefused");
        expect(yield* refusedUploads).toEqual({ ImageTypeRefused: 1, ImageDimensionsRefused: 1 });
        expect(yield* tableCounts).toEqual(before);
        expect(counting.starts()).toBe(0);
      }),
    ).pipe(Effect.provide(envFor([], counting.workflow)));
  });

  it.effect(
    "REQ-511: the sides from the header: 1,568 × 1,176 and the edges taken; out of bounds and headerless refused",
    () => {
      const taken = [jpegHeader(1_568, 1_176), pngHeader(256, 1_568), jpegHeader(1_568, 256)];
      const counting = countingWalk();
      return withFreshMetrics(
        Effect.gen(function* () {
          const before = yield* tableCounts;
          expect(yield* refusal(jobMessage(jpegHeader(1_600, 1_200)))).toBe("ImageDimensionsRefused");
          expect(yield* refusal(jobMessage(pngHeader(400, 246)))).toBe("ImageDimensionsRefused");
          expect(yield* refusal(jobMessage(pngWithoutIhdr()))).toBe("ImageTypeRefused");
          expect(yield* refusal(jobMessage(jpegHeader(800, 600).subarray(0, 30)))).toBe("ImageTypeRefused");
          expect(yield* tableCounts).toEqual(before);
          expect(yield* refusedUploads).toEqual({ ImageDimensionsRefused: 2, ImageTypeRefused: 2 });
          expect(counting.starts()).toBe(0);
          for (const bytes of taken) yield* runWalk(walk, yield* submit(bytes, principalOf("employee")));
          // Positive control: the counting definition sees each start the Inbox makes.
          expect(counting.starts()).toBe(taken.length);
        }),
      ).pipe(Effect.provide(envFor(taken, counting.workflow)));
    },
  );

  it.effect(
    "REQ-124: the last unbuilt variant, a review of a merge, is built (story 59): no refusal is NotBuiltYet",
    () =>
      Effect.gen(function* () {
        const before = yield* tableCounts;
        // A review of a merge is finance's (AD-17, story 74); an unknown distillation is refused, nothing appended.
        const message = { _tag: "Review", subject: { _tag: "Merge", distillationId: uuid7() }, approve: true };
        expect(yield* refusal(message, "finance")).toBe("MergeNotFound");
        expect(yield* tableCounts).toEqual(before);
      }).pipe(Effect.provide(envFor([]))),
  );

  it.effect("the submitter is the principal for each of two employees", () => {
    const a = syntheticPng(105, 300, 300);
    const b = syntheticPng(106, 300, 300);
    return Effect.gen(function* () {
      const first = principalOf("employee");
      const second = { userId: UserId.make(uuid7()), role: "employee" as const };
      const jobA = yield* submit(a, first);
      yield* walkEnd(walk, jobA);
      const jobB = yield* submit(b, second);
      yield* walkEnd(walk, jobB);
      expect(eventOf(yield* storedOfJob(jobA), "JobReceived")).toMatchObject({ submitter: first.userId });
      expect(eventOf(yield* storedOfJob(jobB), "JobReceived")).toMatchObject({ submitter: second.userId });
    }).pipe(Effect.provide(envFor([a, b])));
  });
});
