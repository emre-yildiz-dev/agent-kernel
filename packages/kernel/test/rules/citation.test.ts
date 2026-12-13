/**
 * The citation check of an answer (story 68, REQ-310): the interpretation is kept only when every row id it cites is
 * among the rows; otherwise the text is dropped.
 */
import { describe, expect, it } from "@effect/vitest";
import type { ModelInterpretation } from "@kernel/domain/messages/out/exports/answer";
import { citesOnlyRows, keepInterpretation } from "@kernel/kernel/rules/citation";
import { Schema } from "effect";

const rows = [{ rowId: "a" }, { rowId: "b" }, { rowId: "c" }];

const interpretation = (...citedRowIds: ReadonlyArray<string>): ModelInterpretation => ({
  _tag: "ModelInterpretation",
  text: "Two of your receipts were accepted.",
  citedRowIds,
});

const Ids = Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(3)));

describe("citesOnlyRows", () => {
  it("is true when every cited id is a row id, and for no citation", () => {
    expect(citesOnlyRows(["a", "c"], ["a", "b", "c"])).toBe(true);
    expect(citesOnlyRows([], ["a"])).toBe(true);
    expect(citesOnlyRows([], [])).toBe(true);
  });

  it("is false when one cited id is not a row id", () => {
    expect(citesOnlyRows(["a", "z"], ["a", "b", "c"])).toBe(false);
    expect(citesOnlyRows(["a"], [])).toBe(false);
  });

  it.prop("any subset of the row ids passes", [Ids, Ids], ([rowIds, picks]) => {
    const cited = rowIds.length === 0 ? [] : picks.map((_, i) => rowIds[i % rowIds.length] as string);
    expect(citesOnlyRows(cited, rowIds)).toBe(true);
  });

  it.prop("an id that is no row id fails, wherever it is cited", [Ids, Ids], ([rowIds, cited]) => {
    const stranger = `${rowIds.join("")}#`;
    expect(citesOnlyRows([...cited.filter((id) => rowIds.includes(id)), stranger], rowIds)).toBe(false);
    expect(citesOnlyRows(cited, rowIds)).toBe(cited.every((id) => rowIds.includes(id)));
  });
});

describe("keepInterpretation (REQ-310)", () => {
  it("keeps an interpretation that cites only the rows", () => {
    const kept = interpretation("a", "b");
    expect(keepInterpretation(rows, kept)).toBe(kept);
  });

  it("drops an interpretation that cites an id not among the rows", () => {
    expect(keepInterpretation(rows, interpretation("a", "not-a-row"))).toBeUndefined();
    expect(keepInterpretation([], interpretation("a"))).toBeUndefined();
  });

  it("answers undefined when there is no interpretation", () => {
    expect(keepInterpretation(rows, undefined)).toBeUndefined();
  });
});
