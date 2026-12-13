/**
 * The web app's routes (story 66, REQ-243, REQ-426), as an Effect UI `Route.union`: a parser and a printer that agree.
 * Build a link with `AppRoute.<Tag>.href(...)`, never by hand. The union has its own file because the shell prints
 * links from it and the root imports the shell.
 *
 * A route has no optional path param, so the run trace is two routes: without a job and with one. `/*` is the
 * catch-all, so every URL parses (`Router.props` dies on one that does not).
 */
import { Schema } from "effect";
import { Route } from "effect/ui";

export const AppRoute = Route.union({
  Index: Route.make("/"),
  SignIn: Route.make("/sign-in"),
  /** An invite link (story 105): the token is in the fragment, which no route carries. */
  Invite: Route.make("/invite"),
  Chat: Route.make("/chat"),
  FinanceQueue: Route.make("/finance/queue"),
  FinanceProposals: Route.make("/finance/proposals"),
  FinanceMemory: Route.make("/finance/memory"),
  ConsoleTrace: Route.make("/console/trace"),
  ConsoleTraceJob: Route.make("/console/trace/:jobId", { params: { jobId: Schema.String } }),
  ConsoleEnergy: Route.make("/console/energy"),
  ConsoleCost: Route.make("/console/cost"),
  ConsoleEvals: Route.make("/console/evals"),
  ConsoleSettings: Route.make("/console/settings"),
  ConsoleMemory: Route.make("/console/memory", { search: { runId: Schema.optional(Schema.String) } }),
  ConsoleDrill: Route.make("/console/drill"),
  NotFound: Route.make("/*"),
});
export type AppRoute = typeof AppRoute.Type;
export type AppRouteTag = AppRoute["_tag"];
