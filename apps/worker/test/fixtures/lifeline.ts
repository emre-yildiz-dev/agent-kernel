/**
 * Every process fixture in this folder imports this FIRST: the child exits as soon as its stdin reaches EOF, so it
 * dies with its parent even when the parent is SIGKILLed (the pattern of `packages/durable/test/fixtures/lifeline.ts`).
 * `spawnBun` gives each child a stdin pipe it never writes to or closes. `unref` keeps the watcher from holding the
 * event loop open.
 */
const exitOnEof = () => process.exit(0);
process.stdin.on("end", exitOnEof);
process.stdin.on("close", exitOnEof);
process.stdin.on("data", () => {});
process.stdin.resume();
(process.stdin as unknown as { unref?: () => void }).unref?.();
