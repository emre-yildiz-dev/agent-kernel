/**
 * The check of AD-26 rule 3 that a name never answers two addresses (REQ-506, INV-29).
 *
 * `Cloudflare.DNS.Record` treats a record at the same name and type with other content as a sibling and creates a
 * second record beside it. So before any of the four records is written, the zone is read (GET only) and the run
 * is refused when a declared name holds an A record whose address is not the declared IPv4, or an AAAA record whose
 * address is not the declared host address. Addresses are compared parsed, not as strings. A listing that fails is
 * a refusal too, never a pass. The stack's own records carry the declared addresses, so they never conflict.
 */
import * as dns from "@distilled.cloud/cloudflare/dns";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

/** The addresses the stack declares for its names. */
export interface DeclaredAddresses {
  readonly names: ReadonlyArray<string>;
  readonly ipv4: string;
  readonly hostAddress: string;
}

/** A record found in the zone, as the listing gives it. */
export interface ObservedRecord {
  readonly name: string;
  readonly type: string;
  readonly content: string;
}

/** A declared name holds an A or AAAA record with another address. */
export class SecondRecordRefused extends Data.TaggedError("SecondRecordRefused")<{
  readonly message: string;
  readonly conflicts: ReadonlyArray<ObservedRecord>;
}> {}

/** The zone could not be read, so the check cannot say the names are free. */
export class ZoneUnreadable extends Data.TaggedError("ZoneUnreadable")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

const OCTET = "(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4 = new RegExp(`^${OCTET}\\.${OCTET}\\.${OCTET}\\.${OCTET}$`);
const GROUP = /^[0-9a-f]{1,4}$/i;

/** An IPv4 address as a number, or `undefined` when it is not one. */
export const parseIpv4 = (text: string): bigint | undefined => {
  const match = IPV4.exec(text.trim());
  if (match === null) return undefined;
  return match.slice(1).reduce((acc, octet) => (acc << 8n) | BigInt(Number(octet)), 0n);
};

/** An IPv6 address as a number (`::` and leading zeros allowed), or `undefined` when it is not one. */
export const parseIpv6 = (text: string): bigint | undefined => {
  const value = text.trim();
  const halves = value.split("::");
  if (halves.length > 2) return undefined;
  const groupsOf = (part: string): string[] | undefined => {
    if (part === "") return [];
    const groups = part.split(":");
    return groups.every((g) => GROUP.test(g)) ? groups : undefined;
  };
  const head = groupsOf(halves[0] ?? "");
  const tail = halves.length === 2 ? groupsOf(halves[1] ?? "") : [];
  if (head === undefined || tail === undefined) return undefined;
  let groups: string[];
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return undefined;
    groups = [...head, ...Array.from({ length: missing }, () => "0"), ...tail];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return undefined;
  return groups.reduce((acc, group) => (acc << 16n) | BigInt(Number.parseInt(group, 16)), 0n);
};

/** Whether two addresses of a type are the same address. Text that does not parse equals nothing. */
export const sameAddress = (type: "A" | "AAAA", a: string, b: string): boolean => {
  const parse = type === "A" ? parseIpv4 : parseIpv6;
  const left = parse(a);
  const right = parse(b);
  return left !== undefined && right !== undefined && left === right;
};

const normalName = (name: string): string => name.trim().toLowerCase().replace(/\.$/, "");

/**
 * The observed records that would make a declared name answer a second address: an A at a declared name whose
 * address is not the declared IPv4, an AAAA whose address is not the declared host address. Each record is judged
 * by its own name and type. Other types and other names are ignored.
 */
export const conflictingRecords = (
  observed: ReadonlyArray<ObservedRecord>,
  declared: DeclaredAddresses,
): ReadonlyArray<ObservedRecord> => {
  const names = new Set(declared.names.map(normalName));
  return observed.filter((record) => {
    if (!names.has(normalName(record.name))) return false;
    if (record.type === "A") return !sameAddress("A", record.content, declared.ipv4);
    if (record.type === "AAAA") return !sameAddress("AAAA", record.content, declared.hostAddress);
    return false;
  });
};

const describe = (record: ObservedRecord): string => `${record.name} ${record.type} ${record.content}`;

const listAt = (zoneId: string, name: string, type: "A" | "AAAA") =>
  dns.listRecords.items({ zoneId, name: { exact: name }, type }).pipe(
    Stream.runCollect,
    Effect.map((chunk) =>
      // A record without a name or type is taken to be at the name and of the type asked for, so it is never skipped.
      Array.from(chunk).map(
        (r): ObservedRecord => ({
          name: r.name ?? name,
          type: r.type ?? type,
          content: String(r.content ?? ""),
        }),
      ),
    ),
  );

const unreadable = (zoneId: string, cause: unknown) =>
  Effect.die(
    new ZoneUnreadable({
      message:
        `the zone ${zoneId} could not be read, so no DNS record is written: ` +
        String((cause as { _tag?: unknown })?._tag ?? cause),
      cause,
    }),
  );

/**
 * Reads the A and AAAA records at each declared name and refuses (dies) if any would make the name answer a second
 * address, naming each such record. A listing that fails also dies: the check fails closed. On success it returns
 * the declared addresses unchanged.
 */
export const refuseSecondRecord = (zoneId: string, declared: DeclaredAddresses) =>
  Effect.forEach(
    declared.names.flatMap((name) => [
      [name, "A"],
      [name, "AAAA"],
    ] as const),
    ([name, type]) => listAt(zoneId, name, type),
  ).pipe(
    Effect.map((found) => found.flat()),
    // A typed failure and a defect while listing (a missing service, a thrown client) both refuse the same way.
    Effect.catchDefect((cause) => unreadable(zoneId, cause)),
    Effect.catch((cause) => unreadable(zoneId, cause)),
    Effect.flatMap((observed) => {
      const conflicts = conflictingRecords(observed, declared);
      if (conflicts.length === 0) return Effect.succeed({ ipv4: declared.ipv4, hostAddress: declared.hostAddress });
      return Effect.die(
        new SecondRecordRefused({
          message:
            `refused: a declared name already holds another address, and a second record would make it answer two: ` +
            `${conflicts.map(describe).join("; ")}. Remove or correct that record by hand, then run again.`,
          conflicts,
        }),
      );
    }),
  );
