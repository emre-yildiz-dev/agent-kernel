/**
 * The Inbox's role table (story 74, REQ-524, INV-17, AD-17): which roles may send each variant of the five in messages,
 * and, for a `Review`, each subject. `Inbox.accept` checks it once, after the decode and before any handler, so a
 * refusal by role reads and appends nothing. The union of a message's variant lines equals the `Roles` annotation of
 * its endpoint in the API.
 *
 * Job: employee. Question: employee, operator. A finance verdict: finance only, because a verdict counts only as a
 * blind judgement. A review of a precedent or of a merge: finance. The signature of a promotion (a review of a student
 * version): operator. An override: operator. PolicyVersion and every OperatorChange variant: operator.
 */
import type { ReviewSubject } from "@kernel/domain/messages/in/humanVerdict";
import type { Role } from "@kernel/domain/vocabulary";
import { handlers, type MessageName, type VariantTag } from "./dispatch.js";

/** The roles of one `Review` per subject. */
export interface BySubject {
  readonly bySubject: { readonly [S in ReviewSubject["_tag"]]: ReadonlyArray<Role> };
}

/** One variant's line: its roles, or, for a `Review`, its roles per subject. */
export type RoleLine = ReadonlyArray<Role> | BySubject;

/** Who may send each variant (AD-17). One line per variant. */
export const variantRoles = {
  Job: ["employee"],
  FinanceVerdict: ["finance"],
  Review: { bySubject: { Precedent: ["finance"], Merge: ["finance"], StudentVersion: ["operator"] } },
  Override: ["operator"],
  PolicyVersion: ["operator"],
  Question: ["employee", "operator"],
  Propose: ["operator"],
  Confirm: ["operator"],
  PublishBundle: ["operator"],
  RequestPromotion: ["operator"],
  AdvanceWorkingDay: ["operator"],
} as const satisfies { readonly [V in VariantTag]: RoleLine };

/** A decoded in message, as far as the role check reads it: its tag, and a `Review`'s subject. */
export interface Decoded {
  readonly _tag: VariantTag;
  readonly subject?: { readonly _tag: string };
}

const isBySubject = (line: RoleLine): line is BySubject => "bySubject" in line;

/** The roles that may send this decoded variant. A review subject the table does not name admits no role. */
export const rolesOf = (decoded: Decoded): ReadonlyArray<Role> => {
  const line: RoleLine = variantRoles[decoded._tag];
  if (!isBySubject(line)) return line;
  const subject = decoded.subject?._tag;
  return subject !== undefined && Object.hasOwn(line.bySubject, subject)
    ? line.bySubject[subject as ReviewSubject["_tag"]]
    : [];
};

/** Whether `role` may send this decoded variant. */
export const mayAsk = (decoded: Decoded, role: Role): boolean => rolesOf(decoded).includes(role);

/** Every role of one line, a `Review`'s subjects joined. */
const lineRoles = (line: RoleLine): ReadonlyArray<Role> =>
  isBySubject(line) ? Object.values(line.bySubject).flat() : line;

/** The roles that may send some variant of `message`: the union of its variants' lines, each role once. */
export const messageRolesOf = (message: MessageName): ReadonlyArray<Role> => {
  const roles = new Set<Role>();
  for (const variant of Object.keys(handlers) as Array<VariantTag>) {
    if (handlers[variant].message === message) for (const role of lineRoles(variantRoles[variant])) roles.add(role);
  }
  return [...roles];
};
