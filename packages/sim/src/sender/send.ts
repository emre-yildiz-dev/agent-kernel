/**
 * The simulation's sender (story 72, REQ-280, REQ-349, REQ-156, REQ-537, INV-3, INV-15, INV-17, INV-25): it sends the
 * policy, the synthetic receipts and the golden set to the server, through the typed client only, as the signed-in
 * seed users. Each function is exported for the simulated week (story 41).
 *
 * - INV-3: every message goes through the server's endpoints. Nothing here reads or writes a kernel table; the only
 *   table written is the simulation's own `sim` schema (the right answers, before their jobs are sent).
 * - INV-15: no working day and no timestamp is sent; the server stamps them. The receipts are dated on the server's
 *   working date, read from the session export.
 * - INV-25: each image goes as the bytes of one multipart upload; the server fingerprints and stores it.
 * - INV-17: the principal is whoever the client is signed in as; no payload names a user.
 *
 * Story 41 (REQ-546): `sendPolicyIfChanged` sends the policy only when the settings export's current version hashes
 * differently from it, so a database holds one version however often the simulation runs.
 *
 * Failures are field-free tags: a refusal the API declares keeps its own tag; a request that never got an answer (a
 * transport failure, a URL or body that could not be built) is `ServerUnreachable`; an answer the API does not declare
 * (an undeclared status such as a 500, a body that does not decode, an empty body) is `ResponseRefused`. Their causes
 * can hold the URL or the body, so they are dropped.
 */
import { createHash } from "node:crypto";
import type { JobId } from "@kernel/domain/ids";
import { canonicalJson } from "@kernel/domain/messages/out/exports/settingsLog";
import { Policy } from "@kernel/receipts/policy";
import { Clock, Duration, Effect, Schema } from "effect";
import type { SyntheticReceipt } from "../receipts/generate.js";
import { simPolicy } from "../receipts/policy.js";
import { SimRepository } from "../receipts/repository.js";
import type { SimClient } from "./client.js";
import { type GoldenOptions, goldenReceipts, goldenSetValue, type SentGolden } from "./golden.js";

/** The prefix is longer than `MAX_PREFIX_LENGTH`, or is not upper-case letters and digits. */
export class PrefixRefused extends Schema.TaggedError<PrefixRefused>()("PrefixRefused", {}) {}
/** The request got no answer: a transport failure, or a URL or body the client could not build. */
export class ServerUnreachable extends Schema.TaggedError<ServerUnreachable>()("ServerUnreachable", {}) {}
/** The server answered with what the API does not declare: an undeclared status (a 500), or a body that does not decode. */
export class ResponseRefused extends Schema.TaggedError<ResponseRefused>()("ResponseRefused", {}) {}

/**
 * The longest prefix: the golden batch appends `G`, so the generator receives at most 44 characters, and its receipt
 * lines stay printable (story 91's note).
 */
export const MAX_PREFIX_LENGTH = 43;
const PREFIX = /^[A-Z0-9]+$/;

/** The prefix, or `PrefixRefused`. Called before anything is generated or sent. */
export const checkPrefix = (prefix: string): Effect.Effect<string, PrefixRefused> =>
  prefix.length <= MAX_PREFIX_LENGTH && PREFIX.test(prefix) ? Effect.succeed(prefix) : Effect.fail(new PrefixRefused());

/** The tag of a failure, never its message. */
export const tagOf = (error: unknown): string => {
  const tag = (error as { readonly _tag?: unknown } | null | undefined)?._tag;
  return typeof tag === "string" ? tag : "Unknown";
};

type Narrowed<E> =
  | Exclude<E, { readonly _tag: "HttpClientError" | "SchemaError" }>
  | ServerUnreachable
  | ResponseRefused;

/** The reasons of an `HttpClientError` raised before any answer: the request side. */
const REQUEST_REASONS: ReadonlySet<string> = new Set(["TransportError", "EncodeError", "InvalidUrlError"]);

/**
 * The one narrowing point of a client call. An `HttpClientError` whose reason is on the request side becomes
 * `ServerUnreachable`; any other (`StatusCodeError` for an undeclared status, `DecodeError`, `EmptyBodyError`) and a
 * `SchemaError` become `ResponseRefused`.
 */
export const narrow = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, Narrowed<E>, R> =>
  Effect.mapError(self, (error): Narrowed<E> => {
    const tag = tagOf(error);
    if (tag === "HttpClientError") {
      return REQUEST_REASONS.has(tagOf((error as { readonly reason?: unknown }).reason))
        ? new ServerUnreachable()
        : new ResponseRefused();
    }
    if (tag === "SchemaError") return new ResponseRefused();
    return error as Narrowed<E>;
  });

