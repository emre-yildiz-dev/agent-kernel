/**
 * The operator's answer card shows the question's own cost (story 70, AD-21 rule 8; mockup 03): the real
 * `QuestionPanel`, its real queries and Commands, and `ApiClient` over a scripted server. A host around the panel
 * stands in for the shell's update stream: its "Notice" button runs `RefetchExports`, as a notice does.
 */
import { describe, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { AnswerQuery, QuestionCostQuery, SendQuestion } from "../src/question/answer.js";
import { QuestionPanelNoDeps } from "../src/question/panel.js";
import { RefetchExports } from "../src/refresh.js";
import {
  answeredJson,
  makeQuestionServer,
  noRowsJson,
  notionalQuestionCostJson,
  notionalTraceAnswerJson,
  Q1,
  type QuestionServer,
  questionCostJson,
  refusedJson,
  traceAnswerJson,
} from "./support/questionServer.js";

const HostMessage = UiSchema.TaggedEnum({ ClickedNotice: {} });

const hostOver = (server: QuestionServer, questionsPerDay: number | null) =>
  Html.component({ name: "PanelHost", model: Schema.Null, message: HostMessage })
    .make({
      init: () => null,
      update: { ClickedNotice: ($) => $.run(RefetchExports.make()) },
      view: (h) =>
        h.div.children(
          h.button.attr("type", "button").on("click", HostMessage.ClickedNotice()).children("Notice"),
          QuestionPanelNoDeps(h, { key: "panel", props: { open: true, anchorDate: "2026-11-26", questionsPerDay } }),
        ),
    })
    .pipe(
      Component.provide(
        Layer.mergeAll(AnswerQuery.layer, QuestionCostQuery.layer, SendQuestion.layer, RefetchExports.layer).pipe(
          Layer.provide(server.layer),
        ),
      ),
    );

const mount = (server: QuestionServer, questionsPerDay: number | null = 30) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-10T09:15:00.000Z"));
    const play = yield* HtmlPlay.make(hostOver(server, questionsPerDay), {});
    yield* TestHost.settle;
    return play;
  });

type Play = Effect.Success<ReturnType<typeof mount>>;

const ask = (play: Play, text: string) =>
  Effect.gen(function* () {
    yield* play.type(HtmlLocator.label("Ask about the console's records"), text);
    yield* play.click(HtmlLocator.role("button", { name: "Ask" }));
    yield* TestHost.settle;
  });

const notice = (play: Play) =>
  Effect.gen(function* () {
    yield* play.click(HtmlLocator.role("button", { name: "Notice" }));
    yield* TestHost.settle;
  });

const foot = Locator.className("card-foot");
const energyReads = (server: QuestionServer) =>
  server.state.requests.filter((route) => route === "GET /api/exports/energy").length;

