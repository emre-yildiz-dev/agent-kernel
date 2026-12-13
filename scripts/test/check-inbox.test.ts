import { ReceiptApi } from "@kernel/receipts/api";
import { describe, expect, it } from "vitest";
import { type ApiShape, checkInbox, stateChanging } from "../check-inbox.js";

// Scripts cannot import `effect`, so the planted APIs are built as plain values over the real one's groups.
const real: ApiShape = ReceiptApi;

const endpoint = (identifier: string, method: string) => ({ identifier, method });

const withGroup = (api: ApiShape, group: ApiShape["groups"][string]): ApiShape => ({
  groups: { ...api.groups, [group.identifier]: group },
});

describe("check-inbox (REQ-030)", () => {
  it("passes the real API at five, without sign-in and sign-out", () => {
    expect(checkInbox(real)).toEqual([]);
    expect(stateChanging(real).map((e) => `${e.method} ${e.group}.${e.name}`)).toEqual([
      "POST inbox.job",
      "POST inbox.humanVerdict",
      "POST inbox.policyVersion",
      "POST inbox.question",
      "POST inbox.operatorChange",
    ]);
  });

  it("fails for a sixth POST in a new group, naming the count and the endpoints", () => {
    const planted = withGroup(real, { identifier: "planted", endpoints: { sneak: endpoint("sneak", "POST") } });
    const problems = checkInbox(planted);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("holds 6");
    expect(problems[0]).toContain("POST planted.sneak");
  });

  it("fails with one inbox endpoint missing", () => {
    const inbox = real.groups.inbox;
    if (inbox === undefined) throw new Error("no inbox group");
    const { question: _question, ...rest } = inbox.endpoints;
    const problems = checkInbox(withGroup(real, { ...inbox, endpoints: rest }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("holds 4");
  });

  it("counts a POST in auth other than sign-in and sign-out, never those two", () => {
    const auth = real.groups.auth;
    if (auth === undefined) throw new Error("no auth group");
    const api = withGroup(real, {
      ...auth,
      endpoints: { ...auth.endpoints, register: endpoint("register", "POST") },
    });
    const problems = checkInbox(api);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("holds 6");
    expect(problems[0]).toContain("POST auth.register");
    expect(Object.keys(auth.endpoints)).toEqual(["signIn", "invite", "signOut"]);
    expect(stateChanging(api).some((e) => ["signIn", "invite", "signOut"].includes(e.name))).toBe(false);
  });

  it("counts a DELETE or PUT as state-changing", () => {
    const planted = withGroup(real, { identifier: "planted", endpoints: { drop: endpoint("drop", "DELETE") } });
    expect(checkInbox(planted)[0]).toContain("DELETE planted.drop");
  });
});
