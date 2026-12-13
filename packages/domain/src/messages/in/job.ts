/**
 * The `Job` in message (story 4): one item of work, as the pack's `item` Schema types it. The submitter is the
 * principal the server reads from the session, never a payload field (AD-17).
 */
import { Schema } from "effect";
import type { DomainPack } from "../../pack.js";

export const jobOf = <P extends DomainPack>(pack: P) => {
  // Typed by indexed access so the pack's own Schema type survives into the result (see agent-patterns/schema.md).
  const item: P["schemas"]["item"] = pack.schemas.item;
  return Schema.TaggedStruct("Job", { item });
};
