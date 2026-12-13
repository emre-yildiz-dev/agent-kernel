import { Console, Effect } from "effect";
import { listCommands } from "../loadCommand.js";

/** Lists the commands: the file names in this folder. */
export default Effect.gen(function* () {
  const names = listCommands(import.meta.dirname);
  yield* Console.log(
    `Usage: just cli <command> [args]\n(a command reads its args with commandArgs() from loadCommand.ts)\n\nCommands:\n${names.map((n) => `  ${n}`).join("\n")}`,
  );
});
