/**
 * The API (story 18, AD-3, AD-17, AD-22, AD-23): one endpoint per in message, one group of read endpoints per out
 * message, and sign-in and sign-out. Every endpoint but sign-in runs behind `Session` and names its roles. The
 * concrete API is built once, from the domain pack, by `apiOf` (story 76); the server and the web app import that value.
 *
 * Every path sits under `/api`.
 */
import { Schema } from "effect";
import { Multipart } from "effect/http";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import {
  BundleValuesRefused,
  ChangeAlreadyApplied,
  ChangeNotFound,
  ConfirmationMissing,
  ConfirmerIsProposer,
  ExampleRefused,
  ImageDimensionsRefused,
  ImageTooLarge,
  ImageTypeRefused,
  MemoryAtCapacity,
  MergeNotAwaitingReview,
  MergeNotFound,
  MessageRefused,
  ModeMismatch,
  NotBuiltYet,
  NotVisible,
  NotYetIssued,
  OverrideNotEarnable,
  OverrideStale,
  PromotionNotAwaitingSignature,
  PromotionNotFound,
  ProposalNotFound,
  ProposalReviewed,
  QuestionNoQueryFits,
  QuestionPastDailyLimit,
  SettingIsFixed,
  SignerIsPublisher,
  UnknownSetting,
  ValueRefused,
  VerdictRefused,
} from "../errors.js";
import { ImageId, JobId, QuestionId, RunId } from "../ids.js";
import { humanVerdictOf } from "../messages/in/humanVerdict.js";
import { operatorChangeOf } from "../messages/in/operatorChange.js";
import { policyVersionOf } from "../messages/in/policyVersion.js";
import { Question } from "../messages/in/question.js";
import { decisionOf } from "../messages/out/decision.js";
import { answerExportOf } from "../messages/out/exports/answer.js";
import { CostExport } from "../messages/out/exports/cost.js";
import { DrillExport } from "../messages/out/exports/drill.js";
import { EnergyExport } from "../messages/out/exports/energy.js";
import { EvalsExport } from "../messages/out/exports/evals.js";
import { financeQueueExportOf } from "../messages/out/exports/financeQueue.js";
import { jobsExportOf } from "../messages/out/exports/jobs.js";
import { memoryExportOf } from "../messages/out/exports/memory.js";
import { SessionExport } from "../messages/out/exports/session.js";
import { SettingsLogExport } from "../messages/out/exports/settingsLog.js";
import { traceExportOf } from "../messages/out/exports/trace.js";
import { UpdateNotice } from "../messages/out/exports/updates.js";
import { HandOff } from "../messages/out/handOff.js";
import type { DomainPack } from "../pack.js";
import { WorkingDay } from "../vocabulary.js";
import { RoleRefused, SignInRefused, SignInThrottled } from "./errors.js";
import { everyRole, Roles } from "./roles.js";
import { Session } from "./session.js";

/** A pack whose item is an image's bytes: the `Job` endpoint takes it as a multipart upload (AD-22). */
export type ImagePack = DomainPack & {
  readonly schemas: { readonly item: Schema.Top & { readonly Type: { readonly image: Uint8Array } } };
};

/** The image types the Inbox stores (AD-22). */
export const ImageMediaType = Schema.Literals(["image/jpeg", "image/png", "image/webp"]);
export type ImageMediaType = typeof ImageMediaType.Type;

/** The `Job` upload: one file part named `image`. */
export const JobUpload = Schema.Struct({ image: Multipart.SingleFileSchema }).pipe(HttpApiSchema.asMultipart());

/** The stored image's bytes, sent with their media type as `content-type`. */
export const ImageBody = HttpApiSchema.WithHeaders(Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array()), {
  "content-type": ImageMediaType,
});

/** A message or read with no handler yet (story 22): 501. */
const notBuilt = NotBuiltYet.pipe(HttpApiSchema.status(501));

