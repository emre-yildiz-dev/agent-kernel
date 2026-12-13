/**
 * The walk's box states (story 106, REQ-629 to REQ-634, REQ-644, REQ-646, REQ-647): `walkStatesOf` on recorded traces
 * of every ending (`walkFixtures.ts`), story 33's recorded traces, and cuts of recorded traces. Each ending has its
 * full expected box states, level lines and path.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import type { TraceEntry, TraceExport } from "../src/page/trace/queries.js";
import { type BoxId, type BoxState, boxIds, type LineState, type Walk, walkStatesOf } from "../src/page/trace/walk.js";
import { decidedTrace, passUpTrace } from "./traceFixtures.js";
import {
  cutAt,
  duplicateTrace,
  fieldCheckPassUpTrace,
  indexOf,
  inProgressTrace,
  intakeMeteredTrace,
  malformedHandOffTrace,
  reasonCheckPassUpTrace,
  retriedHandOffTrace,
  studentDecisionTrace,
  unreadableTrace,
  watchdogHandOffTrace,
} from "./walkFixtures.js";

const statesOf = (walk: Walk): { readonly [box: string]: BoxState } =>
  Object.fromEntries(walk.boxes.map((box) => [box.box, box.state]));

const linesOf = (walk: Walk): { readonly [step: string]: LineState } =>
  Object.fromEntries(walk.boxes.flatMap((box) => box.lines.map((line) => [line.step, line.state])));

const boxOf = (walk: Walk, id: BoxId) => {
  const box = walk.boxes.find((b) => b.box === id);
  if (box === undefined) throw new Error(`no box ${id}`);
  return box;
};

/** Every box at `rest`, then the given ones. */
const all = (rest: BoxState, states: Partial<Record<BoxId, BoxState>>): Record<BoxId, BoxState> => ({
  ...(Object.fromEntries(boxIds.map((id) => [id, rest])) as Record<BoxId, BoxState>),
  ...states,
});

const recorded: ReadonlyArray<readonly [string, TraceExport]> = [
  ["student decision", studentDecisionTrace],
  ["field-check pass-up", fieldCheckPassUpTrace],
  ["reason-check pass-up", reasonCheckPassUpTrace],
  ["hand-off after the teacher's field check", passUpTrace],
  ["malformed output hand-off", malformedHandOffTrace],
  ["duplicate", duplicateTrace],
  ["unreadable", unreadableTrace],
  ["watchdog hand-off", watchdogHandOffTrace],
  ["hand-off with a retried call", retriedHandOffTrace],
  ["teacher decision with shadow (story 33)", decidedTrace],
];

const ruleBoxes: ReadonlyArray<BoxId> = ["entry", "level", "exit", "reject-duplicate", "reject-unreadable", "hand-off"];
const beforeEnding: ReadonlyArray<BoxId> = boxIds.filter((id) => id !== "precedent" && id !== "shadow");

describe("REQ-629: one pure function", () => {
  it("returns equal walks for the same recorded trace", () => {
    for (const [, trace] of recorded) {
      expect(walkStatesOf(trace.entries)).toEqual(walkStatesOf(trace.entries));
    }
  });

  it("reads no clock, timer or random source, and imports nothing but a type", () => {
    const source = readFileSync(resolve(import.meta.dirname, "../src/page/trace/walk.ts"), { encoding: "utf8" });
    expect(source).not.toMatch(/\bDate\b|\bClock\b|setTimeout|setInterval|Math\.random|performance|\bnow\b/);
    expect(source.match(/^import .*$/gm)).toEqual(['import type { TraceEntry } from "./queries.js";']);
    // The scan finds what it looks for.
    expect("const at = Date.now()").toMatch(/\bDate\b/);
  });
});

