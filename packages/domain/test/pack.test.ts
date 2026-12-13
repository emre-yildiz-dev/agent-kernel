import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { Schema } from "effect";
import * as decodeModule from "../src/decode.js";
import * as errors from "../src/errors.js";
import type { eventOf, runEndedOf } from "../src/events/index.js";
import * as events from "../src/events/index.js";
import * as ids from "../src/ids.js";
import type { jobOf } from "../src/messages/in/index.js";
import * as messages from "../src/messages/in/index.js";
import * as numbers from "../src/numbers.js";
import * as pack from "../src/pack.js";
import { type DomainPack, makeDomainPack, type outcomeOf } from "../src/pack.js";
import * as proposals from "../src/proposals.js";
import * as query from "../src/query.js";
import * as vocabulary from "../src/vocabulary.js";
import { otherPack, testPack } from "./fixtures/testPack.js";

describe("the pack interface (REQ-364)", () => {
  it("takes two packs with different Schemas", () => {
    expect(testPack.outcomes).toEqual(["yes", "no"]);
    expect(otherPack.outcomes).toEqual(["grant", "deny", "defer"]);
    const packs: ReadonlyArray<DomainPack> = [testPack, otherPack];
    expect(packs.map((p) => p.name)).toEqual(["stub", "other"]);
  });

  it("refuses a pack that lacks a member (type level)", () => {
    const { countedError, ...withoutCountedError } = testPack;
    // Positive control: every member present.
    const complete: DomainPack<typeof testPack.schemas, "yes" | "no"> = { ...withoutCountedError, countedError };
    // @ts-expect-error `countedError` is missing
    const incomplete: DomainPack<typeof testPack.schemas, "yes" | "no"> = { ...withoutCountedError };
    const { decision: _decision, ...schemasWithoutDecision } = testPack.schemas;
    // Positive control: the same call with the full Schemas.
    makeDomainPack({ ...testPack, schemas: testPack.schemas });
    // @ts-expect-error the Schemas lack `decision`
    makeDomainPack({ ...testPack, schemas: schemasWithoutDecision });
    expect(complete.name).toBe(incomplete.name);
  });

  it("refuses a decision proposal without an outcome (type level)", () => {
    const { decision } = testPack.schemas;
    // Positive control: the pack's own decision identity.
    makeDomainPack({ ...testPack, schemas: { ...testPack.schemas, decision } });
    makeDomainPack({
      ...testPack,
      // @ts-expect-error the decision proposal names no outcome
      schemas: { ...testPack.schemas, decision: { ...decision, proposal: testPack.schemas.extraction.proposal } },
    });
  });

  it("refuses a decision proposal whose outcome is not one of the pack's outcomes (type level)", () => {
    const { decision } = testPack.schemas;
    const proposalWith = <O extends Schema.Top>(outcome: O) =>
      Schema.Struct({ outcome, reason: Schema.NonEmptyString, confidence: Schema.Number });
    // Positive control: a proposal whose outcomes are the pack's own.
    makeDomainPack({
      ...testPack,
      schemas: {
        ...testPack.schemas,
        decision: { ...decision, proposal: proposalWith(Schema.Literals(["yes", "no"])) },
      },
    });
    makeDomainPack({
      ...testPack,
      schemas: {
        ...testPack.schemas,
        // @ts-expect-error the decision proposal may propose "maybe", which is not an outcome of the pack
        decision: { ...decision, proposal: proposalWith(Schema.Literals(["yes", "maybe"])) },
      },
    });
  });

  it("keeps the pack's types through the constructors", () => {
    expectTypeOf<ReturnType<typeof outcomeOf<typeof testPack>>["Type"]>().toEqualTypeOf<"yes" | "no">();
    expectTypeOf<ReturnType<typeof jobOf<typeof testPack>>["Type"]["item"]>().toEqualTypeOf<{
      readonly image: Uint8Array<ArrayBufferLike>;
    }>();
    type AnyEvent = ReturnType<typeof eventOf<typeof testPack>>["Type"];
    expectTypeOf<Extract<AnyEvent, { _tag: "DecisionIssued" }>["outcome"]>().toEqualTypeOf<"yes" | "no">();
    expectTypeOf<Extract<AnyEvent, { _tag: "JobReceived" }>["item"]["imageId"]>().toEqualTypeOf<ids.ImageId>();
    type Ending = ReturnType<typeof runEndedOf<typeof testPack>>["Type"]["ending"];
    type Proposal = Extract<Ending, { _tag: "Proposed" }>["proposal"];
    expectTypeOf<Extract<Proposal, { outcome: unknown }>["outcome"]>().toEqualTypeOf<"yes" | "no">();
  });
});

/**
 * Words specific to the first domain pack. A source token matches a word or one of its inflections (s, es, ed, ing,
 * ance, ion, ation); tokens are whole words, so `abandoned` does not match `band`.
 */
const PACK_WORDS = [
  "accept",
  "reject",
  "receipt",
  "clause",
  "band",
  "extractor",
  "decider",
  "merchant",
  "amount",
  "currency",
];
/** Words the architecture's conventions do not use (INV-21). */
const UNUSED_WORDS = ["tier", "router"];
const INFLECTIONS = ["", "s", "es", "ed", "ing", "ance", "ances", "ion", "ions", "ation"];
const BANNED = new Set([...PACK_WORDS, ...UNUSED_WORDS].flatMap((word) => INFLECTIONS.map((ending) => word + ending)));

/** Splits text into lower-case word tokens, breaking camelCase and PascalCase. */
const tokens = (text: string): ReadonlyArray<string> =>
  text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z]+/)
    .filter((token) => token.length > 0)
    .map((token) => token.toLowerCase());

const hits = (text: string): ReadonlyArray<string> => tokens(text).filter((token) => BANNED.has(token));

const SRC = resolve(import.meta.dirname, "../src");
const sourceFiles = (dir: string): ReadonlyArray<string> =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? sourceFiles(join(dir, entry.name)) : [join(dir, entry.name)],
  );

describe("nothing of the first pack in domain (REQ-366)", () => {
  it("tokenizes as the scan expects (control)", () => {
    expect(hits("const acceptedReceiptAmount = 1")).toEqual(["accepted", "receipt", "amount"]);
    expect(hits("DistillationAbandoned otherOutcome")).toEqual([]);
    expect(hits("rejection rejections")).toEqual(["rejection", "rejections"]);
    expect(hits("WrongAcceptance")).toEqual(["acceptance"]);
  });

  it("finds no such word in the source of src/", () => {
    const found = sourceFiles(SRC).flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line, index) => hits(line).map((word) => `${relative(SRC, file)}:${index + 1}: "${word}"`)),
    );
    expect(found).toEqual([]);
  });

  it("finds no such word in an export name", () => {
    const modules = { decodeModule, errors, events, ids, messages, numbers, pack, proposals, query, vocabulary };
    const found = Object.entries(modules).flatMap(([module, exports]) =>
      Object.keys(exports).flatMap((name) => hits(name).map((word) => `${module}.${name}: "${word}"`)),
    );
    expect(found).toEqual([]);
  });

  it("scans every source file", () => {
    const files = sourceFiles(SRC).map((file) => relative(SRC, file));
    expect(files).toEqual(expect.arrayContaining(["pack.ts", "events/walk.ts", "messages/in/job.ts"]));
  });
});
