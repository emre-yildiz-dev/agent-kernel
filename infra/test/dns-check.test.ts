/**
 * REQ-506: a name never answers two addresses. The check reads a stubbed Cloudflare zone through a stub HTTP client:
 * no network, no token, no environment variable.
 */
import { describe, expect, test } from "bun:test";
import { fromApiToken } from "@distilled.cloud/cloudflare/Credentials";
import { none as noRetry } from "@distilled.cloud/cloudflare/Retry";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import {
  conflictingRecords,
  parseIpv6,
  refuseSecondRecord,
  SecondRecordRefused,
  sameAddress,
  ZoneUnreadable,
} from "../src/dns-check.ts";

const ZONE_ID = "023e105f4ecef8ad9ca31a8372d0c353";
const BASE_URL = "https://cloudflare.stub.invalid/client/v4";
const KERNEL = "kernel.techmr.org";
const LIVE = "live.kernel.techmr.org";
const IPV4 = "203.0.113.4";
const HOST = "2a01:4f9:c012:abcd::1";
const DECLARED = { names: [KERNEL, LIVE], ipv4: IPV4, hostAddress: HOST };

interface StubRecord {
  readonly name: string;
  readonly type: string;
  readonly content: string;
}

const APPLIED: ReadonlyArray<StubRecord> = [
  { name: KERNEL, type: "A", content: IPV4 },
  { name: KERNEL, type: "AAAA", content: HOST },
  { name: LIVE, type: "A", content: IPV4 },
  { name: LIVE, type: "AAAA", content: HOST },
];

const asCloudflare = (record: StubRecord, index: number) => ({
  id: `0000000000000000000000000000000${index}`.slice(-32),
  zone_id: ZONE_ID,
  zone_name: "techmr.org",
  name: record.name,
  type: record.type,
  content: record.content,
  proxiable: true,
  proxied: false,
  ttl: 1,
  settings: {},
  meta: {},
  comment: null,
  tags: [],
  created_on: "2026-12-12T00:00:00.000000Z",
  modified_on: "2026-12-12T00:00:00.000000Z",
});

/** A zone behind a stub client: it answers the record listing, filtered as Cloudflare filters it, and logs every request. */
const stubZone = (records: ReadonlyArray<StubRecord>, failWith?: number | "throw") => {
  const seen: Array<{ method: string; url: string }> = [];
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      seen.push({ method: request.method, url: url.toString() });
      const json = (status: number, body: unknown) =>
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
        );
      if (failWith === "throw") throw new Error("stub client broke");
      if (failWith !== undefined) {
        return json(failWith, {
          success: false,
          errors: [{ code: failWith === 403 ? 9109 : 10000, message: "stubbed failure" }],
          messages: [],
          result: null,
        });
      }
      if (request.method !== "GET" || url.pathname !== `/client/v4/zones/${ZONE_ID}/dns_records`) {
        return json(404, { success: false, errors: [{ code: 7003, message: "no route" }], messages: [], result: null });
      }
      const name = url.searchParams.get("name.exact");
      const type = url.searchParams.get("type");
      const page = Number(url.searchParams.get("page") ?? "1");
      const matching = records.filter((r) => (name === null || r.name === name) && (type === null || r.type === type));
      const result = page === 1 ? matching.map(asCloudflare) : [];
      return json(200, {
        success: true,
        errors: [],
        messages: [],
        result,
        result_info: { page, per_page: 100, count: result.length, total_count: matching.length, total_pages: 1 },
      });
    }),
  );
  const layer = Layer.mergeAll(
    Layer.succeed(HttpClient.HttpClient, client),
    fromApiToken({ apiToken: Redacted.make("dummy-token-not-real"), apiBaseUrl: BASE_URL }),
  );
  return { seen, layer };
};

const run = (records: ReadonlyArray<StubRecord>, failWith?: number | "throw") => {
  const zone = stubZone(records, failWith);
  return Effect.runPromiseExit(
    refuseSecondRecord(ZONE_ID, DECLARED).pipe(noRetry, Effect.provide(zone.layer)),
  ).then((result) => ({ exit: result, seen: zone.seen }));
};

const defectOf = (exit: Exit.Exit<unknown, unknown>): unknown => {
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) return undefined;
  const defects = exit.cause.reasons.filter(Cause.isDieReason).map((reason) => reason.defect);
  expect(defects.length).toBe(1);
  return defects[0];
};

