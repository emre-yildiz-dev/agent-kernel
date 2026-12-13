/**
 * `just cli invite --user <name> --label <who> [--days <1..14>]` (story 105, REQ-617, REQ-618, AD-25 rule 6): prints an
 * invite link for one existing user, `<PUBLIC_ORIGIN>/invite#<token>`, with the user's role and the link's expiry. It is
 * the only way to issue a link: nothing in the application can.
 *
 * Reads the session secret through `AuthConfig.layer` (`AUTH_SECRET`, or `$CREDENTIALS_DIRECTORY/session-secret`, one
 * trailing newline stripped, as the server reads it), `PUBLIC_ORIGIN` through `InviteConfig.layer`, and the users table
 * at `DATABASE_URL`. The token names the user's STORED name (the lookup ignores case) and expires `--days` from now
 * (default 7). For an operator it adds a note: at most one operator account is invited per instance, and the command
 * cannot check that.
 *
 * Flags, each `--name value` or `--name=value`. A refusal (an unknown flag, no user, no label, a label over 80
 * characters or with a control character, days outside 1 to 14 or not an integer, an unknown user, no `PUBLIC_ORIGIN`)
 * prints `invite refused: <Tag>` on stderr, the tag only, and sets exit code 1. The link is printed once and never
 * logged.
 */

import { INVITE_MAX_SECONDS, issueInvite, isValidLabel } from "@kernel/auth/invite/inviteToken";
import { UsersRepo } from "@kernel/auth/repo/UsersRepo";
import { AuthConfig } from "@kernel/config/AuthConfig";
import { DbConfig } from "@kernel/config/DbConfig";
import { InviteConfig } from "@kernel/config/InviteConfig";
import { Db } from "@kernel/db/Db";
import { DbLive } from "@kernel/db/DbLive";
import { Cause, Clock, Console, Data, Effect, Layer, Option, Redacted } from "effect";
import { commandArgs } from "../loadCommand.js";

/** The arguments are not `--user <name> --label <who> [--days <1..14>]`. */
export class InviteArgumentsRefused extends Data.TaggedError("InviteArgumentsRefused")<{}> {}

/** No user has that name. */
export class InviteUserUnknown extends Data.TaggedError("InviteUserUnknown")<{}> {}

/** `PUBLIC_ORIGIN` is not set to an absolute http(s) URL. */
export class InviteOriginMissing extends Data.TaggedError("InviteOriginMissing")<{}> {}

export interface InviteOptions {
  readonly user: string;
  readonly label: string;
  readonly days: number;
}

const FLAGS = ["user", "label", "days"] as const;
type Flag = (typeof FLAGS)[number];

const DAY_SECONDS = 24 * 60 * 60;
const MAX_DAYS = INVITE_MAX_SECONDS / DAY_SECONDS;

/** Reads `--name value` and `--name=value`. Undefined for anything the command does not take. */
export const parseInviteArguments = (argv: ReadonlyArray<string>): InviteOptions | undefined => {
  const known = new Set<string>(FLAGS);
  const found: Partial<Record<Flag, string>> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (!arg.startsWith("--")) return undefined;
    const eq = arg.indexOf("=");
    const name = eq < 0 ? arg.slice(2) : arg.slice(2, eq);
    let value: string | undefined;
    if (eq >= 0) value = arg.slice(eq + 1);
    else {
      value = argv[i + 1];
      i += 1;
      // A flag is never a value: `--label --days` is a missing label, not one named "--days".
      if (value?.startsWith("--")) return undefined;
    }
    if (!known.has(name) || Object.hasOwn(found, name) || value === undefined || value === "") return undefined;
    found[name as Flag] = value;
  }
  if (found.user === undefined || found.label === undefined || !isValidLabel(found.label)) return undefined;
  const daysText = found.days ?? "7";
  if (!/^[0-9]+$/.test(daysText)) return undefined;
  const days = Number(daysText);
  if (days < 1 || days > MAX_DAYS) return undefined;
  return { user: found.user, label: found.label, days };
};

/** The note printed for an operator (REQ-627). */
export const OPERATOR_NOTE =
  "note: this user is an operator. Invite at most one operator account per instance: two invited operators could confirm each other's changes. This command cannot check it.";

/** The users table over a pool of its own from `DbConfig.layer`. `Layer.fresh`: the module layers are memoized. */
const usersTable = Layer.fresh(
  UsersRepo.layer.pipe(Layer.provide(Db.layer), Layer.provide(DbLive), Layer.provide(DbConfig.layer)),
);

/** The invite command over `argv` (the arguments after the command name). Never touches `process`. */
export const runInvite = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const options = parseInviteArguments(argv);
    if (options === undefined) return yield* new InviteArgumentsRefused();
    const invites = yield* InviteConfig;
    if (Option.isNone(invites.publicOrigin)) return yield* new InviteOriginMissing();
    const origin = invites.publicOrigin.value;
    const auth = yield* AuthConfig;

    const found = yield* Effect.gen(function* () {
      const users = yield* UsersRepo;
      return yield* users.findByName(options.user);
    }).pipe(Effect.provide(usersTable));
    if (Option.isNone(found)) return yield* new InviteUserUnknown();
    const { user } = found.value;

    const issuedAt = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const expiresAt = issuedAt + options.days * DAY_SECONDS;
    const token = issueInvite({
      secret: Redacted.value(auth.secret),
      origin,
      user: user.name,
      label: options.label,
      issuedAt,
      expiresAt,
    });
    if (Option.isNone(token)) return yield* new InviteArgumentsRefused();

    yield* Console.log(`${origin}/invite#${token.value}`);
    yield* Console.log(`user: ${user.name} (${user.role})`);
    yield* Console.log(`expires: ${new Date(expiresAt * 1000).toISOString()}`);
    if (user.role === "operator") yield* Console.log(OPERATOR_NOTE);
  }).pipe(Effect.provide(Layer.mergeAll(AuthConfig.layer, InviteConfig.layer)));

/** The tag of a failure or defect, never its message. */
const tagOf = (cause: Cause.Cause<unknown>): string => {
  const squashed = Cause.squash(cause) as { readonly _tag?: unknown };
  return typeof squashed?._tag === "string" ? squashed._tag : "Defect";
};

/** A run of the command as the shell sees it: a failure or defect becomes `invite refused: <Tag>` and exit code 1. */
export const reported = <A, E>(program: Effect.Effect<A, E>) =>
  program.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Console.error(`invite refused: ${tagOf(cause)}`).pipe(
            Effect.andThen(
              Effect.sync(() => {
                process.exitCode = 1;
              }),
            ),
          ),
    ),
  );

export default reported(runInvite(commandArgs()));