describe("REQ-630: running only between a box's first entry and its outcome fact", () => {
  it("a trace cut right after a ModelCallStarted: that box running, no rule box running, later boxes not reached", () => {
    expect(inProgressTrace.entries.at(-1)).toMatchObject({ event: "ModelCallStarted", step: "decide/student" });
    const walk = walkStatesOf(inProgressTrace.entries);
    expect(statesOf(walk)).toEqual(
      all("not-reached", {
        entry: "passed",
        intake: "passed",
        extract: "passed",
        "field-check": "passed",
        kind: "passed",
        level: "passed",
        decide: "running",
        // LevelChosen says no shadow run follows.
        shadow: "not-taken",
      }),
    );
    expect(linesOf(walk)).toEqual({
      "extract/student": "passed",
      "field-check/student": "passed",
      "decide/student": "running",
    });
    for (const id of ruleBoxes) expect(boxOf(walk, id).state).not.toBe("running");
    expect(walk.path).toEqual(["entry", "intake", "extract", "field-check", "kind", "level", "decide"]);
    expect(walk.ending).toBeUndefined();
    expect(walk.finished).toBe(false);
  });

  it("a trace cut right after JobReceived: Entry not reached and the path empty", () => {
    const walk = walkStatesOf(
      cutAt(
        studentDecisionTrace,
        studentDecisionTrace.entries.findIndex((e) => e.event === "JobReceived"),
      ).entries,
    );
    expect(boxOf(walk, "entry").state).toBe("not-reached");
    expect(boxOf(walk, "entry").entries.map((e) => e.event)).toEqual(["JobReceived"]);
    expect(walk.path).toEqual([]);
  });

  it("a trace cut between intake's ModelCallMetered and its IntakeChecked: intake is running", () => {
    expect(intakeMeteredTrace.entries.at(-1)).toMatchObject({ event: "ModelCallMetered", step: "intake" });
    const walk = walkStatesOf(intakeMeteredTrace.entries);
    expect(statesOf(walk)).toEqual(all("not-reached", { entry: "passed", intake: "running" }));
  });

  it("a rule box moved by an entry that is not its outcome is never running or stopped", () => {
    const cut = cutAt(studentDecisionTrace, indexOf(studentDecisionTrace, "decide/student", "ModelCallStarted"));
    const started = cut.entries.at(-1) as TraceEntry;
    for (const step of ["level", "exit"] as const) {
      // A copy of a recorded ModelCallStarted, filed under the rule step.
      const extra = { ...started, step } as TraceEntry;
      for (const entries of [cut.entries, watchdogHandOffTrace.entries]) {
        const state = boxOf(walkStatesOf([...entries, extra]), step).state;
        expect(["running", "stopped"]).not.toContain(state);
      }
    }
  });

  const rank: { readonly [state in BoxState]: number } = {
    "not-reached": 0,
    "in-some-cases": 1,
    running: 2,
    passed: 3,
    failed: 3,
    stopped: 3,
    "passed-up": 3,
    "ended-here": 3,
    "not-taken": 3,
  };

  it("never moves a box or a level line backwards over every prefix of every recorded trace", () => {
    for (const [name, trace] of recorded) {
      let before = walkStatesOf([]);
      for (let at = 0; at < trace.entries.length; at++) {
        const now = walkStatesOf(trace.entries.slice(0, at + 1));
        for (const [index, box] of now.boxes.entries()) {
          const was = before.boxes[index];
          if (was === undefined) continue;
          const move = `${name}, entry ${at}, ${box.box}: ${was.state} -> ${box.state}`;
          // A box with level lines opens again when a new level starts.
          const newLevel = box.lines.length > was.lines.length;
          if (!newLevel) {
            expect(rank[box.state], move).toBeGreaterThanOrEqual(rank[was.state]);
            if (rank[was.state] === 3 && was.state !== box.state) {
              expect([was.state, box.state], move).toEqual(["passed", "failed"]);
            }
          }
          for (const [i, line] of was.lines.entries()) {
            const next = box.lines[i];
            const lineMove = `${name}, entry ${at}, ${line.step}: ${line.state} -> ${next?.state}`;
            expect(next?.step, lineMove).toBe(line.step);
            if (line.state !== "running" && next?.state !== line.state) {
              expect([line.state, next?.state], lineMove).toEqual(["passed", "failed"]);
            }
          }
        }
        before = now;
      }
    }
  });
});

