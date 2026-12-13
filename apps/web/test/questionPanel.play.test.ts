/**
 * Questions across the whole app (story 70, REQ-324, REQ-325, REQ-328, REQ-241, REQ-243): the real `App` under
 * `Router.memory` over the scripted server of `support/appWorld.ts`, with the question routes of
 * `support/questionServer.ts`. The operator's question panel, opened by "Ask" in the app bar, kept across tabs; the
 * employee's field in the chat's composer; and no question field anywhere for finance.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { AppRoute } from "../src/routes.js";
import { accounts, makeServer, runApp } from "./support/appWorld.js";
import { EVENT_A, makeQuestionState, Q1, Q2, refusedJson, traceAnswerJson } from "./support/questionServer.js";

const openAsk = HtmlLocator.role("button", { name: "Ask a question" });
const panel = Locator.className("ask-panel");
const inPanel = (locator: Locator.Locator) => Locator.inside(panel, locator);
const panelField = HtmlLocator.label("Ask about the console's records");
const answerCard = Locator.attr("data-card", "answer");

const panelOpen = (play: { root: { get: (l: Locator.Locator) => unknown } }): boolean =>
  (play.root.get(panel) as TestHost.TestElement).attrs.hidden === undefined;

describe("the operator's question panel", () => {
  it.effect(
    "Ask opens it beside the tab; a question is sent once; the thread stays across tabs, a close and a reopen",
    () => {
      const questions = makeQuestionState({ posts: [{ _tag: "Sent", questionId: Q1 }] });
      questions.answers.set(Q1, traceAnswerJson(Q1));
      const server = makeServer({ signedIn: accounts.operator, questions });
      return runApp(server, "/console/trace", (play, router) =>
        Effect.gen(function* () {
          expect(panelOpen(play)).toBe(false);
          yield* play.expect(openAsk).toHaveAttribute("aria-expanded", "false");
          yield* play.click(openAsk);
          expect(panelOpen(play)).toBe(true);
          yield* play.expect(openAsk).toHaveAttribute("aria-expanded", "true");
          // Mockup 03: the panel is the shell's own column, after the tabs and before the view.
          const app = play.root.get(Locator.className("app")) as TestHost.TestElement;
          const classes = app.children.flatMap((child) => (child._tag === "Element" ? [child.attrs.class] : []));
          expect(classes).toEqual(["sim-bar", "app-bar", "tabs", "ask-panel", "view"]);
          yield* play.expect(inPanel(HtmlLocator.role("heading", { name: "Ask about the records" }))).toExist();
          // Escape with the focus still on "Ask" closes it too.
          yield* play.press("Escape");
          expect(panelOpen(play)).toBe(false);
          yield* play.click(openAsk);
          expect(panelOpen(play)).toBe(true);

          yield* play.type(panelField, "Which calls of the job failed?");
          yield* play.click(inPanel(HtmlLocator.role("button", { name: "Ask" })));
          yield* TestHost.settle;
          expect(questions.questions).toEqual([{ _tag: "Question", text: "Which calls of the job failed?" }]);
          expect(server.state.requests.filter((route) => route.startsWith("POST "))).toEqual([
            "POST /api/inbox/question",
          ]);

          // The operator's card: the record's words, the trace rows with a failure tag and a priced cost, UTC times.
          yield* play.expect(inPanel(Locator.className("subhead"))).toHaveText("From the record");
          yield* play
            .expect(inPanel(Locator.className("answer-lookup")))
            .toHaveText(/^Looked up: the trace entries of job .+, with their count\. Up to 50 rows\.$/);
          yield* play.expect(inPanel(Locator.className("answer-figures"))).toHaveText(/^2 trace entries\s*counted$/);
          yield* play.expect(inPanel(Locator.className("chip"))).toHaveText("failed: timeout");
          yield* play
            .expect(inPanel(Locator.inside(Locator.tag("tbody"), Locator.className("num"))))
            .toHaveText("5.780 µUSD");
          yield* play.expect(inPanel(Locator.className("card-time"))).toHaveText(/^\d\d:\d\d UTC$/);
          yield* play.expect(inPanel(Locator.className("cite"))).toHaveAttribute("href", `#q-${Q1}-row-${EVENT_A}`);

          // Another tab: the panel and its thread stay.
          yield* router.push(AppRoute.ConsoleEnergy());
          yield* TestHost.settle;
          expect(panelOpen(play)).toBe(true);
          yield* play.expect(inPanel(Locator.className("msg-out--text"))).toHaveCount(1);

          // Escape in the field closes it and the focus goes back to "Ask"; Ask opens it again with the same thread.
          yield* play.focus(panelField);
          yield* play.press("Escape");
          expect(panelOpen(play)).toBe(false);
          yield* play.expect(openAsk).toBeFocused();
          yield* play.click(openAsk);
          expect(panelOpen(play)).toBe(true);
          yield* play.expect(inPanel(answerCard)).toHaveCount(1);
          // Its own close button.
          yield* play.click(HtmlLocator.role("button", { name: "Close the question panel" }));
          expect(panelOpen(play)).toBe(false);
        }),
      );
    },
  );

  it.effect("a failed question shows the operator its tag, and Ask again sends the same text again", () => {
    const questions = makeQuestionState({
      posts: [
        { _tag: "Sent", questionId: Q1 },
        { _tag: "Sent", questionId: Q2 },
      ],
    });
    questions.answers.set(Q1, refusedJson(Q1, "QuestionPlanningFailed"));
    const server = makeServer({ signedIn: accounts.operator, questions });
    return runApp(server, "/console/trace", (play) =>
      Effect.gen(function* () {
        yield* play.click(openAsk);
        yield* play.type(panelField, "What did job one cost?");
        yield* play.click(inPanel(HtmlLocator.role("button", { name: "Ask" })));
        yield* TestHost.settle;
        yield* play.expect(inPanel(Locator.className("chip"))).toHaveText("failed: QuestionPlanningFailed");
        yield* play.click(inPanel(HtmlLocator.role("button", { name: "Ask again" })));
        yield* TestHost.settle;
        expect(questions.questions).toEqual([
          { _tag: "Question", text: "What did job one cost?" },
          { _tag: "Question", text: "What did job one cost?" },
        ]);
        yield* play.expect(inPanel(Locator.attr("data-tone", "pending"))).toHaveText(/^Looking in the record/);
      }),
    );
  });
});

describe("who has a question field (REQ-328)", () => {
  it.effect("finance: no question field and no Ask button on any of its screens", () => {
    const server = makeServer({ signedIn: accounts.finance, questions: makeQuestionState() });
    return runApp(server, "/finance/queue", (play, router) =>
      Effect.gen(function* () {
        for (const route of [AppRoute.FinanceQueue(), AppRoute.FinanceProposals(), AppRoute.FinanceMemory()]) {
          yield* router.push(route);
          yield* TestHost.settle;
          yield* play.expect(Locator.className("ask-form")).toBeAbsent();
          yield* play.expect(openAsk).toBeAbsent();
          yield* play.expect(panel).toBeAbsent();
        }
      }),
    );
  });

  it.effect("employee: the field sits in the chat's composer; the shell has no Ask button", () => {
    const server = makeServer({ signedIn: accounts.employee, questions: makeQuestionState() });
    return runApp(server, "/chat", (play) =>
      Effect.gen(function* () {
        yield* play
          .expect(Locator.inside(Locator.className("composer-inner"), Locator.className("ask-form")))
          .toExist();
        const inner = play.root.get(Locator.className("composer-inner")) as TestHost.TestElement;
        const direct = inner.children.flatMap((child) => (child._tag === "Element" ? [child.attrs.class] : []));
        // The phone rule `.composer-inner > .ask-form` needs the form straight inside.
        expect(direct).toContain("ask-form");
        yield* play.expect(openAsk).toBeAbsent();
        yield* play.expect(panel).toBeAbsent();
      }),
    );
  });
});
