/**
 * The worker's handlers (story 26, REQ-139, INV-4): one entry per workflow or cron that `packages/kernel/src` defines,
 * each registered here and nowhere else. Only the worker builds a handler layer; the server imports definitions only.
 *
 * Each entry names the kernel file that defines it, so that `test/registration.test.ts` can compare the list with
 * the definitions it finds on disk: a definition with no entry, or with two, fails that test.
 */
import { dayCloseCronOf } from "@kernel/kernel/workflows/day-close/cron";
import { dayClose, dayCloseLayer } from "@kernel/kernel/workflows/day-close/dayClose";
import { distillation, distillationOf } from "@kernel/kernel/workflows/distillation/distillation";
import { promotion, promotionOf } from "@kernel/kernel/workflows/promotion/promotion";
import { questionLayer, questionWorkflow } from "@kernel/kernel/workflows/question/question";
import { replayOf } from "@kernel/kernel/workflows/replay/replay";
import { walkOf } from "@kernel/kernel/workflows/walk";
import { watchdogOf } from "@kernel/kernel/workflows/watchdog/watchdog";
import { receiptPack } from "@kernel/receipts/pack";
import { Layer } from "effect";

/** The walk of the pack the worker serves: `receipt-job@1` (AD-23 rule 7). */
export const walk = walkOf(receiptPack);

/** The replay of the pack the worker serves: `replay@1` (story 49). */
export const replay = replayOf(receiptPack);

/** One registered handler: the kernel file that defines it, its workflow or cron name, and its handler layer. */
export interface Handler<L extends Layer.Any = Layer.Any> {
  /** The defining file, relative to the repository root. */
  readonly definedIn: string;
  readonly name: string;
  readonly layer: L;
}

/** Every handler the worker registers on its runner. */
export const handlers = [
  { definedIn: "packages/kernel/src/workflows/walk.ts", name: walk.workflow._tag, layer: walk.layer },
  {
    definedIn: "packages/kernel/src/workflows/watchdog/watchdog.ts",
    name: "watchdog",
    layer: watchdogOf(walk.workflow),
  },
  { definedIn: "packages/kernel/src/workflows/day-close/dayClose.ts", name: dayClose._tag, layer: dayCloseLayer },
  { definedIn: "packages/kernel/src/workflows/day-close/cron.ts", name: "day-close", layer: dayCloseCronOf() },
  { definedIn: "packages/kernel/src/workflows/replay/replay.ts", name: replay.workflow._tag, layer: replay.layer },
  {
    definedIn: "packages/kernel/src/workflows/promotion/promotion.ts",
    name: promotion._tag,
    layer: promotionOf(replay.workflow),
  },
  {
    definedIn: "packages/kernel/src/workflows/distillation/distillation.ts",
    name: distillation._tag,
    layer: distillationOf(replay.workflow),
  },
  {
    definedIn: "packages/kernel/src/workflows/question/question.ts",
    name: questionWorkflow._tag,
    layer: questionLayer,
  },
] as const satisfies ReadonlyArray<Handler>;

type HandlerLayer = (typeof handlers)[number]["layer"];

/** Every handler layer, merged: what the composition provides the runner and the kernel's services to. */
export const HandlersLive: Layer.Layer<never, Layer.Error<HandlerLayer>, Layer.Services<HandlerLayer>> = Layer.mergeAll(
  ...(handlers.map((handler) => handler.layer) as [HandlerLayer, ...Array<HandlerLayer>]),
);
