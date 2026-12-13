/**
 * The day close's cron (story 39, story 93; REQ-282, REQ-526, REQ-533, AD-15, INV-4): it fires every five minutes
 * ({@link DAY_CLOSE_CRON}), in both modes, and each tick runs the catch-up `startNextClose`: the next attempt of the
 * lowest ENDED working day without a `DayClosed` (story 94, REQ-541), and nothing else. In live mode the current day
 * is the working day of the tick's scheduled time, so a day closes at the first tick after 00:00 Istanbul; in
 * simulation it is the Calendar's day, so a day the advance did not close (an earlier day was not closed, or its start
 * failed) is closed in its turn, and a day whose close failed after its draw (its alarm) is closed by its next attempt.
 */
import { defineCron } from "@kernel/durable";
import type { DateTime } from "effect";
import { startNextClose } from "./start.js";

/** THE day close's schedule: every five minutes. */
export const DAY_CLOSE_CRON = "*/5 * * * *";

/**
 * One tick, at its scheduled time. Exported for tests, which drive it through `cronTick`; production runs it only
 * through `dayCloseCronOf`.
 */
export const dayCloseTick = (scheduledAt: DateTime.Utc) => startNextClose(scheduledAt);

/** THE day close's cron, on the worker only. Call it once: `defineCron` refuses a second "day-close". */
export const dayCloseCronOf = () => defineCron({ name: "day-close", cron: DAY_CLOSE_CRON, execute: dayCloseTick });
