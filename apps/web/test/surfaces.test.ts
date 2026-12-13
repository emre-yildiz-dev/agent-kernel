/**
 * The route list and the guard (REQ-244, REQ-426, AD-17): `placeFor` decides, for every session and route, whether the
 * root draws the route or replaces it. Pure, so the whole table is checked without a browser.
 */
import { Option } from "effect";
import { describe, expect, it } from "vitest";
import { Failure } from "../src/api/failure.js";
import { AppRoute } from "../src/routes.js";
import { Session } from "../src/session.js";
import { placeFor, type ScreenTag, screenOf, screens, surfaces, tabRoute } from "../src/surfaces.js";
import { sessionExport } from "./fixtures.js";

const as = (role: "employee" | "finance" | "operator") =>
  Session.Authenticated({ session: { ...sessionExport, role } });

/** Every URL of the route list, plus `/` and an unknown path. */
const urls = [
  "/",
  "/sign-in",
  "/invite",
  "/chat",
  "/finance/queue",
  "/finance/proposals",
  "/finance/memory",
  "/console/trace",
  "/console/trace/01890a5d-ac96-774b-bcce-b302099a8057",
  "/console/energy",
  "/console/cost",
  "/console/evals",
  "/console/settings",
  "/console/memory",
  "/console/drill",
  "/no/such/page",
];
const parse = (url: string) => Option.getOrThrow(AppRoute.parse(url));

describe("the route list", () => {
  it("parses every URL of the list, and prints each back", () => {
    for (const url of urls) expect(AppRoute.print(parse(url))).toBe(url);
  });

  it("each surface's tabs are its own screens, in the mockups' order, and every tab leads to a route of the list", () => {
    expect(surfaces.finance.tabs.map((tag) => screens[tag].label)).toEqual(["Queue", "Proposals", "Memory"]);
    expect(surfaces.operator.tabs.map((tag) => screens[tag].label)).toEqual([
      "Run trace",
      "Energy",
      "Cost",
      "Evals",
      "Agents' settings",
      "Memory",
      "Incident drill",
    ]);
    expect(surfaces.employee.tabs).toEqual([]);
    for (const [role, surface] of Object.entries(surfaces)) {
      for (const tag of surface.tabs) {
        expect(screens[tag].surface).toBe(role);
        expect(screenOf(parse(AppRoute.print(tabRoute(tag))))).toBe(screens[tag]);
      }
    }
  });

  it("the trace with a job selects the Run trace tab", () => {
    const tag: ScreenTag = "ConsoleTraceJob";
    expect(screens[tag].tab).toBe("ConsoleTrace");
  });
});

describe("placeFor (REQ-426): nobody signed in", () => {
  it("every route but the sign-in page and an invite link leads to the sign-in page", () => {
    for (const url of urls) {
      const place = placeFor(Session.Anonymous(), parse(url));
      if (url === "/sign-in" || url === "/invite") expect(place).toEqual({ _tag: "Render" });
      else expect(place).toEqual({ _tag: "Redirect", to: AppRoute.SignIn() });
    }
  });

  it("decides nothing before the session answered, nor when it could not be asked: no redirect loop", () => {
    for (const url of urls) {
      expect(placeFor(Session.Loading(), parse(url))).toEqual({ _tag: "Render" });
      expect(placeFor(Session.Unreachable({ failure: Failure.Offline() }), parse(url))).toEqual({ _tag: "Render" });
    }
  });
});

describe("placeFor (REQ-244): a role sees its own surface only", () => {
  const first = { employee: "/chat", finance: "/finance/queue", operator: "/console/trace" } as const;
  const own = {
    employee: ["/chat"],
    finance: ["/finance/queue", "/finance/proposals", "/finance/memory"],
    operator: urls.filter((url) => url.startsWith("/console/")),
  } as const;

  for (const role of ["employee", "finance", "operator"] as const) {
    it(`${role}: its own screens and an invite link render; every other route leads to ${first[role]}`, () => {
      for (const url of urls) {
        const place = placeFor(as(role), parse(url));
        if ((own[role] as ReadonlyArray<string>).includes(url) || url === "/invite")
          expect(place).toEqual({ _tag: "Render" });
        else expect(place).toEqual({ _tag: "Redirect", to: parse(first[role]) });
      }
    });
  }

  it("a finance session on /console/energy is sent to its queue, not to a forbidden page", () => {
    expect(placeFor(as("finance"), parse("/console/energy"))).toEqual({
      _tag: "Redirect",
      to: AppRoute.FinanceQueue(),
    });
  });
});