describe("REQ-644: a box before the ending that started and never finished is stopped", () => {
  it("the watchdog hand-off: the decision run that started and never ended is stopped; no box is running", () => {
    const walk = walkStatesOf(watchdogHandOffTrace.entries);
    const decide = boxOf(walk, "decide");
    expect(decide.state).toBe("stopped");
    expect(decide.lines).toHaveLength(1);
    expect(decide.lines[0]?.step).toBe("decide/teacher");
    expect(decide.lines[0]?.state).toBe("stopped");
    expect(decide.lines[0]?.entries.map((entry) => entry.event)).toEqual(["RunStarted", "ModelCallStarted"]);
    for (const id of beforeEnding) expect(boxOf(walk, id).state).not.toBe("running");
    expect(walk.boxes.some((box) => box.state === "running")).toBe(false);
  });

  it("the same trace before the hand-off: that box is running", () => {
    const cut = cutAt(watchdogHandOffTrace, indexOf(watchdogHandOffTrace, "watchdog", "HandedOff") - 1);
    expect(boxOf(walkStatesOf(cut.entries), "decide").state).toBe("running");
  });

  it("a shadow run still open after the exit is running, not stopped", () => {
    const cut = cutAt(decidedTrace, indexOf(decidedTrace, "shadow/decide", "ModelCallStarted"));
    const walk = walkStatesOf(cut.entries);
    expect(walk.ending?._tag).toBe("Decided");
    expect(boxOf(walk, "shadow").state).toBe("running");
  });
});

describe("REQ-646: the tail after the exit", () => {
  it("a teacher decision cut after the shadow run's RunStarted: Shadow running, Precedent only in some cases", () => {
    const at = indexOf(decidedTrace, "shadow/decide", "RunStarted");
    expect(decidedTrace.entries.slice(0, at + 1).some((e) => e.event === "PrecedentProposed")).toBe(false);
    expect(decidedTrace.entries.find((e) => e.event === "LevelChosen")?.shadow).toBe(true);
    const walk = walkStatesOf(cutAt(decidedTrace, at).entries);
    expect(boxOf(walk, "shadow").state).toBe("running");
    expect(boxOf(walk, "precedent").state).toBe("in-some-cases");
    expect(boxOf(walk, "precedent").words.short).toBe("Only in some cases");
    expect(walk.finished).toBe(false);
  });

  it("the finished trace: Precedent with no PrecedentProposed is only in some cases, and the walk is finished", () => {
    const walk = walkStatesOf(decidedTrace.entries);
    expect(boxOf(walk, "shadow").state).toBe("passed");
    expect(boxOf(walk, "precedent").state).toBe("in-some-cases");
    expect(walk.finished).toBe(true);
    expect(boxOf(walk, "precedent").words.short).toBe("None recorded");
  });

  it("a decision with LevelChosen shadow true, before its shadow run starts, shows Shadow only in some cases", () => {
    const walk = walkStatesOf(cutAt(decidedTrace, indexOf(decidedTrace, "exit", "DecisionIssued")).entries);
    expect(boxOf(walk, "shadow").state).toBe("in-some-cases");
  });

  it("is not finished while a shadow run is still to come, so Precedent does not read None recorded too early", () => {
    const trace = fieldCheckPassUpTrace;
    const decided = walkStatesOf(cutAt(trace, indexOf(trace, "exit", "DecisionIssued")).entries);
    expect(decided.finished).toBe(false);
    expect(boxOf(decided, "precedent").state).toBe("in-some-cases");
    expect(boxOf(decided, "precedent").words.short).toBe("Only in some cases");
    const proposed = walkStatesOf(cutAt(trace, indexOf(trace, "propose-precedent", "PrecedentProposed")).entries);
    expect(boxOf(proposed, "precedent").state).toBe("passed");
    expect(proposed.finished).toBe(false);
    expect(walkStatesOf(trace.entries).finished).toBe(true);
  });
});

