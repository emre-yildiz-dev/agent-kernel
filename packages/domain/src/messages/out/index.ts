/**
 * The three out messages (story 18, AD-3): `Decision`, `HandOff`, `RecordExport`. Outbox encodes each.
 */
import { Schema } from "effect";
import type { DomainPack } from "../../pack.js";
import { decisionOf } from "./decision.js";
import { recordExportOf } from "./exports/index.js";
import { HandOff } from "./handOff.js";

export * from "./decision.js";
export * from "./handOff.js";

/** Every out message of a pack. */
export const outMessageOf = <P extends DomainPack>(pack: P) =>
  Schema.Union([decisionOf(pack), HandOff, recordExportOf(pack)]);
