/**
 * What the Inbox's and the Outbox's integration tests share (story 22): the kernel's services over the file's fresh
 * database with the stub pack, the walk on a fresh in-memory engine, and the Inbox and the Outbox over them. A job's
 * scripted answers are found by its image; a decision request, which carries no image, finds the one shared ruling.
 */
import type { Principal } from "@kernel/domain/api/session";
import { type ImageId, type JobId, UserId } from "@kernel/domain/ids";
import { Kind, type Role } from "@kernel/domain/vocabulary";
import { Inbox, type WalkDefinition } from "@kernel/kernel/inbox/Inbox";
import { Reviews } from "@kernel/kernel/memory/Reviews";
import { Outbox } from "@kernel/kernel/outbox/Outbox";
import { walkOf } from "@kernel/kernel/workflows/walk";
import { defaultReaders, type RightAnswerRow, layer as scriptedLayer } from "@kernel/test-utils/scriptedProvider";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { Effect, Layer, Metric } from "effect";
import { engineFor, servicesFor, sha256, uuid7 } from "../workflows/support.js";

export const walk = walkOf(stubPack);

/** The receipt number of the one ruling row every decision request finds. */
const SHARED = "shared-ruling";

const RULING = { outcome: "yes", ruleId: "r1", reason: "Rule r1 covers books.", confidence: 0.9 } as const;

/** The scripted row of one image: a `books` reading of size 3, legible, scored high, ruled yes. */
export const rowFor = (imageId: ImageId, receiptNumber: string = imageId): RightAnswerRow => ({
  receiptNumber,
  imageId,
  kind: Kind.make("special/r1"),
  subKind: "a",
  answers: {
    StubReading: { right: { topic: "books", size: 3 } },
    legible: { right: 0.95 },
    topic: { right: 0.95 },
    size: { right: 0.95 },
    category: { right: "special" },
    StubRuling: { right: RULING as never },
  },
});

/** Every decision request reads the shared ruling. */
const readers = { ...defaultReaders, key: () => SHARED };

/**
 * The Inbox and the Outbox over the kernel's services and a fresh engine running the walk, with a scripted row for
 * each image in `scripted`. An image with no row makes its job's walk hand off. The Inbox starts the walk through
 * `workflow`, the walk's own definition unless a test hands a counting one.
 */
/**
 * The walk's definition with a count of the starts the Inbox makes through it. Every other member is the walk's own;
 * `execute` counts, then starts the walk.
 */
export const countingWalk = () => {
  let starts = 0;
  const workflow = Object.create(walk.workflow, {
    execute: {
      value: (...args: Parameters<WalkDefinition["execute"]>) => {
        starts++;
        return walk.workflow.execute(...args);
      },
    },
  }) as WalkDefinition;
  return { workflow, starts: () => starts };
};

export const envFor = (scripted: ReadonlyArray<Uint8Array>, workflow: WalkDefinition = walk.workflow) => {
  const rows = scripted.map((bytes) => rowFor(sha256(bytes)));
  const shared = { ...rowFor(sha256(new TextEncoder().encode(SHARED)), SHARED) };
  const services = servicesFor({
    pack: stubPack,
    bundle: stubBundleVersion,
    policy: stubPolicyVersion,
    models: stubModels,
    slot: scriptedLayer,
    rows: [...rows, shared],
    readers,
  });
  const engine = engineFor(walk, services);
  return Layer.mergeAll(Inbox.layer(workflow).pipe(Layer.provide(Reviews.layer)), Outbox.layer).pipe(
    Layer.provideMerge(engine),
  );
};

export const principalOf = (role: Role): Principal => ({ userId: UserId.make(uuid7()), role });

/** A stub `Job` with `bytes` as its one image. */
export const jobMessage = (bytes: Uint8Array, title = "A book") => ({ _tag: "Job", item: { title, image: bytes } });

/** Sends a `Job` through the Inbox and returns the minted job id. */
export const submit = (bytes: Uint8Array, principal: Principal) =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    const accepted = yield* inbox.accept(jobMessage(bytes), principal);
    const jobId = accepted.jobId;
    if (jobId === undefined) return yield* Effect.die("the Inbox answered no job id");
    return jobId as JobId;
  });

/** `kernel_refused_uploads_total` by reason, in the registry the test provides. */
export const refusedUploads = Effect.map(Metric.snapshot, (snapshots) => {
  const byReason: Record<string, number> = {};
  for (const s of snapshots) {
    if (s.id !== "kernel_refused_uploads_total" || s.type !== "Counter") continue;
    const reason = String(s.attributes?.reason ?? "");
    byReason[reason] = (byReason[reason] ?? 0) + Number(s.state.count);
  }
  return byReason;
});

/** Runs `effect` with a registry of its own, so counters start at zero. */
export const withFreshMetrics = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, Metric.MetricRegistry, new Map());
