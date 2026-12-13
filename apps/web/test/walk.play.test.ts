/**
 * The walk, live, in the whole app (story 107, REQ-635, REQ-637, REQ-638, REQ-641, REQ-642, REQ-643, INV-17, INV-20):
 * the real `App` on `TestHost` over the scripted server of `appWorld.ts`, whose update stream is a real event stream
 * the test writes notices into as bytes (`data: …`). The walk reads the trace export and that one stream only; time is
 * the `TestClock`.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { HtmlLocator } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { AppRoute } from "../src/routes.js";
import { UUID7, UUID7_B } from "./fixtures.js";
import { accounts, dropStreams, makeServer, runApp, type ServerState, urlOf } from "./support/appWorld.js";
import {
  fieldCheckPassUpJson,
  fieldCheckPassUpTrace,
  indexOf,
  studentDecisionJson,
  studentDecisionTrace,
  watchdogHandOffJson,
} from "./walkFixtures.js";

type Play = Parameters<Parameters<typeof runApp>[2]>[0];

/** The job in flight: the student decision cut right after the decision run's `ModelCallStarted`. */
const RUNNING = "01a27013-ec2f-70c4-8f32-c08348b45a95";
const runningJson = {
  ...studentDecisionJson,
  entries: studentDecisionJson.entries.slice(
    0,
    indexOf(studentDecisionTrace, "decide/student", "ModelCallStarted") + 1,
  ),
};
/** Another job, finished: the watchdog hand-off. */
const OTHER = watchdogHandOffJson.jobId;
/** A finished job of its own id: the student decision as recorded. */
const DECIDED = "01a27013-ec2f-70c4-8f32-c08348b40000";
const decidedJson = { ...studentDecisionJson, jobId: DECIDED };

const row = (jobId: string, status: "open" | "decided" | "handed-off" = "open") => ({
  jobId,
  at: "2026-12-13T01:04:57.080Z",
  workingDay: 3,
  imageIds: [],
  status,
});

/** Decided, with the student's shadow run still running after the exit: not finished. */
const SHADOWING = fieldCheckPassUpJson.jobId;
const shadowingJson = {
  ...fieldCheckPassUpJson,
  entries: fieldCheckPassUpJson.entries.slice(
    0,
    indexOf(fieldCheckPassUpTrace, "shadow/decide", "ModelCallStarted") + 1,
  ),
};

const traces = {
  [RUNNING]: runningJson,
  [OTHER]: watchdogHandOffJson,
  [DECIDED]: decidedJson,
  [SHADOWING]: shadowingJson,
};

const operatorServer = (extra?: Partial<ServerState>) =>
  makeServer({ signedIn: accounts.operator, traces, jobRows: [row(OTHER, "handed-off")], ...extra });

const macrotask = Effect.promise(() => new Promise<void>((resume) => setTimeout(resume, 20)));

/** One notice on the open update stream, as the server writes it; then the app has read it. */
const sendNotice = (state: ServerState, subject: unknown) =>
  Effect.gen(function* () {
    const notice = { _tag: "updates", eventId: UUID7_B, ...(subject === undefined ? {} : { subject }) };
    state.streams[0]?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(notice)}\n\n`));
    yield* macrotask;
    yield* TestHost.settle;
  });

const job = (jobId: string) => ({ _tag: "Job", jobId });

const count = (state: ServerState, route: string) => state.requests.filter((r) => r === route).length;
const traceRoute = (jobId: string) => `GET /api/exports/trace/${jobId}`;

const walkCard = Locator.className("walk");
const freshnessOf = (play: Play) => {
  const node = Locator.all(play.root.get(walkCard), Locator.className("muted")).find(
    (n) => n._tag === "Element" && n.attrs["data-freshness"] !== undefined,
  );
  return node === undefined ? undefined : Locator.textOf(node);
};

const wait = (play: Play) =>
  Effect.gen(function* () {
    yield* macrotask;
    yield* TestHost.settle;
    yield* play.expect(walkCard).toExist();
  });

describe("the walk is the operator's (REQ-635, INV-17)", () => {
  for (const account of [accounts.employee, accounts.finance]) {
    it.effect(`${account.role}: the run trace's URL leads to their own first screen; no walk is drawn`, () => {
      const server = makeServer({ signedIn: account, traces, jobRows: [row(RUNNING)] });
      return runApp(server, `/console/trace/${RUNNING}`, (play, router) =>
        Effect.gen(function* () {
          yield* play.expect(HtmlLocator.role("button", { name: account.name })).toExist();
          expect(urlOf(router).startsWith("/console")).toBe(false);
          yield* play.expect(walkCard).toBeAbsent();
          expect(count(server.state, traceRoute(RUNNING))).toBe(0);
        }),
      );
    });
  }

  it.effect("operator: the walk card above the summary", () =>
    runApp(operatorServer(), `/console/trace/${RUNNING}`, (play) =>
      Effect.gen(function* () {
        yield* wait(play);
        yield* play.expect(HtmlLocator.role("heading", { name: "Walk" })).toExist();
      }),
    ),
  );
});

