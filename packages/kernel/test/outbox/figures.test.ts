/**
 * The figures of an answer (story 68, REQ-307): a count labelled counted; a sum that is the exact integer sum of its
 * parts with the least trusted label among them, as `addEnergy` combines them, and a RangeError past
 * `Number.MAX_SAFE_INTEGER`. The sums are over energy-shaped rows. A Sum of money also names its price-list versions
 * and bases (story 101, REQ-595), and the figures recorded before it read and encode unchanged.
 */
import { describe, expect, it } from "@effect/vitest";
import { AnswerRecorded } from "@kernel/domain/events/question";
import { PriceListVersionId } from "@kernel/domain/ids";
import { AnswerFigure } from "@kernel/domain/messages/out/exports/answer";
import { type LabelledCount, TrustLabel } from "@kernel/domain/numbers";
import { InterpretingInput } from "@kernel/domain/proposals";
import { type AnyRunRequest, recordedInputOf } from "@kernel/kernel/gateway/Gateway";
import { basesOf, countFigure, type SumPart, sumFigure } from "@kernel/kernel/outbox/figures";
import { addEnergy, noEnergy } from "@kernel/kernel/rules/energy";
import { Schema } from "effect";

const part = (value: number, label: LabelledCount["label"]): LabelledCount => ({ value, label });

/** Energy-shaped parts, small enough that no sum of a generated array leaves the safe integers. */
const Part = Schema.Struct({
  value: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000_000 })),
  label: TrustLabel,
});
const Parts = Schema.Array(Part).check(Schema.isMaxLength(200));

describe("countFigure", () => {
  it("is the count, labelled counted", () => {
    expect(countFigure("jobs", 80)).toEqual({ name: "jobs", value: { value: 80, label: "counted" } });
    expect(countFigure("jobs", 0)).toEqual({ name: "jobs", value: { value: 0, label: "counted" } });
  });
});

describe("sumFigure", () => {
  it("adds five energy-shaped rows exactly, with the weakest label of its inputs", () => {
    const rows = [
      part(1_250, "counted"),
      part(3_000_000, "reported"),
      part(7, "converted"),
      part(41_999, "reported"),
      part(1, "counted"),
    ];
    expect(sumFigure("microUsd", rows)).toEqual({
      name: "microUsd",
      value: { value: 3_043_257, label: "converted" },
    });
    expect(sumFigure("microUsd", [...rows, part(0, "estimated")]).value.label).toBe("estimated");
  });

  it("is 0, counted, for no parts", () => {
    expect(sumFigure("microUsd", [])).toEqual({ name: "microUsd", value: { value: 0, label: "counted" } });
  });

  it("is exact up to MAX_SAFE_INTEGER and refuses past it with a RangeError", () => {
    const max = Number.MAX_SAFE_INTEGER;
    expect(sumFigure("microUsd", [part(max - 1, "counted"), part(1, "counted")]).value.value).toBe(max);
    expect(() => sumFigure("microUsd", [part(max, "counted"), part(1, "counted")])).toThrow(RangeError);
    expect(() => sumFigure("microUsd", [part(max, "counted"), part(max, "counted"), part(0, "counted")])).toThrow(
      RangeError,
    );
  });

  it.prop("equals addEnergy's sum and label for the same parts", [Parts], ([parts]) => {
    const energy = parts.reduce(
      (sum, p) => addEnergy(sum, { microUsd: p.value, label: p.label, priceListVersionIds: [] }),
      noEnergy,
    );
    expect(sumFigure("microUsd", parts).value).toEqual({ value: energy.microUsd, label: energy.label });
  });

  it.prop("does not depend on the order of the parts", [Parts], ([parts]) => {
    expect(sumFigure("microUsd", [...parts].reverse())).toEqual(sumFigure("microUsd", parts));
  });
});

/**
 * Story 101 (REQ-595): a Sum that adds money names each price-list version and each basis it covers; one that adds no
 * money keeps the unchanged shape. The bases follow `addEnergy`'s combined basis, so no new combining rule.
 */
