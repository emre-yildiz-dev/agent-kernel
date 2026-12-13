/**
 * The live layer of the gateway's price-list service (story 73, REQ-474, AD-9): the current version is the latest
 * `settings.price_lists` row, which the bootstrap seeds and every applied `priceList` operator change adds. Its id is
 * the price-list version every metered cost names.
 */
import { Db } from "@kernel/db/Db";
import { priceLists } from "@kernel/db/schema/settings";
import { PriceListVersionId } from "@kernel/domain/ids";
import { desc } from "drizzle-orm";
import { Cause, Effect, Layer, Schema } from "effect";
import { type PriceList, PriceLists } from "../gateway/priceList.js";
import { SettingsUnavailable } from "./errors.js";
import { PriceListValue } from "./settingNames.js";

const decodePrices = Schema.decodeUnknownEffect(Schema.toCodecJson(PriceListValue));

/**
 * `PriceLists` over the database. Every read goes to the database. No stored version, an undecodable one or a failed
 * read is a defect tagged `SettingsUnavailable`, with its cause dropped.
 */
export const PriceListsLive: Layer.Layer<PriceLists, never, Db> = Layer.effect(
  PriceLists,
  Effect.gen(function* () {
    const db = yield* Db;
    const current = Effect.gen(function* () {
      const rows = yield* db
        .select({ id: priceLists.id, content: priceLists.content })
        .from(priceLists)
        .orderBy(desc(priceLists.createdAt), desc(priceLists.id))
        .limit(1);
      const row = rows[0];
      if (row === undefined) return yield* Effect.die(new SettingsUnavailable());
      return {
        priceListVersionId: PriceListVersionId.make(row.id),
        prices: yield* decodePrices(row.content),
      } satisfies PriceList;
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.die(new SettingsUnavailable()),
      ),
    );
    return PriceLists.of({ current });
  }),
);
