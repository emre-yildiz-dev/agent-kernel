/**
 * The measure command's pure parts (story 35, REQ-154, REQ-154b): the flag parser's defaults and refusals, and
 * `throughputOf` over hand-made record rows.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  boundLine,
  boundOf,
  DEFAULT_CONCURRENCY,
  DEFAULT_COUNT,
  DEFAULT_SEED,
  DEFAULT_WAIT_SECONDS,
  defaultPrefix,
  type LoadRow,
  MAX_CONCURRENCY,
  outcomesLine,
  outcomesOf,
  parseMeasureArguments,
  throughputLines,
  throughputOf,
} from "../src/commands/measure-throughput.js";

const NOW = 1_765_000_000_000;

describe("parseMeasureArguments", () => {
  it("REQ-154: defaults: 200 jobs, seed 35, a TP prefix from the time, 1800 s", () => {
    expect(parseMeasureArguments([], NOW)).toEqual({
      count: DEFAULT_COUNT,
      seed: DEFAULT_SEED,
      prefix: defaultPrefix(NOW),
      server: undefined,
      waitSeconds: DEFAULT_WAIT_SECONDS,
      concurrency: DEFAULT_CONCURRENCY,
    });
    // Posting one at a time stays the default: the first number's behaviour is unchanged.
    expect(DEFAULT_CONCURRENCY).toBe(1);
    expect(MAX_CONCURRENCY).toBe(64);
    expect(DEFAULT_COUNT).toBe(200);
    expect(DEFAULT_SEED).toBe(35);
    expect(DEFAULT_WAIT_SECONDS).toBe(1800);
    expect(defaultPrefix(NOW)).toMatch(/^TP[0-9A-Z]+$/);
    expect(defaultPrefix(NOW + 1000)).not.toBe(defaultPrefix(NOW));
  });

  it("REQ-154: reads both flag forms", () => {
    expect(
      parseMeasureArguments(
        [
          "--count",
          "5",
          "--seed=9",
          "--prefix",
          "TPX",
          "--server=http://127.0.0.1:1",
          "--wait-seconds",
          "60",
          "--concurrency=8",
        ],
        NOW,
      ),
    ).toEqual({ count: 5, seed: 9, prefix: "TPX", server: "http://127.0.0.1:1", waitSeconds: 60, concurrency: 8 });
  });

  it.each([
    [["--count", "0"]],
    [["--count", "-1"]],
    [["--count", "1.5"]],
    [["--count", "1000000"]],
    [["--golden"]],
    [["--image-out", "x.png"]],
    [["--count", "1", "--count", "2"]],
    [["--count"]],
    [["--count="]],
    [["count", "1"]],
    [["--wait-seconds", "86401"]],
    [["--concurrency", "0"]],
    [["--concurrency", "65"]],
    [["--concurrency", "two"]],
  ])("REQ-154b: refuses %j", (argv) => {
    expect(parseMeasureArguments(argv, NOW)).toBeUndefined();
  });
});

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 13, 9, 0, 0) + seconds * 1000);

const row = (
  jobId: string,
  type: string,
  seconds: number,
  stepName: string | null = null,
  executionId: string | null = stepName === null ? null : `walk-${jobId}`,
): LoadRow => ({ jobId, type, executionId, stepName, recordedAt: at(seconds) });

/** A job walked through `steps`, received at `from`, with its outcome at `to`. */
const walked = (jobId: string, from: number, to: number, steps: ReadonlyArray<string>, outcome = "DecisionIssued") => [
  row(jobId, "JobReceived", from),
  ...steps.map((step, i) => row(jobId, `Step${i}`, from + 1, step)),
  row(jobId, outcome, to, steps.at(-1) ?? "exit"),
];

describe("throughputOf", () => {
  it("REQ-154: the window runs from the first JobReceived to the last outcome; the rate is a minute's", () => {
    const rows = [
      ...walked("a", 0, 10, ["entry", "extract/student", "decide/student", "exit"]),
      ...walked("b", 5, 30, ["entry", "extract/student", "exit"], "HandedOff"),
      ...walked("c", 2, 20, ["entry", "extract/student", "decide/student", "exit"]),
      // Another job's rows are ignored.
      ...walked("other", -100, 1000, ["entry"]),
    ];
    const throughput = throughputOf(rows, ["a", "b", "c"]);
    expect(throughput).toEqual({
      executions: 3,
      missing: 0,
      windowSeconds: 30,
      postingSeconds: 5,
      executionsAMinute: 6,
      stepsMedian: 4,
      stepsMax: 4,
    });
  });

  it("the step count is the distinct step names under the walk's execution: model calls and other executions are not counted twice", () => {
    const rows = [
      row("a", "JobReceived", 0),
      row("a", "DuplicateChecked", 1, "entry"),
      row("a", "ModelCallStarted", 2, "extract/student"),
      row("a", "ModelCallEnded", 3, "extract/student"),
      row("a", "RunEnded", 4, "extract/student"),
      row("a", "RunEnded", 5, "replay/x", "another-execution"),
      row("a", "DecisionIssued", 6, "exit"),
    ];
    expect(throughputOf(rows, ["a"]).stepsMedian).toBe(3);
  });

  it("the median over an even number of jobs is the mean of the middle two; the max is reported", () => {
    const rows = [
      ...walked("a", 0, 1, ["s1"]),
      ...walked("b", 0, 1, ["s1", "s2"]),
      ...walked("c", 0, 1, ["s1", "s2", "s3"]),
      ...walked("d", 0, 1, ["s1", "s2", "s3", "s4", "s5", "s6"]),
    ];
    const throughput = throughputOf(rows, ["a", "b", "c", "d"]);
    expect(throughput.stepsMedian).toBe(2.5);
    expect(throughput.stepsMax).toBe(6);
  });

  it("REQ-154: a job without an outcome is missing and not an execution; the window ends at the last outcome", () => {
    const rows = [...walked("a", 0, 12, ["entry", "exit"]), row("b", "JobReceived", 1), row("b", "X", 50, "entry")];
    const throughput = throughputOf(rows, ["a", "b", "c"]);
    expect(throughput.executions).toBe(1);
    expect(throughput.missing).toBe(2);
    expect(throughput.windowSeconds).toBe(12);
    expect(throughput.executionsAMinute).toBe(5);
    // Posting counts every received job of the load, with or without an outcome.
    expect(throughput.postingSeconds).toBe(1);
  });

  it("no outcome at all: zero executions, an empty window and a rate of 0", () => {
    expect(throughputOf([row("a", "JobReceived", 0)], ["a"])).toEqual({
      executions: 0,
      missing: 1,
      windowSeconds: 0,
      postingSeconds: 0,
      executionsAMinute: 0,
      stepsMedian: 0,
      stepsMax: 0,
    });
  });
});

