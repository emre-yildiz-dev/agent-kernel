/**
 * Pure helpers for the provisioning program's outputs (AD-26 rule 6): the host address taken from the server's IPv6
 * network, and the check of the stack output before it is copied to `infra-outputs.json`.
 */

/** The values the forge session needs for the nixos-anywhere install. No secret among them. */
export interface InfraOutputs {
  readonly serverId: number;
  readonly ipv4: string;
  readonly ipv6Network: string;
  readonly hostAddress: string;
}

/**
 * The host address `<prefix>::1` of the server's IPv6 /64, as Hetzner gives it (`2a01:4f9:c012:abcd::/64`).
 * Anything that does not end in `::/64` throws.
 */
export const hostAddressOf = (ipv6Network: string): string => {
  const match = /^([0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,3})::\/64$/i.exec(ipv6Network);
  if (match === null) {
    throw new Error(`IPv6 network '${ipv6Network}' is not of the form '<prefix>::/64'`);
  }
  return `${match[1]}::1`;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

/**
 * Checks the stack output read from `__stack_output__.json` and returns exactly the four values.
 * A missing or ill-typed value throws an error naming the field.
 */
export const parseStackOutput = (json: unknown): InfraOutputs => {
  if (!isRecord(json)) throw new Error("stack output is not a JSON object");
  const { serverId, ipv4, ipv6Network, hostAddress } = json;
  if (typeof serverId !== "number" || !Number.isSafeInteger(serverId) || serverId <= 0) {
    throw new Error(`stack output field 'serverId' is not a positive integer: ${JSON.stringify(serverId)}`);
  }
  if (typeof ipv4 !== "string" || !IPV4.test(ipv4)) {
    throw new Error(`stack output field 'ipv4' is not an IPv4 address: ${JSON.stringify(ipv4)}`);
  }
  if (typeof ipv6Network !== "string") {
    throw new Error(`stack output field 'ipv6Network' is not a string: ${JSON.stringify(ipv6Network)}`);
  }
  let expected: string;
  try {
    expected = hostAddressOf(ipv6Network);
  } catch {
    throw new Error(`stack output field 'ipv6Network' is not a '<prefix>::/64' network: ${JSON.stringify(ipv6Network)}`);
  }
  if (typeof hostAddress !== "string" || hostAddress !== expected) {
    throw new Error(
      `stack output field 'hostAddress' is not '${expected}' (from ipv6Network): ${JSON.stringify(hostAddress)}`,
    );
  }
  return { serverId, ipv4, ipv6Network, hostAddress };
};