describe("REQ-647: a failed call that was retried fails nothing", () => {
  it("the hand-off whose intake call failed once and was retried: intake passed", () => {
    const intake = retriedHandOffTrace.entries.filter((e) => e.step === "intake").map((e) => e.event);
    expect(intake).toEqual([
      "ModelCallStarted",
      "ModelCallFailed",
      "ModelCallStarted",
      "ModelCallMetered",
      "IntakeChecked",
    ]);
    const walk = walkStatesOf(retriedHandOffTrace.entries);
    expect(boxOf(walk, "intake").state).toBe("passed");
    // Between the failed attempt and the retry the box still runs.
    const failed = retriedHandOffTrace.entries.findIndex((e) => e.event === "ModelCallFailed");
    expect(boxOf(walkStatesOf(cutAt(retriedHandOffTrace, failed).entries), "intake").state).toBe("running");
  });
});

describe("REQ-631: boxes are keyed by the export's names", () => {
  it("an invented step name goes under otherSteps with its entry and stays in the path; the boxes are unchanged", () => {
    const entries = studentDecisionTrace.entries;
    // A copy of the reason check's entry, under a name the walk does not know.
    const invented = { ...(entries.at(-2) as TraceEntry), step: "audit/student" } as TraceEntry;
    const withInvented = [...entries.slice(0, -1), invented, entries.at(-1) as TraceEntry];
    const walk = walkStatesOf(withInvented);
    expect(walk.otherSteps).toHaveLength(1);
    expect(walk.otherSteps[0]?.step).toBe("audit/student");
    expect(walk.otherSteps[0]?.entries[0]).toBe(invented);
    expect(walk.otherSteps[0]?.state).toBe("passed");
    expect(walk.path).toEqual([
      "entry",
      "intake",
      "extract",
      "field-check",
      "kind",
      "level",
      "decide",
      "reason-check",
      "audit/student",
      "exit",
    ]);
    expect(walk.boxes).toEqual(walkStatesOf(entries).boxes);
  });
});

describe("finished", () => {
  it("is false while a step the walk does not know is still running", () => {
    const entries = studentDecisionTrace.entries;
    const started = entries.find((e) => e.event === "ModelCallStarted") as TraceEntry;
    // A copy of a recorded ModelCallStarted under an unknown name, before the exit: stopped; after it: running.
    const after = [...entries, { ...started, step: "audit/student" } as TraceEntry];
    const walk = walkStatesOf(after);
    expect(walk.otherSteps[0]?.state).toBe("running");
    expect(walk.finished).toBe(false);
    expect(walkStatesOf(entries).finished).toBe(true);
  });
});

describe("REQ-632: the path the job took", () => {
  it("lists each reached box once, in the order the entries first reach it", () => {
    for (const [name, trace] of recorded) {
      const walk = walkStatesOf(trace.entries);
      const reached = walk.boxes
        .filter((box) => box.entries.length > 0 && box.state !== "not-reached")
        .map((box) => box.box);
      expect([...walk.path].sort(), name).toEqual([...reached].sort());
      const firstAt = (id: string) =>
        Math.min(...(walk.boxes.find((box) => box.box === id)?.entries ?? []).map((e) => trace.entries.indexOf(e)));
      const order = walk.path.map(firstAt);
      expect(order, name).toEqual([...order].sort((a, b) => a - b));
    }
  });
});

