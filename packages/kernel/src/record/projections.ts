/**
 * The projections Record updates in every append, in order. One line per projection: a later story adds its own
 * projection in its own file and one line here.
 */
import { jobsProjection } from "./jobs.js";
import { judgedPoolProjection } from "./judgedPool.js";
import { ladderProjection } from "./ladder.js";
import type { Projection } from "./projection.js";
import { queueProjection } from "./queue.js";

export const projections: ReadonlyArray<Projection> = [
  jobsProjection,
  judgedPoolProjection,
  queueProjection,
  ladderProjection,
];
