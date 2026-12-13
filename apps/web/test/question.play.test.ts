/**
 * The question field and the answer card in the employee chat (story 70, REQ-324, REQ-325, REQ-362, REQ-241,
 * REQ-243): the real `ChatPage`, its real queries and Commands, and `ApiClient` over a scripted server. A host around
 * the page stands in for the shell's update stream: its "Notice" button runs `RefetchExports`, as a notice does.
 */
import { describe, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay, TestFiles } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { JobsQuery, ReceiptImage } from "../src/page/chat/jobs.js";
import { ChatPageNoDeps } from "../src/page/chat.js";
import { AnswerQuery, QuestionCostQuery, SendQuestion } from "../src/question/answer.js";
import { RefetchExports } from "../src/refresh.js";
import { SendJob } from "../src/ui/imageUpload.js";
import { ShrinkPhoto } from "../src/ui/photo.js";
import { acceptedRow, JOB_B } from "./support/chatServer.js";
import {
  answeredJson,
  makeQuestionServer,
  moneySumJson,
  noRowsJson,
  notionalSumJson,
  oldMoneySumJson,
  Q1,
  Q2,
  type QuestionServer,
  refusedJson,
  rowsOnlyJson,
} from "./support/questionServer.js";

const HostMessage = UiSchema.TaggedEnum({ ClickedNotice: {} });

const hostOver = (server: QuestionServer, questionsPerDay?: number) =>
  Html.component({ name: "ChatHost", model: Schema.Null, message: HostMessage })
    .make({
      init: () => null,
      update: { ClickedNotice: ($) => $.run(RefetchExports.make()) },
      view: (h) =>
        h.div.children(
          h.button.attr("type", "button").on("click", HostMessage.ClickedNotice()).children("Notice"),
          ChatPageNoDeps(h, {
            key: "chat",
            props: {
              connection: "Live",
              anchorDate: "2026-11-26",
              ...(questionsPerDay === undefined ? {} : { questionsPerDay }),
            },
          }),
        ),
    })
    .pipe(
      Component.provide(
        Layer.mergeAll(
          JobsQuery.layer,
          ReceiptImage.layer,
          ShrinkPhoto.layer,
          SendJob.layer,
          AnswerQuery.layer,
          QuestionCostQuery.layer,
          SendQuestion.layer,
          RefetchExports.layer,
        ).pipe(Layer.provide(server.layer)),
      ),
    );

const mount = (server: QuestionServer, questionsPerDay?: number) =>
  Effect.gen(function* () {
    // Asked on 10 December 2026, after the fixtures' jobs.
    yield* TestClock.setTime(Date.parse("2026-12-10T09:15:00.000Z"));
    const play = yield* HtmlPlay.make(hostOver(server, questionsPerDay), {});
    yield* TestHost.settle;
    return play;
  });

type Play = Effect.Success<ReturnType<typeof mount>>;

const field = HtmlLocator.label("Ask about your receipts");
const askButton = HtmlLocator.role("button", { name: "Ask" });
const answerCard = Locator.attr("data-card", "answer");
const question = Locator.className("msg-out--text");
const inCard = (locator: Locator.Locator) => Locator.inside(answerCard, locator);

const ask = (play: Play, text: string) =>
  Effect.gen(function* () {
    yield* play.type(field, text);
    yield* play.click(askButton);
    yield* TestHost.settle;
  });

/** The field's value, as typing left it. */
const fieldValue = (play: Play): unknown => (play.root.get(field) as TestHost.TestElement).props.value;

const notice = (play: Play) =>
  Effect.gen(function* () {
    yield* play.click(HtmlLocator.role("button", { name: "Notice" }));
    yield* TestHost.settle;
  });

const posts = (server: QuestionServer) => server.state.requests.filter((route) => route.startsWith("POST "));
const answerReads = (server: QuestionServer) =>
  server.state.requests.filter((route) => route.startsWith("GET /api/exports/answers/"));