describe("REQ-634: values as sent", () => {
  it("each box and line holds the export's own entries, the same objects, in append order", () => {
    for (const [, trace] of recorded) {
      const walk = walkStatesOf(trace.entries);
      const held = walk.boxes.flatMap((box) => box.entries);
      for (const entry of held) expect(trace.entries).toContain(entry);
      for (const box of walk.boxes) {
        const order = box.entries.map((e) => trace.entries.indexOf(e));
        expect(order).toEqual([...order].sort((a, b) => a - b));
        for (const line of box.lines) for (const entry of line.entries) expect(box.entries).toContain(entry);
      }
      // Every entry with a step, and JobReceived, is held once.
      const stepped = trace.entries.filter((e) => e.step !== undefined || e.event === "JobReceived");
      expect(held.length + walk.otherSteps.flatMap((s) => s.entries).length).toBe(stepped.length);
    }
  });

  it("scores with threshold and label, cost with label and basis, tokens with label, as the export sent them", () => {
    const walk = walkStatesOf(fieldCheckPassUpTrace.entries);
    const line = boxOf(walk, "field-check").lines.find((l) => l.step === "field-check/student");
    const checked = line?.entries.find((e) => e.event === "FieldChecked");
    const exported = fieldCheckPassUpTrace.entries.find(
      (e) => e.step === "field-check/student" && e.event === "FieldChecked",
    );
    expect(checked).toBe(exported);
    expect(checked?.scores).toBe(exported?.scores);
    expect(checked?.threshold).toEqual({ value: 0.9, label: "counted" });
    expect(checked?.scores?.[0]?.score.label).toBe("counted");
    const intake = boxOf(walk, "intake").entries.find((e) => e.event === "IntakeChecked");
    expect(intake?.score?.label).toBe("counted");
    expect(intake?.threshold?.label).toBe("counted");
    const metered = boxOf(walk, "decide").lines[0]?.entries.find((e) => e.event === "ModelCallMetered");
    expect(metered?.cost).toMatchObject({ label: "converted", basis: "list-price equivalent" });
    expect(metered?.inputTokens?.label).toBe("estimated");
    expect(metered?.outputTokens?.label).toBe("estimated");
    expect(fieldCheckPassUpTrace.entries).toContain(metered);
  });

  it("a run's level line carries no outcome: its words say ended; the outcome is on Exit", () => {
    const walk = walkStatesOf(studentDecisionTrace.entries);
    expect(boxOf(walk, "decide").words.sentence).toBe("Decide: Passed (student, ended)");
    expect(boxOf(walk, "decide").lines[0]).not.toHaveProperty("outcome");
    expect(boxOf(walk, "exit").words.short).toBe("Accepted");
  });
});

describe("REQ-633: the student decision", () => {
  const walk = walkStatesOf(studentDecisionTrace.entries);
  it("has its boxes, lines, path and ending", () => {
    // Only the teacher proposes a precedent; LevelChosen says no shadow run.
    expect(statesOf(walk)).toEqual(
      all("not-taken", {
        entry: "passed",
        intake: "passed",
        extract: "passed",
        "field-check": "passed",
        kind: "passed",
        level: "passed",
        decide: "passed",
        "reason-check": "passed",
        exit: "ended-here",
      }),
    );
    expect(linesOf(walk)).toEqual({
      "extract/student": "passed",
      "field-check/student": "passed",
      "decide/student": "passed",
      "reason-check/student": "passed",
    });
    expect(walk.path).toEqual([
      "entry",
      "intake",
      "extract",
      "field-check",
      "kind",
      "level",
      "decide",
      "reason-check",
      "exit",
    ]);
    expect(walk.ending).toEqual({ _tag: "Decided", entry: studentDecisionTrace.entries.at(-1) });
    expect(walk.finished).toBe(true);
    expect(walk.otherSteps).toEqual([]);
    expect(boxOf(walk, "level").words.short).toBe("Student: earned");
  });
});

