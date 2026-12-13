/**
 * The golden set's receipts and the prefix refusal (story 72, REQ-156, REQ-537, story 91's note): 30 receipts, five
 * for each of six kinds, deterministic in seed and prefix; the `goldenSet` value carries each job's kind and right
 * answer; a prefix longer than 43 characters, or not upper-case letters and digits, is refused.
 */
import { describe, expect, it } from "@effect/vitest";
import { JobId } from "@kernel/domain/ids";
import { receiptPack } from "@kernel/receipts/pack";
import { stepNames } from "@kernel/sim/receipts/steps";
import {
  GOLDEN_PER_KIND,
  GOLDEN_SIZE,
  goldenPrefixOf,
  goldenProfiles,
  goldenReceipts,
  goldenSetValue,
} from "@kernel/sim/sender/golden";
import { checkPrefix, MAX_PREFIX_LENGTH, PrefixRefused } from "@kernel/sim/sender/send";
import { Effect, Exit } from "effect";

const options = { seed: 72, prefix: "T72", from: "2026-12-14" } as const;

const countBy = <A>(items: ReadonlyArray<A>, key: (item: A) => string) => {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return counts;
};

describe("goldenReceipts", () => {
  it("REQ-156: gives 30 receipts, six kinds, five of each, under <prefix>G with unique numbers and images", () => {
    const receipts = goldenReceipts(options);
    expect(receipts).toHaveLength(GOLDEN_SIZE);
    const byKind = countBy(receipts, (receipt) => receipt.row.kind);
    expect(byKind.size).toBe(6);
    expect([...byKind.values()]).toEqual(Array.from({ length: 6 }, () => GOLDEN_PER_KIND));
    expect(new Set(receipts.map((r) => r.fields.receiptNumber)).size).toBe(GOLDEN_SIZE);
    expect(new Set(receipts.map((r) => r.imageId)).size).toBe(GOLDEN_SIZE);
    for (const receipt of receipts) {
      expect(receipt.fields.receiptNumber.startsWith(`${goldenPrefixOf(options.prefix)}-`)).toBe(true);
      expect(receipt.fields.date).toBe(options.from);
    }
  });

  it("each golden profile gives one kind, and the six kinds differ", () => {
    const kinds = goldenProfiles.map((profile) => {
      const receipts = goldenReceipts(options).filter((r) => r.row.subKind === profile.subKind);
      return new Set(receipts.map((r) => r.row.kind));
    });
    for (const set of kinds) expect(set.size).toBe(1);
    expect(new Set(kinds.flatMap((set) => [...set])).size).toBe(6);
  });

  it("is deterministic in seed and prefix, and another seed gives other receipts", () => {
    const first = goldenReceipts(options);
    expect(goldenReceipts(options).map((r) => r.imageId)).toEqual(first.map((r) => r.imageId));
    expect(goldenReceipts({ ...options, seed: 73 }).map((r) => r.imageId)).not.toEqual(first.map((r) => r.imageId));
  });

  it("takes the longest prefix: 43 characters, so the generator receives 44", () => {
    expect(goldenReceipts({ ...options, prefix: "A".repeat(MAX_PREFIX_LENGTH) })).toHaveLength(GOLDEN_SIZE);
  });
});

describe("goldenSetValue (REQ-537)", () => {
  it("gives each job its kind and its right outcome, one of the pack's outcomes", () => {
    const receipts = goldenReceipts(options);
    const sent = receipts.map((receipt, i) => ({
      jobId: JobId.make(`01938f5e-0000-7000-8000-${String(i).padStart(12, "0")}`),
      row: receipt.row,
    }));
    const value = goldenSetValue(sent);
    expect(value).toHaveLength(GOLDEN_SIZE);
    value.forEach((entry, i) => {
      const row = receipts[i]?.row;
      expect(entry.jobId).toBe(sent[i]?.jobId);
      expect(entry.kind).toBe(row?.kind);
      const right = row?.answers[stepNames.decide]?.right as { readonly outcome?: string } | undefined;
      expect(entry.answer).toBe(right?.outcome);
      expect(receiptPack.outcomes).toContain(entry.answer);
      expect(Object.keys(entry).sort()).toEqual(["answer", "jobId", "kind"]);
    });
  });
});

describe("checkPrefix (story 91's note)", () => {
  it("passes upper-case letters and digits up to 43 characters", () => {
    expect(Effect.runSync(checkPrefix("SIM72"))).toBe("SIM72");
    expect(Effect.runSync(checkPrefix("A".repeat(MAX_PREFIX_LENGTH)))).toBe("A".repeat(MAX_PREFIX_LENGTH));
  });

  it.each(["A".repeat(MAX_PREFIX_LENGTH + 1), "", "sim", "SIM-1", "SIM 1", "SİM"])("refuses %j", (prefix) => {
    expect(Exit.isFailure(Effect.runSyncExit(checkPrefix(prefix)))).toBe(true);
    expect(Effect.runSync(Effect.flip(checkPrefix(prefix)))).toBeInstanceOf(PrefixRefused);
  });
});
