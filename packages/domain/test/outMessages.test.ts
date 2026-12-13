import { describe, expect, it } from "@effect/vitest";
import { apiOf as apiOfViaSubpath } from "@kernel/domain/api/api";
import { UpdateNotice as UpdateNoticeViaSubpath } from "@kernel/domain/messages/out/exports/updates";
import { outMessageOf as outMessageOfViaSubpath } from "@kernel/domain/messages/out/index";
import { Exit, Schema } from "effect";
import { apiOf } from "../src/api/api.js";
import { decisionOf } from "../src/messages/out/decision.js";
import { recordExportOf, recordExportsOf } from "../src/messages/out/exports/index.js";
import {
  ArchivedPrecedent,
  handedInputOf,
  MemoryPrecedent,
  MemoryProposal,
  memoryExportOf,
  PendingMerge,
} from "../src/messages/out/exports/memory.js";
import { UpdateNotice } from "../src/messages/out/exports/updates.js";
import { HandOff } from "../src/messages/out/handOff.js";
import { outMessageOf } from "../src/messages/out/index.js";
import { decision, exportSamples, handOff, invalidExportSamples } from "./fixtures/exportSamples.js";
import { testPack } from "./fixtures/testPack.js";
import { UUID7 } from "./helpers.js";

/** Decodes from the JSON form, then encodes back: true when both succeed and the JSON round-trips. */
const roundTrips = (schema: Schema.Top, input: unknown): boolean => {
  const codec = Schema.toCodecJson(schema as Schema.Codec<unknown, unknown>);
  const decoded = Schema.decodeUnknownExit(codec)(input);
  if (!Exit.isSuccess(decoded)) return false;
  const encoded = Schema.encodeUnknownExit(codec)(decoded.value);
  return Exit.isSuccess(encoded) && JSON.stringify(encoded.value) === JSON.stringify(input);
};

const decodesJson = (schema: Schema.Top, input: unknown): boolean =>
  Exit.isSuccess(Schema.decodeUnknownExit(Schema.toCodecJson(schema as Schema.Codec<unknown, unknown>))(input));

const tagOf = (schema: Schema.Top): string =>
  (schema as unknown as { readonly fields: { readonly _tag: { readonly schema: { readonly literal: string } } } })
    .fields._tag.schema.literal;