describe("sumFigure over money (story 101)", () => {
  const A = PriceListVersionId.make("01937a00-0000-7000-8000-0000000000a1");
  const B = PriceListVersionId.make("01937a00-0000-7000-8000-0000000000b2");
  const billed = (value: number, list: PriceListVersionId): SumPart => ({
    value,
    label: "converted",
    priceListVersionIds: [list],
  });
  const notional = (value: number, list: PriceListVersionId): SumPart => ({
    ...billed(value, list),
    basis: "list-price equivalent",
  });

  it("REQ-595 mixed: a billed part of list A and a list-price-equivalent part of list B name both lists and both bases", () => {
    expect(sumFigure("microUsd", [billed(7_000, A), notional(5_000, B)])).toEqual({
      name: "microUsd",
      value: { value: 12_000, label: "converted" },
      priceListVersionIds: [A, B],
      bases: ["billed", "list-price equivalent"],
    });
    // The order of the parts changes the order of the lists only, never the bases.
    expect(sumFigure("microUsd", [notional(5_000, B), billed(7_000, A)]).bases).toEqual([
      "billed",
      "list-price equivalent",
    ]);
  });

  it("REQ-595 all notional: every part list-price equivalent is list-price equivalent alone", () => {
    expect(sumFigure("microUsd", [notional(1, A), notional(2, B), notional(3, A)])).toEqual({
      name: "microUsd",
      value: { value: 6, label: "converted" },
      priceListVersionIds: [A, B],
      bases: ["list-price equivalent"],
    });
  });

  it("REQ-595 all billed: no part carries a basis, so the sum is billed, its versions listed", () => {
    expect(sumFigure("microUsd", [billed(4, A), billed(5, A)])).toEqual({
      name: "microUsd",
      value: { value: 9, label: "converted" },
      priceListVersionIds: [A],
      bases: ["billed"],
    });
  });

  it("REQ-595 a part already mixed: an energy row that includes list-price equivalent names both bases", () => {
    const mixedRow: SumPart = {
      value: 10,
      label: "converted",
      priceListVersionIds: [A, B],
      basis: "includes list-price equivalent",
    };
    expect(sumFigure("microUsd", [mixedRow])).toEqual({
      name: "microUsd",
      value: { value: 10, label: "converted" },
      priceListVersionIds: [A, B],
      bases: ["billed", "list-price equivalent"],
    });
    // Even beside list-price-equivalent parts only: the mixed row's billed money is still covered.
    expect(sumFigure("microUsd", [notional(1, B), mixedRow]).bases).toEqual(["billed", "list-price equivalent"]);
  });

  it("REQ-595 not money: a count, a token Sum and an empty Sum carry no versions and no bases", () => {
    expect(countFigure("energy rows", 2)).toStrictEqual({ name: "energy rows", value: { value: 2, label: "counted" } });
    expect(sumFigure("inputTokens", [part(3, "reported"), part(4, "estimated")])).toStrictEqual({
      name: "inputTokens",
      value: { value: 7, label: "estimated" },
    });
    expect(sumFigure("microUsd", [])).toStrictEqual({ name: "microUsd", value: { value: 0, label: "counted" } });
  });

  it("names the same lists and bases as addEnergy for the same parts", () => {
    const parts = [billed(7, A), notional(5, B), billed(1, B)];
    const energy = addEnergy(
      ...parts.map((p) => ({
        microUsd: p.value,
        label: p.label,
        priceListVersionIds: p.priceListVersionIds ?? [],
        ...(p.basis === undefined ? {} : { basis: p.basis }),
      })),
    );
    const figure = sumFigure("microUsd", parts);
    expect(figure.priceListVersionIds).toEqual(energy.priceListVersionIds);
    expect(energy.basis).toBe("includes list-price equivalent");
    expect(figure.bases).toEqual(basesOf(energy.basis));
  });

  it("a money figure is an AnswerFigure: it decodes, and encodes to the same JSON", () => {
    const figure = sumFigure("microUsd", [billed(7_000, A), notional(5_000, B)]);
    const codec = Schema.toCodecJson(AnswerFigure);
    expect(Schema.encodeSync(codec)(Schema.decodeUnknownSync(codec)(figure))).toEqual(figure);
  });
});

/**
 * The grant's two conditions (t7z, 2026-12-13): the record is append-only, so (1) an `AnswerRecorded` written before
 * story 101 decodes and re-encodes byte for byte, the absent keys never emitted; (2) what the interpreting run records
 * for a figure without a basis is the same bytes as before the change.
 */
describe("figures recorded before story 101", () => {
  const questionId = "01937a00-0000-7000-8000-00000000f101";
  const recordedCodec = Schema.toCodecJson(AnswerRecorded);
  const interpretingCodec = Schema.toCodecJson(InterpretingInput);

  it("condition 1: an AnswerRecorded without the keys decodes and re-encodes to the identical string", () => {
    const before =
      `{"_tag":"AnswerRecorded","questionId":"${questionId}",` +
      `"query":{"_tag":"energy","filters":{"fromDay":0},"aggregate":{"_tag":"Sum","field":"microUsd"},"rowCap":50},` +
      `"rows":[],"rowIds":[],` +
      `"figures":[{"name":"microUsd","value":{"value":15234,"label":"converted"}}]}`;
    const decoded = Schema.decodeUnknownSync(recordedCodec)(JSON.parse(before));
    expect(decoded.figures).toStrictEqual([{ name: "microUsd", value: { value: 15_234, label: "converted" } }]);
    expect(JSON.stringify(Schema.encodeSync(recordedCodec)(decoded))).toBe(before);
  });

  it("condition 2: the InterpretingInput JSON of a count figure is the pre-change bytes", () => {
    const before =
      `{"_tag":"Interpreting","questionId":"${questionId}","rowIds":["r1","r2"],` +
      `"figures":[{"name":"jobs","value":{"value":2,"label":"counted"}}],"budgetLimit":50000}`;
    const decoded = Schema.decodeUnknownSync(interpretingCodec)(JSON.parse(before));
    expect(JSON.stringify(Schema.encodeSync(interpretingCodec)(decoded))).toBe(before);
  });

  it("condition 2: recordedInputOf of a count-only interpreting request is unchanged", () => {
    const request = {
      identity: "interpreting",
      input: {
        _tag: "Interpreting",
        question: { questionId, text: "How many jobs were sent?" },
        rows: [
          { rowId: "r1", values: {} },
          { rowId: "r2", values: {} },
        ],
        figures: [countFigure("jobs", 2)],
        budgetLimit: 50_000,
      },
    } as unknown as AnyRunRequest;
    expect(JSON.stringify(recordedInputOf(request))).toBe(
      `{"_tag":"Interpreting","questionId":"${questionId}","rowIds":["r1","r2"],` +
        `"figures":[{"name":"jobs","value":{"value":2,"label":"counted"}}],"budgetLimit":50000}`,
    );
  });
});