describe("a step changes when its event lands (REQ-637, REQ-636)", () => {
  it.effect("30 notices in 10 s: the shown trace is fetched at most once a second; another job's never", () => {
    const server = operatorServer();
    return runApp(server, `/console/trace/${RUNNING}`, (play) =>
      Effect.gen(function* () {
        yield* wait(play);
        yield* play.expect(HtmlLocator.role("status", { name: "Live updates: Live" })).toExist();
        const before = count(server.state, traceRoute(RUNNING));
        const jobsBefore = count(server.state, "GET /api/exports/jobs");
        for (let i = 0; i < 30; i++) {
          yield* sendNotice(server.state, job(i % 3 === 0 ? OTHER : RUNNING));
          yield* TestClock.adjust("333 millis");
          yield* TestHost.settle;
        }
        yield* TestClock.adjust("2 seconds");
        yield* TestHost.settle;
        const refetched = count(server.state, traceRoute(RUNNING)) - before;
        expect(refetched).toBeGreaterThanOrEqual(1);
        expect(refetched).toBeLessThanOrEqual(10);
        expect(count(server.state, traceRoute(OTHER))).toBe(0);
        // The jobs export still refetches on every notice.
        expect(count(server.state, "GET /api/exports/jobs") - jobsBefore).toBe(30);
      }),
    );
  });

  it.effect("a notice for another job, or for no job, does not refetch the shown trace", () => {
    const server = operatorServer();
    return runApp(server, `/console/trace/${RUNNING}`, (play) =>
      Effect.gen(function* () {
        yield* wait(play);
        yield* play.expect(HtmlLocator.role("status", { name: "Live updates: Live" })).toExist();
        const before = count(server.state, traceRoute(RUNNING));
        yield* sendNotice(server.state, job(OTHER));
        yield* sendNotice(server.state, { _tag: "Question", questionId: UUID7 });
        yield* sendNotice(server.state, undefined);
        yield* TestClock.adjust("5 seconds");
        yield* TestHost.settle;
        expect(count(server.state, traceRoute(RUNNING))).toBe(before);
        expect(count(server.state, traceRoute(OTHER))).toBe(0);
        // A notice naming it: one refetch, a second later.
        yield* sendNotice(server.state, job(RUNNING));
        expect(count(server.state, traceRoute(RUNNING))).toBe(before);
        yield* TestClock.adjust("1 second");
        yield* TestHost.settle;
        expect(count(server.state, traceRoute(RUNNING))).toBe(before + 1);
      }),
    );
  });

  it.effect("the walk moves when the refetched trace has the next event", () => {
    const server = operatorServer();
    return runApp(server, `/console/trace/${RUNNING}`, (play) =>
      Effect.gen(function* () {
        yield* wait(play);
        yield* play.expect(HtmlLocator.role("status", { name: "Live updates: Live" })).toExist();
        const decide = Locator.and(Locator.className("walk-node"), Locator.attr("data-box", "decide"));
        yield* play.expect(decide).toHaveAttribute("data-state", "running");
        yield* play.expect(Locator.text("Now: 6 Decide, running at the student level")).toExist();
        expect(freshnessOf(play)).toBe("live");
        // The record moves on: the whole recorded job.
        server.state.traces = { ...traces, [RUNNING]: studentDecisionJson };
        yield* sendNotice(server.state, job(RUNNING));
        yield* TestClock.adjust("1 second");
        yield* TestHost.settle;
        yield* play.expect(decide).toHaveAttribute("data-state", "passed");
        yield* play.expect(Locator.text("Ended at 8 Exit: Accepted")).toExist();
        expect(freshnessOf(play)).toBe("recorded run");
      }),
    );
  });
});

