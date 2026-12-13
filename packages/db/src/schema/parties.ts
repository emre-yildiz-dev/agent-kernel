import { type SQL, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

/**
 * Party keys: who produced, reviewed, proposed, confirmed or sent a row, as one lowercase text form that compares with
 * `=`. They map the tagged unions of the domain's principals:
 *
 * - `user:<uuid>`: an authenticated person (the principal from the session, AD-17).
 * - `run:<uuid>`: an agent run.
 * - `rule:<name>`: a named kernel rule, `[a-z][a-z0-9-]*`.
 * - `bootstrap`: the principal that writes a new database's first settings and seed users.
 *
 * The one definition of the grammar. Each column's CHECK allows only its own subset (`partyCheck`). No column carries a
 * foreign key to `auth.users`: bootstrap writes before any user exists, and identity comes from the session.
 */

const uuidPattern = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** One POSIX regular expression per party form, unanchored. */
export const partyForms = {
  user: `user:${uuidPattern}`,
  run: `run:${uuidPattern}`,
  rule: "rule:[a-z][a-z0-9-]*",
  bootstrap: "bootstrap",
} as const;

export type PartyForm = keyof typeof partyForms;

/**
 * A CHECK expression: `column` holds exactly one of `forms`. Case-sensitive (`~`), so `USER:<uuid>` is refused. The
 * pattern is a constant of this module, inlined as a literal so drizzle-kit writes it into the migration.
 */
export const partyCheck = (column: AnyPgColumn, forms: ReadonlyArray<PartyForm>): SQL => {
  const pattern = `^(${forms.map((form) => partyForms[form]).join("|")})$`;
  return sql`${column} ~ ${sql.raw(`'${pattern}'`)}`;
};
