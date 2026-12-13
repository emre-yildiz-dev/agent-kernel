/**
 * The `financeQueue` export (story 39, story 43, REQ-168, REQ-284, REQ-454, REQ-552, REQ-553, AD-16, INV-15, INV-16):
 * finance's blind queue.
 *
 * - Rows: the drawn items of `projection.queue` whose job has no `VerdictReceived` yet, by (working day, drawn
 *   position): strata interleaved as drawn, never regrouped, and nothing derived from the stratum. A row carries the
 *   job, its images (the pack's `recordImages` of the job's `JobReceived`), the working day the queue was drawn for,
 *   the day that closed (the projection's day is the `QueueDrawn` payload's, never the stamp), and the key of its
 *   choice set.
 * - Days: every working day with queue rows, in working-day order: `drawn` its queue rows, `judged` those of them with
 *   a verdict, both counted; and by how much its draw passed the capacity, read from its `QueueDrawn` and labelled
 *   counted, the key absent when the draw fit. A day whose draw drew nothing has no queue rows and is not listed.
 * - Choices (REQ-552): one set per distinct content among the policies the rows' jobs were received under
 *   (`JobReceived.policyVersionId`), each the whole policy and the pack's categories, keyed by the lower-case hex
 *   SHA-256 of `canonicalJson` of the set's JSON encoding, and sorted by key. A version is looked up where
 *   `Settings.policyVersion` looks: `settings.policy_versions`, then an applied `policy` operator change. No version
 *   id or number leaves; a version that is in neither place, or does not decode, fails the export as
 *   `RecordUnavailable`.
 * - `closedThrough` (story 94, REQ-547): the highest working day named by a `DayClosed` payload (never the stamp,
 *   INV-15), read BEFORE the rows, so a day it names has its rows in the export; the key is absent while no day is
 *   closed.
 *
 * Reads per export: 3 (the latest `DayClosed`, the queue rows, the verdicts) + one per drawn day (its `QueueDrawn`) +
 * one per open row (the job's events) + 2 when at least one row is open (the policy versions, the applied policy
 * changes; 0 otherwise).
 *
 * It reads `Db`, Record and the pack only. The Outbox checks the value against the closed export Schema.
 */
import { createHash } from "node:crypto";
import { Db } from "@kernel/db/Db";
import { queue } from "@kernel/db/schema/projection";
import { events } from "@kernel/db/schema/record";
import { operatorChanges, policyVersions } from "@kernel/db/schema/settings";
import type { Principal } from "@kernel/domain/api/session";
import { JobId } from "@kernel/domain/ids";
import type {
  FinanceQueueChoices,
  FinanceQueueDay,
  FinanceQueueExport,
  FinanceQueueRow,
} from "@kernel/domain/messages/out/exports/financeQueue";
import { canonicalJson } from "@kernel/domain/messages/out/exports/settingsLog";
import { WorkingDay } from "@kernel/domain/vocabulary";
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Pack } from "../pack.js";
import { unavailable } from "../record/errors.js";
import { drawnOf } from "../record/queue.js";
import { Record } from "../record/Record.js";
import { settingCodecOf } from "../settings/settingNames.js";
import { receivedOf } from "./jobs.js";

/** The queued jobs that carry a verdict. */
export const judgedOf = (jobIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (jobIds.length === 0) return new Set<string>();
    const db = yield* Db;
    const rows = yield* db
      .selectDistinct({ jobId: events.jobId })
      .from(events)
      .where(and(eq(events.type, "VerdictReceived"), inArray(events.jobId, [...jobIds])));
    return new Set(rows.flatMap((row) => (row.jobId === null ? [] : [row.jobId])));
  });

/** The stored content of each policy version named, from both of `Settings.policyVersion`'s sources: two reads. */
const policyContentsOf = (ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const contents = new Map<string, unknown>();
    if (ids.length === 0) return contents;
    const db = yield* Db;
    const stored = yield* db
      .select({ id: policyVersions.id, content: policyVersions.content })
      .from(policyVersions)
      .where(inArray(policyVersions.id, [...ids]));
    const seeded = yield* db
      .select({ id: operatorChanges.id, content: operatorChanges.value })
      .from(operatorChanges)
      .where(
        and(
          inArray(operatorChanges.id, [...ids]),
          eq(operatorChanges.setting, "policy"),
          isNotNull(operatorChanges.appliedAt),
        ),
      );
    // Both sources mint UUIDv7 ids, so an id names at most one of them.
    for (const row of [...seeded, ...stored]) contents.set(row.id, row.content);
    return contents;
  });