layer(TestFiles.layer.pipe(Layer.provideMerge(TestHost.layer())), { buildPerTest: true })(
  "questions in the chat",
  (it) => {
    describe("asking (REQ-324, REQ-241)", () => {
      it.effect(
        "one Question per ask: the text trimmed of surrounding whitespace, the own message and a working card",
        () =>
          Effect.gen(function* () {
            const server = makeQuestionServer({ rows: [acceptedRow], posts: [{ _tag: "Sent", questionId: Q1 }] });
            const play = yield* mount(server);
            yield* ask(play, "  How many of my jobs were rejected?  ");

            expect(server.state.questions).toEqual([{ _tag: "Question", text: "How many of my jobs were rejected?" }]);
            // REQ-241: the composer called the question endpoint and nothing else that changes state.
            expect(posts(server)).toEqual(["POST /api/inbox/question"]);
            yield* play.expect(question).toHaveText(/^How many of my jobs were rejected\?\s*\d\d:\d\d$/);
            yield* play.expect(answerCard).toHaveAttribute("data-tone", "pending");
            yield* play.expect(answerCard).toHaveText(/^Looking in your receipts\s*\d\d:\d\d$/);
            yield* play.expect(inCard(HtmlLocator.role("progressbar"))).toExist();
            // The field empties for the next question.
            expect(fieldValue(play)).toBe("");
          }),
      );

      it.effect("an empty field sends nothing", () =>
        Effect.gen(function* () {
          const server = makeQuestionServer({ posts: [{ _tag: "Sent", questionId: Q1 }] });
          const play = yield* mount(server);
          yield* ask(play, "   ");
          expect(posts(server)).toEqual([]);
          yield* play.expect(question).toBeAbsent();
          yield* play.expect(answerCard).toBeAbsent();
        }),
      );

      it.effect("the question joins the thread after the jobs sent before it (REQ-243)", () =>
        Effect.gen(function* () {
          const server = makeQuestionServer({ rows: [acceptedRow], posts: [{ _tag: "Sent", questionId: Q1 }] });
          const play = yield* mount(server);
          yield* ask(play, "Which jobs were accepted?");
          const thread = play.root.get(Locator.className("thread")) as TestHost.TestElement;
          const order = (element: TestHost.TestElement): Array<string> =>
            element.children.flatMap((child) =>
              child._tag !== "Element"
                ? []
                : [
                    ...(child.attrs["data-card"] !== undefined ? [String(child.attrs["data-card"])] : []),
                    ...(String(child.attrs.class ?? "").includes("msg-out--text") ? ["question"] : []),
                    ...order(child),
                  ],
            );
          expect(order(thread)).toEqual(["decision", "question", "answer"]);
        }),
      );

      it.effect("not sent: the composer says so, keeps the text, and draws no card", () =>
        Effect.gen(function* () {
          const server = makeQuestionServer({ posts: [{ _tag: "Down" }] });
          const play = yield* mount(server);
          yield* ask(play, "How many jobs?");
          yield* play
            .expect(Locator.className("composer-error"))
            .toHaveText("Not sent. The server could not be reached. Check the connection and try again.");
          expect(fieldValue(play)).toBe("How many jobs?");
          yield* play.expect(question).toBeAbsent();
          yield* play.expect(answerCard).toBeAbsent();
        }),
      );
    });

    describe("the answer card (REQ-325, REQ-362)", () => {
      it.effect("answered: the kernel's part, then the model's text in its box; once settled it is read no more", () =>
        Effect.gen(function* () {
          const server = makeQuestionServer({ rows: [acceptedRow], posts: [{ _tag: "Sent", questionId: Q1 }] });
          const play = yield* mount(server);
          yield* ask(play, "How many of my jobs were rejected?");
          yield* play.expect(answerCard).toHaveAttribute("data-tone", "pending");

          server.state.answers.set(Q1, answeredJson(Q1));
          yield* notice(play);
          yield* play.expect(answerCard).toHaveAttribute("data-state", "answered");
          yield* play.expect(inCard(Locator.className("subhead"))).toHaveText("From your receipts");
          yield* play
            .expect(inCard(Locator.className("answer-lookup")))
            .toHaveText("Looked up: your receipts, with their count. Up to 50 rows.");
          // REQ-362: the figure is the export's, with its trust word; the model's "7" is not a figure.
          yield* play.expect(Locator.className("answer-figures")).toHaveText(/^2 jobs\s*counted$/);
          yield* play.expect(Locator.inside(Locator.className("answer-figures"), Locator.text("7"))).toBeAbsent();
          yield* play
            .expect(Locator.inside(Locator.className("interp"), Locator.className("interp-text")))
            .toHaveText("The hotel receipt was rejected 7 times over its nightly limit.");
          yield* play
            .expect(Locator.className("interp-label"))
            .toHaveText(/^A model's interpretation\s*not a measurement$/);
          // The rows, numbered in export order; the citation jumps to its row.
          yield* play.expect(inCard(Locator.tag("tbody"))).toHaveText(/^1.*Accepted.*2.*Rejected/s);
          yield* play.expect(Locator.attr("id", `q-${Q1}-row-${JOB_B}`)).toExist();
          yield* play.expect(Locator.className("cite")).toHaveAttribute("href", `#q-${Q1}-row-${JOB_B}`);
          yield* play.expect(Locator.className("cite")).toHaveText("2");
          // The kernel's part comes before the model's.
          const body = play.root.get(Locator.className("answer")) as TestHost.TestElement;
          const parts = body.children.flatMap((child) => (child._tag === "Element" ? [String(child.attrs.class)] : []));
          expect(parts).toEqual(["answer-rows", "interp"]);
          // No control turns the answer into anything.
          yield* play.expect(inCard(Locator.tag("button"))).toBeAbsent();

          const reads = answerReads(server).length;
          yield* notice(play);
          yield* notice(play);
          expect(answerReads(server).length).toBe(reads);
          // The employee's card never reads energy and shows no cost (AD-21 rule 8).
          expect(server.state.requests.filter((route) => route.startsWith("GET /api/exports/energy"))).toEqual([]);
          yield* play.expect(inCard(Locator.className("card-foot"))).toBeAbsent();
          yield* play.expect(answerCard).toHaveAttribute("data-state", "answered");
        }),
      );

      it.effect("REQ-596: a money Sum shows its price lists and both bases beside the figure, still converted", () =>
        Effect.gen(function* () {
          const server = makeQuestionServer({ posts: [{ _tag: "Sent", questionId: Q1 }] });
          server.state.answers.set(Q1, moneySumJson(Q1));
          const play = yield* mount(server);
          yield* ask(play, "What was the total energy?");
          yield* play.expect(answerCard).toHaveAttribute("data-state", "rows-only");
          const figures = Locator.className("answer-figures");
          yield* play
            .expect(Locator.inside(figures, Locator.className("trust")))
            .toHaveAttribute("data-trust", "converted");
          yield* play
            .expect(Locator.inside(figures, Locator.attr("data-figure-basis", "")))
            .toHaveText("price lists 01890a5d…8059, 01890a5d…8060, billed and list-price equivalent: subscription");
          yield* play
            .expect(figures)
            .toHaveText(
              /^12\.000 microUsd\s*converted\s*price lists .*, billed and list-price equivalent: subscription$/,
            );
        }),
      );

      it.effect("REQ-596: a Sum over list-price-equivalent money alone names that basis alone", () =>
        Effect.gen(function* () {
          const server = makeQuestionServer({ posts: [{ _tag: "Sent", questionId: Q1 }] });
          server.state.answers.set(Q1, notionalSumJson(Q1));
          const play = yield* mount(server);
          yield* ask(play, "What was the total energy?");
          yield* play.expect(answerCard).toHaveAttribute("data-state", "rows-only");
          yield* play
            .expect(Locator.inside(Locator.className("answer-figures"), Locator.attr("data-figure-basis", "")))
            .toHaveText("price list 01890a5d…8060, list-price equivalent: subscription");
          expect(Locator.textOf(play.root.get(Locator.className("answer-figures")))).not.toContain("billed");
        }),
      );

      it.effect("a converted money Sum recorded before story 101: nothing beside the figure", () =>
        Effect.gen(function* () {
          const server = makeQuestionServer({ posts: [{ _tag: "Sent", questionId: Q1 }] });
          server.state.answers.set(Q1, oldMoneySumJson(Q1));
          const play = yield* mount(server);
          yield* ask(play, "What was the total energy?");
          yield* play.expect(answerCard).toHaveAttribute("data-state", "rows-only");
          yield* play.expect(Locator.className("answer-figures")).toHaveText(/^12\.000 microUsd\s*converted$/);
          yield* play.expect(Locator.attr("data-figure-basis", "")).toBeAbsent();
        }),
      );

      it.effect("a count, as recorded before story 101: no price list and no basis beside it", () =>
        Effect.gen(function* () {
          const server = makeQuestionServer({ posts: [{ _tag: "Sent", questionId: Q1 }] });
          server.state.answers.set(Q1, rowsOnlyJson(Q1));
          const play = yield* mount(server);
          yield* ask(play, "Which jobs?");
          yield* play.expect(answerCard).toHaveAttribute("data-state", "rows-only");
          yield* play.expect(Locator.className("answer-figures")).toHaveText(/^2 jobs\s*counted$/);
          yield* play.expect(Locator.attr("data-figure-basis", "")).toBeAbsent();
        }),
      );

      it.effect("rows only: the rows and a neutral banner in place of the text", () =>
        Effect.gen(function* () {
          const server = makeQuestionServer({ posts: [{ _tag: "Sent", questionId: Q1 }] });
          server.state.answers.set(Q1, rowsOnlyJson(Q1));
          const play = yield* mount(server);
          yield* ask(play, "Which jobs?");
          yield* play.expect(answerCard).toHaveAttribute("data-state", "rows-only");
          yield* play.expect(Locator.className("interp")).toBeAbsent();
          yield* play
            .expect(inCard(HtmlLocator.role("status")))
            .toHaveText("No interpretation this time. The rows above are what the record holds.");
          yield* play.expect(inCard(Locator.tag("tr"))).toHaveCount(3);
        }),
      );

      it.effect("no rows: a neutral card with the lookup and the figure, and no model text even if one was sent", () =>
        Effect.gen(function* () {
          const server = makeQuestionServer({ posts: [{ _tag: "Sent", questionId: Q1 }] });
          server.state.answers.set(Q1, noRowsJson(Q1));
          const play = yield* mount(server);
          yield* ask(play, "Which jobs last week?");
          yield* play.expect(answerCard).toHaveAttribute("data-tone", "neutral");
          yield* play.expect(inCard(Locator.className("status"))).toHaveText("No rows found");
          yield* play
            .expect(inCard(Locator.className("answer-lookup")))
            .toHaveText(
              "Looked up: your receipts, received from working day 3, Mon 30 Nov 2026 to working day 5, Wed 2 Dec 2026, with their count. Up to 50 rows.",
            );
          yield* play.expect(Locator.className("answer-figures")).toHaveText(/^0 jobs\s*counted$/);
          yield* play.expect(Locator.className("interp")).toBeAbsent();
          yield* play.expect(Locator.text("12 times")).toBeAbsent();
        }),
      );

      for (const [name, post, recorded] of [
        ["refused at the ask (422)", { _tag: "Refused", status: 422, tag: "QuestionNoQueryFits" }, undefined],
        ["outside the catalogue (export)", { _tag: "Sent", questionId: Q1 }, "QuestionOutsideCatalogue"],
      ] as const) {
        it.effect(`refused, ${name}: "Not answered" and what this role can ask about; no "Ask again"`, () =>
          Effect.gen(function* () {
            const server = makeQuestionServer({ posts: [post] });
            if (recorded !== undefined) server.state.answers.set(Q1, refusedJson(Q1, recorded));
            const play = yield* mount(server);
            yield* ask(play, "How many receipts did Can Yılmaz send?");
            yield* play.expect(answerCard).toHaveAttribute("data-tone", "reject");
            yield* play.expect(inCard(Locator.className("status"))).toHaveText("Not answered");
            yield* play
              .expect(inCard(Locator.className("reason")))
              .toHaveText(
                "You can ask about your own receipts and their answers. Other people's receipts are outside what you can see.",
              );
            yield* play.expect(HtmlLocator.role("button", { name: "Ask again" })).toBeAbsent();
            if (recorded === undefined) expect(answerReads(server)).toEqual([]);
          }),
        );
      }

      for (const [name, post, recorded] of [
        ["at the ask (429)", { _tag: "Refused", status: 429, tag: "QuestionPastDailyLimit" }, undefined],
        ["in the export", { _tag: "Sent", questionId: Q1 }, "QuestionPastDailyLimit"],
      ] as const) {
        for (const limit of [30, undefined]) {
          it.effect(
            `past the daily limit, ${name}: a person card that ${limit === undefined ? "names no number without the session's limit" : "names the session's limit"}`,
            () =>
              Effect.gen(function* () {
                const server = makeQuestionServer({ posts: [post] });
                if (recorded !== undefined) server.state.answers.set(Q1, refusedJson(Q1, recorded));
                const play = yield* mount(server, limit);
                yield* ask(play, "Which jobs?");
                yield* play.expect(answerCard).toHaveAttribute("data-tone", "person");
                yield* play
                  .expect(inCard(Locator.className("status")))
                  .toHaveText("Not answered: today's limit is reached");
                yield* play
                  .expect(inCard(Locator.className("reason")))
                  .toHaveText(
                    limit === undefined
                      ? "Ask again tomorrow. Receipts can still be sent."
                      : "You can ask 30 questions a day. Ask again tomorrow. Receipts can still be sent.",
                  );
              }),
          );
        }
      }

      it.effect('failed: "Nothing was changed", and "Ask again" sends the same text as a new Question', () =>
        Effect.gen(function* () {
          const server = makeQuestionServer({
            posts: [
              { _tag: "Sent", questionId: Q1 },
              { _tag: "Sent", questionId: Q2 },
            ],
          });
          server.state.answers.set(Q1, refusedJson(Q1, "QuestionPlanningFailed"));
          const play = yield* mount(server);
          yield* ask(play, "Which jobs were rejected?");
          yield* play.expect(answerCard).toHaveAttribute("data-tone", "reject");
          yield* play
            .expect(inCard(Locator.className("reason")))
            .toHaveText("The question could not be answered this time. Nothing was changed.");
          // The employee sees no tag.
          yield* play.expect(inCard(Locator.className("chip"))).toBeAbsent();

          yield* play.click(HtmlLocator.role("button", { name: "Ask again" }));
          yield* TestHost.settle;
          expect(server.state.questions).toEqual([
            { _tag: "Question", text: "Which jobs were rejected?" },
            { _tag: "Question", text: "Which jobs were rejected?" },
          ]);
          yield* play.expect(question).toHaveCount(2);
          yield* play.expect(answerCard).toHaveCount(2);
          yield* play.expect(Locator.attr("data-tone", "pending")).toHaveCount(1);
        }),
      );

      it.effect('"Ask again" that does not reach the kernel says so on the card and adds no entry', () =>
        Effect.gen(function* () {
          const server = makeQuestionServer({ posts: [{ _tag: "Sent", questionId: Q1 }, { _tag: "Broken" }] });
          server.state.answers.set(Q1, refusedJson(Q1, "QuestionPlanningFailed"));
          const play = yield* mount(server);
          yield* ask(play, "Which jobs were rejected?");
          yield* play.click(HtmlLocator.role("button", { name: "Ask again" }));
          yield* TestHost.settle;
          yield* play
            .expect(inCard(HtmlLocator.role("alert")))
            .toHaveText("Not sent. The server did not answer as expected. Try again.");
          yield* play.expect(question).toHaveCount(1);
        }),
      );

      it.effect("could not load: a reject banner whose Try again reads the export again and never sends again", () =>
        Effect.gen(function* () {
          const server = makeQuestionServer({ posts: [{ _tag: "Sent", questionId: Q1 }] });
          server.state.answers.set(Q1, "fail");
          const play = yield* mount(server);
          yield* ask(play, "Which jobs?");
          yield* play
            .expect(inCard(HtmlLocator.role("alert")))
            .toHaveText(/^The answer could not be loaded\.\s*Try again$/);
          const reads = answerReads(server).length;
          server.state.answers.set(Q1, answeredJson(Q1));
          yield* play.click(Locator.inside(answerCard, HtmlLocator.role("button", { name: "Try again" })));
          yield* TestHost.settle;
          expect(answerReads(server).length).toBe(reads + 1);
          expect(posts(server)).toEqual(["POST /api/inbox/question"]);
          yield* play.expect(answerCard).toHaveAttribute("data-state", "answered");
        }),
      );
    });
  },
);