describe("a job shown again", () => {
  it.effect("its trace is fetched again: a job that moved on while another was shown shows its new state", () => {
    const server = operatorServer();
    return runApp(server, `/console/trace/${RUNNING}`, (play, router) =>
      Effect.gen(function* () {
        yield* wait(play);
        const decide = Locator.and(Locator.className("walk-node"), Locator.attr("data-box", "decide"));
        yield* play.expect(decide).toHaveAttribute("data-state", "running");
        yield* router.push(AppRoute.ConsoleTraceJob({ params: { jobId: OTHER } }));
        yield* play.expect(Locator.text("Ended at Hand-off: Watchdog: Decide")).toExist();
        // Meanwhile the job ended, and no notice reached this screen for it.
        server.state.traces = { ...traces, [RUNNING]: studentDecisionJson };
        yield* router.push(AppRoute.ConsoleTraceJob({ params: { jobId: RUNNING } }));
        yield* TestHost.settle;
        yield* play.expect(decide).toHaveAttribute("data-state", "passed");
        yield* play.expect(Locator.text("Ended at 8 Exit: Accepted")).toExist();
      }),
    );
  });
});

describe("polling stays the fallback (REQ-638)", () => {
  it.effect(
    "stream down: the dot says so, the card says polling, the trace is polled; the reconnect refetches it",
    () => {
      const server = operatorServer();
      return runApp(server, `/console/trace/${RUNNING}`, (play) =>
        Effect.gen(function* () {
          yield* wait(play);
          yield* play.expect(HtmlLocator.role("status", { name: "Live updates: Live" })).toExist();
          expect(freshnessOf(play)).toBe("live");
          server.state.down.add("GET /api/exports/updates");
          dropStreams(server.state);
          yield* macrotask;
          yield* TestHost.settle;
          yield* play.expect(HtmlLocator.role("status", { name: "Live updates: Reconnecting" })).toExist();
          expect(freshnessOf(play)).toBe("polling every 10 seconds");
          const before = count(server.state, traceRoute(RUNNING));
          yield* TestClock.adjust("11 seconds");
          yield* TestHost.settle;
          expect(count(server.state, traceRoute(RUNNING))).toBe(before + 1);
          yield* TestClock.adjust("10 seconds");
          yield* TestHost.settle;
          expect(count(server.state, traceRoute(RUNNING))).toBe(before + 2);
          // Back up: Live, and one refetch for the notices lost meanwhile.
          server.state.down.delete("GET /api/exports/updates");
          const down = count(server.state, traceRoute(RUNNING));
          for (let i = 0; i < 12 && server.state.streams.length === 0; i++) {
            yield* TestClock.adjust("1 second");
            yield* TestHost.settle;
          }
          yield* macrotask;
          yield* TestHost.settle;
          yield* play.expect(HtmlLocator.role("status", { name: "Live updates: Live" })).toExist();
          yield* TestClock.adjust("1 second");
          yield* TestHost.settle;
          expect(count(server.state, traceRoute(RUNNING))).toBeGreaterThan(down);
          expect(freshnessOf(play)).toBe("live");
        }),
      );
    },
  );
});

describe("a decided job whose shadow run still runs is not finished (REQ-638)", () => {
  it.effect("live while the stream is Live, polling every 10 seconds when it is down", () => {
    const server = operatorServer();
    return runApp(server, `/console/trace/${SHADOWING}`, (play) =>
      Effect.gen(function* () {
        yield* wait(play);
        yield* play.expect(HtmlLocator.role("status", { name: "Live updates: Live" })).toExist();
        yield* play
          .expect(Locator.and(Locator.className("walk-node"), Locator.attr("data-box", "shadow")))
          .toHaveAttribute("data-state", "running");
        expect(freshnessOf(play)).toBe("live");
        server.state.down.add("GET /api/exports/updates");
        dropStreams(server.state);
        yield* macrotask;
        yield* TestHost.settle;
        yield* play.expect(HtmlLocator.role("status", { name: "Live updates: Reconnecting" })).toExist();
        expect(freshnessOf(play)).toBe("polling every 10 seconds");
      }),
    );
  });
});

