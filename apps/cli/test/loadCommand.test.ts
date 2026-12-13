import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { commandArgs, listCommands, loadCommand, runCommand } from "../src/loadCommand.js";

const fixtures = join(import.meta.dirname, "fixtures", "commands");
const commands = join(import.meta.dirname, "..", "src", "commands");

/** The failure of loading a command, with the loaded program dropped from the success channel. */
const failureOf = (dir: string, name: string) => loadCommand(dir, name).pipe(Effect.asVoid, Effect.flip);

describe("loadCommand", () => {
  it.effect("runs the default export of <name>.ts", () =>
    Effect.gen(function* () {
      const result = yield* runCommand(fixtures, "x");
      expect(result).toBe("x ran");
    }),
  );

  it.effect("an unknown name fails with UnknownCommand listing the known names", () =>
    Effect.gen(function* () {
      const error = yield* failureOf(fixtures, "nope");
      expect(error._tag).toBe("UnknownCommand");
      expect(error._tag === "UnknownCommand" && error.known).toEqual(["not-a-program", "x"]);
      expect(error.message).toContain("nope");
    }),
  );

  it.effect("a name that is not a command name is refused before any import", () =>
    Effect.gen(function* () {
      for (const name of ["../loadCommand", "X", "x.ts", "", "-x"]) {
        const error = yield* failureOf(fixtures, name);
        expect(error._tag).toBe("UnknownCommand");
      }
    }),
  );

  it.effect("a file whose default export is not a program fails with InvalidCommand", () =>
    Effect.gen(function* () {
      const error = yield* failureOf(fixtures, "not-a-program");
      expect(error._tag).toBe("InvalidCommand");
    }),
  );

  it("help is a command, listed from the commands folder", () => {
    expect(listCommands(commands)).toContain("help");
  });

  it("commandArgs returns the arguments after the command name", () => {
    expect(commandArgs(["bun", "bin.ts", "seed", "--days", "3"])).toEqual(["--days", "3"]);
    expect(commandArgs(["bun", "bin.ts", "help"])).toEqual([]);
  });

  it.effect("help runs", () => runCommand(commands, "help"));
});
