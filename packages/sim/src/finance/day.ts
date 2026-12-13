/**
 * The simulated working day's two waits and settings (story 41, REQ-174, INV-3): each lives in ONE function, so the
 * product owner's answers can move them.
 *
 * - `dayClosed` / `awaitDrawnDay`: whether a working day is closed, read from finance's queue export only.
 * - `nameKindsBeingEarned`: names the kinds being earned once, when the setting is empty, like the golden set.
 */
import type { FinanceQueueExport } from "@kernel/domain/messages/out/exports/financeQueue";
import type { Kind, WorkingDay } from "@kernel/domain/vocabulary";
import { Clock, Duration, Effect, Schema } from "effect";
import type { SimClient } from "../sender/client.js";
import { narrow } from "../sender/send.js";

/** No sign within the wait that the working day was closed. */
export class QueueNotSeen extends Schema.TaggedError<QueueNotSeen>()("QueueNotSeen", {}) {}

/**
 * Whether working day `day` is closed, as finance's queue shows it (story 94, REQ-547): `closedThrough`, the highest
 * working day with a `DayClosed`, has reached it. Absent before the first close: not closed. A closed day with no row
 * is an empty draw, not an error.
 */
export const dayClosed = (queue: FinanceQueueExport, day: WorkingDay): boolean =>
  queue.closedThrough !== undefined && queue.closedThrough >= day;

/** Polls between reads this long. */
const POLL = Duration.millis(500);

/**
 * Reads finance's queue every 500 ms until working day `day` is closed (`dayClosed`) and returns that queue; past
 * `wait`, fails `QueueNotSeen`. A refused read fails with its tag.
 */
export const awaitDrawnDay = (finance: SimClient, day: WorkingDay, wait: Duration.Input) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(wait);
    while (true) {
      const queue = yield* narrow(finance.recordExport.financeQueue());
      if (dayClosed(queue, day)) return queue;
      if ((yield* Clock.currentTimeMillis) >= deadline) return yield* new QueueNotSeen();
      yield* Effect.sleep(POLL);
    }
  });

/** What `nameKindsBeingEarned` did: named the kinds, or skipped (the setting already held some, or none given). */
export type KindsNamed = "named" | "skipped";

/**
 * Names `kinds` (sorted, unique) as being earned with ONE `Propose` of `kindsBeingEarned` as the operator, when the
 * settings export shows the setting empty. It never loosens, so it applies at once. A refusal fails with its tag.
 */
export const nameKindsBeingEarned = (operator: SimClient, kinds: ReadonlyArray<Kind>) =>
  Effect.gen(function* () {
    const log = yield* narrow(operator.recordExport.settingsLog());
    const value = log.current.find((setting) => setting.setting === "kindsBeingEarned")?.value;
    const named = [...new Set<string>(kinds)].sort();
    if ((Array.isArray(value) && value.length > 0) || named.length === 0) return "skipped" as KindsNamed;
    yield* narrow(
      operator.inbox.operatorChange({
        payload: {
          _tag: "Propose",
          setting: "kindsBeingEarned",
          value: named as Schema.Json,
          why: "The simulated week names the kinds of its receipts as being earned, so their acceptances are drawn.",
        },
      }),
    );
    return "named" as KindsNamed;
  });
