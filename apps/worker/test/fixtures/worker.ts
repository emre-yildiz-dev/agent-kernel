import "./lifeline.js";
/**
 * The worker process as production runs it: `src/main.ts`, behind the lifeline. Configured by the environment the
 * test builds (`DATABASE_URL` and the `CLUSTER_*` settings, read through `@kernel/config`).
 */
import "../../src/main.js";
