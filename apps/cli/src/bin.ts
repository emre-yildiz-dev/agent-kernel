#!/usr/bin/env bun
import { join } from "node:path";
import { BunRuntime } from "@effect/platform-bun";
import { Console, Effect } from "effect";
import { loadCommand } from "./loadCommand.js";

// `just cli <name> [args]`: runs `commands/<name>.ts`. With no name, runs `help`.
const name = process.argv[2] ?? "help";

Effect.matchEffect(loadCommand(join(import.meta.dirname, "commands"), name), {
  // An unknown or invalid command: say so, exit 1.
  onFailure: (error) => Console.error(error.message).pipe(Effect.andThen(Effect.sync(() => process.exit(1)))),
  onSuccess: (program) => program,
}).pipe(BunRuntime.runMain);
