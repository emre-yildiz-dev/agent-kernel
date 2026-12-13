/**
 * Roles in the Inbox and the Outbox (story 22, story 74, REQ-524, INV-17, AD-17): the Inbox's role table, one line per
 * variant and per subject for a `Review`, joins per message to the `Roles` annotation of that message's endpoint in
 * the API `apiOf` builds for the same pack; the Outbox's read and export roles equal theirs. Each variant from each of
 * the three roles is refused by role exactly where its line omits the role, a `Review` per subject. No database: every
 * message here is refused before anything is stored. A built handler from a role its line names passes the role check
 * and goes on to a handler over an unreached database; `roles.integration.test.ts` and the handlers' own integration
 * tests store.
 */
import { describe, expect, it } from "@effect/vitest";
import { Db } from "@kernel/db/Db";
import { apiOf } from "@kernel/domain/api/api";
import { Roles } from "@kernel/domain/api/roles";
import type { Principal } from "@kernel/domain/api/session";
import { UserId } from "@kernel/domain/ids";
import { type Role, WorkingDay } from "@kernel/domain/vocabulary";
import { WorkflowTestLive } from "@kernel/durable/testing";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { handlers, type MessageName, type VariantTag } from "@kernel/kernel/inbox/dispatch";
import { Inbox } from "@kernel/kernel/inbox/Inbox";
import { messageRolesOf, rolesOf, variantRoles } from "@kernel/kernel/inbox/roles";
import { Reviews } from "@kernel/kernel/memory/Reviews";
import { readRoles } from "@kernel/kernel/outbox/access";
import { exportTable } from "@kernel/kernel/outbox/exports";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { Settings } from "@kernel/kernel/settings/Settings";
import { walkOf } from "@kernel/kernel/workflows/walk";
import { stubBundleVersion, stubModels, stubPack, stubPolicyVersion } from "@kernel/test-utils/stubPack";
import { Context, Effect, Layer } from "effect";
import { HttpApi } from "effect/http-api";
import { gifHeader } from "./fixtures.js";

/** Every endpoint's roles, by `group.endpoint`. */
const annotated = (): ReadonlyMap<string, ReadonlyArray<Role>> => {
  const out = new Map<string, ReadonlyArray<Role>>();
  HttpApi.reflect(apiOf(stubPack), {
    onGroup: () => {},
    onEndpoint: ({ group, endpoint, mergedAnnotations }) => {
      out.set(`${group.identifier}.${endpoint.identifier}`, Context.getOrUndefined(mergedAnnotations, Roles) ?? []);
    },
  });
  return out;
};

const sorted = (roles: ReadonlyArray<Role> | undefined) => [...(roles ?? [])].sort();

/** The inbox endpoint of each message. */
const endpointOf: { readonly [M in MessageName]: string } = {
  Job: "inbox.job",
  HumanVerdict: "inbox.humanVerdict",
  PolicyVersion: "inbox.policyVersion",
  Question: "inbox.question",
  OperatorChange: "inbox.operatorChange",
};

describe("the role tables equal the API's Roles annotations", () => {
  it("REQ-524: the union of each message's variant lines equals its endpoint's annotation", () => {
    const roles = annotated();
    for (const message of Object.keys(endpointOf) as Array<MessageName>) {
      expect(sorted(messageRolesOf(message)), message).toEqual(sorted(roles.get(endpointOf[message])));
    }
    const inboxEndpoints = [...roles.keys()].filter((key) => key.startsWith("inbox."));
    expect(Object.values(endpointOf).sort()).toEqual(inboxEndpoints.sort());
  });

  it("AD-17: one line per variant, a review's per subject", () => {
    expect(Object.keys(variantRoles).sort()).toEqual(Object.keys(handlers).sort());
    expect(sorted(rolesOf({ _tag: "FinanceVerdict" }))).toEqual(["finance"]);
    expect(sorted(rolesOf({ _tag: "Override" }))).toEqual(["operator"]);
    expect(sorted(rolesOf({ _tag: "Review", subject: { _tag: "Precedent" } }))).toEqual(["finance"]);
    expect(sorted(rolesOf({ _tag: "Review", subject: { _tag: "Merge" } }))).toEqual(["finance"]);
    expect(sorted(rolesOf({ _tag: "Review", subject: { _tag: "StudentVersion" } }))).toEqual(["operator"]);
    expect(rolesOf({ _tag: "Review", subject: { _tag: "Nothing" } })).toEqual([]);
    for (const variant of ["PolicyVersion", "Propose", "Confirm", "PublishBundle", "RequestPromotion"] as const) {
      expect(sorted(rolesOf({ _tag: variant })), variant).toEqual(["operator"]);
    }
    expect(sorted(rolesOf({ _tag: "AdvanceWorkingDay" }))).toEqual(["operator"]);
    expect(sorted(rolesOf({ _tag: "Job" }))).toEqual(["employee"]);
    expect(sorted(rolesOf({ _tag: "Question" }))).toEqual(["employee", "operator"]);
  });

  it("the Outbox's reads and its twelve exports", () => {
    const roles = annotated();
    expect(sorted(readRoles("decision"))).toEqual(sorted(roles.get("decision.get")));
    expect(sorted(readRoles("handOff"))).toEqual(sorted(roles.get("handOff.get")));
    expect(sorted(readRoles("image"))).toEqual(sorted(roles.get("recordExport.image")));
    for (const [name, entry] of Object.entries(exportTable)) {
      expect(sorted(entry.roles), name).toEqual(sorted(roles.get(`recordExport.${name}`)));
    }
    const exportEndpoints = [...roles.keys()].filter((key) => key.startsWith("recordExport.")).map((k) => k.slice(13));
    expect([...Object.keys(exportTable), "image"].sort()).toEqual(exportEndpoints.sort());
  });

  it("every variant's line names one of the five messages", () => {
    expect(Object.keys(handlers)).toHaveLength(11);
    for (const entry of Object.values(handlers)) expect(Object.keys(endpointOf)).toContain(entry.message);
  });
});

