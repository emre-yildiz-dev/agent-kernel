/**
 * The archive serves the trace only (story 58, REQ-225, AD-12, H10): no agent input is built from it. A text scan of
 * every source file under `packages/kernel/src`: only the `memory` export (`outbox/memory.ts`), its one reader, and the
 * merge commit (`memory/merges.ts`, story 59), its one writer, import `@kernel/db/schema/archive` or name its table,
 * `archivePrecedents`; and the writer never reads it.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@effect/vitest";

const SRC = fileURLToPath(new URL("../../src", import.meta.url));
const ALLOWED = new Set(["memory/merges.ts", "outbox/memory.ts"]);
const WRITER = join(SRC, "memory", "merges.ts");

const filesUnder = (dir: string): ReadonlyArray<string> =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return filesUnder(path);
    return /\.[cm]?[jt]sx?$/.test(name) ? [path] : [];
  });

const readers = () =>
  filesUnder(SRC)
    .filter((file) => {
      const text = readFileSync(file, "utf8");
      return /schema\/archive/.test(text) || /\barchivePrecedents\b/.test(text);
    })
    .map((file) => relative(SRC, file).split(sep).join("/"))
    .sort();

describe("the archive is read by the memory export only (REQ-225)", () => {
  it("scans a non-empty source tree", () => {
    expect(filesUnder(SRC).length).toBeGreaterThan(50);
  });

  it("only outbox/memory.ts and memory/merges.ts import schema/archive or name archivePrecedents", () => {
    expect(readers()).toEqual([...ALLOWED].sort());
  });

  it("the writer, memory/merges.ts, inserts into the archive and never reads it", () => {
    const text = readFileSync(WRITER, "utf8");
    // Positive control: the scan reads the file that writes the archive.
    expect(text).toMatch(/\.insert\(archivePrecedents\)/);
    expect(text).not.toMatch(/from\(\s*archivePrecedents\s*\)/);
    expect(text).not.toMatch(/\.select\([^)]*archivePrecedents/);
    expect(text).not.toMatch(/\b(update|delete)\(\s*archivePrecedents/);
  });
});