/** The `financeQueue` export. Finance's alone; the principal adds no scope. */
export const financeQueueExport = (_principal: Principal) =>
  Effect.gen(function* () {
    const pack = yield* Pack;
    const record = yield* Record;
    const policyCodec = settingCodecOf(pack, "policy");
    return yield* unavailable(
      Effect.gen(function* () {
        const db = yield* Db;
        // Read before the rows: a day's draw (its queue rows) commits before its DayClosed, so every day up to
        // closedThrough has its rows in the read below.
        const [latest] = yield* db
          .select({ day: sql<number | string | null>`max((${events.payload}->>'workingDay')::int)` })
          .from(events)
          .where(eq(events.type, "DayClosed"));
        const closedThrough = latest?.day == null ? undefined : WorkingDay.make(Number(latest.day));
        const queued = yield* db
          .select({ workingDay: queue.workingDay, jobId: queue.jobId })
          .from(queue)
          .orderBy(asc(queue.workingDay), asc(queue.position));
        const judged = yield* judgedOf(queued.map((row) => row.jobId));

        const days: Array<FinanceQueueDay> = [];
        for (const workingDay of [...new Set(queued.map((row) => row.workingDay))]) {
          const ofDay = queued.filter((row) => row.workingDay === workingDay);
          const excess = (yield* drawnOf(WorkingDay.make(workingDay)))?.excess ?? 0;
          const day: FinanceQueueDay = {
            workingDay: WorkingDay.make(workingDay),
            drawn: { value: ofDay.length, label: "counted" },
            judged: { value: ofDay.filter((row) => judged.has(row.jobId)).length, label: "counted" },
          };
          days.push(excess === 0 ? day : { ...day, excess: { value: excess, label: "counted" } });
        }

        const open: Array<{ readonly row: Omit<FinanceQueueRow, "choices">; readonly policyVersionId: string }> = [];
        for (const row of queued) {
          if (judged.has(row.jobId)) continue;
          const received = receivedOf(yield* record.eventsOfJob(JobId.make(row.jobId)));
          if (received === undefined) continue;
          // A documented narrowing: the event was validated by the pack's Schemas when it was stored.
          const event = received.event as { readonly item: unknown; readonly policyVersionId: string };
          const [first, ...rest] = pack.recordImages(event.item as never);
          // A queued job with no stored image cannot be judged from the image: it is left out, not shown empty.
          if (first === undefined) continue;
          open.push({
            row: {
              jobId: JobId.make(row.jobId),
              imageIds: [first, ...rest],
              workingDay: WorkingDay.make(row.workingDay),
            },
            policyVersionId: event.policyVersionId,
          });
        }

        const versionIds = [...new Set(open.map((item) => item.policyVersionId))];
        const contents = yield* policyContentsOf(versionIds);
        const keyOfVersion = new Map<string, string>();
        const choicesByKey = new Map<string, FinanceQueueChoices>();
        for (const id of versionIds) {
          if (!contents.has(id)) return yield* Effect.fail("policy version not found" as const);
          const policy = yield* Schema.decodeUnknownEffect(policyCodec)(contents.get(id));
          const content = { policy, categories: pack.categories };
          // The set's JSON encoding: the policy through its codec; the categories are plain strings.
          const encodedPolicy = yield* Schema.encodeUnknownEffect(policyCodec)(policy);
          const key = createHash("sha256")
            .update(canonicalJson({ policy: encodedPolicy, categories: pack.categories }))
            .digest("hex");
          keyOfVersion.set(id, key);
          if (!choicesByKey.has(key)) choicesByKey.set(key, { key, ...content });
        }

        const rows: Array<FinanceQueueRow> = open.map(({ row, policyVersionId }) => ({
          ...row,
          choices: keyOfVersion.get(policyVersionId) ?? "",
        }));
        const choices = [...choicesByKey.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

        const value: FinanceQueueExport =
          closedThrough === undefined
            ? { _tag: "financeQueue", rows, days, choices }
            : { _tag: "financeQueue", rows, days, choices, closedThrough };
        return value;
      }),
    );
  });
