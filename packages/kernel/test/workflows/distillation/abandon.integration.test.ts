/**
 * A distillation that does not merge (story 59): the start at capacity is one per kind while open (REQ-294), and every
 * way a distillation is abandoned leaves memory unchanged and the layer full (REQ-220, REQ-224, REQ-557). The default
 * capacity (20); each test fills a kind of its own.
 */
import { expect, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { memoryMerges, memoryPrecedents, memoryVersions } from "@kernel/db/schema/memory";
import type { DistillationAbandoned } from "@kernel/domain/events/distillation";
import { DistillationId } from "@kernel/domain/ids";
import type { Kind } from "@kernel/domain/vocabulary";
import { distillation } from "@kernel/kernel/workflows/distillation/distillation";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { defaultReaders } from "@kernel/test-utils/scriptedProvider";
import { and, count, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { capturingProvider, providerFailure } from "../../gateway/doubles.js";
import { budgetFor } from "../support.js";
import {
  accept,
  approval,
  distillationEnv,
  distillationsOf,
  drive,
  type EnvOptions,
  eventsOfDistillation,
  fill,
  freshKind,
  holdingDistillation,
  principalOf,
  proposeOne,
  runEventsOf,
  stubReplay,
} from "./support.js";

const CAPACITY = 20;

const countOf = (table: typeof memoryVersions | typeof memoryMerges) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const [row] = yield* db.select({ n: count() }).from(table);
    return row?.n ?? 0;
  });

const liveOf = (kind: Kind) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const [row] = yield* db
      .select({ n: count() })
      .from(memoryPrecedents)
      .where(and(eq(memoryPrecedents.kind, kind), isNull(memoryPrecedents.retiredVersionId)));
    return row?.n ?? 0;
  });

/** A provider answering the distiller with `text` as its structured output. */
const answering = (text: string) =>
  capturingProvider({
    generateText: () =>
      Effect.succeed([
        { type: "text", text },
        { type: "finish", reason: "stop", usage: { inputTokens: { total: 100 }, outputTokens: { total: 10 } } },
      ]),
  }).slot;

/**
 * Fills a fresh kind, has an approval refused, drives the distillation it started: abandoned with `trigger`; memory
 * unchanged; the next approval still refused (REQ-224).
 */
const abandonedWith = (trigger: DistillationAbandoned["trigger"]) =>
  Effect.gen(function* () {
    const kind = freshKind();
    yield* fill(kind, CAPACITY);
    const proposalId = yield* proposeOne(kind);
    expect(yield* accept(approval(proposalId), principalOf("finance"))).toBe("MemoryAtCapacity");
    const [distillationId] = yield* distillationsOf(kind);
    if (distillationId === undefined) return expect.fail("no distillation");
    const versions = yield* countOf(memoryVersions);
    const merges = yield* countOf(memoryMerges);
    expect(yield* drive(distillationId)).toBe("abandoned");
    const abandoned = yield* eventsOfDistillation(distillationId, "DistillationAbandoned");
    expect(abandoned.map((e) => (e.payload as DistillationAbandoned).trigger)).toEqual([trigger]);
    expect(yield* eventsOfDistillation(distillationId, "MergeCommitted")).toEqual([]);
    expect(yield* countOf(memoryVersions)).toBe(versions);
    expect(yield* countOf(memoryMerges)).toBe(merges);
    expect(yield* liveOf(kind)).toBe(CAPACITY);
    expect(yield* accept(approval(proposalId), principalOf("finance"))).toBe("MemoryAtCapacity");
    return { kind, distillationId };
  });

const stub = stubReplay(() => "yes");
const env = (options: EnvOptions = {}) => distillationEnv(stub, options);

