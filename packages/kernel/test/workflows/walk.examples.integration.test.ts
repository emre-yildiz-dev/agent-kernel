/**
 * A bundle version's pairs in the walk (story 48, REQ-508, REQ-509), with the stub pack on `WorkflowTestLive` against a
 * fresh database seeded by the real bootstrap and a capturing provider. The version is a real publication of two judged
 * jobs, read back through `Settings.layer`: a student-level decision run is handed its pairs as stored, as example
 * turns; the examples' jobs then gain later events, the version is read again, and the prompt is unchanged. The
 * extraction run is handed none.
 *
 * The capturing double's scoring answers pick the first category, `plain`: the kind is `plain/r1`, earned here, so the
 * student decides.
 */
import { expect, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { bundleVersions } from "@kernel/db/schema/settings";
import { type BundleVersionId, type ImageId, JobId, MemoryVersionId, UserId } from "@kernel/domain/ids";
import { Kind } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { bootstrapDatabase } from "@kernel/kernel/settings/bootstrap";
import { publishBundleVersion } from "@kernel/kernel/settings/bundleVersions";
import { type BundleVersion, Settings, settingsOf } from "@kernel/kernel/settings/Settings";
import { walkOf } from "@kernel/kernel/workflows/walk";
import { freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { Effect, Layer } from "effect";
import type { Prompt } from "effect/ai";
import { TestClock } from "effect/testing";
import { capturingProvider, readingAnswer } from "../gateway/doubles.js";
import { writeJob } from "../settings/exampleJobs.js";
import { engineFor, pngBytes, receive, servicesFor, uuid7, walkEnd } from "./support.js";

type Stub = typeof stubPack;

const walk = walkOf(stubPack);

const RULING = { outcome: "yes", ruleId: "r1", reason: "Rule r1 covers books.", confidence: 0.9 } as const;

/** The text of a prompt message: a system string, or its text parts joined. */
const textOf = (message: Prompt.Message): string =>
  typeof message.content === "string"
    ? message.content
    : (message.content as ReadonlyArray<{ readonly type: string; readonly text?: string }>)
        .filter((part) => part.type === "text")
        .map((part) => part.text ?? "")
        .join("");

const promptsOf = (captured: ReturnType<typeof capturingProvider>["captured"], objectName: string) =>
  captured.language
    .filter((o) => o.responseFormat.type === "json" && o.responseFormat.objectName === objectName)
    .map((o) => o.prompt.content.map((m: Prompt.Message) => ({ role: m.role, text: textOf(m) })));

/** Runs one job's walk under `bundle`; returns its prompts by identity. */
const walkOne = (label: string, bundle: BundleVersion<Stub>) => {
  const double = capturingProvider({
    generateText: (options, limits) =>
      options.responseFormat.type === "json" && options.responseFormat.objectName === "StubRuling"
        ? Effect.succeed([
            { type: "text", text: JSON.stringify(RULING) },
            { type: "finish", reason: "stop", usage: { inputTokens: { total: 50 }, outputTokens: { total: 9 } } },
          ])
        : readingAnswer(options, limits),
  });
  const services = servicesFor({
    pack: stubPack,
    bundle,
    policy: stubPolicyVersion,
    models: stubModels,
    slot: double.slot,
    earned: [Kind.make("plain/r1")],
  });
  const jobId = JobId.make(uuid7());
  return Effect.gen(function* () {
    yield* receive({
      jobId,
      bytes: pngBytes(`${label}:${uuid7()}`),
      item: (imageId: ImageId) => ({ title: "A book", imageId }),
      policyVersionId: stubPolicyVersion.policyVersionId,
    });
    const { end } = yield* walkEnd(walk, jobId);
    return {
      end,
      decision: promptsOf(double.captured, "StubRuling"),
      reading: promptsOf(double.captured, "StubReading"),
    };
  }).pipe(Effect.provide(engineFor(walk, services)));
};

/** The example turns the stub pack renders from the pairs: each input as a user turn, its proposal as the reply. */
const turnsOf = (pairs: NonNullable<BundleVersion<Stub>["pairs"]>) =>
  pairs.flatMap((pair) => [
    { role: "user", text: JSON.stringify(pair.input) },
    { role: "assistant", text: JSON.stringify(pair.proposal) },
  ]);

/** Record and the live Settings over the file's database, with the stub pack. */
const recordAndSettings = Layer.mergeAll(Record.layer, Settings.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(Calendar.layer, packLayer(stubPack))),
);

const bootstrap = bootstrapDatabase(
  {
    mode: "simulation",
    anchorDate: "2026-11-26",
    student: { provider: "scripted", modelId: "student" },
    teacher: stubModels.teacher,
    scoring: stubModels.scoring,
    prices: [],
    users: [],
  },
  Effect.succeed(0),
).pipe(Effect.provide(packLayer(stubPack)));

/** The version read back through `Settings.layer`. */
const readVersion = (id: BundleVersionId) =>
  Effect.gen(function* () {
    const settings = yield* settingsOf<Stub>();
    return yield* settings.bundleVersion(id);
  }).pipe(Effect.provide(recordAndSettings), TestClock.withLive);

layer(freshDatabaseLayer("walk_examples"), { timeout: 120_000 })("a version's pairs in the walk (story 48)", (it) => {
  it.effect(
    "REQ-508, REQ-509: the student decider gets the published pairs as stored; later events change nothing",
    () =>
      Effect.gen(function* () {
        // A real publication: two judged jobs resolved into pairs, read back through `Settings.layer`.
        yield* TestClock.withLive(bootstrap);
        const { examples, bundleVersionId } = yield* Effect.gen(function* () {
          const db = yield* Db;
          const [seeded] = yield* db.select().from(bundleVersions);
          if (seeded === undefined) return yield* Effect.die("no seeded version");
          const jobs = [
            yield* writeJob({ issue: "run", issued: "yes", verdict: "yes" }),
            yield* writeJob({ issue: "run", issued: "no", verdict: "no" }),
          ];
          const id = yield* publishBundleVersion(
            {
              model: { provider: "scripted", modelId: "student" },
              memoryVersionId: MemoryVersionId.make(seeded.memoryVersionId),
              instructions: stubPack.defaults.instructions,
              examples: jobs.map(({ jobId, answer }) => ({ jobId, answer })),
              values: stubPack.defaults.bundleValues,
            },
            UserId.make(uuid7()),
            "two examples",
          );
          return { examples: jobs, bundleVersionId: id };
        }).pipe(Effect.provide(recordAndSettings), TestClock.withLive);
        const published = yield* readVersion(bundleVersionId);
        const pairs = published.pairs ?? [];
        expect(pairs).toEqual(examples.map(({ jobId, input, proposal }) => ({ jobId, input, proposal })));

        const first = yield* walkOne("first", published);
        expect(first.end).toBe("decided");
        expect(first.decision).toHaveLength(1);
        const turns = first.decision[0] ?? [];
        expect(turns.map((t) => t.role)).toEqual(["system", "user", "assistant", "user", "assistant", "user"]);
        expect(turns.slice(1, 5)).toEqual(turnsOf(pairs));
        // REQ-509: the extraction run gets no example, at the student level.
        expect(first.reading.length).toBeGreaterThan(0);
        for (const reading of first.reading) expect(reading.map((t) => t.role)).toEqual(["system", "user"]);

        // The examples' jobs gain later events: a second verdict that overturns each, with its reversal.
        yield* Effect.gen(function* () {
          const record = yield* Record;
          for (const { jobId, answer } of examples) {
            const judged = answer === "yes" ? "no" : "yes";
            yield* record.append({
              event: {
                _tag: "VerdictReceived",
                jobId,
                judge: UserId.make(uuid7()),
                verdict: judged,
                form: { note: "" },
              },
            });
            yield* record.append({ event: { _tag: "DecisionReversed", jobId, issued: answer, judged } });
          }
        }).pipe(Effect.provide(recordAndSettings), TestClock.withLive);

        // Read through `Settings.layer` again: the version and its prompt are unchanged.
        const again = yield* readVersion(bundleVersionId);
        expect(again.pairs).toEqual(pairs);
        const second = yield* walkOne("second", again);
        expect(second.decision[0]?.slice(1, 5)).toEqual(turnsOf(pairs));
      }),
  );
});
