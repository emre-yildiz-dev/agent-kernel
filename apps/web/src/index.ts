/**
 * The browser entry (story 66): mounts `App` into `#app` with the platform Layers only. The browser Router also
 * intercepts clicks on links the routes parse; `ApiClient` is the client over the browser's `fetch`, with the session
 * cookie. The app's domain Layers are provided by `App` itself.
 *
 * `Layer.suspend` reads `document` when the Layer is built, not when this module is imported.
 */
import { Effect, Layer } from "effect";
import { Router } from "effect/ui";
import { BrowserHost, BrowserRouter } from "effect/ui/html";
import { App } from "./App.js";
import { ApiClient } from "./api/client.js";
import { AppRoute } from "./routes.js";

export const Main = Layer.suspend(() =>
  BrowserHost.mount(App, Router.props(AppRoute), document.getElementById("app") as HTMLElement),
).pipe(Layer.provide([BrowserRouter.layer({ routes: AppRoute }), ApiClient.layer]));

Layer.launch(Main).pipe(Effect.runFork);