layer(TestHost.layer(), { buildPerTest: true })("the operator's answer card", (it) => {
  describe("a trace row's cost (story 102, REQ-598)", () => {
    const costCell = Locator.inside(Locator.tag("tbody"), Locator.className("trust"));
    const convertedLegend = Locator.inside(Locator.className("legend"), Locator.attr("data-trust", "converted"));

    it.effect("billed: the price list in the title and the legend's plain word, no basis", () =>
      Effect.gen(function* () {
        const server = makeQuestionServer({ posts: [{ _tag: "Sent", questionId: Q1 }] });
        server.state.answers.set(Q1, traceAnswerJson(Q1));
        const play = yield* mount(server);
        yield* ask(play, "Which calls of the job failed?");
        yield* play.expect(Locator.inside(Locator.tag("tbody"), Locator.className("num"))).toHaveText("5.780 µUSD");
        yield* play
          .expect(costCell)
          .toHaveAttribute("title", "converted, price list 01890a5d-ac96-774b-bcce-b302099a8059");
        yield* play.expect(convertedLegend).toHaveText("converted");
      }),
    );

    it.effect("from a list-price-equivalent entry: the basis in the cell's title and beside the legend's word", () =>
      Effect.gen(function* () {
        const server = makeQuestionServer({ posts: [{ _tag: "Sent", questionId: Q1 }] });
        server.state.answers.set(Q1, notionalTraceAnswerJson(Q1));
        const play = yield* mount(server);
        yield* ask(play, "Which calls of the job failed?");
        yield* play.expect(Locator.inside(Locator.tag("tbody"), Locator.className("num"))).toHaveText("5.780 µUSD");
        yield* play
          .expect(costCell)
          .toHaveAttribute(
            "title",
            "converted, price list 01890a5d-ac96-774b-bcce-b302099a8060, list-price equivalent: subscription",
          );
        yield* play.expect(convertedLegend).toHaveText("converted, list-price equivalent: subscription");
      }),
    );
  });

  describe("the question's own cost (AD-21 rule 8)", () => {
    it.effect("absent while the energy export holds no row; read again on notices until found; then read no more", () =>
      Effect.gen(function* () {
        const server = makeQuestionServer({ posts: [{ _tag: "Sent", questionId: Q1 }] });
        server.state.answers.set(Q1, answeredJson(Q1));
        const play = yield* mount(server);
        yield* ask(play, "Which jobs were rejected?");
        yield* play.expect(Locator.attr("data-state", "answered")).toExist();
        // No row yet: no foot, never a zero.
        yield* play.expect(foot).toBeAbsent();

        yield* notice(play);
        yield* play.expect(foot).toBeAbsent();
        server.state.perQuestion.push(questionCostJson(Q1));
        yield* notice(play);
        yield* play
          .expect(foot)
          .toHaveText(/^This question:\s*7\.100 µUSD\s*converted\s*reported beside energy per decision$/);
        yield* play
          .expect(Locator.inside(foot, Locator.className("trust")))
          .toHaveAttribute("title", "converted, price list 01890a5d-ac96-774b-bcce-b302099a8059");

        // Found after the answer was recorded: read no more.
        const reads = energyReads(server);
        yield* notice(play);
        yield* notice(play);
        expect(energyReads(server)).toBe(reads);
      }),
    );

    it.effect("billed money: no basis beside the cost and none in its title (story 102)", () =>
      Effect.gen(function* () {
        const server = makeQuestionServer({
          posts: [{ _tag: "Sent", questionId: Q1 }],
          perQuestion: [questionCostJson(Q1)],
        });
        server.state.answers.set(Q1, answeredJson(Q1));
        const play = yield* mount(server);
        yield* ask(play, "Which jobs were rejected?");
        yield* play
          .expect(foot)
          .toHaveText(/^This question:\s*7\.100 µUSD\s*converted\s*reported beside energy per decision$/);
        yield* play.expect(Locator.attr("data-cost-basis", "")).toBeAbsent();
        expect(Locator.textOf(play.root.get(foot))).not.toContain("list-price equivalent");
      }),
    );

    it.effect("REQ-598: a cost from a list-price-equivalent entry shows that basis beside it and in its title", () =>
      Effect.gen(function* () {
        const server = makeQuestionServer({
          posts: [{ _tag: "Sent", questionId: Q1 }],
          perQuestion: [notionalQuestionCostJson(Q1)],
        });
        server.state.answers.set(Q1, answeredJson(Q1));
        const play = yield* mount(server);
        yield* ask(play, "Which jobs were rejected?");
        yield* play
          .expect(foot)
          .toHaveText(
            /^This question:\s*7\.100 µUSD\s*converted\s*list-price equivalent: subscription\s*reported beside energy per decision$/,
          );
        yield* play
          .expect(Locator.inside(foot, Locator.attr("data-cost-basis", "")))
          .toHaveText("list-price equivalent: subscription");
        yield* play
          .expect(Locator.inside(foot, Locator.className("trust")))
          .toHaveAttribute(
            "title",
            "converted, price list 01890a5d-ac96-774b-bcce-b302099a8060, list-price equivalent: subscription",
          );
      }),
    );

    it.effect("the no-rows card carries the foot too; a refused card does not", () =>
      Effect.gen(function* () {
        const server = makeQuestionServer({
          posts: [
            { _tag: "Sent", questionId: Q1 },
            { _tag: "Refused", status: 422, tag: "QuestionNoQueryFits" },
          ],
          perQuestion: [questionCostJson(Q1, 3440)],
        });
        server.state.answers.set(Q1, noRowsJson(Q1));
        const play = yield* mount(server);
        yield* ask(play, "Which jobs on day 13?");
        yield* play.expect(Locator.attr("data-state", "none")).toExist();
        yield* play.expect(foot).toHaveText(/^This question:\s*3\.440 µUSD\s*converted/);
        yield* ask(play, "What will energy be next week?");
        yield* play.expect(Locator.attr("data-refusal", "QuestionNoQueryFits")).toExist();
        yield* play.expect(foot).toHaveCount(1);
      }),
    );

    it.effect("past the daily limit: the operator's card names the session's limit", () =>
      Effect.gen(function* () {
        const server = makeQuestionServer({ posts: [{ _tag: "Sent", questionId: Q1 }] });
        server.state.answers.set(Q1, refusedJson(Q1, "QuestionPastDailyLimit"));
        const play = yield* mount(server, 12);
        yield* ask(play, "Which jobs?");
        yield* play
          .expect(Locator.className("reason"))
          .toHaveText(
            "A person can ask 12 questions a day. The count starts again with the next UTC day. The limit is a setting.",
          );
      }),
    );
  });
});
