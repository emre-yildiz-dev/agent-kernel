/**
 * Each built variant from each role outside its line (story 74, REQ-524, INV-3, INV-17, AD-17), against a fresh
 * database bootstrapped with the stub pack, driven only through `Inbox.accept` over the live Record, Settings and
 * Calendar. Every send is valid against its Schema, so the refusal is the role check's, and the database's events,
 * operator changes and policy versions are counted before and after: a refusal by role appends nothing.
 *
 * The samples are typed over the built variants, read from the handler table: a variant whose line stops refusing as
 * `NotBuiltYet` needs a sample here before this file type-checks (story 39 added `AdvanceWorkingDay`'s, story 57 a `Review` of a precedent, story 50 `RequestPromotion`, story 87 `Override`,
 * story 69 a `Question`, whose workflow this file registers as a stub: it starts it and never runs it).
 */
import { assert, layer } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { events } from "@kernel/db/schema/record";
import { bundleVersions, operatorChanges, policyVersions } from "@kernel/db/schema/settings";
import type { NotBuiltYet } from "@kernel/domain/errors";
import type { Role } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { Gateway } from "@kernel/kernel/gateway/Gateway";
import { PriceLists } from "@kernel/kernel/gateway/priceList";
import type { handlers, VariantTag } from "@kernel/kernel/inbox/dispatch";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { type Decoded, rolesOf } from "@kernel/kernel/inbox/roles";
import { Reviews } from "@kernel/kernel/memory/Reviews";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { bootstrapDatabase } from "@kernel/kernel/settings/bootstrap";
import { Settings } from "@kernel/kernel/settings/Settings";
import { questionWorkflow } from "@kernel/kernel/workflows/question/question";
import { type DbServices, freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { defaultReaders, RightAnswers, layer as scriptedLayer } from "@kernel/test-utils/scriptedProvider";
import { stubBundleVersion, stubModels, stubPack } from "@kernel/test-utils/stubPack";
import { count } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { engineFor, ladderEarning, memoryHolding, noPrices, uuid7 } from "../workflows/support.js";
import { syntheticPng } from "./fixtures.js";
import { jobMessage, principalOf, walk } from "./support.js";

/** A variant whose handler is built: its handler can fail with more than `NotBuiltYet`. */
type BuiltVariant = {
  readonly [V in VariantTag]: ReturnType<(typeof handlers)[V]["handle"]> extends Effect.Effect<
    never,
    NotBuiltYet,
    never
  >
    ? never
    : V;
}[VariantTag];

/** One valid message of each built variant. */
const samples: { readonly [V in BuiltVariant]: unknown } = {
  Job: jobMessage(syntheticPng(524, 300, 300)),
  FinanceVerdict: { _tag: "FinanceVerdict", jobId: uuid7(), verdict: "yes", form: { note: "judged" } },
  PolicyVersion: { _tag: "PolicyVersion", policy: stubPack.defaults.policy },
  Propose: { _tag: "Propose", setting: "intakeThreshold", value: 0.9, why: "a test" },
  Confirm: { _tag: "Confirm", changeId: uuid7(), why: "a test" },
  PublishBundle: { _tag: "PublishBundle", bundle: stubBundleVersion.bundle, why: "a test" },
  AdvanceWorkingDay: { _tag: "AdvanceWorkingDay", why: "a test" },
  RequestPromotion: { _tag: "RequestPromotion", bundleVersionId: uuid7(), why: "a test" },
  // Built for a precedent (story 57, finance's line) and for a student version (story 50, the operator's); the sample
  // is a precedent's, and the per-subject test below sends the others.
  Review: { _tag: "Review", subject: { _tag: "Precedent", proposalId: uuid7() }, approve: true },
  Question: { _tag: "Question", text: "How many jobs did I send?" },
  // Built by story 87; its line is the operator's.
  Override: { _tag: "Override", kind: "special/r1", earned: false, reason: "a test" },
};

const pack = packLayer(stubPack);

/** The kernel's live services over the file's database. */
const kernel = Gateway.layer({ mode: "simulation", scripted: scriptedLayer }).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Record.layer,
      Settings.layer,
      PriceLists.fixed(noPrices),
      RightAnswers.inMemory([], defaultReaders),
      ladderEarning([]),
      memoryHolding([]),
    ).pipe(Layer.provideMerge(Layer.mergeAll(Calendar.layer, pack))),
  ),
);

/** `question@1` registered as a stub: the Inbox starts it; this file never runs it. */
const questionStub = questionWorkflow.layer(() => Effect.succeed("refused" as const));

const env = () =>
  Inbox.layer(walk.workflow).pipe(
    Layer.provide(Reviews.layer),
    Layer.provideMerge(questionStub.pipe(Layer.provideMerge(engineFor(walk, kernel)))),
  );