describe("follow new jobs (REQ-641)", () => {
  it.effect("on: waits for the next receipt, opens a new job as it arrives; a job picked by hand turns it off", () => {
    const server = operatorServer();
    return runApp(server, "/console/trace", (play, router) =>
      Effect.gen(function* () {
        const follow = HtmlLocator.role("switch", { name: /Follow new jobs/ });
        yield* play.expect(follow).toHaveAttribute("aria-checked", "false");
        yield* play.expect(HtmlLocator.role("heading", { name: "Choose a job" })).toExist();
        yield* play.click(follow);
        yield* play.expect(follow).toHaveAttribute("aria-checked", "true");
        yield* play.expect(Locator.text("Waiting for the next receipt")).toExist();
        // The newest job already listed is not new: nothing opens.
        expect(urlOf(router)).toBe("/console/trace");
        yield* play.expect(HtmlLocator.role("status", { name: "Live updates: Live" })).toExist();
        // A receipt arrives: its job is the last row of the jobs export, and a notice names it.
        server.state.jobRows = [row(OTHER, "handed-off"), row(RUNNING)];
        yield* sendNotice(server.state, job(RUNNING));
        expect(urlOf(router)).toBe(`/console/trace/${RUNNING}`);
        yield* wait(play);
        yield* play.expect(Locator.text("Now: 6 Decide, running at the student level")).toExist();
        yield* play.expect(follow).toHaveAttribute("aria-checked", "true");
        // Picking a job by hand turns follow off.
        yield* play.click(Locator.and(Locator.className("rail-item"), Locator.attr("href", `/console/trace/${OTHER}`)));
        yield* play.expect(follow).toHaveAttribute("aria-checked", "false");
        // Off: a new job does not open.
        server.state.jobRows = [row(OTHER, "handed-off"), row(RUNNING), row(DECIDED, "decided")];
        yield* sendNotice(server.state, job(DECIDED));
        expect(urlOf(router)).not.toBe(`/console/trace/${DECIDED}`);
      }),
    );
  });
});

describe("follow before the jobs export loads (REQ-641)", () => {
  it.effect("turned on before the list loads: the jobs already listed open nothing; a later new job opens", () => {
    const server = operatorServer({ jobRows: [row(OTHER, "handed-off"), row(DECIDED, "decided")] });
    server.state.slow.add("GET /api/exports/jobs");
    return runApp(server, "/console/trace", (play, router) =>
      Effect.gen(function* () {
        const follow = HtmlLocator.role("switch", { name: /Follow new jobs/ });
        yield* play.click(follow);
        yield* play.expect(follow).toHaveAttribute("aria-checked", "true");
        yield* TestClock.adjust("1 second");
        yield* TestHost.settle;
        yield* play.expect(Locator.className("rail-item")).toHaveCount(2);
        expect(urlOf(router)).toBe("/console/trace");
        yield* play.expect(Locator.text("Waiting for the next receipt")).toExist();
        server.state.slow.clear();
        yield* play.expect(HtmlLocator.role("status", { name: "Live updates: Live" })).toExist();
        server.state.jobRows = [row(OTHER, "handed-off"), row(DECIDED, "decided"), row(RUNNING)];
        yield* sendNotice(server.state, job(RUNNING));
        expect(urlOf(router)).toBe(`/console/trace/${RUNNING}`);
      }),
    );
  });

  it.effect("an empty list, then the first job: it opens", () => {
    const server = operatorServer({ jobRows: [] });
    return runApp(server, "/console/trace", (play, router) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text("No job yet. A job appears here once a receipt is sent.")).toExist();
        const follow = HtmlLocator.role("switch", { name: /Follow new jobs/ });
        yield* play.click(follow);
        yield* play.expect(Locator.text("Waiting for the next receipt")).toExist();
        yield* play.expect(HtmlLocator.role("status", { name: "Live updates: Live" })).toExist();
        server.state.jobRows = [row(RUNNING)];
        yield* sendNotice(server.state, job(RUNNING));
        expect(urlOf(router)).toBe(`/console/trace/${RUNNING}`);
      }),
    );
  });
});