/** An in message that decodes against none of the pack's in messages (story 25): 400. */
const messageRefused = MessageRefused.pipe(HttpApiSchema.status(400));

/** A job, image or row the principal may not see, or that does not exist (story 25): 404. */
const notVisible = NotVisible.pipe(HttpApiSchema.status(404));

/** The principal's job has no such out message yet (story 25): 409. */
const notYetIssued = NotYetIssued.pipe(HttpApiSchema.status(409));

/** A verdict on a job that is not judgeable (story 25): 409. */
const verdictRefused = VerdictRefused.pipe(HttpApiSchema.status(409));

/**
 * A review of a precedent (story 57): no such proposal (404), or a proposal already reviewed (409); an approval when
 * the kind's layer is full (story 58, 409). A failure of the memory store itself (`MemoryUnavailable`) is never
 * declared: it is a server fault (500).
 */
const precedentReviewErrors = [
  ProposalNotFound.pipe(HttpApiSchema.status(404)),
  ProposalReviewed.pipe(HttpApiSchema.status(409)),
  MemoryAtCapacity.pipe(HttpApiSchema.status(409)),
];

/** A review of a merge (story 59): no such distillation (404), or one not waiting for a person's review (409). */
const mergeReviewErrors = [
  MergeNotFound.pipe(HttpApiSchema.status(404)),
  MergeNotAwaitingReview.pipe(HttpApiSchema.status(409)),
];

/**
 * The refusals of an override (story 87): a restore waits for a second operator (409), and a restore of a kind the live
 * version's signed promotion does not name is refused (409).
 */
const overrideErrors = [
  ConfirmationMissing.pipe(HttpApiSchema.status(409)),
  OverrideNotEarnable.pipe(HttpApiSchema.status(409)),
];

/**
 * A promotion's signature (story 50): no such promotion (404), a promotion not waiting for a signature (409), a signer
 * who published the version (409, INV-11).
 */
const signatureErrors = [
  PromotionNotFound.pipe(HttpApiSchema.status(404)),
  PromotionNotAwaitingSignature.pipe(HttpApiSchema.status(409)),
  SignerIsPublisher.pipe(HttpApiSchema.status(409)),
];

/**
 * The refusals of an operator change (story 25): a setting that does not exist or a value its Schema refuses (422), a
 * fixed setting, a missing confirmation, an applied change or the other mode (409), an unknown change (404), and a
 * confirmed restore of a kind the live version's signed promotion no longer names, or one gone stale (409, story 87). A
 * failure of the store itself (`SettingsUnavailable`) is never declared: it is a server fault (500).
 */
const operatorChangeErrors = [
  UnknownSetting.pipe(HttpApiSchema.status(422)),
  ValueRefused.pipe(HttpApiSchema.status(422)),
  SettingIsFixed.pipe(HttpApiSchema.status(409)),
  ConfirmationMissing.pipe(HttpApiSchema.status(409)),
  ChangeNotFound.pipe(HttpApiSchema.status(404)),
  ChangeAlreadyApplied.pipe(HttpApiSchema.status(409)),
  ConfirmerIsProposer.pipe(HttpApiSchema.status(409)),
  ExampleRefused.pipe(HttpApiSchema.status(422)),
  BundleValuesRefused.pipe(HttpApiSchema.status(422)),
  ModeMismatch.pipe(HttpApiSchema.status(409)),
  OverrideNotEarnable.pipe(HttpApiSchema.status(409)),
  OverrideStale.pipe(HttpApiSchema.status(409)),
] as const;

/**
 * Errors every in message may end in (story 25): its decode (400), and its variant's role line (`RoleRefused`, 403),
 * which can refuse inside an endpoint whose `Roles` admits the role (a finance-only variant).
 */
const inMessageErrors = [messageRefused, RoleRefused] as const;