describe("the three out messages (REQ-019)", () => {
  it("Decision: valid decodes and encodes; invalid fails", () => {
    const schema = decisionOf(testPack);
    expect(roundTrips(schema, decision)).toBe(true);
    expect(decodesJson(schema, { ...decision, outcome: "grant" })).toBe(false);
    expect(decodesJson(schema, { ...decision, provisional: false })).toBe(false);
    expect(decodesJson(schema, { ...decision, reason: "" })).toBe(false);
  });

  it("HandOff: valid decodes and encodes; invalid fails", () => {
    expect(roundTrips(HandOff, handOff)).toBe(true);
    expect(decodesJson(HandOff, { _tag: "HandOff", jobId: "x" })).toBe(false);
    expect(decodesJson(HandOff, { _tag: "HandOff" })).toBe(false);
  });

  it("HandOff names the job only, and memory's proposals name no job (AD-16: finance reads both)", () => {
    expect(Object.keys(HandOff.fields).sort()).toEqual(["_tag", "jobId"]);
    expect(Object.keys(MemoryProposal.fields)).not.toContain("jobId");
    expect(Object.keys(PendingMerge.fields)).not.toContain("jobId");
  });

  it("memory (story 58): closed at every level, a review on each precedent, the handed input typed from the pack", () => {
    const memory = exportSamples.memory as Record<string, unknown> & {
      readonly precedents: ReadonlyArray<Record<string, unknown>>;
    };
    const schema = memoryExportOf(testPack);
    const encodes = (value: unknown) =>
      Exit.isSuccess(Schema.encodeUnknownExit(Schema.toCodecJson(schema))(value as never));
    const decoded = Schema.decodeUnknownExit(Schema.toCodecJson(schema))(memory);
    if (!Exit.isSuccess(decoded)) throw new Error("the memory sample does not decode");
    expect(encodes(decoded.value)).toBe(true);
    // An unnamed key is refused on the export, on a precedent and on its review.
    expect(encodes({ ...decoded.value, stratum: "golden" })).toBe(false);
    const [precedent] = decoded.value.precedents;
    expect(encodes({ ...decoded.value, precedents: [{ ...precedent, jobId: UUID7 }] })).toBe(false);
    expect(
      encodes({ ...decoded.value, precedents: [{ ...precedent, review: { ...precedent?.review, approve: true } }] }),
    ).toBe(false);
    // A precedent without its review does not decode.
    const { review: _review, ...bare } = memory.precedents[0] ?? {};
    expect(decodesJson(schema, { ...memory, precedents: [bare] })).toBe(false);
    expect(Object.keys(MemoryPrecedent.fields)).toContain("review");
    expect(Object.keys(ArchivedPrecedent.fields)).toEqual(expect.arrayContaining(["mergeId", "memoryVersionId"]));
    // The handed input is read under the identity it names: a distiller's input under the pack's decider is refused.
    const handed = handedInputOf(testPack);
    expect(decodesJson(handed, memory.handedInput)).toBe(true);
    const decider = testPack.schemas.decision.name;
    expect(decodesJson(handed, { identity: decider, input: (memory.handedInput as { input: unknown }).input })).toBe(
      false,
    );
    // The key is optional: finance's export has none.
    const { handedInput: _handed, ...financeView } = memory;
    expect(roundTrips(schema, financeView)).toBe(true);
  });

  it("trace entries never carry the question purpose (AD-21 rule 8)", () => {
    const trace = exportSamples.trace as { readonly entries: ReadonlyArray<Record<string, unknown>> };
    const [entry] = trace.entries;
    const schema = recordExportsOf(testPack)[1];
    expect(decodesJson(schema, { ...trace, entries: [{ ...entry, purpose: "replay" }] })).toBe(true);
    expect(decodesJson(schema, { ...trace, entries: [{ ...entry, purpose: "question" }] })).toBe(false);
  });

  it("holds twelve exports, one per name, each tagged with its name", () => {
    const tags = recordExportsOf(testPack).map(tagOf);
    expect(tags).toEqual([
      "jobs",
      "trace",
      "financeQueue",
      "energy",
      "cost",
      "evals",
      "settingsLog",
      "memory",
      "drill",
      "session",
      "updates",
      "answer",
    ]);
    expect(Object.keys(exportSamples).sort()).toEqual([...tags].sort());
  });

  it.each(Object.keys(exportSamples))("RecordExport %s: valid decodes and encodes; invalid fails", (tag) => {
    const schema = recordExportsOf(testPack).find((s) => tagOf(s) === tag);
    if (schema === undefined) throw new Error(tag);
    expect(roundTrips(schema, exportSamples[tag]), `${tag} valid`).toBe(true);
    expect(roundTrips(recordExportOf(testPack), exportSamples[tag]), `${tag} through the union`).toBe(true);
    expect(decodesJson(schema, invalidExportSamples[tag]), `${tag} invalid`).toBe(false);
    expect(decodesJson(recordExportOf(testPack), invalidExportSamples[tag]), `${tag} invalid, union`).toBe(false);
  });

  it("settingsLog: an empty whoName or confirmerName alone is refused (story 62)", () => {
    const schema = recordExportsOf(testPack).find((s) => tagOf(s) === "settingsLog");
    if (schema === undefined) throw new Error("settingsLog");
    const valid = exportSamples.settingsLog as { readonly changes: ReadonlyArray<object> };
    const withChange = (change: object) => ({ ...valid, changes: [change] });
    const [, named] = valid.changes;
    expect(decodesJson(schema, withChange({ ...named }))).toBe(true);
    expect(decodesJson(schema, withChange({ ...named, whoName: "" }))).toBe(false);
    expect(decodesJson(schema, withChange({ ...named, confirmerName: "" }))).toBe(false);
  });

  it("the out-message union takes all three and refuses an in message", () => {
    const schema = outMessageOf(testPack);
    expect(roundTrips(schema, decision)).toBe(true);
    expect(roundTrips(schema, handOff)).toBe(true);
    expect(roundTrips(schema, exportSamples.session)).toBe(true);
    expect(decodesJson(schema, { _tag: "Question", text: "Why?" })).toBe(false);
    expect(decodesJson(schema, { _tag: "Decision", jobId: UUID7 })).toBe(false);
  });
});

describe("subpath imports of story 18's modules", () => {
  it("resolve without index.ts", () => {
    expect(apiOfViaSubpath).toBe(apiOf);
    expect(UpdateNoticeViaSubpath).toBe(UpdateNotice);
    expect(outMessageOfViaSubpath).toBe(outMessageOf);
  });
});