describe("REQ-633: the field-check pass-up, the teacher decides", () => {
  const walk = walkStatesOf(fieldCheckPassUpTrace.entries);
  it("has its boxes, lines, path and ending", () => {
    expect(statesOf(walk)).toEqual(
      all("not-taken", {
        entry: "passed",
        intake: "passed",
        extract: "passed",
        "field-check": "passed",
        "pass-up-fields": "passed-up",
        kind: "passed",
        level: "passed",
        decide: "passed",
        "reason-check": "passed",
        exit: "ended-here",
        precedent: "passed",
        shadow: "passed",
      }),
    );
    expect(linesOf(walk)).toEqual({
      "extract/student": "passed",
      "extract/teacher": "passed",
      "field-check/student": "failed",
      "field-check/teacher": "passed",
      "decide/teacher": "passed",
      "reason-check/teacher": "passed",
    });
    expect(boxOf(walk, "pass-up-fields").entries.map((e) => e.event)).toEqual(["PassedUp"]);
    expect(boxOf(walk, "pass-up-fields").words.short).toBe("Taken: check failed");
    expect(boxOf(walk, "precedent").entries.map((e) => e.event)).toEqual(["PrecedentProposed"]);
    expect(walk.path).toEqual([
      "entry",
      "intake",
      "extract",
      "field-check",
      "pass-up-fields",
      "kind",
      "level",
      "decide",
      "reason-check",
      "exit",
      "precedent",
      "shadow",
    ]);
    expect(walk.ending?._tag).toBe("Decided");
  });
});

describe("REQ-633: the reason-check pass-up, the teacher decides", () => {
  const walk = walkStatesOf(reasonCheckPassUpTrace.entries);
  it("has its boxes, lines, path and ending", () => {
    expect(statesOf(walk)).toEqual(
      all("not-taken", {
        entry: "passed",
        intake: "passed",
        extract: "passed",
        "field-check": "passed",
        kind: "passed",
        level: "passed",
        decide: "passed",
        "reason-check": "passed",
        "pass-up-decision": "passed-up",
        exit: "ended-here",
        // The teacher decided and proposed no precedent.
        precedent: "in-some-cases",
      }),
    );
    expect(linesOf(walk)).toEqual({
      "extract/student": "passed",
      "field-check/student": "passed",
      "decide/student": "passed",
      "decide/teacher": "passed",
      "reason-check/student": "failed",
      "reason-check/teacher": "passed",
    });
    // The export records the reason-check pass-up under the student's reason check.
    expect(boxOf(walk, "pass-up-decision").entries.map((e) => [e.event, e.step])).toEqual([
      ["PassedUp", "reason-check/student"],
    ]);
    expect(walk.path).toEqual([
      "entry",
      "intake",
      "extract",
      "field-check",
      "kind",
      "level",
      "decide",
      "reason-check",
      "pass-up-decision",
      "exit",
    ]);
    expect(walk.ending?._tag).toBe("Decided");
  });
});

describe("REQ-633: the hand-off after the teacher's field check (story 33's recorded trace)", () => {
  const walk = walkStatesOf(passUpTrace.entries);
  it("has its boxes, lines, path and ending", () => {
    expect(statesOf(walk)).toEqual(
      all("not-taken", {
        entry: "passed",
        intake: "passed",
        extract: "passed",
        "field-check": "failed",
        "pass-up-fields": "passed-up",
        "hand-off": "ended-here",
      }),
    );
    expect(linesOf(walk)).toEqual({
      "extract/student": "passed",
      "extract/teacher": "passed",
      "field-check/student": "failed",
      "field-check/teacher": "failed",
    });
    expect(walk.path).toEqual(["entry", "intake", "extract", "field-check", "pass-up-fields", "hand-off"]);
    expect(walk.ending).toEqual({
      _tag: "HandedOff",
      from: "field-check/teacher",
      trigger: { _tag: "CheckFailed", check: "field-check" },
      entry: passUpTrace.entries.at(-1),
    });
    expect(boxOf(walk, "hand-off").words.sentence).toBe("Hand-off: Check failed, from Field check");
  });
});