layer(freshDatabaseLayer("distillation_abandon"), { timeout: 300_000 })("distillation@1 abandoned", (it) => {
  it.effect(
    "REQ-294: a refusal at capacity starts one distillation; a second refusal while it is open starts none",
    () => {
      const held = holdingDistillation();
      return Effect.gen(function* () {
        const kind = freshKind();
        yield* fill(kind, CAPACITY);
        const a = yield* proposeOne(kind);
        const b = yield* proposeOne(kind);
        expect(yield* accept(approval(a), principalOf("finance"))).toBe("MemoryAtCapacity");
        expect(yield* accept(approval(b), principalOf("finance"))).toBe("MemoryAtCapacity");
        const started = yield* distillationsOf(kind);
        expect(started).toHaveLength(1);
        expect(held.starts).toEqual(started);
        // A refusal of another kind starts its own.
        const other = freshKind();
        yield* fill(other, CAPACITY);
        expect(yield* accept(approval(yield* proposeOne(other)), principalOf("finance"))).toBe("MemoryAtCapacity");
        expect(yield* distillationsOf(other)).toHaveLength(1);
        expect(held.starts).toHaveLength(2);
      }).pipe(Effect.provide(env({ handler: held.layer })));
    },
  );

  it.effect("REQ-220, REQ-556: a statement leaving an original uncited fails the check; memory is unchanged", () =>
    Effect.gen(function* () {
      const { distillationId } = yield* abandonedWith("citation-failed");
      const [checked] = yield* eventsOfDistillation(distillationId, "CitationChecked");
      expect(checked?.payload).toMatchObject({ passed: false });
      expect(checked?.payload).not.toHaveProperty("candidateMemoryVersionId");
      expect(yield* eventsOfDistillation(distillationId, "DistillationReplayed")).toEqual([]);
    }).pipe(
      Effect.provide(
        env({
          // The scripted distiller cites only what its reader finds: the first original is left out.
          readers: { ...defaultReaders, originals: (text) => defaultReaders.originals(text).slice(1) },
        }),
      ),
    ),
  );

  it.effect("REQ-224: output the Schema refuses abandons as malformed-output", () =>
    abandonedWith("malformed-output").pipe(Effect.provide(env({ slot: answering("{ not json") }))),
  );

  it.effect("REQ-224: a failed call abandons as call-failed", () =>
    abandonedWith("call-failed").pipe(
      Effect.provide(env({ slot: capturingProvider({ generateText: () => Effect.fail(providerFailure("x")) }).slot })),
    ),
  );

  it.effect("REQ-224: a run stopped on its budget abandons as stopped-on-budget", () =>
    abandonedWith("stopped-on-budget").pipe(Effect.provide(env({ values: budgetFor("distiller", 1) }))),
  );

  it.effect("REQ-224: a step that fails abandons as step-failed, so no distillation stays open", () =>
    Effect.gen(function* () {
      // Never started: no `DistillationStarted`, so `distil` fails and the workflow abandons instead of failing.
      const distillationId = DistillationId.make(Bun.randomUUIDv7());
      yield* distillation.execute({ distillationId }, { discard: true });
      expect(yield* drive(distillationId)).toBe("abandoned");
      const abandoned = yield* eventsOfDistillation(distillationId, "DistillationAbandoned");
      expect(abandoned.map((e) => (e.payload as DistillationAbandoned).trigger)).toEqual(["step-failed"]);
    }).pipe(Effect.provide(env())),
  );

  it.effect("REQ-557: an empty list of statements declines: the run ends Proposed, the trigger is declined", () =>
    Effect.gen(function* () {
      const { distillationId } = yield* abandonedWith("declined");
      const runs = yield* runEventsOf(distillationId);
      expect(runs.ended).toHaveLength(1);
      expect(runs.ended[0]).toMatchObject({ ending: { _tag: "Proposed", proposal: { statements: [] } } });
      expect(yield* eventsOfDistillation(distillationId, "CitationChecked")).toEqual([]);
    }).pipe(Effect.provide(env({ slot: answering(JSON.stringify({ statements: [] })) }))),
  );
});
