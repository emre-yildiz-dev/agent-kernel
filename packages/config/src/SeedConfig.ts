import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Config, Context, Effect, Layer, Option, Redacted } from "effect";
import { ConfigCheckFailed } from "./ConfigCheckFailed.js";

/**
 * The seed users' passwords (story 73, REQ-425, REQ-442, AD-25 rule 5).
 *
 * - With `CREDENTIALS_DIRECTORY` set (systemd `LoadCredential`), `<dir>/seed-passwords` holds one `name=password` line
 *   per seeded user, split at the first `=`. The file must exist.
 * - Otherwise `SEED_USER_PASSWORD` is every user's password, `DEFAULT_SEED_PASSWORD` when unset.
 *
 * The refusal of the default password is the bootstrap command's (fail-safe, whatever the source): this layer only
 * reads `ALLOW_DEFAULT_SEED_PASSWORD`, false unless set. Only `.env.example` sets it.
 */

/** The `.env.example` default. The bootstrap refuses it unless `ALLOW_DEFAULT_SEED_PASSWORD=true`. */
export const DEFAULT_SEED_PASSWORD = "kernel-seed-password";

/** The file name under `CREDENTIALS_DIRECTORY`. */
export const SEED_PASSWORDS_FILE = "seed-passwords";

export type SeedPasswords =
  | { readonly _tag: "Shared"; readonly password: Redacted.Redacted<string> }
  | { readonly _tag: "File"; readonly byName: ReadonlyMap<string, Redacted.Redacted<string>> };

export interface SeedConfigShape {
  readonly allowDefaultPassword: boolean;
  readonly passwords: SeedPasswords;
}

/**
 * Parses the passwords file: one `name=password` line per user, split at the first `=`. A `\r` is stripped and blank
 * lines are skipped. Undefined for a line with no `=`, an empty name or password, or a repeated name. Pure; the error
 * says nothing about which line, so no value can leak through it.
 */
export const parseSeedPasswords = (text: string): ReadonlyMap<string, Redacted.Redacted<string>> | undefined => {
  const byName = new Map<string, Redacted.Redacted<string>>();
  for (const raw of text.split("\n")) {
    const line = raw.replaceAll("\r", "");
    if (line.trim() === "") continue;
    const at = line.indexOf("=");
    if (at < 0) return undefined;
    const name = line.slice(0, at).trim();
    const password = line.slice(at + 1);
    if (name === "" || password === "" || byName.has(name)) return undefined;
    byName.set(name, Redacted.make(password));
  }
  return byName;
};

const refused = (keys: ReadonlyArray<string>, message: string) => Effect.die(new ConfigCheckFailed({ keys, message }));

export class SeedConfig extends Context.Service<SeedConfig, SeedConfigShape>()("config/SeedConfig") {
  static layer = Layer.effect(
    SeedConfig,
    Config.all({
      allowDefaultPassword: Config.Boolean("ALLOW_DEFAULT_SEED_PASSWORD").pipe(Config.withDefault(false)),
      credentialsDirectory: Config.String("CREDENTIALS_DIRECTORY").pipe(Config.option),
      shared: Config.Redacted("SEED_USER_PASSWORD").pipe(Config.withDefault(Redacted.make(DEFAULT_SEED_PASSWORD))),
    }).pipe(
      Effect.flatMap(({ allowDefaultPassword, credentialsDirectory, shared }) => {
        if (Option.isNone(credentialsDirectory)) {
          return Effect.succeed<SeedConfigShape>({
            allowDefaultPassword,
            passwords: { _tag: "Shared", password: shared },
          });
        }
        let text: string;
        try {
          text = readFileSync(join(credentialsDirectory.value, SEED_PASSWORDS_FILE), "utf8");
        } catch {
          return refused(["CREDENTIALS_DIRECTORY"], "CREDENTIALS_DIRECTORY must hold a readable seed-passwords file");
        }
        const byName = parseSeedPasswords(text);
        if (byName === undefined) {
          return refused(
            [SEED_PASSWORDS_FILE],
            "seed-passwords must hold one name=password line per user, each name once",
          );
        }
        return Effect.succeed<SeedConfigShape>({ allowDefaultPassword, passwords: { _tag: "File", byName } });
      }),
    ),
  );
}