// ── The 5 × 3 table through `accept` ─────────────────────────────────────────────────────────────────────────────

const walk = walkOf(stubPack);

/** Stand-ins for Record and the database: a refused message never reaches them; a built handler past the role check does, and fails there. */
const unreachedRecord = Layer.succeed(Record, {} as never);
const unreachedDb = Layer.succeed(Db, {} as never);
const unreachedReviews = Layer.succeed(Reviews, {} as never);

const services = Layer.mergeAll(
  packLayer(stubPack),
  unreachedRecord,
  unreachedDb,
  unreachedReviews,
  // The Calendar the `PolicyVersion` handler stamps with (story 36).
  Calendar.fixed(WorkingDay.make(1)),
  Settings.fixed({ bundle: stubBundleVersion, policy: stubPolicyVersion, models: stubModels }),
  WorkflowTestLive,
);

const inbox = Inbox.layer(walk.workflow).pipe(Layer.provide(services));

const review = (subject: { readonly _tag: string; readonly [key: string]: string }) => ({
  _tag: "Review",
  subject,
  approve: true,
});

const operatorChange = (_tag: string, rest: object = {}) => ({ _tag, why: "a test", ...rest });

/**
 * One message of each variant, and of each review subject. The Job's image is a GIF, so an employee's Job is refused
 * by type, not by role.
 */
const samples: ReadonlyArray<readonly [VariantTag, string, unknown]> = [
  ["Job", "Job", { _tag: "Job", item: { title: "a book", image: gifHeader() } }],
  [
    "FinanceVerdict",
    "FinanceVerdict",
    { _tag: "FinanceVerdict", jobId: Bun.randomUUIDv7(), verdict: "yes", form: { note: "a test" } },
  ],
  ["Review", "Review Precedent", review({ _tag: "Precedent", proposalId: Bun.randomUUIDv7() })],
  ["Review", "Review Merge", review({ _tag: "Merge", distillationId: Bun.randomUUIDv7() })],
  ["Review", "Review StudentVersion", review({ _tag: "StudentVersion", promotionId: Bun.randomUUIDv7() })],
  ["Override", "Override", { _tag: "Override", kind: "special/r1", earned: false, reason: "a test" }],
  ["PolicyVersion", "PolicyVersion", { _tag: "PolicyVersion", policy: stubPack.defaults.policy }],
  ["Question", "Question", { _tag: "Question", text: "How many?" }],
  ["Propose", "Propose", operatorChange("Propose", { setting: "imageMaxBytes", value: 1 })],
  ["Confirm", "Confirm", operatorChange("Confirm", { changeId: Bun.randomUUIDv7() })],
  [
    "PublishBundle",
    "PublishBundle",
    operatorChange("PublishBundle", {
      bundle: { ...stubBundleVersion.bundle, model: { provider: "scripted", modelId: "m" } },
    }),
  ],
  ["RequestPromotion", "RequestPromotion", operatorChange("RequestPromotion", { bundleVersionId: Bun.randomUUIDv7() })],
  ["AdvanceWorkingDay", "AdvanceWorkingDay", operatorChange("AdvanceWorkingDay")],
];

/** The variants whose handler is built; the others are refused as not built for a role their line names. */
const builtVariants: ReadonlyArray<VariantTag> = [
  "Job",
  "FinanceVerdict",
  "PolicyVersion",
  "Question",
  "Propose",
  "Confirm",
  "PublishBundle",
  "RequestPromotion",
  "AdvanceWorkingDay",
  "Override",
];

