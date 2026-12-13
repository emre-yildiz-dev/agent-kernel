import { type ChildProcess, spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

/**
 * Child `bun` processes for the worker's two-process test, trimmed from `packages/durable/test/support/processes.ts`.
 *
 * THE ENVIRONMENT IS BUILT, NOT INHERITED: a child gets exactly the variables the caller passes (plus `NO_COLOR`), and
 * `bun` runs with `--no-env-file`, so it never falls back to a developer's `.env` and its database. A child with no
 * `DATABASE_URL` is refused. EVERY CHILD IS TRACKED: `killAll()` SIGKILLs those still alive; call it from `afterEach`.
 * Each child gets a stdin pipe nothing writes to, and every fixture imports `fixtures/lifeline.ts` first, so a child
 * dies with this process.
 */

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const FIXTURES_DIR = fileURLToPath(new URL("../fixtures/", import.meta.url));

/** How a child ended: the exit code, or the signal that killed it. */
export interface ChildExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface BunChild {
  readonly pid: number;
  readonly stdout: ReadonlyArray<string>;
  readonly stderr: ReadonlyArray<string>;
  /** Resolves once the child has exited and its output has closed. Never rejects. */
  readonly exited: Promise<ChildExit>;
  /** Whether the child has ended. */
  readonly ended: () => boolean;
  /** The child's stdout and stderr, labelled, for a failure message. */
  readonly transcript: () => string;
}

const live = new Set<{ readonly child: ChildProcess; readonly exited: Promise<ChildExit> }>();

process.once("exit", () => {
  for (const { child } of live) child.kill("SIGKILL");
});

/** Runs `bun --no-env-file <fixture>` from the repository root, with `env` as its whole environment. */
export const spawnBun = (fixture: string, env: Readonly<Record<string, string>>): BunChild => {
  if (env.DATABASE_URL === undefined || env.DATABASE_URL === "") {
    throw new Error(`spawnBun(${fixture}): env.DATABASE_URL is empty; refusing to start a child that could fall back`);
  }
  if (process.versions.bun === undefined) {
    throw new Error(`spawnBun(${fixture}): this process is not Bun, so process.execPath is not bun`);
  }
  const child = spawn(process.execPath, ["--no-env-file", resolve(FIXTURES_DIR, fixture)], {
    cwd: REPO_ROOT,
    env: { NO_COLOR: "1", ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.once("error", () => {});
  if (child.pid === undefined) throw new Error(`spawnBun(${fixture}): bun did not start`);
  child.stdin?.on("error", () => {});

  const stdout: Array<string> = [];
  const stderr: Array<string> = [];
  createInterface({ input: child.stdout }).on("line", (line) => stdout.push(line));
  createInterface({ input: child.stderr }).on("line", (line) => stderr.push(line));

  let ended: ChildExit | undefined;
  const exited = new Promise<ChildExit>((resolveExit) => {
    child.once("close", (code, signal) => {
      ended = { code, signal };
      resolveExit(ended);
    });
  });
  const entry = { child, exited };
  live.add(entry);
  void exited.then(() => live.delete(entry));

  const transcript = () =>
    [
      `--- ${fixture} (pid ${child.pid}) stdout ---`,
      ...stdout,
      "--- stderr ---",
      ...stderr,
      `--- ${ended === undefined ? "still running" : `exited code=${ended.code} signal=${ended.signal}`} ---`,
    ].join("\n");

  return { pid: child.pid, stdout, stderr, exited, ended: () => ended !== undefined, transcript };
};

/** SIGKILLs every child still alive and waits for each to exit. Safe to call twice. */
export const killAll = async (): Promise<void> => {
  const pending = [...live];
  for (const { child } of pending) child.kill("SIGKILL");
  await Promise.all(pending.map(({ exited }) => exited));
};