/** Sends `policy` as a `PolicyVersion`, as the signed-in operator. A refusal fails with its tag. */
export const sendPolicy = (operator: SimClient, policy: Policy = simPolicy) =>
  narrow(operator.inbox.policyVersion({ payload: { _tag: "PolicyVersion", policy } })).pipe(Effect.asVoid);

const encodePolicy = Schema.encodeSync(Schema.toCodecJson(Policy));

/**
 * The hash the settings export gives a policy version (REQ-545): SHA-256, lower hex, of the UTF-8 of `canonicalJson`
 * of the policy's JSON encoding.
 */
export const policyHashOf = (policy: Policy): string =>
  createHash("sha256")
    .update(canonicalJson(encodePolicy(policy)))
    .digest("hex");

/** What `sendPolicyIfChanged` did. */
export type PolicySend = "sent" | "unchanged";

/** `policy sent` or `policy unchanged`: the line printed before the receipts. */
export const policyLine = (send: PolicySend): string => `policy ${send}`;

/**
 * Sends `policy` as a `PolicyVersion` only when the settings export's current version has another hash, or there is
 * none (REQ-546). A refusal fails with its tag.
 */
export const sendPolicyIfChanged = (operator: SimClient, policy: Policy = simPolicy) =>
  Effect.gen(function* () {
    const log = yield* narrow(operator.recordExport.settingsLog());
    if (log.policy?.hash === policyHashOf(policy)) return "unchanged" satisfies PolicySend as PolicySend;
    yield* sendPolicy(operator, policy);
    return "sent" satisfies PolicySend as PolicySend;
  });

/** The receipt's image as the `Job` upload: one file part named `image`. */
const uploadOf = (receipt: SyntheticReceipt): FormData => {
  const form = new FormData();
  const bytes = receipt.image as Uint8Array<ArrayBuffer>;
  form.append("image", new Blob([bytes], { type: "image/png" }), `${receipt.fields.receiptNumber}.png`);
  return form;
};

/** Posts one receipt as a `Job` as `employee`, and returns the job id the Inbox minted. */
export const postJob = (employee: SimClient, receipt: SyntheticReceipt) =>
  narrow(employee.inbox.job({ payload: uploadOf(receipt) })).pipe(Effect.map(({ jobId }) => jobId));

/** What became of one receipt. `pending`: no decision or hand-off within the deadline. */
export type Outcome = "accept" | "reject" | "handed-off" | "pending";

export type ReceiptOutcome =
  | { readonly _tag: "Sent"; readonly receiptNumber: string; readonly jobId: JobId; readonly outcome: Outcome }
  | { readonly _tag: "Refused"; readonly receiptNumber: string; readonly refusal: string };

/** `<receiptNumber> <jobId> accept|reject|handed-off|pending`, or `<receiptNumber> refused <Tag>`. */
export const outcomeLine = (outcome: ReceiptOutcome): string =>
  outcome._tag === "Sent"
    ? `${outcome.receiptNumber} ${outcome.jobId} ${outcome.outcome}`
    : `${outcome.receiptNumber} refused ${outcome.refusal}`;

/** Polls between rounds this long. */
const POLL = Duration.millis(500);
/** Outcome reads in flight at once. */
const READS = 8;

/** The job's outcome as its submitter reads it now: its decision, else its hand-off, else `pending`. */
const outcomeNow = (submitter: SimClient, jobId: JobId): Effect.Effect<Outcome> =>
  submitter.decision.get({ params: { jobId } }).pipe(
    Effect.map((decision): Outcome => decision.outcome),
    Effect.catch(() =>
      submitter.handOff.get({ params: { jobId } }).pipe(
        Effect.map((): Outcome => "handed-off"),
        Effect.catch(() => Effect.succeed<Outcome>("pending")),
      ),
    ),
  );

/** Waits for each sent job's decision or hand-off until `wait` has passed; what is still open stays `pending`. */
const awaitOutcomes = (
  sent: ReadonlyArray<{ readonly submitter: SimClient; readonly jobId: JobId }>,
  wait: Duration.Input,
) =>
  Effect.gen(function* () {
    const outcomes = new Map<JobId, Outcome>();
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(wait);
    while (true) {
      const open = sent.filter(({ jobId }) => !outcomes.has(jobId));
      if (open.length === 0) break;
      yield* Effect.forEach(
        open,
        ({ submitter, jobId }) =>
          Effect.map(outcomeNow(submitter, jobId), (outcome) => {
            if (outcome !== "pending") outcomes.set(jobId, outcome);
          }),
        { concurrency: READS, discard: true },
      );
      if (sent.every(({ jobId }) => outcomes.has(jobId))) break;
      if ((yield* Clock.currentTimeMillis) >= deadline) break;
      yield* Effect.sleep(POLL);
    }
    return outcomes;
  });

