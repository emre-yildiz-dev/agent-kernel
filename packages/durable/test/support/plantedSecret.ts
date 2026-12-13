/**
 * The planted secret every leak test in this package searches for, and an error shaped like the driver errors that
 * carry real ones.
 *
 * A driver error renders its statement and bound parameters through a `message` GETTER, and holds the raw database
 * error under `cause`, which `Cause.pretty` and Effect's defect codec both follow. So the secret is reachable three
 * ways here: through the getter (`…/getter`), which is not an enumerable field, so a sink that only copies fields
 * misses it; and through `cause.message` (`…/cause`), one level down the chain. Each test file adds its own tagged
 * error that holds the secret in a plain field. A control that finds the secret proves a sink renders that path.
 *
 * Assert on the VALUE (`SECRET`), never on a field name.
 */
export const SECRET = "PLANTED-SECRET-7f3a";

export class FakeDriverError extends Error {
  constructor(secret: string) {
    super();
    this.name = "FakeDriverError";
    this.cause = new Error(`duplicate key value violates unique constraint; Key (email)=(${secret}/cause)`);
    // An accessor, as a driver's is: defined here rather than as a class getter because `Error` declares `message`
    // as a data property, and non-enumerable so no field-copying sink sees it.
    Object.defineProperty(this, "message", {
      get: () => `Failed query: insert into "record"."events" ("payload") values ($1)\nparams: ${secret}/getter`,
      enumerable: false,
      configurable: true,
    });
  }
}