const bootstrap = bootstrapDatabase(
  {
    mode: "simulation",
    anchorDate: "2026-11-26",
    student: stubBundleVersion.bundle.model,
    teacher: stubModels.teacher,
    scoring: stubModels.scoring,
    prices: [],
    users: [],
  },
  Effect.succeed(0),
).pipe(Effect.provide(pack));

/** How many events, operator changes, policy versions and bundle versions the database holds. */
const counts = Effect.gen(function* () {
  const db = yield* Db;
  const [stored] = yield* db.select({ n: count() }).from(events);
  const [changes] = yield* db.select({ n: count() }).from(operatorChanges);
  const [policies] = yield* db.select({ n: count() }).from(policyVersions);
  const [bundles] = yield* db.select({ n: count() }).from(bundleVersions);
  return {
    events: stored?.n ?? -1,
    changes: changes?.n ?? -1,
    policies: policies?.n ?? -1,
    bundles: bundles?.n ?? -1,
  };
});

const roles: ReadonlyArray<Role> = ["employee", "finance", "operator"];

layer(freshDatabaseLayer("roles_story74"), { timeout: 120_000 })("Roles per variant (story 74)", (it) => {
  const real = <A, E>(name: string, body: () => Effect.Effect<A, E, DbServices>) =>
    it.effect(name, () => TestClock.withLive(body()));

  real("the database is bootstrapped", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* bootstrap)._tag, "Seeded");
    }),
  );

  real("REQ-524: every built variant from every role outside its line is refused by role and appends nothing", () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const before = yield* counts;
      let refusals = 0;
      for (const variant of Object.keys(samples) as Array<BuiltVariant>) {
        const line = rolesOf(samples[variant] as Decoded);
        for (const role of roles.filter((r) => !line.includes(r))) {
          const refused = yield* Effect.flip(inbox.accept(samples[variant], principalOf(role)));
          assert.strictEqual(refused._tag, "RoleRefused", `${variant} from ${role}`);
          refusals++;
        }
      }
      // Job 2, FinanceVerdict 2, PolicyVersion 2, Propose 2, Confirm 2, PublishBundle 2, AdvanceWorkingDay 2,
      // RequestPromotion 2, Review of a precedent 2, Override 2, Question 1 (finance).
      assert.strictEqual(refusals, 21);
      assert.deepStrictEqual(yield* counts, before);
    }).pipe(Effect.provide(env())),
  );

  real("story 69: a Question from an employee and from an operator is accepted; one QuestionReceived each", () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const before = yield* counts;
      for (const role of ["employee", "operator"] as const) {
        const accepted = yield* inbox.accept(samples.Question, principalOf(role));
        assert.isString(accepted.questionId, role);
      }
      assert.deepStrictEqual(yield* counts, { ...before, events: before.events + 2 });
    }).pipe(Effect.provide(env())),
  );

  real("REQ-524: a review of a precedent or a merge from an operator, of a student version from finance", () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const before = yield* counts;
      const sends: ReadonlyArray<readonly [unknown, Role]> = [
        [{ _tag: "Review", subject: { _tag: "Precedent", proposalId: uuid7() }, approve: true }, "operator"],
        [{ _tag: "Review", subject: { _tag: "Merge", distillationId: uuid7() }, approve: false }, "operator"],
        [{ _tag: "Review", subject: { _tag: "Merge", distillationId: uuid7() }, approve: true }, "employee"],
        [{ _tag: "Review", subject: { _tag: "StudentVersion", promotionId: uuid7() }, approve: true }, "finance"],
        [{ _tag: "Review", subject: { _tag: "StudentVersion", promotionId: uuid7() }, approve: true }, "employee"],
      ];
      for (const [message, role] of sends) {
        assert.strictEqual((yield* Effect.flip(inbox.accept(message, principalOf(role))))._tag, "RoleRefused");
      }
      assert.deepStrictEqual(yield* counts, before);
    }).pipe(Effect.provide(env())),
  );

  real("REQ-524: finance's review of a merge passes the role check (story 59)", () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const before = yield* counts;
      const message = { _tag: "Review", subject: { _tag: "Merge", distillationId: uuid7() }, approve: true };
      const refused = yield* Effect.flip(inbox.accept(message, principalOf("finance")));
      // Past the role check, the handler finds no such distillation.
      assert.strictEqual(refused._tag, "MergeNotFound");
      assert.deepStrictEqual(yield* counts, before);
    }).pipe(Effect.provide(env())),
  );

  real("REQ-524: an operator's signature of a student version passes the role check", () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const before = yield* counts;
      const message = { _tag: "Review", subject: { _tag: "StudentVersion", promotionId: uuid7() }, approve: true };
      const refused = yield* Effect.flip(inbox.accept(message, principalOf("operator")));
      // Past the role check, the handler finds no such promotion.
      assert.strictEqual(refused._tag, "PromotionNotFound");
      assert.deepStrictEqual(yield* counts, before);
    }).pipe(Effect.provide(env())),
  );
});
