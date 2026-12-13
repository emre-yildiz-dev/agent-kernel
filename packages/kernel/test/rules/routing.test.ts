import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { Kind } from "@kernel/domain/vocabulary";
import { chooseLevel, type LevelChoice, RoutingInput } from "@kernel/kernel/rules/routing";
import { Exit, Schema, type SchemaAST } from "effect";

const kind = Kind.make("kind-a");

/** Every property name in a Schema's AST: fields, members, elements, type parameters and encoding links. */
const propertyNames = (ast: SchemaAST.AST, seen: Set<SchemaAST.AST> = new Set()): ReadonlyArray<string> => {
  if (seen.has(ast)) return [];
  seen.add(ast);
  const inEncoding = (ast.encoding ?? []).flatMap((link) => propertyNames(link.to, seen));
  switch (ast._tag) {
    case "Declaration":
      return [...ast.typeParameters.flatMap((parameter) => propertyNames(parameter, seen)), ...inEncoding];
    case "Objects":
      return [
        ...ast.propertySignatures.flatMap((property) => [String(property.name), ...propertyNames(property.type, seen)]),
        ...ast.indexSignatures.flatMap((index) => [
          ...propertyNames(index.parameter, seen),
          ...propertyNames(index.type, seen),
        ]),
        ...inEncoding,
      ];
    case "Union":
      return [...ast.types.flatMap((member) => propertyNames(member, seen)), ...inEncoding];
    case "Arrays":
      return [...[...ast.elements, ...ast.rest].flatMap((element) => propertyNames(element, seen)), ...inEncoding];
    case "Suspend":
      return [...propertyNames(ast.thunk(), seen), ...inEncoding];
    default:
      return inEncoding;
  }
};

describe("the routing input has no confidence (REQ-071)", () => {
  it("names kind, earned and triggers, and no confidence at any depth", () => {
    const names = propertyNames(RoutingInput.ast);
    expect(names).toEqual(expect.arrayContaining(["kind", "earned", "triggers"]));
    expect(names).not.toContain("confidence");
  });

  it("finds a confidence field when one is there (control)", () => {
    const withConfidence = Schema.Struct({ nested: Schema.Array(Schema.Struct({ confidence: Schema.Number })) });
    expect(propertyNames(withConfidence.ast)).toContain("confidence");
  });

  it("has no confidence key in its type", () => {
    expectTypeOf<RoutingInput>().toEqualTypeOf<{
      readonly kind?: Kind;
      readonly earned: boolean;
      readonly triggers: ReadonlyArray<string>;
    }>();
    expectTypeOf<"confidence" extends keyof RoutingInput ? true : false>().toEqualTypeOf<false>();
  });

  it("decodes with or without a kind, and refuses an empty trigger name", () => {
    expect(Exit.isSuccess(Schema.decodeUnknownExit(RoutingInput)({ kind: "k", earned: true, triggers: [] }))).toBe(
      true,
    );
    expect(Exit.isSuccess(Schema.decodeUnknownExit(RoutingInput)({ earned: false, triggers: ["t"] }))).toBe(true);
    expect(Exit.isSuccess(Schema.decodeUnknownExit(RoutingInput)({ earned: false, triggers: [""] }))).toBe(false);
  });
});

describe("chooseLevel", () => {
  it("returns a level, never a model id", () => {
    expectTypeOf(chooseLevel).returns.toEqualTypeOf<LevelChoice>();
    expectTypeOf<LevelChoice["level"]>().toEqualTypeOf<"student" | "teacher">();
  });

  it("not earned, no trigger: teacher with a shadow (REQ-073)", () => {
    expect(chooseLevel({ kind, earned: false, triggers: [] })).toEqual({
      level: "teacher",
      earned: false,
      triggers: [],
      shadow: true,
    });
  });

  it("not earned, a trigger fired: teacher with a shadow, the trigger named (REQ-073)", () => {
    expect(chooseLevel({ kind, earned: false, triggers: ["t"] })).toEqual({
      level: "teacher",
      earned: false,
      triggers: ["t"],
      shadow: true,
    });
  });

  it("earned, no trigger: student, no shadow (REQ-074)", () => {
    expect(chooseLevel({ kind, earned: true, triggers: [] })).toEqual({
      level: "student",
      earned: true,
      triggers: [],
      shadow: false,
    });
  });

  it("earned, one trigger fired: teacher, no shadow, the trigger named (REQ-381)", () => {
    expect(chooseLevel({ kind, earned: true, triggers: ["trigger-a"] })).toEqual({
      level: "teacher",
      earned: true,
      triggers: ["trigger-a"],
      shadow: false,
    });
  });

  it("no kind: teacher, no shadow, not earned, triggers as given (REQ-075)", () => {
    expect(chooseLevel({ earned: false, triggers: [] })).toEqual({
      level: "teacher",
      earned: false,
      triggers: [],
      shadow: false,
    });
    expect(chooseLevel({ earned: false, triggers: ["trigger-a", "trigger-b"] })).toEqual({
      level: "teacher",
      earned: false,
      triggers: ["trigger-a", "trigger-b"],
      shadow: false,
    });
  });

  it("no kind but earned true: teacher, not earned, no shadow (REQ-075)", () => {
    expect(chooseLevel({ earned: true, triggers: [] })).toEqual({
      level: "teacher",
      earned: false,
      triggers: [],
      shadow: false,
    });
  });

  it("chooses the student in exactly one cell of the full table", () => {
    const cells: Array<{ readonly input: RoutingInput; readonly choice: LevelChoice }> = [];
    for (const hasKind of [true, false]) {
      for (const earned of [true, false]) {
        for (const triggers of [[], ["trigger-a"]]) {
          const input: RoutingInput = hasKind ? { kind, earned, triggers } : { earned, triggers };
          const choice = chooseLevel(input);
          cells.push({ input, choice });
          expect(choice.triggers).toEqual(triggers);
          expect(choice.earned).toBe(hasKind && earned);
          expect(choice.shadow).toBe(hasKind && !earned);
        }
      }
    }
    const students = cells.filter((cell) => cell.choice.level === "student");
    expect(students).toHaveLength(1);
    expect(students[0]?.input).toEqual({ kind, earned: true, triggers: [] });
  });

  it("copies the triggers: the input is neither changed nor shared", () => {
    const triggers = ["trigger-a", "trigger-b"];
    const choice = chooseLevel({ kind, earned: true, triggers });
    expect(choice.triggers).not.toBe(triggers);
    expect(choice.triggers).toEqual(["trigger-a", "trigger-b"]);
    expect(triggers).toEqual(["trigger-a", "trigger-b"]);
  });
});