describe("the printed lines", () => {
  it("REQ-154: the number, the poll interval and the step count, then the outcomes", () => {
    const lines = throughputLines(
      {
        executions: 3,
        missing: 0,
        windowSeconds: 30,
        postingSeconds: 5,
        executionsAMinute: 6,
        stepsMedian: 4,
        stepsMax: 5,
      },
      1000,
    );
    expect(lines).toEqual([
      "executions 3",
      "window-seconds 30.000",
      "executions-a-minute 6.00",
      "posting-seconds 5.000 (first to last JobReceived; near window-seconds, the sender bounds the number)",
      "bound engine (posting took 17% of the window)",
      "poll-interval-ms 1000 (CLUSTER_POLL_INTERVAL_MS as this process reads it; run the worker with the same)",
      "steps-of-one-job 4",
      "steps-of-one-job-max 5",
    ]);
    const jobId = "01937a00-0000-7000-8000-000000000001" as never;
    expect(
      outcomesLine([
        { _tag: "Sent", receiptNumber: "TP-000001", jobId, outcome: "accept" },
        { _tag: "Sent", receiptNumber: "TP-000002", jobId, outcome: "reject" },
        { _tag: "Sent", receiptNumber: "TP-000003", jobId, outcome: "handed-off" },
        { _tag: "Sent", receiptNumber: "TP-000004", jobId, outcome: "pending" },
        { _tag: "Refused", receiptNumber: "TP-000005", refusal: "ImageRefused" },
        { _tag: "Sent", receiptNumber: "TP-000006", jobId, outcome: "accept" },
      ]),
    ).toBe("outcomes accept=2 reject=1 handed-off=1 pending=1 refused=1");
  });
});

describe("which side bounds the number", () => {
  const throughput = (postingSeconds: number, windowSeconds: number) => ({
    executions: 1,
    missing: 0,
    windowSeconds,
    postingSeconds,
    executionsAMinute: 0,
    stepsMedian: 0,
    stepsMax: 0,
  });

  it("the sender, when posting took 80% of the window or more: the engine kept pace", () => {
    expect(boundOf(throughput(80, 100))).toBe("sender");
    expect(boundOf(throughput(99, 100))).toBe("sender");
    expect(boundLine(throughput(95, 100))).toBe(
      "bound sender (posting took 95% of the window; raise --concurrency for the engine's number)",
    );
  });

  it("the engine, when jobs waited after the posting ended, or when there is no window", () => {
    expect(boundOf(throughput(79, 100))).toBe("engine");
    expect(boundOf(throughput(0, 0))).toBe("engine");
    expect(boundLine(throughput(20, 100))).toBe("bound engine (posting took 20% of the window)");
  });
});

describe("outcomesOf", () => {
  it("reads each job's outcome from the record: a decision's outcome, a hand-off, else pending; a refusal stays", () => {
    const rows: Array<LoadRow> = [
      row("a", "JobReceived", 0),
      { ...row("a", "DecisionIssued", 3, "exit"), outcome: "reject" },
      row("b", "HandedOff", 4, "watchdog"),
      row("c", "JobReceived", 0),
    ];
    expect(
      outcomesOf(
        [
          { _tag: "Sent", receiptNumber: "TP-1", jobId: "a" },
          { _tag: "Sent", receiptNumber: "TP-2", jobId: "b" },
          { _tag: "Sent", receiptNumber: "TP-3", jobId: "c" },
          { _tag: "Refused", receiptNumber: "TP-4", refusal: "ImageRefused" },
        ],
        rows,
      ).map((o) => (o._tag === "Sent" ? o.outcome : o.refusal)),
    ).toEqual(["reject", "handed-off", "pending", "ImageRefused"]);
  });
});