describe("address comparison", () => {
  test("REQ-506: IPv6 in another textual form is the same address", () => {
    expect(parseIpv6("2a01:04f9:c012:abcd:0:0:0:1")).toBe(parseIpv6(HOST));
    expect(sameAddress("AAAA", "2A01:4F9:C012:ABCD:0000::0001", HOST)).toBe(true);
    expect(sameAddress("AAAA", "2a01:4f9:c012:abcd::2", HOST)).toBe(false);
  });

  test("REQ-506: text that does not parse is never the same address", () => {
    expect(sameAddress("A", "203.0.113.04x", IPV4)).toBe(false);
    expect(sameAddress("AAAA", "2a01::4f9::1", HOST)).toBe(false);
    expect(sameAddress("AAAA", IPV4, HOST)).toBe(false);
  });

  test("REQ-506: an A is compared with the IPv4 only, an AAAA with the host address only", () => {
    expect(conflictingRecords(APPLIED, DECLARED)).toEqual([]);
    expect(conflictingRecords([{ name: `${KERNEL}.`, type: "A", content: "198.51.100.7" }], DECLARED)).toHaveLength(1);
    expect(conflictingRecords([{ name: "other.techmr.org", type: "A", content: "198.51.100.7" }], DECLARED)).toEqual(
      [],
    );
    expect(conflictingRecords([{ name: KERNEL, type: "TXT", content: "anything" }], DECLARED)).toEqual([]);
  });
});

describe("refuseSecondRecord on a stubbed zone", () => {
  test("REQ-506: a stale A at kernel is refused and named, after GET requests only", async () => {
    const { exit, seen } = await run([{ name: KERNEL, type: "A", content: "198.51.100.7" }]);
    const defect = defectOf(exit);
    expect(defect).toBeInstanceOf(SecondRecordRefused);
    const message = (defect as SecondRecordRefused).message;
    expect(message).toContain(KERNEL);
    expect(message).toContain(" A ");
    expect(message).toContain("198.51.100.7");
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((request) => request.method === "GET")).toBe(true);
  });

  test("REQ-506: the four records as applied pass, and the declared addresses come back unchanged", async () => {
    const { exit, seen } = await run(APPLIED);
    expect(exit).toEqual(Exit.succeed({ ipv4: IPV4, hostAddress: HOST }));
    expect(seen).toHaveLength(4);
    expect(seen.map((request) => new URL(request.url).searchParams.get("type")).sort()).toEqual(["A", "A", "AAAA", "AAAA"]);
    expect(seen.every((request) => new URL(request.url).searchParams.has("name.exact"))).toBe(true);
    expect(seen.every((request) => request.method === "GET")).toBe(true);
  });

  test("REQ-506: an A and an AAAA of this stack at one name do not refuse each other", async () => {
    const { exit } = await run(APPLIED.filter((r) => r.name === KERNEL));
    expect(exit).toEqual(Exit.succeed({ ipv4: IPV4, hostAddress: HOST }));
  });

  test("REQ-506: an AAAA in another textual form passes", async () => {
    const { exit } = await run([{ name: KERNEL, type: "AAAA", content: "2a01:04f9:c012:abcd:0:0:0:1" }]);
    expect(exit).toEqual(Exit.succeed({ ipv4: IPV4, hostAddress: HOST }));
  });

  test("REQ-506: a stale AAAA at live.kernel is refused and named", async () => {
    const { exit, seen } = await run([...APPLIED, { name: LIVE, type: "AAAA", content: "2a01:4f9:c012:abcd::2" }]);
    const defect = defectOf(exit);
    expect(defect).toBeInstanceOf(SecondRecordRefused);
    const message = (defect as SecondRecordRefused).message;
    expect(message).toContain(LIVE);
    expect(message).toContain("AAAA");
    expect(message).toContain("2a01:4f9:c012:abcd::2");
    expect(seen.every((request) => request.method === "GET")).toBe(true);
  });

  test.each([403, 500])("REQ-506: a listing that fails with %d is a refusal (fail closed)", async (status) => {
    const { exit, seen } = await run(APPLIED, status);
    const defect = defectOf(exit);
    expect(defect).toBeInstanceOf(ZoneUnreadable);
    expect((defect as ZoneUnreadable).message).toContain("could not be read");
    expect(seen.every((request) => request.method === "GET")).toBe(true);
  });

  test("REQ-506: a listing that dies (the client throws) is a refusal (fail closed)", async () => {
    const { exit, seen } = await run(APPLIED, "throw");
    const defect = defectOf(exit);
    expect(defect).toBeInstanceOf(ZoneUnreadable);
    expect((defect as ZoneUnreadable).message).toContain("could not be read");
    expect(seen.length).toBeGreaterThan(0);
  });

  test("REQ-506: an empty zone passes", async () => {
    const { exit } = await run([]);
    expect(exit).toEqual(Exit.succeed({ ipv4: IPV4, hostAddress: HOST }));
  });
});
