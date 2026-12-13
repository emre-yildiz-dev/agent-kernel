/**
 * Finance-queue exports as the server encodes them (story 43): two choice sets of different policies, rows that name
 * them, and a day of 12 drawn, 5 judged. The policies are literal receipt policies (bands rising, the last unbounded).
 */

export const JOB_A = "01a26cee-76f6-7155-8ce3-4ab4aa32a001";
export const JOB_B = "01a26cee-76f6-7155-8ce3-4ab4aa32a002";
export const IMAGE_A = "a1".repeat(32);
export const IMAGE_B = "b2".repeat(32);
/** Two choice-set keys, in sorted order. */
export const KEY_ONE = "1f".repeat(32);
export const KEY_TWO = "9e".repeat(32);
export const ANCHOR = "2026-11-26";

const policy = (bands: ReadonlyArray<{ id: string; label: string; upTo?: number }>, clauseTitle: string) => ({
  currency: "TRY",
  clauses: [
    { id: "4.1", title: "Local transport", text: "Taxi and public transport within the city." },
    { id: "4.2", title: clauseTitle, text: "Meals with a client or a team." },
  ],
  classes: { restaurant: "4.2" },
  bands,
});

export const choicesOne = {
  key: KEY_ONE,
  policy: policy(
    [
      { id: "up-to-1000", label: "Under ₺1.000", upTo: 100000 },
      { id: "over-1000", label: "Over ₺1.000" },
    ],
    "Business meals",
  ),
  categories: ["taxi", "meal", "other"],
};

export const choicesTwo = {
  key: KEY_TWO,
  policy: policy(
    [
      { id: "up-to-500", label: "Under ₺500", upTo: 50000 },
      { id: "500-to-5000", label: "₺500 to ₺5.000", upTo: 500000 },
      { id: "over-5000", label: "Over ₺5.000" },
    ],
    "Meals with guests",
  ),
  categories: ["taxi", "meal", "hotel", "other"],
};

export const rowA = { jobId: JOB_A, imageIds: [IMAGE_A], workingDay: 6, choices: KEY_TWO };
export const rowB = { jobId: JOB_B, imageIds: [IMAGE_B], workingDay: 6, choices: KEY_ONE };

const counted = (value: number) => ({ value, label: "counted" });

export const dayOf = (drawn: number, judged: number) => ({
  workingDay: 6,
  drawn: counted(drawn),
  judged: counted(judged),
});

/**
 * A queue of the rows given, on working day 6 (12 drawn, 5 judged unless told, over the capacity only when told),
 * closed through day 6.
 */
export const queueJson = (
  rows: ReadonlyArray<typeof rowA>,
  options?: { readonly judged?: number; readonly closedThrough?: number | null; readonly excess?: number },
) => ({
  _tag: "financeQueue",
  rows,
  days: [
    {
      ...dayOf(12, options?.judged ?? 5),
      ...(options?.excess === undefined ? {} : { excess: counted(options.excess) }),
    },
  ],
  choices: [choicesOne, choicesTwo],
  ...(options?.closedThrough === null ? {} : { closedThrough: options?.closedThrough ?? 6 }),
});

/** No queue drawn yet: nothing at all. */
export const notDrawnJson = { _tag: "financeQueue", rows: [], days: [], choices: [] };
