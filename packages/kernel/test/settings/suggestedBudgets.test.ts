/**
 * The suggested run budget's rule (story 60, REQ-231): three times the median, rounded up to a whole micro-USD.
 */
import { describe, expect, it } from "@effect/vitest";
import { suggestedBudgetsOf, threeTimesMedian } from "@kernel/kernel/settings/suggestedBudgets";

describe("REQ-231: three times the median run", () => {
  it("is absent for no runs, never zero", () => {
    expect(threeTimesMedian([])).toBeUndefined();
    expect(suggestedBudgetsOf([])).toEqual([]);
  });

  it("takes the middle run of an odd count and the mean of the two middle runs of an even count", () => {
    expect(threeTimesMedian([300, 100, 200])).toBe(600);
    expect(threeTimesMedian([100, 200, 300, 400])).toBe(750);
    // 3 * (1 + 2) / 2 = 4.5, rounded up.
    expect(threeTimesMedian([1, 2])).toBe(5);
  });

  it("counts ended runs whose calls all ended, a failed call billing nothing", () => {
    const rows = [
      { type: "RunStarted", payload: { runId: "r1", identity: "decider", purpose: "live", subject: { _tag: "Job" } } },
      { type: "ModelCallStarted", payload: { callId: "c1", runId: "r1" } },
      { type: "ModelCallFailed", payload: { callId: "c1" } },
      { type: "ModelCallStarted", payload: { callId: "c2", runId: "r1" } },
      { type: "ModelCallMetered", payload: { callId: "c2", cost: { microUsd: 70 } } },
      { type: "RunEnded", payload: { runId: "r1" } },
      // A call with no end: the run's cost is unknown.
      { type: "RunStarted", payload: { runId: "r2", identity: "decider", purpose: "live", subject: { _tag: "Job" } } },
      { type: "ModelCallStarted", payload: { callId: "c3", runId: "r2" } },
      { type: "RunEnded", payload: { runId: "r2" } },
      // Only failed calls: no metered cost, not counted.
      { type: "RunStarted", payload: { runId: "r3", identity: "decider", purpose: "live", subject: { _tag: "Job" } } },
      { type: "ModelCallStarted", payload: { callId: "c4", runId: "r3" } },
      { type: "ModelCallFailed", payload: { callId: "c4" } },
      { type: "RunEnded", payload: { runId: "r3" } },
      // A run stopped on its budget is left out.
      { type: "RunStarted", payload: { runId: "r4", identity: "decider", purpose: "live", subject: { _tag: "Job" } } },
      { type: "ModelCallStarted", payload: { callId: "c6", runId: "r4" } },
      { type: "ModelCallMetered", payload: { callId: "c6", cost: { microUsd: 5000 } } },
      { type: "RunEnded", payload: { runId: "r4", ending: { _tag: "StoppedOnBudget" } } },
      // A scoring-model call has no run.
      { type: "ModelCallStarted", payload: { callId: "c5" } },
      { type: "ModelCallMetered", payload: { callId: "c5", cost: { microUsd: 9 } } },
    ];
    expect(suggestedBudgetsOf(rows)).toEqual([
      { identity: "decider", microUsd: { value: 210, label: "estimated" }, runs: { value: 1, label: "counted" } },
    ]);
  });

  it("REQ-408: counts a job's live and shadow runs, the analyst's question and the distiller's distillation only", () => {
    const run = (runId: string, identity: string, started: Record<string, unknown>, microUsd: number) => [
      { type: "RunStarted", payload: { runId, identity, ...started } },
      { type: "ModelCallStarted", payload: { callId: `${runId}-c`, runId } },
      { type: "ModelCallMetered", payload: { callId: `${runId}-c`, cost: { microUsd } } },
      { type: "RunEnded", payload: { runId } },
    ];
    const rows = [
      ...run("live", "decider", { purpose: "live", subject: { _tag: "Job", jobId: "j" } }, 10),
      ...run("shadow", "decider", { purpose: "shadow", subject: { _tag: "Job", jobId: "j" } }, 20),
      ...run("replay", "decider", { purpose: "replay", subject: { _tag: "Job", jobId: "j" } }, 9000),
      ...run("job-question", "decider", { purpose: "question", subject: { _tag: "Job", jobId: "j" } }, 9000),
      ...run("question", "analyst", { purpose: "question", subject: { _tag: "Question", questionId: "q" } }, 40),
      ...run("question-live", "analyst", { purpose: "live", subject: { _tag: "Question", questionId: "q" } }, 9000),
      ...run(
        "other-question",
        "decider",
        { purpose: "question", subject: { _tag: "Question", questionId: "q" } },
        9000,
      ),
      ...run("distill", "distiller", { purpose: "live", subject: { _tag: "Distillation", distillationId: "d" } }, 50),
      ...run(
        "distill-replay",
        "distiller",
        { purpose: "replay", subject: { _tag: "Distillation", distillationId: "d" } },
        9000,
      ),
      ...run(
        "other-distill",
        "analyst",
        { purpose: "live", subject: { _tag: "Distillation", distillationId: "d" } },
        9000,
      ),
      ...run("no-purpose", "decider", { subject: { _tag: "Job", jobId: "j" } }, 9000),
      ...run("unknown-purpose", "decider", { purpose: "drill", subject: { _tag: "Job", jobId: "j" } }, 9000),
      ...run("no-subject", "decider", { purpose: "live" }, 9000),
      ...run("unknown-subject", "decider", { purpose: "live", subject: { _tag: "Batch" } }, 9000),
      ...run("distill-no-purpose", "distiller", { subject: { _tag: "Distillation", distillationId: "d" } }, 9000),
    ];
    expect(suggestedBudgetsOf(rows)).toEqual([
      { identity: "analyst", microUsd: { value: 120, label: "estimated" }, runs: { value: 1, label: "counted" } },
      // live 10 and shadow 20: 3 * (10 + 20) / 2 = 45.
      { identity: "decider", microUsd: { value: 45, label: "estimated" }, runs: { value: 2, label: "counted" } },
      { identity: "distiller", microUsd: { value: 150, label: "estimated" }, runs: { value: 1, label: "counted" } },
    ]);
  });
});
