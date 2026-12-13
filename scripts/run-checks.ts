/**
 * Runs every repository check: each `scripts/check-*.ts`, in sorted order, each with `bun`. A story adds a check by
 * adding a file; nothing else changes. The runner keeps going after a failure, then exits 1 naming every failed file.
 */
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const checkFile = /^check-[a-z0-9-]+\.ts$/;

/** The check files in `dir`, sorted. */
export const listChecks = (dir: string): ReadonlyArray<string> =>
  readdirSync(dir)
    .filter((file) => checkFile.test(file))
    .sort();

/** Runs one check file; returns its exit code. */
export type RunCheck = (path: string) => number;

export const runWithBun: RunCheck = (path) => spawnSync("bun", [path], { stdio: "inherit" }).status ?? 1;

export interface ChecksResult {
  readonly ran: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<string>;
}

/** Runs every check in `dir`, whatever fails, and returns what ran and what failed. */
export const runChecks = (dir: string, run: RunCheck = runWithBun, log: (line: string) => void = console.log) => {
  const ran: Array<string> = [];
  const failed: Array<string> = [];
  for (const file of listChecks(dir)) {
    log(`--- ${file}`);
    ran.push(file);
    if (run(join(dir, file)) !== 0) failed.push(file);
  }
  return { ran, failed } satisfies ChecksResult;
};

if (import.meta.main) {
  const { ran, failed } = runChecks(import.meta.dirname);
  if (failed.length > 0) {
    console.error(`\nFailed checks (${failed.length} of ${ran.length}): ${failed.join(", ")}`);
    process.exit(1);
  }
  console.log(`\nAll ${ran.length} checks passed.`);
}
