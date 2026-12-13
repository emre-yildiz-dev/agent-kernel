/**
 * The `updates` export (story 18, AD-20): one notice per new event, ids only. The screen refetches the export the
 * notice points at. A notice refuses any key it does not name, so no content rides on the stream.
 */
import { Schema } from "effect";
import { Subject } from "../../../events/runs.js";
import { EventId } from "../../../ids.js";
import { closedTagged } from "../closed.js";

/** Tagged with the export's name, so it is the `updates` member of `RecordExport` and the stream's data as sent. */
export const UpdateNotice = closedTagged("updates", { eventId: EventId, subject: Schema.optionalKey(Subject) });
export type UpdateNotice = typeof UpdateNotice.Type;
