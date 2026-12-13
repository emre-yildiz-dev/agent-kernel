/**
 * After a successful apply: copy the stack output (AD-26 rule 6) to `$HOME/.local/state/agent-kernel/infra-outputs.json`
 * for the forge session's nixos-anywhere install. Alchemy persists the stack output as plain JSON in
 * `$ALCHEMY_DIR/state/agent-kernel/prod/__stack_output__.json`; it holds no secret. A missing or ill-typed value ends
 * the run with a non-zero exit and the file is not written.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseStackOutput } from "./src/outputs.ts";

const alchemyDir = process.env.ALCHEMY_DIR;
if (alchemyDir === undefined || alchemyDir === "") {
  console.error("ALCHEMY_DIR is not set; run this through infra/run.sh");
  process.exit(1);
}

const source = join(alchemyDir, "state", "agent-kernel", "prod", "__stack_output__.json");
const target = join(homedir(), ".local", "state", "agent-kernel", "infra-outputs.json");

try {
  const outputs = parseStackOutput(JSON.parse(readFileSync(source, "utf8")));
  mkdirSync(dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(outputs, null, 2)}\n`);
  renameSync(temporary, target);
  console.log(`wrote ${target}`);
  console.log(`serverId    ${outputs.serverId}`);
  console.log(`ipv4        ${outputs.ipv4}`);
  console.log(`ipv6Network ${outputs.ipv6Network}`);
  console.log(`hostAddress ${outputs.hostAddress}`);
} catch (error) {
  // An earlier apply's file would hold stale addresses: remove it.
  rmSync(target, { force: true });
  console.error(
    `infra outputs not written, ${target} removed: ${error instanceof Error ? error.message : String(error)} (source ${source})`,
  );
  process.exit(1);
}
