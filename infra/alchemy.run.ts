/**
 * The box of AD-26: one Hetzner SSH key, one Hetzner server `kernel`, and four Cloudflare DNS records in
 * `techmr.org`, created by code. Run only through `infra/run.sh` (`just infra-plan`, `just infra-apply`).
 *
 * Safety: `adopt(false)` ends the run when a server or key of these names exists and is not this stack's own;
 * `protect()` makes a plan that would replace or delete any of the six resources fail before anything is applied;
 * Hetzner's delete protection is on. Before any DNS record is written, `refuseSecondRecord` reads the zone (GET only)
 * and ends the run if `kernel` or `live.kernel` already holds an A or AAAA record with another address, because the
 * provider would create a second record beside it and the name would answer two addresses (AD-26 rule 3). All four
 * records' `content` derives from that one check, so a refusal comes before any of them is written: in the dry run
 * when the addresses are known, otherwise at apply. Nothing here reads a token: the providers take `HCLOUD_TOKEN`,
 * `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from the process environment that `run.sh` sets.
 *
 * The stack output holds only the server id and its addresses, never the server object, so no secret reaches
 * `__stack_output__.json`.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { Credentials } from "@distilled.cloud/cloudflare/Credentials";
import { Retry } from "@distilled.cloud/cloudflare/Retry";
import * as Hetzner from "@alchemy.run/hetzner";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import * as Output from "alchemy/Output";
import { protect } from "alchemy/RemovalPolicy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import { refuseSecondRecord } from "./src/dns-check.ts";
import { hostAddressOf } from "./src/outputs.ts";

const ZONE = "techmr.org";
const NAMES = { kernel: "kernel.techmr.org", liveKernel: "live.kernel.techmr.org" } as const;
const LABELS = { "managed-by": "alchemy" };

/** The owner's public key, uploaded as the server's only SSH key. A missing file ends the run with its path. */
const readPublicKey = Effect.suspend(() => {
  const path = join(homedir(), ".ssh", "id_ed25519.pub");
  return Effect.try({
    try: () => readFileSync(path, "utf8").trim(),
    catch: () => new Error(`public key ${path} cannot be read`),
  }).pipe(
    Effect.flatMap((key) =>
      key.startsWith("ssh-ed25519 ") ? Effect.succeed(key) : Effect.fail(new Error(`${path} is not an ed25519 public key`)),
    ),
    Effect.orDie,
  );
});

const required =
  (field: string) =>
  (value: string | undefined): string => {
    if (value === undefined || value === "") throw new Error(`server ${field} is missing`);
    return value;
  };

export default Alchemy.Stack(
  "agent-kernel",
  {
    providers: Layer.mergeAll(Hetzner.providers(), Cloudflare.providers()),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const publicKey = yield* readPublicKey;

    const key = yield* Hetzner.SshKey("SshKey", {
      name: "emre-mac-clean-2026-06-03",
      publicKey,
      labels: LABELS,
    });

    const server = yield* Hetzner.Server("Kernel", {
      name: "kernel",
      serverType: "cx33",
      image: "debian-13",
      location: "hel1",
      sshKeys: [key],
      // `true` would mint a deploy key and persist its private key in state.
      bootstrap: false,
      enableIpv4: true,
      enableIpv6: true,
      deleteProtection: true,
      labels: LABELS,
    });

    // Read only: the zone is looked up, never created.
    const zone = Cloudflare.Zone.Zone.lookup({ name: ZONE });

    const ipv4 = Output.map(server.ipv4, required("IPv4"));
    const ipv6Network = Output.map(server.ipv6, required("IPv6 network"));
    const hostAddress = Output.map(ipv6Network, hostAddressOf);

    // The Cloudflare credentials, HTTP client and retry policy of this run, captured here so the check below runs
    // with them, and nothing else of the program's context, wherever the engine evaluates it.
    const cloudflare = Context.pick(
      Credentials,
      HttpClient.HttpClient,
      Retry,
    )(yield* Effect.context<Credentials | HttpClient.HttpClient>());
    // One read-only check for all four records: it refuses when a declared name holds another address.
    const checked = Output.all(zone.zoneId, ipv4, hostAddress).pipe(
      Output.mapEffect(([zoneId, v4, v6]) =>
        refuseSecondRecord(zoneId, { names: [NAMES.kernel, NAMES.liveKernel], ipv4: v4, hostAddress: v6 }).pipe(
          Effect.provideContext(cloudflare),
        ),
      ),
    );
    const checkedIpv4 = Output.map(checked, (addresses) => addresses.ipv4);
    const checkedHostAddress = Output.map(checked, (addresses) => addresses.hostAddress);

    yield* Cloudflare.DNS.Record("KernelA", {
      zoneId: zone.zoneId,
      name: NAMES.kernel,
      type: "A",
      content: checkedIpv4,
      proxied: false,
    });
    yield* Cloudflare.DNS.Record("KernelAaaa", {
      zoneId: zone.zoneId,
      name: NAMES.kernel,
      type: "AAAA",
      content: checkedHostAddress,
      proxied: false,
    });
    yield* Cloudflare.DNS.Record("LiveKernelA", {
      zoneId: zone.zoneId,
      name: NAMES.liveKernel,
      type: "A",
      content: checkedIpv4,
      proxied: false,
    });
    yield* Cloudflare.DNS.Record("LiveKernelAaaa", {
      zoneId: zone.zoneId,
      name: NAMES.liveKernel,
      type: "AAAA",
      content: checkedHostAddress,
      proxied: false,
    });

    return { serverId: server.id, ipv4, ipv6Network, hostAddress };
  }).pipe(protect(), adopt(false)),
);
