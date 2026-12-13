/**
 * The insert of a memory version (story 73, REQ-268, AD-12). The bootstrap seeds version 1, empty, which the first
 * bundle version pins. Later versions and their precedents are story 57's, built on this insert.
 */
import type { DbShape } from "@kernel/db/Db";
import { memoryVersions } from "@kernel/db/schema/memory";
import { MemoryVersionId } from "@kernel/domain/ids";
import type { WorkingDay } from "@kernel/domain/vocabulary";
import { Effect } from "effect";

/**
 * Inserts memory version `number` on `workingDay` and returns its id. Inside a caller's transaction it runs on that
 * transaction's connection. Fails with the driver's error; the caller narrows it.
 */
export const insertMemoryVersion = (db: DbShape, a: { readonly number: number; readonly workingDay: WorkingDay }) =>
  Effect.gen(function* () {
    const id = MemoryVersionId.make(Bun.randomUUIDv7());
    yield* db.insert(memoryVersions).values({ id, number: a.number, workingDay: a.workingDay });
    return id;
  });
