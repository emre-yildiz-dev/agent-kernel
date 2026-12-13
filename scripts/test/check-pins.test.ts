import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkManifest, checkPins, type Manifest, readPinsInput } from "../check-pins.js";

const root = (extra: Record<string, unknown> = {}): Manifest => ({
  path: "package.json",
  json: { packageManager: "bun@1.4.5", devDependencies: { vitest: "5.1.1" }, ...extra },
});

const workspace = (dependencies: Record<string, string>): Manifest => ({
  path: "packages/x/package.json",
  json: { name: "@kernel/x", dependencies },
});

describe("check-pins", () => {
  it("passes exact versions and workspace:*", () => {
    expect(
      checkPins({
        root: root(),
        workspaces: [workspace({ effect: "4.2.0", "@kernel/config": "workspace:*", "drizzle-orm": "1.0.0-rc.5" })],
        bunVersionFile: "1.4.5\n",
      }),
    ).toEqual([]);
  });

  it("fails a range and names the manifest and the package", () => {
    const problems = checkManifest(workspace({ "left-pad": "^1.0.0" }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("packages/x/package.json");
    expect(problems[0]).toContain("left-pad");
  });

  it("fails tilde, star, latest and a tag", () => {
    for (const spec of ["~1.0.0", "*", "latest", ">=1.0.0", "1.x", "1.0"]) {
      expect(checkManifest(workspace({ pkg: spec }))).toHaveLength(1);
    }
  });

  it("fails a Stack package at another version", () => {
    const problems = checkManifest(workspace({ effect: "4.2.1" }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("effect");
    expect(problems[0]).toContain("4.2.0");
  });

  it("fails an internal edge that is not workspace:*", () => {
    expect(checkManifest(workspace({ "@kernel/config": "workspace:^" }))).toHaveLength(1);
  });

  it("checks devDependencies too", () => {
    expect(checkManifest({ path: "package.json", json: { devDependencies: { vite: "^8.3.8" } } })).toHaveLength(1);
  });

  it("fails a wrong Bun version in packageManager or .bun-version", () => {
    expect(
      checkPins({ root: root({ packageManager: "bun@1.4.2" }), workspaces: [], bunVersionFile: "1.4.5" }),
    ).toHaveLength(1);
    expect(checkPins({ root: root(), workspaces: [], bunVersionFile: "1.4.2" })).toHaveLength(1);
    expect(checkPins({ root: root(), workspaces: [], bunVersionFile: undefined })).toHaveLength(1);
  });

  it("names a workspace whose manifest is missing or does not parse", () => {
    const repo = mkdtempSync(join(tmpdir(), "check-pins-"));
    try {
      writeFileSync(join(repo, "package.json"), JSON.stringify({ packageManager: "bun@1.4.5" }));
      writeFileSync(join(repo, ".bun-version"), "1.4.5\n");
      mkdirSync(join(repo, "packages", "good"), { recursive: true });
      writeFileSync(join(repo, "packages", "good", "package.json"), JSON.stringify({ dependencies: { a: "1.0.0" } }));
      mkdirSync(join(repo, "packages", "missing"), { recursive: true });
      mkdirSync(join(repo, "apps", "broken"), { recursive: true });
      writeFileSync(join(repo, "apps", "broken", "package.json"), "{ not json");
      const problems = checkPins(readPinsInput(repo));
      expect(problems).toHaveLength(2);
      expect(problems.some((p) => p.startsWith("packages/missing/package.json"))).toBe(true);
      expect(problems.some((p) => p.startsWith("apps/broken/package.json"))).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  // Reads the real repository's manifests while other builders load the machine, so the 5 s default flakes.
  it("passes on the committed manifests", () => {
    const input = readPinsInput(join(import.meta.dirname, "..", ".."));
    expect(input.workspaces.length).toBe(15);
    expect(checkPins(input)).toEqual([]);
  }, 60_000);
});
