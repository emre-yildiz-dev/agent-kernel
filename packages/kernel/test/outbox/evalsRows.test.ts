/**
 * The `evals` fold over hand-built rows (story 54, REQ-209, REQ-210, REQ-402, REQ-404, REQ-520, REQ-544, REQ-551;
 * INV-9, INV-27): the rows per version and kind with the bound, the gate and the ladder state; the promotions and their
 * states; the ladder's history; finance's agreement with the golden set; and a Schema walk that shows every bound and
 * every counted error count sits under a struct with a `kind`.
 */
import { describe, expect, it } from "@effect/vitest";
import { JobId } from "@kernel/domain/ids";
import { EvalsExport } from "@kernel/domain/messages/out/exports/evals";
import { Kind } from "@kernel/domain/vocabulary";
import {
  demotionDayOf,
  type EvalsEventRow,
  type EvalsInput,
  evalsOf,
  goldenAgreementOf,
} from "@kernel/kernel/outbox/evals";
import { clopperPearsonUpper } from "@kernel/kernel/rules/stats";
import { Schema, type SchemaAST } from "effect";

const uuid = (prefix: string, n: number) => `01937a00-0000-7000-8${prefix}-${n.toString(16).padStart(12, "0")}`;
const V1 = uuid("001", 1);
const V2 = uuid("001", 2);
const P1 = uuid("002", 1);
const P2 = uuid("002", 2);
const P3 = uuid("002", 3);
const P4 = uuid("002", 4);
const SIGNER = uuid("003", 1);
const OPERATOR = uuid("003", 2);
const A = "books/a";
const B = "books/b";

let position = 0;
const ev = (
  type: string,
  payload: Record<string, unknown>,
  a: { readonly day?: number; readonly executionId?: string; readonly stepName?: string } = {},
): EvalsEventRow => ({
  type,
  workingDay: a.day ?? 1,
  executionId: a.executionId ?? null,
  stepName: a.stepName ?? null,
  position: ++position,
  payload: { _tag: type, ...payload },
});

const gateEntry = (kind: string, over: Record<string, unknown> = {}) => ({
  kind,
  countedErrors: 0,
  passed: false,
  notEnoughEvidence: true,
  misassignedGolden: 0,
  ...over,
});

const emptyInput: EvalsInput = { events: [], pool: [], replays: [], ladder: [], golden: [], goldenVerdicts: [] };

const counted = (value: number) => ({ value, label: "counted" });