/** A working day in a query string (story 25): `?fromDay=3`. */
const WorkingDayFromString = Schema.FiniteFromString.pipe(Schema.decodeTo(WorkingDay));

/** The range of working days an export over days reads (`energy`, `cost`): both ends optional. */
const dayRange = {
  fromDay: Schema.optionalKey(WorkingDayFromString),
  toDay: Schema.optionalKey(WorkingDayFromString),
};

/** Sign-in, sign-in by invite (story 105) and sign-out. None is counted among the five state-changing endpoints (AD-3). */
export const authGroup = HttpApiGroup.make("auth")
  .add(
    HttpApiEndpoint.post("signIn", "/sign-in", {
      payload: Schema.Struct({ name: Schema.NonEmptyString, password: Schema.NonEmptyString }),
      success: SessionExport,
      error: [SignInRefused, SignInThrottled],
    }),
  )
  .add(
    // An invite link's token (story 105, AD-25 rule 6): refused exactly as a failed sign-in is.
    HttpApiEndpoint.post("invite", "/invite", {
      payload: Schema.Struct({ token: Schema.NonEmptyString }),
      success: SessionExport,
      error: [SignInRefused, SignInThrottled],
    }),
  )
  .add(
    HttpApiEndpoint.post("signOut", "/sign-out", { success: HttpApiSchema.NoContent })
      .middleware(Session)
      .annotate(Roles, everyRole),
  )
  .prefix("/auth");

/** One endpoint per in message. Each answers as soon as the Inbox has recorded the message. */
export const inboxGroupOf = <P extends ImagePack>(pack: P) =>
  HttpApiGroup.make("inbox")
    .add(
      HttpApiEndpoint.post("job", "/job", {
        payload: JobUpload,
        success: Schema.Struct({ jobId: JobId }),
        error: [
          ImageTypeRefused.pipe(HttpApiSchema.status(415)),
          ImageTooLarge.pipe(HttpApiSchema.status(413)),
          ImageDimensionsRefused.pipe(HttpApiSchema.status(422)),
          ...inMessageErrors,
        ],
      }).annotate(Roles, ["employee"]),
      HttpApiEndpoint.post("humanVerdict", "/human-verdict", {
        payload: humanVerdictOf(pack),
        success: HttpApiSchema.Empty(202),
        error: [
          ...inMessageErrors,
          verdictRefused,
          ...precedentReviewErrors,
          ...mergeReviewErrors,
          ...signatureErrors,
          ...overrideErrors,
          notBuilt,
        ],
      }).annotate(Roles, ["finance", "operator"]),
      HttpApiEndpoint.post("policyVersion", "/policy-version", {
        payload: policyVersionOf(pack),
        success: HttpApiSchema.Empty(202),
        error: [...inMessageErrors, notBuilt],
      }).annotate(Roles, ["operator"]),
      HttpApiEndpoint.post("question", "/question", {
        payload: Question,
        success: Schema.Struct({ questionId: QuestionId }),
        error: [
          ...inMessageErrors,
          QuestionPastDailyLimit.pipe(HttpApiSchema.status(429)),
          QuestionNoQueryFits.pipe(HttpApiSchema.status(422)),
          notBuilt,
        ],
      }).annotate(Roles, ["employee", "operator"]),
      HttpApiEndpoint.post("operatorChange", "/operator-change", {
        payload: operatorChangeOf(pack),
        success: HttpApiSchema.Empty(202),
        error: [...inMessageErrors, ...operatorChangeErrors, notBuilt],
      }).annotate(Roles, ["operator"]),
    )
    .middleware(Session)
    .prefix("/inbox");

/** Read a job's `Decision`. */
export const decisionGroupOf = <P extends ImagePack>(pack: P) =>
  HttpApiGroup.make("decision")
    .add(
      HttpApiEndpoint.get("get", "/decisions/:jobId", {
        params: { jobId: JobId },
        success: decisionOf(pack),
        error: [notVisible, notYetIssued],
      }).annotate(Roles, ["employee", "operator"]),
    )
    .middleware(Session);

