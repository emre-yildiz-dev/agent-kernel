import { Config, Context, Effect, Layer, Option } from "effect";
import { ConfigCheckFailed } from "./ConfigCheckFailed.js";

/**
 * Invite links (story 105, AD-25 rule 6): the instance's switch, its revocation time and the origin a token names.
 *
 * - `INVITES_ENABLED` (boolean, default false). Off, the server refuses every invite token.
 * - `INVITES_NOT_BEFORE` (an ISO 8601 time with its zone, optional): no token issued before it is taken. Setting it and
 *   restarting the server revokes every link issued earlier.
 * - `PUBLIC_ORIGIN`: the origin a token names and the server compares. Required, as an absolute http(s) URL, when the
 *   switch is on; the layer dies with `ConfigCheckFailed` otherwise, so the server does not start.
 *
 * A `Context.Reference` whose default is off: a composition that does not provide the layer takes no invite.
 */
export interface InviteConfigShape {
  readonly enabled: boolean;
  readonly notBefore: Option.Option<Date>;
  readonly publicOrigin: Option.Option<string>;
}

/** Off, no revocation, no origin. */
export const INVITES_OFF: InviteConfigShape = {
  enabled: false,
  notBefore: Option.none(),
  publicOrigin: Option.none(),
};

/** An ISO 8601 date and time with a zone (`Z` or `±hh:mm`). */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** The origin of an absolute http(s) URL, or none. */
const httpOrigin = (url: string): Option.Option<string> => {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? Option.some(parsed.origin) : Option.none();
  } catch {
    return Option.none();
  }
};

export class InviteConfig extends Context.Reference<InviteConfigShape>("config/InviteConfig", {
  defaultValue: () => INVITES_OFF,
}) {
  static layer = Layer.effect(
    InviteConfig,
    Config.all({
      enabled: Config.Boolean("INVITES_ENABLED").pipe(Config.withDefault(false)),
      notBefore: Config.NonEmptyString("INVITES_NOT_BEFORE").pipe(Config.option),
      publicOrigin: Config.NonEmptyString("PUBLIC_ORIGIN").pipe(Config.option),
    }).pipe(
      Effect.flatMap(({ enabled, notBefore, publicOrigin }) => {
        let revokedBefore = Option.none<Date>();
        if (Option.isSome(notBefore)) {
          const millis = ISO_TIME.test(notBefore.value) ? Date.parse(notBefore.value) : Number.NaN;
          if (!Number.isFinite(millis)) {
            return Effect.die(
              new ConfigCheckFailed({
                keys: ["INVITES_NOT_BEFORE"],
                message: "INVITES_NOT_BEFORE must be an ISO 8601 time with a zone",
              }),
            );
          }
          revokedBefore = Option.some(new Date(millis));
        }
        const origin = Option.flatMap(publicOrigin, httpOrigin);
        if (enabled && Option.isNone(origin)) {
          return Effect.die(
            new ConfigCheckFailed({
              keys: ["INVITES_ENABLED", "PUBLIC_ORIGIN"],
              message: "PUBLIC_ORIGIN must be an absolute http(s) URL when INVITES_ENABLED=true",
            }),
          );
        }
        return Effect.succeed<InviteConfigShape>({ enabled, notBefore: revokedBefore, publicOrigin: origin });
      }),
    ),
  );
}
