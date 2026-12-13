import { type ChildProcess, execFile, spawn } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

/**
 * Child `bun` processes for the durable engine's integration tests: the client process (the server's position) and
 * the runner process (the worker's), each a fixture under `test/fixtures/`, talked to through stdout marker lines and
 * through SQL. Ported from the template's helper and trimmed.
 *
 * THE ENVIRONMENT IS BUILT, NOT INHERITED. A child gets exactly the variables the caller passes (plus `NO_COLOR`),
 * and `bun` runs with `--no-env-file`. The repository root may hold a developer's `.env`, whose `DATABASE_URL` names
 * a real database; a child that fell back to it would create engine tables there. `spawnBun` refuses a child with no
 * `DATABASE_URL` for the same reason. The child is started by this process's own executable (`process.execPath`,
 * which is `bun`: vitest runs on Bun here), so it needs no `PATH`, and nothing here reads the environment
 * (`scripts/check-env.ts`).
 *
 * EVERY CHILD IS TRACKED. `killAll()` SIGKILLs every child still alive and waits for it to exit; call it from
 * `afterEach`, so a failed test cannot leave a runner holding the shard locks for the next one. A synchronous `exit`
 * hook SIGKILLs anything left if the test process itself exits.
 *
 * AND EVERY CHILD DIES WITH ITS PARENT, which the `exit` hook cannot promise: a vitest worker killed by a signal runs
 * no hook. So each child gets a stdin PIPE that nothing ever writes to or closes, and every fixture imports
 * `fixtures/lifeline.ts` first, which exits on stdin EOF. The kernel closes the pipe when this process dies.
 *
 * A CHILD HAS "ENDED" ON `close`, NOT ON `exit`: `close` fires once stdout and stderr are read to the end, so
 * `waitForLine` never reports "exited before printing" a line still in the pipe.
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
  /** Every stdout line so far, in order. Live: it grows while the child runs. */
  readonly stdout: ReadonlyArray<string>;
  /** Every stderr line so far, in order. */
  readonly stderr: ReadonlyArray<string>;
  /**
   * Resolves with the first stdout line equal to `match` (a string) or matching it (a RegExp), a line already
   * printed included. Rejects on timeout, or when the child ends first, with the child's whole output.
   */
  readonly waitForLine: (match: string | RegExp, timeoutMillis: number) => Promise<string>;
  readonly kill: (signal: NodeJS.Signals) => void;
  /** Resolves once the child has exited AND its stdout and stderr have closed. Never rejects. */
  readonly exited: Promise<ChildExit>;
  /** The child's stdout and stderr, labelled, for a failure message. */
  readonly transcript: () => string;
}

const live = new Set<{ readonly child: ChildProcess; readonly exited: Promise<ChildExit> }>();

process.once("exit", () => {
  for (const { child } of live) child.kill("SIGKILL");
});

const matches = (line: string, match: string | RegExp): boolean =>
  typeof match === "string" ? line === match : match.test(line);

/**
 * Runs `bun --no-env-file <fixture> ...args` from the repository root. `fixture` is a file name under
 * `test/fixtures/`. `env` is the child's whole environment and must carry a non-empty `DATABASE_URL`.
 */
