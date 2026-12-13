/**
 * Example jobs for bundle publication tests (story 48): a job written through Record as the walk and the verdict handler
 * would leave it, with the stub pack.
 */
import { JobId, RunId, UserId } from "@kernel/domain/ids";
import { Record } from "@kernel/kernel/record/Record";
import { settingsOf } from "@kernel/kernel/settings/Settings";
import type { stubPack } from "@kernel/test-utils/stubPack";
import { Effect } from "effect";

const uuid7 = (): string => Bun.randomUUIDv7();

/** The current policy version's id: the bootstrap's applied `policy` change. */
const policyVersionId = Effect.gen(function* () {
  const settings = yield* settingsOf<typeof stubPack>();
  return (yield* settings.policy).policyVersionId;
});

type Issue = "run" | "rule" | "none";

/**
 * Writes a job as the walk and the verdict handler would leave it: `JobReceived`; with `issue` "run", a decision run
 * (`RunStarted`, `RunEnded` with the ruling) and its `DecisionIssued`; with "rule", a rule's `DecisionIssued`; with
 * "none", a `HandedOff`. Then the verdict, when one is given, and `DecisionReversed` when it disagrees.
 */
export const writeJob = (a: {
  readonly issue: Issue;
  readonly issued?: "yes" | "no";
  readonly verdict?: "yes" | "no";
}) =>
  Effect.gen(function* () {
    const record = yield* Record;
    const jobId = JobId.make(uuid7());
    const issued = a.issued ?? "yes";
    const imageId = yield* record.storeImage(
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, ...new TextEncoder().encode(jobId)]),
      "image/png",
    );
    const policy = yield* policyVersionId;
    const append = (event: unknown, withJob = false) =>
      record.append({ event: event as never, ...(withJob ? { jobId } : {}) });
    yield* append({
      _tag: "JobReceived",
      jobId,
      item: { title: "A book", imageId },
      submitter: UserId.make(uuid7()),
      policyVersionId: policy,
    });
    const runId = RunId.make(uuid7());
    const input = {
      jobId,
      topic: "books",
      size: 3,
      policyVersionId: policy,
      precedentIds: [],
      budgetLimit: 1000,
    };
    const proposal = { outcome: issued, ruleId: "r1", reason: `Rule r1 covers books (${jobId}).`, confidence: 0.9 };
    if (a.issue === "run") {
      const run = { runId, level: "student", purpose: "live" } as const;
      yield* append({
        _tag: "RunStarted",
        ...run,
        subject: { _tag: "Job", jobId },
        step: "decide/student",
        identity: "chooser",
        input,
      });
      yield* append({ _tag: "RunEnded", ...run, identity: "chooser", ending: { _tag: "Proposed", proposal } }, true);
    }
    if (a.issue === "none") {
      yield* append({ _tag: "HandedOff", jobId, trigger: { _tag: "CheckFailed", check: "field-check" } });
    } else {
      yield* append({
        _tag: "DecisionIssued",
        jobId,
        outcome: issued,
        reason: proposal.reason,
        provisional: true,
        by: a.issue === "run" ? { _tag: "Run", runId, level: "student" } : { _tag: "Rule", rule: "duplicate" },
      });
    }
    if (a.verdict !== undefined) {
      yield* append({
        _tag: "VerdictReceived",
        jobId,
        judge: UserId.make(uuid7()),
        verdict: a.verdict,
        form: { note: "" },
      });
      if (a.issue !== "none" && a.verdict !== issued) {
        yield* append({ _tag: "DecisionReversed", jobId, issued, judged: a.verdict });
      }
    }
    return { jobId, input, proposal, answer: issued };
  });