/** Read a job's `HandOff`. */
export const handOffGroup = HttpApiGroup.make("handOff")
  .add(
    HttpApiEndpoint.get("get", "/hand-offs/:jobId", {
      params: { jobId: JobId },
      success: HandOff,
      error: [notVisible, notYetIssued],
    }).annotate(Roles, everyRole),
  )
  .middleware(Session);

/** One read endpoint per record export, the update stream, and the image by id (AD-22 rule 6). */
export const recordExportGroupOf = <P extends ImagePack>(pack: P) =>
  HttpApiGroup.make("recordExport")
    .add(
      HttpApiEndpoint.get("jobs", "/jobs", { success: jobsExportOf(pack) }).annotate(Roles, ["employee", "operator"]),
      HttpApiEndpoint.get("trace", "/trace/:jobId", {
        params: { jobId: JobId },
        success: traceExportOf(pack),
        error: [notVisible, notBuilt],
      }).annotate(Roles, ["operator"]),
      HttpApiEndpoint.get("financeQueue", "/finance-queue", {
        success: financeQueueExportOf(pack),
        error: notBuilt,
      }).annotate(Roles, ["finance"]),
      HttpApiEndpoint.get("energy", "/energy", {
        query: dayRange,
        success: EnergyExport,
        error: [notVisible, notBuilt],
      }).annotate(Roles, ["operator"]),
      HttpApiEndpoint.get("cost", "/cost", { query: dayRange, success: CostExport, error: notBuilt }).annotate(Roles, [
        "operator",
      ]),
      HttpApiEndpoint.get("evals", "/evals", { success: EvalsExport, error: notBuilt }).annotate(Roles, ["operator"]),
      HttpApiEndpoint.get("settingsLog", "/settings-log", { success: SettingsLogExport, error: notBuilt }).annotate(
        Roles,
        ["operator"],
      ),
      HttpApiEndpoint.get("memory", "/memory", {
        // The run whose handed input an operator reads (story 58): finance's is ignored.
        query: { runId: Schema.optionalKey(RunId) },
        success: memoryExportOf(pack),
        error: [notVisible, notBuilt],
      }).annotate(Roles, ["operator", "finance"]),
      HttpApiEndpoint.get("drill", "/drill", { success: DrillExport, error: notBuilt }).annotate(Roles, ["operator"]),
      HttpApiEndpoint.get("session", "/session", { success: SessionExport, error: notBuilt }).annotate(
        Roles,
        everyRole,
      ),
      HttpApiEndpoint.get("updates", "/updates", {
        // The keep-alive comment holds an idle stream open through Bun's idle timeout and a proxy's (story 25).
        success: HttpApiSchema.StreamSse({ data: UpdateNotice, keepAlive: "5 seconds" }),
      }).annotate(Roles, everyRole),
      HttpApiEndpoint.get("answer", "/answers/:questionId", {
        params: { questionId: QuestionId },
        success: answerExportOf(pack),
        error: [notVisible, notYetIssued, notBuilt],
      }).annotate(Roles, ["employee", "operator"]),
      HttpApiEndpoint.get("image", "/images/:imageId", {
        params: { imageId: ImageId },
        success: ImageBody,
        error: notVisible,
      }).annotate(Roles, everyRole),
    )
    .middleware(Session)
    .prefix("/exports");

/** The API of a pack. Story 76 builds the one concrete value from the domain pack. */
export const apiOf = <P extends ImagePack>(pack: P) =>
  HttpApi.make("kernel")
    .add(authGroup)
    .add(inboxGroupOf(pack))
    .add(decisionGroupOf(pack))
    .add(handOffGroup)
    .add(recordExportGroupOf(pack))
    .prefix("/api");

export type ApiOf<P extends ImagePack> = ReturnType<typeof apiOf<P>>;
