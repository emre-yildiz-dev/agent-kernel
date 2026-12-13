import { Config, Context, Effect, Layer, Option, Redacted, Schema } from "effect";
import { kernelPgPort } from "./LocalServicesConfig.js";

export interface DbConfigShape {
  /** Defaults to the compose database on `KERNEL_PG_PORT`. */
  readonly url: Redacted.Redacted<string>;
  readonly poolSize: number;
  /** Server-side statement budget, in milliseconds. */
  readonly statementTimeoutMillis: number;
}

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

export class DbConfig extends Context.Service<DbConfig, DbConfigShape>()("config/DbConfig") {
  static layer = Layer.effect(
    DbConfig,
    Config.all({
      url: Config.Redacted("DATABASE_URL").pipe(Config.option),
      pgPort: kernelPgPort,
      poolSize: Config.schema(PositiveInt, "DB_POOL_SIZE").pipe(Config.withDefault(10)),
      // PostgreSQL reads 0 as "no limit"; a positive value is required, and a default never rescues an invalid one.
      statementTimeoutMillis: Config.schema(PositiveInt, "DB_STATEMENT_TIMEOUT_MS").pipe(Config.withDefault(10_000)),
    }).pipe(
      Effect.map(({ url, pgPort, poolSize, statementTimeoutMillis }) => ({
        url: Option.getOrElse(url, () => Redacted.make(`postgres://kernel:kernel@localhost:${pgPort}/kernel`)),
        poolSize,
        statementTimeoutMillis,
      })),
    ),
  );
}
