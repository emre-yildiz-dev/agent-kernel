import { jsonb, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { simSchema } from "./owners.js";

/**
 * The simulation's right answers, written by the seed command. Only `packages/sim` reads them; the kernel never does.
 * Not re-exported from any barrel.
 */
export const simRightAnswers = simSchema.table(
  "right_answers",
  {
    id: uuid("id").primaryKey(),
    /** The image's fingerprint: the SHA-256 of its bytes, as in `record.images`. */
    imageId: text("image_id").notNull(),
    kind: text("kind"),
    answer: jsonb("answer").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [unique("right_answers_image_id_key").on(t.imageId)],
);
