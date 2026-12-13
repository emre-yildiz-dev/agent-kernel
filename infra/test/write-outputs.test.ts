/** REQ-501: `write-outputs.ts` copies a valid stack output to `infra-outputs.json`, and writes nothing otherwise. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "..", "write-outputs.ts");

let root: string;
let home: string;
let alchemyDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "infra-outputs-"));
  home = join(root, "home");
  alchemyDir = join(root, "alchemy");
  mkdirSync(home);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const target = () => join(home, ".local", "state", "agent-kernel", "infra-outputs.json");

const writeStackOutput = (value: unknown) => {
  const dir = join(alchemyDir, "state", "agent-kernel", "prod");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "__stack_output__.json"), JSON.stringify(value));
};

const run = () =>
  Bun.spawnSync([process.execPath, script], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, ALCHEMY_DIR: alchemyDir },
    stdout: "pipe",
    stderr: "pipe",
  });

const good = {
  serverId: 12345678,
  ipv4: "203.0.113.4",
  ipv6Network: "2a01:4f9:c012:abcd::/64",
  hostAddress: "2a01:4f9:c012:abcd::1",
};

test("a valid stack output is written with exactly the four keys", () => {
  writeStackOutput(good);
  const result = run();
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(readFileSync(target(), "utf8"))).toEqual(good);
  expect(result.stdout.toString()).toContain("2a01:4f9:c012:abcd::1");
});

test("an ill-typed value: non-zero exit, an earlier file removed", () => {
  writeStackOutput({ ...good, serverId: "12345678" });
  mkdirSync(join(home, ".local", "state", "agent-kernel"), { recursive: true });
  writeFileSync(target(), "stale");
  const result = run();
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain("'serverId'");
  expect(existsSync(target())).toBe(false);
});

test("no stack output: non-zero exit, no file", () => {
  const result = run();
  expect(result.exitCode).not.toBe(0);
  expect(existsSync(target())).toBe(false);
});
