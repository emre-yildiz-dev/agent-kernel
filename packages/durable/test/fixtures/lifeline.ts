/**
 * Every process fixture in this folder imports this FIRST (`cluster.integration.test.ts` checks the first import
 * line): the child exits as soon as its stdin reaches EOF, so it dies with its parent even when the parent is
 * SIGKILLed and runs no `exit` hook.
 *
 * `spawnBun` (`../support/processes.ts`) gives each child a stdin pipe and never writes to it or closes it. The pipe's
 * other end belongs to the test process, so when that process goes away the kernel closes it and this fires. Without
 * it, a killed test leaves `bun` processes holding the shard locks, or the pool, of a database nobody will drop.
 *
 * `unref` keeps the watcher from holding the event loop open: a fixture that finishes its work (the client) still
 * exits by itself.
 */
const exitOnEof = () => process.exit(0);
process.stdin.on("end", exitOnEof);
process.stdin.on("close", exitOnEof);
process.stdin.on("data", () => {});
process.stdin.resume();
(process.stdin as unknown as { unref?: () => void }).unref?.();
