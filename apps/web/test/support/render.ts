/**
 * Renders a view function to a DOM fragment for a web test: a one-off component whose view is the function's
 * result, rendered with `HtmlServer.renderToHtml` and parsed into happy-dom's document.
 */
import { Effect, Schema } from "effect";
import type { View } from "effect/ui";
import { UiSchema } from "effect/ui";
import { Html, HtmlServer } from "effect/ui/html";

const NoMessage = UiSchema.TaggedEnum({ Never: {} });
type NoMessage = typeof NoMessage.Type;

/** The HTML of `view(h)` inside a `<div>`, parsed. */
export const render = (view: (h: Html.H<NoMessage>) => View.Input<NoMessage>): Promise<HTMLElement> => {
  const Host = Html.component({ name: "TestView", model: Schema.Null, message: NoMessage }).make({
    init: () => null,
    update: { Never: ($) => $.model },
    view: (h) => h.div.attr("data-test", "root").children(view(h)),
  });
  return Effect.runPromise(HtmlServer.renderToHtml(Host, {})).then(({ html }) => {
    const container = document.createElement("div");
    container.innerHTML = html;
    const root = container.querySelector<HTMLElement>("[data-test=root]");
    if (root === null) throw new Error("the view did not render");
    return root;
  });
};
