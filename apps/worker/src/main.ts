/**
 * The worker's entry (story 26): `just worker` and the flake's `agent-kernel-worker` run this file. It launches the
 * worker's composition and runs until it is signalled.
 *
 * Any failure of the worker that is not an interruption, at boot (an unbootstrapped database, an unreachable one, a
 * bad setting) or later, is logged as its tag only, never as its cause, which can hold a URL or driver text (AD-18);
 * the process exits non-zero. Shutdown is not capped: an interrupted cron tick takes about 16 s to end, inside
 * systemd's 30 s.
 *
 * A SIGTERM (systemd stopping the unit, story 86) interrupts the worker like Ctrl-C; once that interruption has
 * ended the worker cleanly, the process exits 0, not the 130 Effect's default teardown gives every interruption, so
 * systemd records the stop as a success. A stop by SIGINT alone still exits 130 (the runtime cannot tell the two
 * signals apart, so a SIGTERM during any shutdown makes it 0), and a failure still exits non-zero.
 */
import { BunRuntime } from "@effect/platform-bun";
import { errorTagOf } from "@kernel/observability/errorTag";
import { Cause, Effect, Exit, Layer, Runtime } from "effect";
import { WorkerLive } from "./compose.js";

let terminated = false;
process.once("SIGTERM", () => {
  terminated = true;
});

/** Exit 0 for an interruption-only exit that a SIGTERM started; everything else as Effect's default teardown. */
const teardown: Runtime.Teardown = (exit, onExit) =>
  terminated && Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
    ? onExit(0)
    : Runtime.defaultTeardown(exit, onExit);

Layer.launch(WorkerLive).pipe(
  Effect.tapCause((cause) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.void
      : Effect.logError("worker failed").pipe(Effect.annotateLogs({ "error.tag": errorTagOf(cause) })),
  ),
  BunRuntime.runMain({ disableErrorReporting: true, teardown }),
);
