import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Data, Effect } from "effect";

/**
 * A command is one file under `commands/`, named as it is typed: `commands/<name>.ts`. Its default export is the
 * Effect program that the command runs. Adding a command is adding a file; no other file changes.
 *
 * A command reads its own arguments with {@link commandArgs}: for `just cli <name> a b` that is `["a", "b"]`.
 */
export type Command = Effect.Effect<unknown, unknown, never>;

/** The arguments after the command name: `process.argv.slice(3)`. Every command reads its arguments this way. */
export const commandArgs = (argv: ReadonlyArray<string> = process.argv): ReadonlyArray<string> => argv.slice(3);

/** The name is not a command: no file `commands/<name>.ts`, or not a valid command name. */
export class UnknownCommand extends Data.TaggedError("UnknownCommand")<{
  readonly name: string;
  readonly known: ReadonlyArray<string>;
}> {
  override get message() {
    return `Unknown command "${this.name}". Known commands: ${this.known.join(", ")}`;
  }
}

/** The file exists but its default export is not an Effect program. */
export class InvalidCommand extends Data.TaggedError("InvalidCommand")<{
  readonly name: string;
}> {
  override get message() {
    return `Command "${this.name}" has no Effect program as its default export`;
  }
}

const commandName = /^[a-z][a-z0-9-]*$/;
const commandFile = /^([a-z][a-z0-9-]*)\.ts$/;

/** The command names in `dir`, sorted: every `<name>.ts` whose name is a valid command name. */
export const listCommands = (dir: string): ReadonlyArray<string> =>
  readdirSync(dir)
    .flatMap((file) => {
      const match = commandFile.exec(file);
      return match?.[1] === undefined ? [] : [match[1]];
    })
    .sort();

/** Loads `dir/<name>.ts` and returns its program. The name is checked before anything is imported. */
export const loadCommand = (dir: string, name: string): Effect.Effect<Command, UnknownCommand | InvalidCommand> =>
  Effect.gen(function* () {
    const file = join(dir, `${name}.ts`);
    if (!commandName.test(name) || !existsSync(file)) {
      return yield* new UnknownCommand({ name, known: listCommands(dir) });
    }
    const module: { readonly default?: unknown } = yield* Effect.promise(() => import(pathToFileURL(file).href));
    if (!Effect.isEffect(module.default)) {
      return yield* new InvalidCommand({ name });
    }
    return module.default as Command;
  });

/** Loads the command and runs its program. */
export const runCommand = (dir: string, name: string) => Effect.flatMap(loadCommand(dir, name), (program) => program);
