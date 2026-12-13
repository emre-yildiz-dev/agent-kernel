import { describe, expect, test } from "bun:test";
import { hostAddressOf, parseStackOutput } from "../src/outputs.ts";

describe("hostAddressOf", () => {
  test("REQ-501: a /64 gives the host address <prefix>::1", () => {
    expect(hostAddressOf("2a01:4f9:c012:abcd::/64")).toBe("2a01:4f9:c012:abcd::1");
  });

  test.each(["2a01:4f9:c012:abcd::1", "2a01:4f9:c012:abcd::/56", "2a01:4f9:c012:abcd:1::/64", "", "203.0.113.4/32"])(
    "REQ-501: '%s' is refused",
    (network) => {
      expect(() => hostAddressOf(network)).toThrow(/<prefix>::\/64/);
    },
  );
});

describe("parseStackOutput", () => {
  const good = {
    serverId: 12345678,
    ipv4: "203.0.113.4",
    ipv6Network: "2a01:4f9:c012:abcd::/64",
    hostAddress: "2a01:4f9:c012:abcd::1",
  };

  test("REQ-501: returns exactly the four values", () => {
    const parsed = parseStackOutput({ ...good, extra: "dropped" });
    expect(parsed).toEqual(good);
    expect(Object.keys(parsed).sort()).toEqual(["hostAddress", "ipv4", "ipv6Network", "serverId"]);
  });

  test.each([
    ["serverId", { ...good, serverId: undefined }],
    ["serverId", { ...good, serverId: "12345678" }],
    ["ipv4", { ...good, ipv4: undefined }],
    ["ipv4", { ...good, ipv4: "not-an-address" }],
    ["ipv6Network", { ...good, ipv6Network: 1 }],
    ["ipv6Network", { ...good, ipv6Network: "2a01:4f9:c012:abcd::/56" }],
    ["hostAddress", { ...good, hostAddress: undefined }],
    ["hostAddress", { ...good, hostAddress: "2a01:4f9:c012:abcd::2" }],
  ])("REQ-501: a missing or ill-typed %s is named", (field, value) => {
    expect(() => parseStackOutput(value)).toThrow(new RegExp(`'${field}'`));
  });

  test("REQ-501: a non-object is refused", () => {
    expect(() => parseStackOutput(null)).toThrow(/not a JSON object/);
    expect(() => parseStackOutput([good])).toThrow(/not a JSON object/);
  });
});
