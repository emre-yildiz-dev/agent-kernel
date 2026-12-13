/**
 * Who may read what through the Outbox (story 22, REQ-339, REQ-136, INV-17, AD-17, AD-22 rule 6). The roles of each
 * read equal the API's `Roles` annotations; within a role, the scope says which jobs it sees: an employee their own
 * (the `JobReceived.submitter`), the others any. Finance reads an image only of a job in its queue or one it has
 * judged (`queued`, story 39, REQ-340).
 */
import type { Principal } from "@kernel/domain/api/session";
import type { UserId } from "@kernel/domain/ids";
import type { Role } from "@kernel/domain/vocabulary";

/** Which jobs a role sees: its own, any, or those in finance's queue and those finance has judged. */
export type Scope = "own" | "any" | "queued";

/** The reads of the decision, hand-off and image endpoints, each role with its scope. A role not named is refused. */
export const readScopes = {
  decision: { employee: "own", operator: "any" },
  handOff: { employee: "own", finance: "any", operator: "any" },
  image: { employee: "own", finance: "queued", operator: "any" },
} as const satisfies { readonly [read: string]: Partial<{ readonly [R in Role]: Scope }> };

export type Read = keyof typeof readScopes;

/** The roles that may call a read: the roles its line names. */
export const readRoles = (read: Read): ReadonlyArray<Role> => Object.keys(readScopes[read]) as Array<Role>;

/** The scope of a role for a read, or undefined when the role may not call it. */
export const scopeOf = (read: Read, role: Role): Scope | undefined =>
  (readScopes[read] as Partial<{ readonly [R in Role]: Scope }>)[role];

/** Whether a principal with scope `scope` sees a job submitted by `submitter`. */
export const sees = (scope: Scope, submitter: UserId, principal: Principal): boolean =>
  scope === "any" || (scope === "own" && submitter === principal.userId);
