/**
 * tsc reads alchemy's `lib/*.d.ts`, Bun loads its `src/*.ts`: this loads the program the way the CLI does, so a
 * missing runtime module fails here and not at the first dry run. Loading runs nothing and needs no token.
 */
import { expect, test } from "bun:test";

test("the program loads under Bun as the stack agent-kernel", async () => {
  const program = await import("../alchemy.run.ts");
  expect(program.default.stackName).toBe("agent-kernel");
});