export const spawnBun = (
  fixture: string,
  env: Readonly<Record<string, string>>,
  args: ReadonlyArray<string> = [],
): BunChild => {
  const databaseUrl = env.DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl === "") {
    throw new Error(`spawnBun(${fixture}): env.DATABASE_URL is empty; refusing to start a child that could fall back`);
  }
  if (process.versions.bun === undefined) {
    throw new Error(`spawnBun(${fixture}): this process is not Bun, so process.execPath is not bun`);
  }
  const file = resolve(FIXTURES_DIR, fixture);

  const child = spawn(process.execPath, ["--no-env-file", file, ...args], {
    cwd: REPO_ROOT,
    env: { NO_COLOR: "1", ...env },
    // stdin is a pipe held open for the child's whole life: see "EVERY CHILD DIES WITH ITS PARENT".
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.once("error", () => {});
  if (child.pid === undefined) throw new Error(`spawnBun(${fixture}): bun did not start`);
  child.stdin?.on("error", () => {});

  const stdout: Array<string> = [];
  const stderr: Array<string> = [];
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };

  createInterface({ input: child.stdout }).on("line", (line) => {
    stdout.push(line);
    notify();
  });
  createInterface({ input: child.stderr }).on("line", (line) => {
    stderr.push(line);
    notify();
  });

  let ended: ChildExit | undefined;
  const exited = new Promise<ChildExit>((resolveExit) => {
    child.once("close", (code, signal) => {
      ended = { code, signal };
      resolveExit(ended);
      notify();
    });
  });
  const entry = { child, exited };
  live.add(entry);
  void exited.then(() => live.delete(entry));

  const transcript = () =>
    [
      `--- ${fixture} ${args.join(" ")} (pid ${child.pid}) stdout ---`,
      ...stdout,
      "--- stderr ---",
      ...stderr,
      `--- ${ended === undefined ? "still running" : `exited code=${ended.code} signal=${ended.signal}`} ---`,
    ].join("\n");

  const waitForLine = (match: string | RegExp, timeoutMillis: number): Promise<string> =>
    new Promise<string>((resolveLine, rejectLine) => {
      let scanned = 0;
      const check = () => {
        for (; scanned < stdout.length; scanned++) {
          const line = stdout[scanned] as string;
          if (matches(line, match)) {
            done();
            resolveLine(line);
            return;
          }
        }
        if (ended !== undefined) {
          done();
          rejectLine(new Error(`child exited before printing ${String(match)}\n${transcript()}`));
        }
      };
      const timer = setTimeout(() => {
        done();
        rejectLine(new Error(`timed out after ${timeoutMillis} ms waiting for ${String(match)}\n${transcript()}`));
      }, timeoutMillis);
      const done = () => {
        clearTimeout(timer);
        listeners.delete(check);
      };
      listeners.add(check);
      check();
    });

  return {
    pid: child.pid,
    stdout,
    stderr,
    waitForLine,
    kill: (signal) => {
      if (ended === undefined) child.kill(signal);
    },
    exited,
    transcript,
  };
};

/**
 * The per-test budget of a two-process test. Generous on purpose: every wait is for a CONDITION (a marker line, a
 * row), never a fixed sleep, so a long budget costs nothing on a healthy run.
 */
export const TWO_PROCESS_TEST_TIMEOUT = 120_000;

/**
 * Milliseconds left of ONE per-test deadline, `marginMillis` inside `testTimeoutMillis`. Every wait takes `left()`,
 * so the informative rejection (`waitForLine`'s, with the transcripts) fires before vitest's bare "Test timed out".
 */
export const deadline = (testTimeoutMillis = TWO_PROCESS_TEST_TIMEOUT, marginMillis = 5_000): (() => number) => {
  const end = Date.now() + testTimeoutMillis - marginMillis;
  return () => Math.max(1, end - Date.now());
};

/** SIGKILLs every child still alive and waits for each to exit. Safe to call twice. */
export const killAll = async (): Promise<void> => {
  const pending = [...live];
  for (const { child } of pending) child.kill("SIGKILL");
  await Promise.all(pending.map(({ exited }) => exited));
};

/**
 * The TCP ports `pid` itself is listening on. Linux reads `/proc` (the socket inodes among the process's
 * descriptors, intersected with the LISTEN rows of `tcp` and `tcp6`); macOS asks `lsof`, which exits 1 when it finds
 * nothing. Its positive control is in `cluster.integration.test.ts`.
 */
export const listeningPorts = async (pid: number): Promise<ReadonlyArray<number>> => {
  if (process.platform === "linux") {
    const inodes = new Set<string>();
    for (const fd of readdirSync(`/proc/${pid}/fd`)) {
      try {
        const socket = /^socket:\[(\d+)\]$/.exec(readlinkSync(join(`/proc/${pid}/fd`, fd)));
        if (socket !== null) inodes.add(socket[1] as string);
      } catch {
        // The descriptor closed between readdir and readlink.
      }
    }
    const ports = new Set<number>();
    for (const table of ["tcp", "tcp6"]) {
      let rows: ReadonlyArray<string>;
      try {
        rows = readFileSync(`/proc/${pid}/net/${table}`, "utf8").split("\n").slice(1);
      } catch {
        continue;
      }
      for (const row of rows) {
        const columns = row.trim().split(/\s+/);
        const local = columns[1];
        if (columns[3] === "0A" && local !== undefined && inodes.has(columns[9] as string)) {
          ports.add(Number.parseInt(local.slice(local.lastIndexOf(":") + 1), 16));
        }
      }
    }
    return [...ports].sort((a, b) => a - b);
  }

  return new Promise((resolvePorts, rejectPorts) => {
    execFile("lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"], (error, out) => {
      if (error !== null && out.trim() !== "") return rejectPorts(error);
      if (error !== null && (error as { code?: unknown }).code !== 1) return rejectPorts(error);
      const ports = out
        .split("\n")
        .filter((line) => line.startsWith("n"))
        .map((line) => Number(line.slice(line.lastIndexOf(":") + 1)));
      resolvePorts([...new Set(ports)].sort((a, b) => a - b));
    });
  });
};