describe("REQ-633: the malformed output pass-up, then the hand-off", () => {
  const walk = walkStatesOf(malformedHandOffTrace.entries);
  it("has its boxes, lines, path and ending", () => {
    expect(statesOf(walk)).toEqual(
      all("not-taken", {
        entry: "passed",
        intake: "passed",
        extract: "failed",
        "pass-up-fields": "passed-up",
        "hand-off": "ended-here",
      }),
    );
    // Each run ended (`RunEnded`) without a proposal: the trigger fails its line, over its RunEnded.
    expect(linesOf(walk)).toEqual({ "extract/student": "failed", "extract/teacher": "failed" });
    expect(boxOf(walk, "extract").lines[0]?.entries.map((e) => e.event)).toContain("RunEnded");
    expect(walk.path).toEqual(["entry", "intake", "extract", "pass-up-fields", "hand-off"]);
    expect(walk.ending).toMatchObject({
      _tag: "HandedOff",
      from: "field-check/teacher",
      trigger: { _tag: "MalformedOutput" },
    });
    expect(boxOf(walk, "pass-up-fields").words.short).toBe("Taken: malformed");
  });
});

describe("REQ-633: the duplicate", () => {
  const walk = walkStatesOf(duplicateTrace.entries);
  it("has its boxes, path and ending", () => {
    expect(statesOf(walk)).toEqual(all("not-taken", { entry: "failed", "reject-duplicate": "ended-here" }));
    expect(walk.path).toEqual(["entry", "reject-duplicate"]);
    expect(walk.ending).toEqual({ _tag: "RejectedByRule", step: "entry", entry: duplicateTrace.entries.at(-1) });
    expect(boxOf(walk, "reject-duplicate").words.short).toBe("A duplicate");
  });
});

describe("REQ-633: the unreadable image", () => {
  const walk = walkStatesOf(unreadableTrace.entries);
  it("has its boxes, path and ending", () => {
    expect(statesOf(walk)).toEqual(
      all("not-taken", { entry: "passed", intake: "failed", "reject-unreadable": "ended-here" }),
    );
    expect(walk.path).toEqual(["entry", "intake", "reject-unreadable"]);
    expect(walk.ending).toEqual({ _tag: "RejectedByRule", step: "intake", entry: unreadableTrace.entries.at(-1) });
  });
});

describe("REQ-633: the watchdog hand-off", () => {
  const walk = walkStatesOf(watchdogHandOffTrace.entries);
  it("has its boxes, lines, path and ending", () => {
    expect(statesOf(walk)).toEqual(
      all("not-taken", {
        entry: "passed",
        intake: "passed",
        extract: "passed",
        "field-check": "passed",
        kind: "passed",
        level: "passed",
        decide: "stopped",
        "hand-off": "ended-here",
      }),
    );
    expect(linesOf(walk)).toEqual({
      "extract/student": "passed",
      "field-check/student": "passed",
      "decide/teacher": "stopped",
    });
    expect(boxOf(walk, "hand-off").entries.map((e) => [e.event, e.step])).toEqual([["HandedOff", "watchdog"]]);
    expect(walk.path).toEqual(["entry", "intake", "extract", "field-check", "kind", "level", "decide", "hand-off"]);
    expect(walk.ending).toEqual({
      _tag: "HandedOff",
      from: "decide/teacher",
      trigger: { _tag: "Watchdog" },
      entry: watchdogHandOffTrace.entries.at(-1),
    });
    expect(boxOf(walk, "hand-off").words.short).toBe("Watchdog: Decide");
    expect(boxOf(walk, "decide").words.short).toBe("Stopped, not finished");
  });
});

describe("words", () => {
  it("every box of every recorded trace has a short label of about 18 characters and a sentence", () => {
    for (const [, trace] of [...recorded, ["in progress", inProgressTrace] as const]) {
      for (const box of walkStatesOf(trace.entries).boxes) {
        expect(box.words.short.length).toBeGreaterThan(0);
        expect(box.words.short.length, box.words.short).toBeLessThanOrEqual(22);
        expect(box.words.sentence).toContain(box.words.short);
      }
    }
  });
});
