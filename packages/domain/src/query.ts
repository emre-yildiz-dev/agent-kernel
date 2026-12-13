/**
 * The planned query (story 4, AD-21): the analyst's planning run proposes one value of this closed union. It names an
 * export, typed filters, an optional count or sum, and a row cap. No filter names a person: the kernel adds the
 * asker's own scope. Decode it with `strict` (see `decode.ts`), so an unknown key is refused.
 *
 * `NoQuery` (story 69, REQ-548): the planner found no catalogue query that fits. It names no export and carries no
 * field; the kernel refuses it (`QuestionNoQueryFits`) before anything is fetched.
 */
import { Schema } from "effect";
import { BundleVersionId, JobId } from "./ids.js";
import { IdentityName, Kind, Level, Provider, WorkingDay } from "./vocabulary.js";

/** Every export of the capability map. The catalogue (story 68) decides which a role may use. */
export const ExportName = Schema.Literals([
  "jobs",
  "trace",
  "financeQueue",
  "energy",
  "cost",
  "evals",
  "settingsLog",
  "memory",
  "drill",
]);
export type ExportName = typeof ExportName.Type;

/** At most 500 rows; the setting in force may lower it. */
export const RowCap = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }));
export type RowCap = typeof RowCap.Type;

/** The purposes a metering export may filter by. Question calls are never in the catalogue (AD-21 rule 8). */
export const MeteredPurpose = Schema.Literals(["live", "shadow", "replay"]);
export type MeteredPurpose = typeof MeteredPurpose.Type;

// ── What the catalogue means (story 69 fix, architecture 1.6.39, AD-21 rule 2) ──
// One description per export (what one row is) and per filter (what its value is, and what an absent filter means).
// Meaning only: these say what a value is, never what a reader should do with it.

const described = <S extends Schema.Top>(schema: S, description: string) => schema.annotate({ description });

/** A working-day range, each side open when absent. */
const range = (what: string) => ({
  fromDay: Schema.optionalKey(
    described(WorkingDay, `The first working day ${what}, inclusive; absent: no lower bound`),
  ),
  toDay: Schema.optionalKey(described(WorkingDay, `The last working day ${what}, inclusive; absent: no upper bound`)),
});

const kind = (absent: string) =>
  Schema.optionalKey(described(Kind, `The id of a kind as the kernel gave it to a job; absent: ${absent}`));

const level = (of: string) =>
  Schema.optionalKey(described(Level, `The level of ${of}: student or teacher; absent: every level`));

const jobId = (absent: string) => Schema.optionalKey(described(JobId, `The id of one job; absent: ${absent}`));

const bundleVersionId = (of: string) =>
  Schema.optionalKey(described(BundleVersionId, `The id of the bundle version ${of}; absent: every bundle version`));

const purpose = Schema.optionalKey(
  described(MeteredPurpose, "Why the model calls were made: live, shadow or replay; absent: every purpose"),
);

const countOnly = Schema.optionalKey(
  described(
    Schema.TaggedUnion({ Count: {} }),
    "Count: the kernel counts the matching rows; absent: rows only, no figure",
  ),
);

const countOrSum = <const F extends ReadonlyArray<string>>(fields: F) =>
  Schema.optionalKey(
    described(
      Schema.TaggedUnion({
        Count: {},
        Sum: { field: described(Schema.Literals(fields), "The number the kernel adds over the matching rows") },
      }),
      "Count: the kernel counts the matching rows; Sum: the kernel adds one number over them; absent: rows only, no figure",
    ),
  );

const rowCap = described(
  RowCap,
  "How many of the newest matching rows are shown with the answer, 1 to 500; a count or a sum is computed over every matching row, whatever this number is",
);

const query = <const Tag extends string, const Fields extends Schema.Struct.Fields>(
  tag: Tag,
  description: string,
  fields: Fields,
) => described(Schema.TaggedStruct(tag, fields), description);

export const PlannedQuery = Schema.Union([
  query("jobs", "One row per job the asker may see (an employee: their own; an operator: every job)", {
    filters: Schema.Struct({
      ...range("a job was received on"),
      kind: kind("every kind"),
      level: level("the run that decided the job"),
      jobId: jobId("every job"),
      bundleVersionId: bundleVersionId("the job's run used"),
    }),
    aggregate: countOnly,
    rowCap,
  }),
  query("trace", "One row per recorded step of a job's runs: its runs, model calls and outcome", {
    filters: Schema.Struct({ jobId: jobId("the trace of every job the asker may see") }),
    aggregate: countOnly,
    rowCap,
  }),
  query("financeQueue", "One row per item drawn into finance's review queue that has no verdict yet", {
    filters: Schema.Struct({ ...range("the queue was drawn for") }),
    aggregate: countOnly,
    rowCap,
  }),
  query(
    "energy",
    "One row per working day, kind, level and purpose of decision runs, with the model use and money they cost",
    {
      filters: Schema.Struct({
        fromDay: Schema.optionalKey(
          described(WorkingDay, "The first working day, inclusive; absent: the same day as the last working day"),
        ),
        toDay: Schema.optionalKey(
          described(WorkingDay, "The last working day, inclusive; absent: the last working day the record holds"),
        ),
        kind: kind("every kind"),
        level: level("the decision runs"),
        purpose,
      }),
      aggregate: countOrSum(["microUsd"]),
      rowCap,
    },
  ),
  query(
    "cost",
    "One row per identity, provider, model, level, purpose and price list, with the tokens and cost of its model calls",
    {
      filters: Schema.Struct({
        ...range("of the model calls"),
        identity: Schema.optionalKey(
          described(IdentityName, "The name of the identity that made the calls; absent: every identity"),
        ),
        provider: Schema.optionalKey(described(Provider, "The provider that served the calls; absent: every provider")),
        level: level("the calls"),
        purpose,
      }),
      aggregate: countOrSum(["microUsd", "inputTokens", "outputTokens"]),
      rowCap,
    },
  ),
  query("evals", "One row per bundle version and kind, with its evaluation results", {
    filters: Schema.Struct({
      kind: kind("every kind"),
      bundleVersionId: bundleVersionId("that was evaluated"),
    }),
    aggregate: countOnly,
    rowCap,
  }),
  query("settingsLog", "One row per operator change of a setting, with who made it, when and why", {
    filters: Schema.Struct({
      ...range("of the change"),
      setting: Schema.optionalKey(described(Schema.NonEmptyString, "The name of one setting; absent: every setting")),
    }),
    aggregate: countOnly,
    rowCap,
  }),
  query("memory", "One row per precedent in the newest memory version", {
    filters: Schema.Struct({ kind: kind("every kind") }),
    aggregate: countOnly,
    rowCap,
  }),
  query("drill", "One row per working day of the drill: its judged sample, the errors found and the demotions", {
    filters: Schema.Struct({
      fromDay: Schema.optionalKey(described(WorkingDay, "The first working day, inclusive; absent: working day 0")),
      toDay: Schema.optionalKey(
        described(WorkingDay, "The last working day, inclusive; absent: the last working day the record holds"),
      ),
      kind: kind("every kind"),
    }),
    aggregate: countOnly,
    rowCap,
  }),
  query("NoQuery", "No query of this catalogue fits the question", {}),
])
  .annotate({ identifier: "PlannedQuery" })
  .pipe(Schema.toTaggedUnion("_tag"));
export type PlannedQuery = typeof PlannedQuery.Type;
