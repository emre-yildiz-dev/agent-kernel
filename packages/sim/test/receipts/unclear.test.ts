/**
 * Receipts with an unclear clause (story 108, REQ-650, REQ-652, REQ-653): the mark and the ruling depend on the receipt
 * number only, the generator's images and right answers stay as they were, every clause has a ruling, and the default
 * seed drives exactly one kind past the precedent capacity of 20.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import { Precedent } from "@kernel/domain/proposals";
import { generateReceipts } from "@kernel/sim/receipts/generate";
import { simPolicy } from "@kernel/sim/receipts/policy";
import { stepNames } from "@kernel/sim/receipts/steps";
import { isUnclear, rulingFor, rulingsByClause, UNCLEAR_PER_HUNDRED } from "@kernel/sim/receipts/unclear";
import { DRILL_KIND, defaultShape, seedHistory } from "@kernel/sim/seed/history";
import { goldenReceipts } from "@kernel/sim/sender/golden";
import { Schema } from "effect";

const options = { seed: 34, count: 300, prefix: "T1", from: "2026-11-02", days: 10 } as const;

/**
 * The SHA-256 of the JSON of the 300 receipts of `options` (their fields and their rows without the image id), as the
 * generator gave them before story 108 (read from the baseline revision's generator). The image is a function of the
 * fields alone, so equal fields mean equal images; the image id itself is not pinned here because the PNG's deflate
 * bytes differ between Bun and Node.
 */
const RECEIPTS_BEFORE = "9d192286dc2a5fdca4f81ec9b3090107623198fcc75799b2e19053186797ef1e";

const numberOf = (prefix: string, i: number) => `${prefix}-${String(i + 1).padStart(6, "0")}`;

describe("isUnclear and rulingFor (REQ-650)", () => {
  it("are fixed functions of the receipt number", () => {
    for (let i = 0; i < 500; i++) {
      const n = numberOf("U1", i);
      expect(isUnclear(n)).toBe(isUnclear(n));
      expect(rulingFor(n, "4.2")).toEqual(rulingFor(n, "4.2"));
    }
  });

  it("marks about 6 in 100 receipts", () => {
    let marked = 0;
    for (let i = 0; i < 20_000; i++) if (isUnclear(numberOf("U2", i))) marked += 1;
    expect(marked / 20_000).toBeGreaterThan((UNCLEAR_PER_HUNDRED - 1) / 100);
    expect(marked / 20_000).toBeLessThan((UNCLEAR_PER_HUNDRED + 1) / 100);
  });

  it("REQ-652: gives every clause of the simulation's policy two or three one-line rulings that decode as Precedent", () => {
    for (const clause of simPolicy.clauses) {
      const rulings = rulingsByClause[clause.id] ?? [];
      expect(rulings.length, clause.id).toBeGreaterThanOrEqual(2);
      expect(rulings.length, clause.id).toBeLessThanOrEqual(3);
      for (const ruling of rulings) expect(ruling).not.toMatch(/\n/);
      const chosen = new Set<string>();
      for (let i = 0; i < 200; i++) {
        const precedent = rulingFor(numberOf("U3", i), clause.id);
        expect(Schema.is(Precedent)(precedent)).toBe(true);
        expect(precedent?.policyRef).toBe(clause.id);
        if (precedent !== undefined) chosen.add(precedent.ruling);
      }
      expect([...chosen].sort()).toEqual([...rulings].sort());
    }
  });

  it("REQ-652: every ruling still names each condition its clause states", () => {
    // Each clause's stated conditions, as words the ruling must keep.
    const conditions: Readonly<Record<string, ReadonlyArray<RegExp>>> = {
      "4.1": [/within the city of work/],
      "4.2": [/itemised/, /client|business trip/],
      "4.3": [/business trip/, /nightly limit/],
      "4.4": [/business use/, /paid/],
      "4.5": [/stationery|small office supplies/],
      "4.6": [/client/, /a year|of the year/],
    };
    for (const clause of simPolicy.clauses) {
      const wanted = conditions[clause.id] ?? [];
      expect(wanted.length, clause.id).toBeGreaterThan(0);
      for (const ruling of rulingsByClause[clause.id] ?? []) {
        for (const condition of wanted) expect(ruling, `${clause.id}: ${ruling}`).toMatch(condition);
      }
    }
  });

  it("gives no ruling for a clause it does not know", () => {
    expect(rulingFor("U4-000001", "9.9")).toBeUndefined();
  });
});

describe("generateReceipts marks receipts by number only (REQ-650)", () => {
  const receipts = generateReceipts(options);

  it("draws the same receipts as before the mark, so their images stay as they were", () => {
    const shape = receipts.map(({ fields, row }) => {
      const { imageId: _imageId, unclear: _unclear, ...rest } = row;
      return { fields, row: rest };
    });
    expect(createHash("sha256").update(JSON.stringify(shape)).digest("hex")).toBe(RECEIPTS_BEFORE);
    for (const receipt of receipts) {
      expect(receipt.imageId).toBe(createHash("sha256").update(receipt.image).digest("hex"));
      expect(receipt.row.imageId).toBe(receipt.imageId);
    }
  });

  it("marks exactly the receipts isUnclear names, on the decide step, with the ruling of their clause", () => {
    for (const receipt of receipts) {
      const n = receipt.fields.receiptNumber;
      if (!isUnclear(n)) {
        expect(receipt.row.unclear).toBeUndefined();
        continue;
      }
      const clause = simPolicy.classes[receipt.fields.merchant.merchantClass] ?? "";
      expect(receipt.row.unclear).toEqual({ step: stepNames.decide, precedent: rulingFor(n, clause) });
    }
    expect(receipts.some((r) => r.row.unclear !== undefined)).toBe(true);
  });

  it("gives the same marks and rulings for the same options", () => {
    expect(generateReceipts(options).map((r) => r.row.unclear)).toEqual(receipts.map((r) => r.row.unclear));
  });

  it("leaves the stored answers as they were: the mark is its own key", () => {
    for (const receipt of receipts) {
      const decide = receipt.row.answers[stepNames.decide]?.right as { readonly precedent?: unknown };
      expect(decide.precedent).toBeUndefined();
    }
  });
});

describe("the default seed's marks (REQ-653)", () => {
  it("drives exactly one kind past the capacity of 20: the drill's kind", () => {
    const from = "2026-12-14";
    const history = seedHistory(defaultShape, 52, "SEED", from);
    const golden = goldenReceipts({ seed: 52, prefix: "SEED", from });
    const byKind = new Map<string, number>();
    for (const receipt of [...history.all, ...golden]) {
      if (receipt.row.unclear !== undefined) byKind.set(receipt.row.kind, (byKind.get(receipt.row.kind) ?? 0) + 1);
    }
    const past = [...byKind.entries()].filter(([, n]) => n > 20);
    expect(past.map(([kind]) => kind)).toEqual([DRILL_KIND]);
  }, 120_000);
});
