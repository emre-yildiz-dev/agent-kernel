import "./lifeline.js";
/**
 * The server process as production runs it: `src/main.ts`, behind the lifeline. Configured by the environment the
 * test builds (`DATABASE_URL`, `AUTH_SECRET`, `PORT`, `HOST`, `PUBLIC_ORIGIN`, the telemetry switch), read through
 * `@kernel/config`.
 */
import "../../src/main.js";
