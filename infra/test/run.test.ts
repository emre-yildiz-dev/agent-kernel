/**
 * The checks of `run.sh` before any token is read (REQ-498, REQ-502). Every case runs with `HOME` an empty temporary
 * directory, an environment built from scratch (no `HCLOUD_*`, no `CLOUDFLARE_*` unless the case sets one), and a stub
 * `bun` first on `PATH` that only leaves a marker file: no case may reach the token reads or start alchemy.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "..", "run.sh");
const bash = Bun.which("bash");
const accountId = "0123456789abcdef0123456789abcdef";

let home: string;
let stubs: string;
let marker: string;

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "infra-run-"));
  home = join(root, "home");
  stubs = join(root, "bin");
  marker = join(root, "bun-started");
  mkdirSync(home);
  mkdirSync(stubs);
  writeFileSync(join(stubs, "bun"), `#!/bin/sh\ntouch '${marker}'\nexit 97\n`);
  chmodSync(join(stubs, "bun"), 0o755);
});

afterEach(() => {
  rmSync(join(home, ".."), { recursive: true, force: true });
});

const run = (args: ReadonlyArray<string>, extra: Record<string, string> = {}) => {
  if (bash === null) throw new Error("bash not found on PATH");
  const result = Bun.spawnSync([bash, script, ...args], {
    env: { PATH: `${stubs}:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: home, ...extra },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: result.exitCode, stderr: result.stderr.toString(), stdout: result.stdout.toString() };
};

const writeIdFile = (content: string) => {
  mkdirSync(join(home, ".config", "cloudflare"), { recursive: true });
  writeFileSync(join(home, ".config", "cloudflare", "techmr-account-id"), content);
};

/** A dummy, not a token: the run must stop at the file check, before step 5 reads it. */
const writeFake = (path: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "dummy-not-a-token\n");
};

const nothingRan = () => {
  expect(existsSync(join(home, ".local", "state", "agent-kernel"))).toBe(false);
  expect(existsSync(marker)).toBe(false);
};

describe("run.sh apply confirmation (REQ-502)", () => {
  test("no confirmation value: stops first, naming the value", () => {
    const { code, stderr } = run(["apply"]);
    expect(code).toBe(2);
    expect(stderr).toContain("provision-kernel-box");
    nothingRan();
  });

  test("a wrong confirmation value: stops first", () => {
    const { code, stderr } = run(["apply", "yes"]);
    expect(code).toBe(2);
    expect(stderr).toContain("provision-kernel-box");
    nothingRan();
  });

  test("no confirmation value stops before the account id is looked at", () => {
    const { code, stderr } = run(["apply", ""], { CLOUDFLARE_ACCOUNT_ID: "malformed" });
    expect(code).toBe(2);
    expect(stderr).not.toContain("account id");
    nothingRan();
  });

  test("no mode: usage", () => {
    const { code, stderr } = run([]);
    expect(code).toBe(2);
    expect(stderr).toContain("usage");
    nothingRan();
  });
});

describe("run.sh account id (REQ-498)", () => {
  test.each(["plan", "apply"])("missing id file (%s): names the file", (mode) => {
    const { code, stderr } = run(mode === "apply" ? ["apply", "provision-kernel-box"] : ["plan"]);
    expect(code).toBe(1);
    expect(stderr).toContain(join(home, ".config", "cloudflare", "techmr-account-id"));
    nothingRan();
  });

  test("malformed id from the environment: refused", () => {
    const { code, stderr } = run(["plan"], { CLOUDFLARE_ACCOUNT_ID: "0123456789ABCDEF" });
    expect(code).toBe(1);
    expect(stderr).toContain("not 32 lowercase hex");
    nothingRan();
  });

  test("malformed id file: refused", () => {
    writeIdFile("not-an-id\n");
    const { code, stderr } = run(["plan"]);
    expect(code).toBe(1);
    expect(stderr).toContain("not 32 lowercase hex");
    nothingRan();
  });

  test.each([
    ["without a trailing newline", accountId],
    ["with a trailing newline", `${accountId}\n`],
    ["with a trailing CRLF", `${accountId}\r\n`],
  ])("id file %s: accepted, then stops at the unreadable token file", (_name, content) => {
    writeIdFile(content);
    const { code, stderr } = run(["plan"]);
    expect(code).toBe(1);
    expect(stderr).not.toContain("account id");
    expect(stderr.trim()).toBe(`cannot read ${join(home, ".config", "hetzner", "techmr-hcloud.token")}`);
    nothingRan();
  });

  test("hcloud token file present, dns token file absent: names only the dns token path", () => {
    writeIdFile(accountId);
    writeFake(join(home, ".config", "hetzner", "techmr-hcloud.token"));
    const { code, stderr } = run(["plan"]);
    expect(code).toBe(1);
    expect(stderr.trim()).toBe(`cannot read ${join(home, ".config", "cloudflare", "techmr-dns.token")}`);
    nothingRan();
  });

  test("both token files present, public key absent: names only the public key path", () => {
    writeIdFile(accountId);
    writeFake(join(home, ".config", "hetzner", "techmr-hcloud.token"));
    writeFake(join(home, ".config", "cloudflare", "techmr-dns.token"));
    const { code, stderr } = run(["apply", "provision-kernel-box"]);
    expect(code).toBe(1);
    expect(stderr.trim()).toBe(`cannot read ${join(home, ".ssh", "id_ed25519.pub")}`);
    nothingRan();
  });

  test("id from the environment wins over a malformed file", () => {
    writeIdFile("not-an-id\n");
    const { code, stderr } = run(["apply", "provision-kernel-box"], { CLOUDFLARE_ACCOUNT_ID: accountId });
    expect(code).toBe(1);
    expect(stderr.trim()).toBe(`cannot read ${join(home, ".config", "hetzner", "techmr-hcloud.token")}`);
    nothingRan();
  });
});
