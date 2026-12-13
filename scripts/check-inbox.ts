/**
 * The API holds exactly five state-changing endpoints outside sign-in and sign-out (REQ-030, AD-3, INV-3): one per in
 * message. Every other endpoint is a GET. The check counts the concrete API the server serves, `ReceiptApi` (story 76,
 * story 24); scripts cannot import `effect` themselves, so it reads the value's plain records.
 */
import { ReceiptApi } from "@kernel/receipts/api";

/** The number of in messages (AD-3). */
export const IN_MESSAGES = 5;

/** Sign-in and sign-out change the session, not the kernel, and are not counted. */
const NOT_COUNTED: ReadonlySet<string> = new Set(["auth.signIn", "auth.invite", "auth.signOut"]);

/** What the check reads of an `HttpApi`: its groups and their endpoints. */
export interface ApiShape {
  readonly groups: {
    readonly [key: string]: {
      readonly identifier: string;
      readonly endpoints: { readonly [key: string]: { readonly identifier: string; readonly method: string } };
    };
  };
}

export interface Endpoint {
  readonly group: string;
  readonly name: string;
  readonly method: string;
}

/** Every endpoint whose method is not GET, except sign-in and sign-out. */
export const stateChanging = (api: ApiShape): ReadonlyArray<Endpoint> =>
  Object.values(api.groups).flatMap((group) =>
    Object.values(group.endpoints)
      .filter((endpoint) => endpoint.method !== "GET")
      .filter((endpoint) => !NOT_COUNTED.has(`${group.identifier}.${endpoint.identifier}`))
      .map((endpoint) => ({ group: group.identifier, name: endpoint.identifier, method: endpoint.method })),
  );

const describeEndpoint = (e: Endpoint) => `${e.method} ${e.group}.${e.name}`;

/** Problems with the API's state-changing endpoints: none when there are exactly five. */
export const checkInbox = (api: ApiShape): ReadonlyArray<string> => {
  const endpoints = stateChanging(api);
  return endpoints.length === IN_MESSAGES
    ? []
    : [
        `check-inbox: the API holds ${endpoints.length} state-changing endpoints outside sign-in and sign-out, ` +
          `not ${IN_MESSAGES}: ${endpoints.map(describeEndpoint).join(", ") || "none"}`,
      ];
};

if (import.meta.main) {
  const api = ReceiptApi;
  const problems = checkInbox(api);
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  console.log(
    `check-inbox: ${IN_MESSAGES} state-changing endpoints outside sign-in and sign-out: ` +
      stateChanging(api).map(describeEndpoint).join(", "),
  );
}