/** Who sends: the employees, in turn, one receipt each. At least one. */
export type Employees = readonly [SimClient, ...Array<SimClient>];

const submitterOf = (employees: Employees, index: number): SimClient =>
  employees[index % employees.length] ?? employees[0];

/**
 * Writes the receipts' right answers to the `sim` schema, then posts each receipt as a `Job`, alternately as the
 * employees, then waits up to `wait` for each job's decision or hand-off. One outcome per receipt, in order; an Inbox
 * refusal is that receipt's outcome. **Requires:** `SimRepository`.
 */
export const sendReceipts = (options: {
  readonly employees: Employees;
  readonly receipts: ReadonlyArray<SyntheticReceipt>;
  readonly wait: Duration.Input;
}) =>
  Effect.gen(function* () {
    const repository = yield* SimRepository;
    yield* repository.write(options.receipts.map((receipt) => receipt.row));

    const posted = yield* Effect.forEach(options.receipts, (receipt, index) => {
      const submitter = submitterOf(options.employees, index);
      return postJob(submitter, receipt).pipe(
        Effect.match({
          onFailure: (error) => ({ _tag: "Refused" as const, receipt, refusal: tagOf(error) }),
          onSuccess: (jobId) => ({ _tag: "Sent" as const, receipt, submitter, jobId }),
        }),
      );
    });

    const sent = posted.flatMap((p) => (p._tag === "Sent" ? [p] : []));
    const outcomes = yield* awaitOutcomes(sent, options.wait);
    return posted.map(
      (p): ReceiptOutcome =>
        p._tag === "Sent"
          ? {
              _tag: "Sent",
              receiptNumber: p.receipt.fields.receiptNumber,
              jobId: p.jobId,
              outcome: outcomes.get(p.jobId) ?? "pending",
            }
          : { _tag: "Refused", receiptNumber: p.receipt.fields.receiptNumber, refusal: p.refusal },
    );
  });

/** What `loadGoldenSet` did: loaded the 30 entries, or skipped because the setting already held some. */
export type GoldenLoad =
  | { readonly _tag: "Loaded"; readonly entries: number }
  | { readonly _tag: "Skipped"; readonly entries: number };

/** `golden loaded <n>` or `golden skipped <n>`: the line printed after the receipts. */
export const goldenLine = (load: GoldenLoad): string =>
  load._tag === "Loaded" ? `golden loaded ${load.entries}` : `golden skipped ${load.entries}`;

/** The `goldenSet` setting's current value as the settings export shows it: its number of entries. */
const goldenSetSize = (operator: SimClient) =>
  narrow(operator.recordExport.settingsLog()).pipe(
    Effect.map(({ current }) => {
      const value = current.find((setting) => setting.setting === "goldenSet")?.value;
      return Array.isArray(value) ? value.length : 0;
    }),
  );

/**
 * Loads the golden set once: when the `goldenSet` setting is empty, writes the 30 golden receipts' right answers,
 * posts them as Jobs alternately as the employees, then sends ONE `Propose` of `goldenSet` as the operator, which
 * applies at once (`goldenSet` never loosens). When the setting is not empty it sends nothing and says skipped. A
 * refused Job or Propose fails with its tag. **Requires:** `SimRepository`.
 */
export const loadGoldenSet = (options: {
  readonly operator: SimClient;
  readonly employees: Employees;
  readonly golden: GoldenOptions;
}) =>
  Effect.gen(function* () {
    const present = yield* goldenSetSize(options.operator);
    if (present > 0) return { _tag: "Skipped", entries: present } satisfies GoldenLoad as GoldenLoad;

    const receipts = goldenReceipts(options.golden);
    const repository = yield* SimRepository;
    yield* repository.write(receipts.map((receipt) => receipt.row));
    const sent = yield* Effect.forEach(receipts, (receipt, index) =>
      Effect.map(
        postJob(submitterOf(options.employees, index), receipt),
        (jobId): SentGolden => ({ jobId, row: receipt.row }),
      ),
    );
    const value = goldenSetValue(sent);
    yield* narrow(
      options.operator.inbox.operatorChange({
        payload: {
          _tag: "Propose",
          setting: "goldenSet",
          value: value as unknown as Schema.Json,
          why: "The simulation loads its golden set: five receipts of each of six kinds, with their known answers.",
        },
      }),
    );
    return { _tag: "Loaded", entries: value.length } satisfies GoldenLoad as GoldenLoad;
  });
