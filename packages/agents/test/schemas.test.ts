import { describe, expect, it } from "@effect/vitest";
import { strict } from "@kernel/domain/decode";
import { DistillerProposal, Interpretation } from "@kernel/domain/proposals";
import { PlannedQuery } from "@kernel/domain/query";
import { Schema } from "effect";
import * as interpreting from "../src/analyst/interpreting.js";
import * as planning from "../src/analyst/planning.js";
import * as distiller from "../src/distiller.js";
import * as reviewer from "../src/reviewer.js";
import { distillerInput, interpretingInput, planningInput } from "./fixtures.js";

type Ast = Schema.Top["ast"];

/** Every property name in a Schema's AST: fields, members, elements, type parameters, encodings. */
const keysOf = (ast: Ast, seen: Set<Ast> = new Set()): ReadonlyArray<string> => {
  if (seen.has(ast)) return [];
  seen.add(ast);
  const inEncoding = (ast.encoding ?? []).flatMap((link) => keysOf(link.to, seen));
  switch (ast._tag) {
    case "Declaration":
      return [...ast.typeParameters.flatMap((p) => keysOf(p, seen)), ...inEncoding];
    case "Objects":
      return [
        ...ast.propertySignatures.flatMap((p) => [String(p.name), ...keysOf(p.type, seen)]),
        ...ast.indexSignatures.flatMap((i) => [...keysOf(i.parameter, seen), ...keysOf(i.type, seen)]),
        ...inEncoding,
      ];
    case "Union":
      return [...ast.types.flatMap((m) => keysOf(m, seen)), ...inEncoding];
    case "Arrays":
      return [...[...ast.elements, ...ast.rest].flatMap((e) => keysOf(e, seen)), ...inEncoding];
    case "Suspend":
      return [...keysOf(ast.thunk(), seen), ...inEncoding];
    default:
      return inEncoding;
  }
};

const inputs = [
  ["distiller", distiller.Input],
  ["planning", planning.Input],
  ["interpreting", interpreting.Input],
] as const;

describe("each input holds the run's limit, never its spend (REQ-063)", () => {
  it("finds the walk's keys (control)", () => {
    expect(keysOf(distiller.Input.ast)).toEqual(
      expect.arrayContaining(["kind", "precedents", "precedentId", "policyRef", "ruling", "budgetLimit"]),
    );
    expect(keysOf(interpreting.Input.ast)).toEqual(expect.arrayContaining(["rowId", "values", "label"]));
  });

  it("holds budgetLimit at the top level", () => {
    for (const [name, schema] of inputs) expect(Object.keys(schema.fields), name).toContain("budgetLimit");
  });

  it("holds no key that names spend anywhere", () => {
    for (const [name, schema] of inputs) {
      const spend = keysOf(schema.ast).filter((key) => /spend|cost|usage|token|microUsd/i.test(key));
      expect(spend, name).toEqual([]);
    }
  });
});

describe("the analyst's inputs hold exactly their content (REQ-301, REQ-357)", () => {
  it("names exactly the listed keys", () => {
    expect(Object.keys(distiller.Input.fields)).toEqual(["kind", "precedents", "budgetLimit"]);
    expect(Object.keys(planning.Input.fields)).toEqual(["_tag", "question", "catalogue", "budgetLimit"]);
    expect(Object.keys(interpreting.Input.fields)).toEqual(["_tag", "question", "rows", "figures", "budgetLimit"]);
  });

  it("decodes the fixtures strictly", () => {
    expect(Schema.decodeUnknownSync(distiller.Input, strict)(distillerInput)).toEqual(distillerInput);
    expect(Schema.decodeUnknownSync(planning.Input, strict)(planningInput)).toEqual(planningInput);
    expect(Schema.decodeUnknownSync(interpreting.Input, strict)(interpretingInput)).toEqual(interpretingInput);
  });

  it("refuses a planning input with rows, a reason or earlier turns", () => {
    for (const [key, value] of [
      ["rows", [{ rowId: "row-1", values: {} }]],
      ["reason", "over the limit"],
      ["earlierTurns", [{ question: "before", answer: "then" }]],
    ] as const) {
      expect(() => Schema.decodeUnknownSync(planning.Input, strict)({ ...planningInput, [key]: value }), key).toThrow();
    }
  });

  it("refuses an interpreting input with a setting or an earlier answer", () => {
    for (const [key, value] of [
      ["setting", { name: "rowCap", value: 50 }],
      ["earlierAnswer", "One receipt was rejected."],
    ] as const) {
      expect(
        () => Schema.decodeUnknownSync(interpreting.Input, strict)({ ...interpretingInput, [key]: value }),
        key,
      ).toThrow();
    }
  });

  it("refuses a planning input with no catalogue entry", () => {
    expect(() => Schema.decodeUnknownSync(planning.Input, strict)({ ...planningInput, catalogue: [] })).toThrow();
  });
});

describe("the outputs are domain's proposals", () => {
  it("re-exports DistillerProposal, PlannedQuery and Interpretation", () => {
    expect(distiller.Proposal).toBe(DistillerProposal);
    expect(planning.Proposal).toBe(PlannedQuery);
    expect(interpreting.Proposal).toBe(Interpretation);
  });
});

describe("the reviewer is named only (REQ-060)", () => {
  it("exports its name and nothing else", () => {
    expect(Object.keys(reviewer)).toEqual(["identity"]);
    expect(reviewer.identity).toBe("reviewer");
  });
});
