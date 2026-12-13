import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

/**
 * Child `bun` processes for the receipts command's test, trimmed from `apps/worker/test/support/processes.ts`.
 *
 * A child runs a file BY PATH (the server's and the worker's fixtures, the CLI's `bin.ts`): nothing here imports an
 * app. THE ENVIRONMENT IS BUILT, NOT INHERITED: a child gets exactly the variables the caller passes (plus `NO_COLOR`),
 * and `bun` runs with `--no-env-file`, so it never falls back to a developer's `.env` and its database. EVERY CHILD IS
 * TRACKED: `killAll()` SIGKILLs those still alive. The server and worker fixtures import their `lifeline.ts` first, so
 * they die with this process; each child gets a stdin pipe nothing writes to.
 */

/** The repository root: every path below is relative to it. */
export const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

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
  readonly ended: () => boolean;
  /** The child's stdout and stderr, labelled, for a failure message. */
  readonly transcript: () => string;
}

const live = new Set<{ readonly child: ChildProcess; readonly exited: Promise<ChildExit> }>();

process.once("exit", () => {
  for (const { child } of live) child.kill("SIGKILL");
});

/** Runs `bun --no-env-file <file> ...args` from the repository root, with `env` as its whole environment. */
export const spawnBun = (
  file: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
): BunChild => {
  if (env.DATABASE_URL === undefined || env.DATABASE_URL === "") {
    throw new Error(`spawnBun(${file}): env.DATABASE_URL is empty; refusing to start a child that could fall back`);
  }
  if (process.versions.bun === undefined) {
    throw new Error(`spawnBun(${file}): this process is not Bun, so process.execPath is not bun`);
  }
  const child = spawn(process.execPath, ["--no-env-file", file, ...args], {
    cwd: REPO_ROOT,
    env: { NO_COLOR: "1", ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.once("error", () => {});
  if (child.pid === undefined) throw new Error(`spawnBun(${file}): bun did not start`);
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
      `--- ${file} (pid ${child.pid}) stdout ---`,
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