/**
 * Built per review subject: a review of a precedent (story 57), of a merge (story 59) and of a student version, the
 * signature of a promotion (story 50).
 */
const builtLabels: ReadonlyArray<string> = ["Review Precedent", "Review Merge", "Review StudentVersion"];

const isBuilt = (variant: VariantTag, label: string): boolean =>
  builtVariants.includes(variant) || builtLabels.includes(label);

const principalOf = (role: Role): Principal => ({ userId: UserId.make(Bun.randomUUIDv7()), role });

const refusalOf = (message: unknown, principal: Principal) =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    return yield* Effect.flip(inbox.accept(message, principal));
  }).pipe(Effect.map((error) => error._tag));

/**
 * The refusal's tag, or `handler reached` when a built handler dies on the stand-ins. A handler that seals the defect
 * (the operator-change store's `SettingsUnavailable`) answers its own tag instead: either way, not `RoleRefused`.
 */
const outcomeOf = (message: unknown, principal: Principal) =>
  refusalOf(message, principal).pipe(Effect.catchDefect(() => Effect.succeed("handler reached")));

describe("REQ-524, INV-17: each variant from each role", () => {
  it.effect("is refused by role exactly where its line omits the role, a review per subject", () =>
    Effect.gen(function* () {
      for (const [variant, label, message] of samples) {
        const line = rolesOf(message as { readonly _tag: VariantTag; readonly subject?: { readonly _tag: string } });
        for (const role of ["employee", "finance", "operator"] as const) {
          const tag = yield* outcomeOf(message, principalOf(role));
          if (!line.includes(role)) {
            expect(tag, `${label} from ${role}`).toBe("RoleRefused");
          } else if (variant === "Job") {
            expect(tag, `${label} from ${role}`).toBe("ImageTypeRefused");
          } else if (isBuilt(variant, label)) {
            // A built handler past the role check: only "not refused by role" is this file's to assert.
            expect(tag, `${label} from ${role}`).not.toBe("RoleRefused");
          } else {
            expect(tag, `${label} from ${role}`).toBe("NotBuiltYet");
          }
        }
      }
    }).pipe(Effect.provide(inbox)),
  );

  it.effect("REQ-524: a review of a precedent or a merge from an operator, of a student version from finance", () =>
    Effect.gen(function* () {
      const [, , precedent] = samples[2] ?? [];
      const [, , merge] = samples[3] ?? [];
      const [, , studentVersion] = samples[4] ?? [];
      expect(yield* refusalOf(precedent, principalOf("operator"))).toBe("RoleRefused");
      expect(yield* refusalOf(merge, principalOf("operator"))).toBe("RoleRefused");
      expect(yield* refusalOf(studentVersion, principalOf("finance"))).toBe("RoleRefused");
      // A review of a precedent is finance's and is built (story 57): finance passes the role check.
      expect(yield* outcomeOf(precedent, principalOf("finance"))).not.toBe("RoleRefused");
      // A review of a merge is finance's and is built (story 59): finance passes the role check.
      expect(yield* outcomeOf(merge, principalOf("finance"))).not.toBe("RoleRefused");
      // The signature of a promotion is the operator's and is built (story 50): an operator passes the role check.
      expect(yield* outcomeOf(studentVersion, principalOf("operator"))).not.toBe("RoleRefused");
    }).pipe(Effect.provide(inbox)),
  );

  it.effect("REQ-124: every variant and review subject is built (story 59 built the last, a review of a merge)", () =>
    Effect.gen(function* () {
      const unbuilt = samples.filter(([variant, label]) => !isBuilt(variant, label));
      expect(unbuilt.map(([, label]) => label)).toEqual([]);
      for (const [, label, message] of samples) {
        const role = rolesOf(message as { readonly _tag: VariantTag })[0];
        if (role === undefined) return expect.fail(`${label} names no role`);
        expect(yield* outcomeOf(message, principalOf(role)), label).not.toBe("NotBuiltYet");
      }
    }).pipe(Effect.provide(inbox)),
  );

  it.effect("a message that is none of the five is refused with the tag alone", () =>
    Effect.gen(function* () {
      const operator = principalOf("operator");
      expect(yield* refusalOf({ _tag: "Nothing" }, operator)).toBe("MessageRefused");
      expect(yield* refusalOf({ _tag: "Job", item: { title: "" } }, principalOf("employee"))).toBe("MessageRefused");
      expect(yield* refusalOf("a string", operator)).toBe("MessageRefused");
    }).pipe(Effect.provide(inbox)),
  );
});
