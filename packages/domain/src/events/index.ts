/**
 * Every record event (story 4). Events that carry pack content are built from the pack. One line per file: a later
 * story adds its own events in its own file and one line here.
 */
import { Schema } from "effect";
import type { DomainPack } from "../pack.js";
import { dayCloseEvents } from "./dayClose.js";
import { distillationEvents } from "./distillation.js";
import { ladderEventsOf } from "./ladder.js";
import { memoryEvents } from "./memory.js";
import { policyEventsOf } from "./policy.js";
import { promotionEventsOf } from "./promotion.js";
import { questionEvents } from "./question.js";
import { queueEvents } from "./queue.js";
import { runEventsOf } from "./runs.js";
import { settingsEvents } from "./settings.js";
import { verdictEventsOf } from "./verdicts.js";
import { walkEventsOf } from "./walk.js";

export * from "./dayClose.js";
export * from "./distillation.js";
export * from "./ladder.js";
export * from "./memory.js";
export * from "./policy.js";
export * from "./promotion.js";
export * from "./question.js";
export * from "./queue.js";
export * from "./runs.js";
export * from "./settings.js";
export * from "./verdicts.js";
export * from "./walk.js";

/** Every event Schema of a pack, as a tuple. */
export const eventsOf = <P extends DomainPack>(pack: P) =>
  [
    ...runEventsOf(pack),
    ...walkEventsOf(pack),
    ...settingsEvents,
    ...policyEventsOf(pack),
    ...queueEvents,
    ...dayCloseEvents,
    ...verdictEventsOf(pack),
    ...ladderEventsOf(pack),
    ...promotionEventsOf(pack),
    ...memoryEvents,
    ...distillationEvents,
    ...questionEvents,
  ] as const;

/** Any event of a pack. */
export const eventOf = <P extends DomainPack>(pack: P) => Schema.Union(eventsOf(pack));