describe("evalsOf (story 54)", () => {
  it("REQ-402: 437 judged acceptances with none wrong give an upper bound near 0.00683, estimated; 0 judged give 1", () => {
    const value = evalsOf({
      ...emptyInput,
      pool: [
        { bundleVersionId: V1, kind: A, judged: 437, countedErrors: 0 },
        { bundleVersionId: V1, kind: B, judged: 0, countedErrors: 0 },
      ],
    });
    const [a, b] = value.rows;
    expect(a?.kind).toBe(A);
    expect(a?.judged).toEqual(counted(437));
    expect(a?.upperBound.label).toBe("estimated");
    expect(a?.upperBound.value).toBeCloseTo(0.00683, 5);
    expect(a?.upperBound.value).toBe(clopperPearsonUpper(0, 437, 0.95));
    expect(b?.upperBound).toEqual({ value: 1, label: "estimated" });
  });

  it("REQ-209, REQ-544: a signed promotion: judged, replayed, look, gate, signer, earned and alarm on its rows", () => {
    const events = [
      ev("PromotionRequested", { promotionId: P1, bundleVersionId: V1, by: OPERATOR }),
      ev("GateComputed", { promotionId: P1, missingResults: 0, kinds: [gateEntry(A), gateEntry(B)] }),
      ev(
        "GateComputed",
        {
          promotionId: P1,
          missingResults: 0,
          kinds: [
            gateEntry(A, { look: 437, passed: true, notEnoughEvidence: false, misassignedGolden: 2 }),
            gateEntry(B, { countedErrors: 4, notEnoughEvidence: false }),
          ],
        },
        { executionId: "promotion@1/x", stepName: "gate/final" },
      ),
      ev("PromotionSigned", {
        promotionId: P1,
        bundleVersionId: V1,
        kinds: [A],
        reviewId: uuid("004", 1),
        signer: SIGNER,
      }),
      ev(
        "KindDemoted",
        { kind: A, bundleVersionId: V1, windowDays: 5, countedErrors: 3, judged: 60 },
        { day: 9, executionId: "day-close@1/8", stepName: "evaluate-alarm/books/a" },
      ),
    ];
    const value = evalsOf({
      ...emptyInput,
      events,
      pool: [{ bundleVersionId: V1, kind: A, judged: 500, countedErrors: 3 }],
      replays: [{ promotionId: P1, bundleVersionId: V1, kind: A, replayed: 437 }],
      ladder: [{ kind: A, earned: true }],
    });
    expect(value.rows).toEqual([
      {
        bundleVersionId: V1,
        kind: A,
        judged: counted(500),
        countedErrors: counted(3),
        replayed: counted(437),
        look: counted(437),
        signer: SIGNER,
        earned: true,
        alarm: true,
        upperBound: { value: clopperPearsonUpper(3, 500, 0.95), label: "estimated" },
        gate: { countedErrors: counted(0), passed: true, notEnoughEvidence: false, misassignedGolden: counted(2) },
      },
      {
        bundleVersionId: V1,
        kind: B,
        judged: counted(0),
        countedErrors: counted(0),
        replayed: counted(0),
        signer: SIGNER,
        earned: false,
        alarm: false,
        upperBound: { value: 1, label: "estimated" },
        gate: { countedErrors: counted(4), passed: false, notEnoughEvidence: false, misassignedGolden: counted(0) },
      },
    ]);
    expect(value.promotions).toEqual([{ promotionId: P1, bundleVersionId: V1, state: "signed", kinds: [A] }]);
    expect(Schema.decodeUnknownSync(EvalsExport)(value)).toBeDefined();
  });

  it("alarm: a demotion after the kind's latest grant; a later override that earns the kind clears it", () => {
    const signed = ev("PromotionSigned", {
      promotionId: P1,
      bundleVersionId: V1,
      kinds: [A, B],
      reviewId: uuid("004", 1),
      signer: SIGNER,
    });
    const demotedA = ev(
      "KindDemoted",
      { kind: A, bundleVersionId: V1, windowDays: 5, countedErrors: 3, judged: 60 },
      { day: 9, executionId: "day-close@1/8", stepName: "evaluate-alarm/books/a" },
    );
    const demotedB = ev(
      "KindDemoted",
      { kind: B, bundleVersionId: V1, windowDays: 5, countedErrors: 3, judged: 60 },
      { day: 9, executionId: "day-close@1/8", stepName: "evaluate-alarm/books/b" },
    );
    const restored = ev("KindOverridden", { kind: A, earned: true, by: OPERATOR, reason: "false alarm" }, { day: 10 });
    const unearned = ev("KindOverridden", { kind: B, earned: false, by: OPERATOR, reason: "hold it" }, { day: 10 });
    const pool = [
      { bundleVersionId: V1, kind: A, judged: 10, countedErrors: 0 },
      { bundleVersionId: V1, kind: B, judged: 10, countedErrors: 0 },
    ];
    const alarmsOf = (events: ReadonlyArray<EvalsEventRow>) =>
      evalsOf({ ...emptyInput, events, pool }).rows.map((row) => [row.kind, row.alarm]);
    expect(alarmsOf([signed, demotedA, demotedB])).toEqual([
      [A, true],
      [B, true],
    ]);
    // Demoted, then overridden to earned: no alarm. An override that un-earns grants nothing.
    expect(alarmsOf([signed, demotedA, demotedB, restored, unearned])).toEqual([
      [A, false],
      [B, true],
    ]);
  });

  it("alarm: an override the live signing did not name grants nothing; another version's signing clears nothing", () => {
    // Each `ev` takes the next record position: create them in record order.
    const signV1 = ev("PromotionSigned", {
      promotionId: P1,
      bundleVersionId: V1,
      kinds: [A],
      reviewId: uuid("004", 1),
      signer: SIGNER,
    });
    const demotedV1 = ev(
      "KindDemoted",
      { kind: A, bundleVersionId: V1, windowDays: 5, countedErrors: 3, judged: 60 },
      { day: 9, executionId: "day-close@1/8", stepName: "evaluate-alarm/books/a" },
    );
    const pool = [
      { bundleVersionId: V1, kind: A, judged: 10, countedErrors: 0 },
      { bundleVersionId: V2, kind: A, judged: 10, countedErrors: 0 },
    ];
    const alarmOf = (events: ReadonlyArray<EvalsEventRow>) =>
      evalsOf({ ...emptyInput, events, pool }).rows.map((row) => [row.bundleVersionId, row.alarm]);
    // (1) V1 signs A, A is demoted, V2 signs B, A is overridden earned: V2's signing did not name A, so nothing is
    // restored and V1/A keeps its alarm.
    const signV2B = ev("PromotionSigned", {
      promotionId: P2,
      bundleVersionId: V2,
      kinds: [B],
      reviewId: uuid("004", 2),
      signer: SIGNER,
    });
    const overrideA = ev("KindOverridden", { kind: A, earned: true, by: OPERATOR, reason: "restore" }, { day: 11 });
    expect(alarmOf([signV1, demotedV1, signV2B, overrideA])).toEqual([
      [V1, true],
      [V2, false],
    ]);
    // (2) V2 signing A grants V2/A, not V1/A: V1/A keeps its alarm.
    const signV2A = ev("PromotionSigned", {
      promotionId: P3,
      bundleVersionId: V2,
      kinds: [A],
      reviewId: uuid("004", 3),
      signer: SIGNER,
    });
    expect(alarmOf([signV1, demotedV1, signV2A])).toEqual([
      [V1, true],
      [V2, false],
    ]);
  });

  it("replayed: one promotion replays the candidate and the live version; the candidate's row shows its own count", () => {
    const events = [
      ev("PromotionRequested", { promotionId: P1, bundleVersionId: V2, by: OPERATOR }),
      ev("GateComputed", { promotionId: P1, missingResults: 0, kinds: [gateEntry(A)] }),
    ];
    const value = evalsOf({
      ...emptyInput,
      events,
      replays: [
        { promotionId: P1, bundleVersionId: V2, kind: A, replayed: 300 },
        { promotionId: P1, bundleVersionId: V1, kind: A, replayed: 7 },
      ],
    });
    expect(value.rows.map((row) => [row.bundleVersionId, row.kind, row.replayed])).toEqual([[V2, A, counted(300)]]);
  });

  it("replayed: the count of the version's latest promotion, the one its gate comes from", () => {
    const events = [
      ev("PromotionRequested", { promotionId: P1, bundleVersionId: V1, by: OPERATOR }),
      ev("PromotionRefused", { promotionId: P1, reason: "no-kind-passed" }),
      ev("PromotionRequested", { promotionId: P2, bundleVersionId: V1, by: OPERATOR }),
      ev("GateComputed", { promotionId: P2, missingResults: 0, kinds: [gateEntry(A)] }),
    ];
    const value = evalsOf({
      ...emptyInput,
      events,
      replays: [
        { promotionId: P1, bundleVersionId: V1, kind: A, replayed: 300 },
        { promotionId: P2, bundleVersionId: V1, kind: A, replayed: 40 },
      ],
    });
    expect(value.rows.map((row) => [row.kind, row.replayed])).toEqual([[A, counted(40)]]);
  });

  it("earned only for the live version: an earlier signed version's rows are not earned", () => {
    const events = [
      ev("PromotionSigned", {
        promotionId: P1,
        bundleVersionId: V1,
        kinds: [A],
        reviewId: uuid("004", 1),
        signer: SIGNER,
      }),
      ev("PromotionSigned", {
        promotionId: P2,
        bundleVersionId: V2,
        kinds: [A],
        reviewId: uuid("004", 2),
        signer: SIGNER,
      }),
    ];
    const value = evalsOf({
      ...emptyInput,
      events,
      pool: [
        { bundleVersionId: V1, kind: A, judged: 10, countedErrors: 0 },
        { bundleVersionId: V2, kind: A, judged: 10, countedErrors: 0 },
      ],
      ladder: [{ kind: A, earned: true }],
    });
    expect(value.rows.map((row) => [row.bundleVersionId, row.earned])).toEqual([
      [V1, false],
      [V2, true],
    ]);
  });

  it("REQ-563: a refused promotion carries its reason; a signed one carries none", () => {
    const events = [
      ev("PromotionRequested", { promotionId: P1, bundleVersionId: V1, by: OPERATOR }),
      ev("PromotionRefused", { promotionId: P1, reason: "earned-kinds-cap" }),
      ev("PromotionRequested", { promotionId: P2, bundleVersionId: V2, by: OPERATOR }),
      ev("PromotionRefused", { promotionId: P2, reason: "signature-refused" }),
    ];
    expect(evalsOf({ ...emptyInput, events }).promotions.map((p) => [p.state, p.refusal])).toEqual([
      ["refused", "earned-kinds-cap"],
      ["refused", "signature-refused"],
    ]);
  });

  it("REQ-562: each publication with its publisher and day, in append order, narrowed by the version filter", () => {
    const publications = [
      { bundleVersionId: V1, by: "bootstrap", workingDay: 0 },
      { bundleVersionId: V2, by: OPERATOR, workingDay: 12 },
    ];
    const value = evalsOf({ ...emptyInput, publications });
    expect(value.versions).toEqual([
      { bundleVersionId: V1, publishedBy: "bootstrap", workingDay: 0 },
      { bundleVersionId: V2, publishedBy: OPERATOR, workingDay: 12 },
    ]);
    expect(evalsOf({ ...emptyInput, publications }, { bundleVersionId: V2 as never }).versions).toEqual([
      { bundleVersionId: V2, publishedBy: OPERATOR, workingDay: 12 },
    ]);
    expect(Schema.decodeUnknownSync(EvalsExport)(value)).toBeDefined();
  });

  it("REQ-551: each promotion's state: replaying, awaiting-signature with its passed kinds, refused, signed", () => {
    const final = { executionId: "promotion@1/y", stepName: "gate/final" };
    const events = [
      ev("PromotionRequested", { promotionId: P1, bundleVersionId: V1, by: OPERATOR }),
      ev("PromotionRequested", { promotionId: P2, bundleVersionId: V2, by: OPERATOR }),
      ev("GateComputed", { promotionId: P2, missingResults: 0, kinds: [gateEntry(A)] }, {}),
      ev(
        "GateComputed",
        { promotionId: P2, missingResults: 0, kinds: [gateEntry(A, { look: 437, passed: true }), gateEntry(B)] },
        final,
      ),
      ev("PromotionRequested", { promotionId: P3, bundleVersionId: V2, by: OPERATOR }),
      ev("GateComputed", { promotionId: P3, missingResults: 0, kinds: [gateEntry(A)] }, final),
      ev("PromotionRefused", { promotionId: P3, reason: "no-kind-passed" }),
      ev("PromotionRequested", { promotionId: P4, bundleVersionId: V1, by: OPERATOR }),
      ev("GateComputed", { promotionId: P4, missingResults: 0, kinds: [gateEntry(A, { passed: true })] }, final),
      ev("PromotionSigned", {
        promotionId: P4,
        bundleVersionId: V1,
        kinds: [A],
        reviewId: uuid("004", 1),
        signer: SIGNER,
      }),
    ];
    const value = evalsOf({ ...emptyInput, events });
    expect(value.promotions).toEqual([
      { promotionId: P1, bundleVersionId: V1, state: "replaying", kinds: [] },
      { promotionId: P2, bundleVersionId: V2, state: "awaiting-signature", kinds: [A] },
      { promotionId: P3, bundleVersionId: V2, state: "refused", kinds: [], refusal: "no-kind-passed" },
      { promotionId: P4, bundleVersionId: V1, state: "signed", kinds: [A] },
    ]);
    // A version's gate is its latest promotion's: V2's is P3's, which holds kind A only.
    expect(value.rows.map((row) => [row.bundleVersionId, row.kind])).toEqual([
      [V1, A],
      [V2, A],
    ]);
    // The filters narrow the promotions.
    expect(
      evalsOf({ ...emptyInput, events }, { bundleVersionId: V2 as never }).promotions.map((p) => p.promotionId),
    ).toEqual([P2, P3]);
    expect(evalsOf({ ...emptyInput, events }, { kind: Kind.make(A) }).promotions.map((p) => p.promotionId)).toEqual([
      P2,
      P4,
    ]);
  });

  it("the filters narrow the rows to one kind and one version", () => {
    const input: EvalsInput = {
      ...emptyInput,
      pool: [
        { bundleVersionId: V1, kind: A, judged: 1, countedErrors: 0 },
        { bundleVersionId: V1, kind: B, judged: 1, countedErrors: 0 },
        { bundleVersionId: V2, kind: A, judged: 1, countedErrors: 0 },
      ],
    };
    expect(evalsOf(input, { kind: Kind.make(A) }).rows.map((row) => row.bundleVersionId)).toEqual([V1, V2]);
    expect(evalsOf(input, { bundleVersionId: V1 as never }).rows.map((row) => row.kind)).toEqual([A, B]);
  });

  it("REQ-210: the history: one change per signed kind, a demotion on its closed day, an override with who and why", () => {
    const events = [
      ev(
        "PromotionSigned",
        { promotionId: P1, bundleVersionId: V1, kinds: [A, B], reviewId: uuid("004", 1), signer: SIGNER },
        { day: 3 },
      ),
      ev(
        "KindDemoted",
        { kind: A, bundleVersionId: V1, windowDays: 5, countedErrors: 3, judged: 60 },
        { day: 9, executionId: "day-close@1/7", stepName: "evaluate-alarm/books/a" },
      ),
      ev("KindOverridden", { kind: A, earned: true, by: OPERATOR, reason: "false alarm" }, { day: 10 }),
    ];
    expect(evalsOf({ ...emptyInput, events }).history).toEqual([
      { workingDay: 3, kind: A, change: "signed", bundleVersionId: V1, by: SIGNER },
      { workingDay: 3, kind: B, change: "signed", bundleVersionId: V1, by: SIGNER },
      { workingDay: 7, kind: A, change: "demoted", bundleVersionId: V1 },
      { workingDay: 10, kind: A, change: "overridden", by: OPERATOR, reason: "false alarm", earned: true },
    ]);
  });

  it("a demotion's day: the closed day of its key, else its stamp", () => {
    expect(demotionDayOf({ executionId: "day-close@1/12", workingDay: 14 })).toBe(12);
    expect(demotionDayOf({ executionId: null, workingDay: 14 })).toBe(14);
    expect(demotionDayOf({ executionId: "other@1/12", workingDay: 14 })).toBe(14);
  });

  it("REQ-520, REQ-544: golden agreement per day, from each job's last verdict that day, with the other-kind count", () => {
    const golden = Array.from({ length: 7 }, (_, i) => ({
      jobId: JobId.make(uuid("005", i)),
      kind: Kind.make(A),
      answer: "no",
    }));
    const verdict = (i: number, verdict: string, day: number, derivedKind: string | null = A) => ({
      jobId: uuid("005", i),
      verdict,
      workingDay: day,
      position: ++position,
      derivedKind,
    });
    const verdicts = [
      verdict(0, "yes", 4), // replaced the same day by the next one
      verdict(0, "no", 4),
      verdict(1, "no", 4),
      verdict(2, "no", 4, B),
      verdict(3, "no", 4, null),
      verdict(4, "no", 4),
      verdict(5, "yes", 4),
      verdict(6, "no", 5, B),
      { jobId: uuid("006", 1), verdict: "no", workingDay: 4, position: ++position, derivedKind: A }, // not golden
    ];
    expect(goldenAgreementOf(golden, verdicts)).toEqual([
      { workingDay: 4, judged: counted(6), agree: counted(5), otherKind: counted(1) },
      { workingDay: 5, judged: counted(1), agree: counted(1), otherKind: counted(1) },
    ]);
    expect(evalsOf({ ...emptyInput, golden, goldenVerdicts: verdicts }).golden).toHaveLength(2);
  });
});

