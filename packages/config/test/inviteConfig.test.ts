/**
 * `InviteConfig` (story 105, AD-25 rule 6): the switch, the revocation time and the origin a token names.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Option } from "effect";
import { INVITES_OFF, InviteConfig } from "../src/InviteConfig.js";
import { build, checkFailedKeys } from "./helpers.js";

const read = (env: Record<string, string>) =>
  build(
    Effect.gen(function* () {
      return yield* InviteConfig;
    }),
    InviteConfig.layer,
    env,
  );

describe("InviteConfig", () => {
  it.effect("is off by default, with no revocation time", () =>
    Effect.gen(function* () {
      const config = yield* read({});
      expect(config.enabled).toBe(false);
      expect(Option.isNone(config.notBefore)).toBe(true);
      expect(Option.isNone(config.publicOrigin)).toBe(true);
      // Blank values, as `.env.example` leaves PUBLIC_ORIGIN, are unset: off, nothing to revoke, no origin.
      const blank = yield* read({ INVITES_ENABLED: "", INVITES_NOT_BEFORE: "", PUBLIC_ORIGIN: "" });
      expect(blank.enabled).toBe(false);
      expect(Option.isNone(blank.notBefore)).toBe(true);
      expect(Option.isNone(blank.publicOrigin)).toBe(true);
      // Off by its word, with an origin set.
      expect((yield* read({ INVITES_ENABLED: "false", PUBLIC_ORIGIN: "https://kernel.example.test" })).enabled).toBe(
        false,
      );
    }),
  );

  it.effect("the service's default, when no layer provides it, is off", () =>
    Effect.gen(function* () {
      expect(yield* InviteConfig).toEqual(INVITES_OFF);
    }),
  );

  it.effect("on, with PUBLIC_ORIGIN as its origin (trailing slash and path dropped)", () =>
    Effect.gen(function* () {
      const config = yield* read({ INVITES_ENABLED: "true", PUBLIC_ORIGIN: "https://kernel.example.test/" });
      expect(config.enabled).toBe(true);
      expect(config.publicOrigin).toEqual(Option.some("https://kernel.example.test"));
    }),
  );

  it.effect("on without PUBLIC_ORIGIN, or with one that is not an http(s) URL, dies ConfigCheckFailed", () =>
    Effect.gen(function* () {
      for (const env of [
        { INVITES_ENABLED: "true" },
        { INVITES_ENABLED: "true", PUBLIC_ORIGIN: "kernel.example.test" },
        { INVITES_ENABLED: "true", PUBLIC_ORIGIN: "ftp://kernel.example.test" },
      ]) {
        const exit = yield* Effect.exit(read(env));
        expect(checkFailedKeys(exit)).toEqual(["INVITES_ENABLED", "PUBLIC_ORIGIN"]);
      }
    }),
  );

  it.effect("INVITES_NOT_BEFORE: an ISO time with a zone is read; anything else dies ConfigCheckFailed", () =>
    Effect.gen(function* () {
      const config = yield* read({ INVITES_NOT_BEFORE: "2026-12-13T10:00:00Z" });
      expect(config.notBefore).toEqual(Option.some(new Date("2026-12-13T10:00:00Z")));
      const offset = yield* read({ INVITES_NOT_BEFORE: "2026-12-13T12:00:00+02:00" });
      expect(offset.notBefore).toEqual(Option.some(new Date("2026-12-13T10:00:00Z")));
      for (const value of ["yesterday", "2026-12-13", "2026-12-13T10:00:00", "2026-13-45T99:00:00Z"]) {
        const exit = yield* Effect.exit(read({ INVITES_NOT_BEFORE: value }));
        expect(Exit.isFailure(exit)).toBe(true);
        expect(checkFailedKeys(exit)).toEqual(["INVITES_NOT_BEFORE"]);
      }
    }),
  );

  it.effect("a bad INVITES_ENABLED fails the layer", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(read({ INVITES_ENABLED: "maybe" }));
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );
});