describe("replay (REQ-642)", () => {
  it.effect("a finished job: recorded run, never live; Replay walks it again, labelled a replay", () => {
    const server = operatorServer();
    return runApp(server, `/console/trace/${DECIDED}`, (play) =>
      Effect.gen(function* () {
        yield* wait(play);
        yield* play.expect(HtmlLocator.role("status", { name: "Live updates: Live" })).toExist();
        const cardText = () => Locator.textOf(play.root.get(walkCard));
        expect(freshnessOf(play)).toBe("recorded run");
        expect(cardText()).not.toMatch(/\blive\b/i);
        const exit = Locator.and(Locator.className("walk-node"), Locator.attr("data-box", "exit"));
        yield* play.expect(exit).toHaveAttribute("data-state", "ended-accept");
        yield* play.click(HtmlLocator.role("button", { name: "Replay" }));
        expect(freshnessOf(play)).toBe("replay of a recorded run");
        yield* play.expect(exit).toHaveAttribute("data-state", "idle");
        yield* play.expect(HtmlLocator.role("button", { name: "Replay" })).toBeAbsent();
        expect(cardText()).not.toMatch(/\blive\b/i);
        // Every recorded `at` is the epoch: 300 ms a step, the floor.
        for (let i = 0; i < 5; i++) {
          yield* TestClock.adjust("300 millis");
          yield* TestHost.settle;
        }
        expect(freshnessOf(play)).toBe("replay of a recorded run");
        yield* play
          .expect(Locator.and(Locator.className("walk-node"), Locator.attr("data-box", "entry")))
          .toHaveAttribute("data-state", "passed");
        for (let i = 0; i < studentDecisionJson.entries.length; i++) {
          yield* TestClock.adjust("300 millis");
          yield* TestHost.settle;
        }
        expect(freshnessOf(play)).toBe("recorded run");
        yield* play.expect(exit).toHaveAttribute("data-state", "ended-accept");
        yield* play.expect(HtmlLocator.role("button", { name: "Replay" })).toExist();
      }),
    );
  });
});

describe("details (REQ-643)", () => {
  it.effect("a box is a button: a click opens its events; the chosen box is pressed", () =>
    runApp(operatorServer(), `/console/trace/${DECIDED}`, (play) =>
      Effect.gen(function* () {
        yield* wait(play);
        // By default, the box where the job ended.
        yield* play
          .expect(HtmlLocator.role("button", { name: /^Step 8 Exit,/ }))
          .toHaveAttribute("aria-pressed", "true");
        const intake = HtmlLocator.role("button", { name: /^Step 2 Intake, legible image\?, model call: Passed$/ });
        yield* play.click(intake);
        yield* play.expect(intake).toHaveAttribute("aria-pressed", "true");
        const detail = play.root.get(Locator.className("walk-detail"));
        expect(Locator.textOf(detail)).toContain("IntakeChecked");
        expect(Locator.textOf(detail)).toContain("receipt-scoring on scripted");
        expect(Locator.textOf(detail)).toMatch(/score 0,\d+ against 0,\d+/);
        // Graph or List. In the list (the phone's layout), choosing an item opens its events too.
        yield* play.click(HtmlLocator.role("radio", { name: "List" }));
        yield* play.expect(walkCard).toHaveAttribute("data-view", "list");
        yield* play.click(Locator.and(Locator.tag("summary"), Locator.attr("data-box", "level")));
        yield* play
          .expect(Locator.inside(Locator.className("walk-detail"), Locator.className("walk-detail-title")))
          .toHaveText(/^5 Level/);
        expect(Locator.textOf(play.root.get(Locator.className("walk-detail")))).toContain("LevelChosen");
      }),
    ),
  );
});