/** Every property name found in a struct, with whether an enclosing struct (or itself) has a `kind`. */
const placements = (
  ast: SchemaAST.AST,
  names: ReadonlySet<string>,
  underKind = false,
  found: Array<{ readonly name: string; readonly underKind: boolean }> = [],
  seen: Set<SchemaAST.AST> = new Set(),
) => {
  if (seen.has(ast)) return found;
  seen.add(ast);
  switch (ast._tag) {
    case "Objects": {
      const here = underKind || ast.propertySignatures.some((property) => property.name === "kind");
      for (const property of ast.propertySignatures) {
        if (typeof property.name === "string" && names.has(property.name)) {
          found.push({ name: property.name, underKind: here });
        }
        placements(property.type, names, here, found, seen);
      }
      break;
    }
    case "Union":
      for (const member of ast.types) placements(member, names, underKind, found, seen);
      break;
    case "Arrays":
      for (const element of [...ast.elements, ...ast.rest]) placements(element, names, underKind, found, seen);
      break;
    case "Suspend":
      placements(ast.thunk(), names, underKind, found, seen);
      break;
  }
  return found;
};

describe("REQ-404: rates and bounds per kind only", () => {
  it("every upperBound and every countedErrors of the evals export sits under a struct with a kind", () => {
    const found = placements(EvalsExport.ast, new Set(["upperBound", "countedErrors"]));
    // The row's bound and count, and the gate's count: the walk found them all.
    expect(found.map((f) => f.name).sort()).toEqual(["countedErrors", "countedErrors", "upperBound"]);
    for (const placement of found) expect(placement.underKind, placement.name).toBe(true);
  });

  it("control: the walk sees a bound outside any kind", () => {
    const acrossKinds = Schema.Struct({ upperBound: Schema.Number, rows: Schema.Array(Schema.Struct({ kind: Kind })) });
    expect(placements(acrossKinds.ast, new Set(["upperBound"]))).toEqual([{ name: "upperBound", underKind: false }]);
  });
});
