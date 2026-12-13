/**
 * The basis of a price-list entry (story 63, REQ-591, AD-9) on a fresh database bootstrapped with the stub pack: the
 * bootstrap's entries state no basis and read `billed`; a `priceList` change adds an `opencode-go` entry stated
 * `list-price equivalent`, which reads so while the others stay `billed`; a basis the price list does not know is
 * refused at propose; and money converted through each entry carries the basis only when it is list-price equivalent.
 *
 * Model ids live in tests only (INV-10).
 */
import { assert, layer } from "@effect/vitest";
import { UserId } from "@kernel/domain/ids";
import type { ModelReference } from "@kernel/domain/vocabulary";
import { Calendar } from "@kernel/kernel/calendar/Calendar";
import { basisOf, convert, type Price, PriceLists } from "@kernel/kernel/gateway/priceList";
import { packLayer } from "@kernel/kernel/pack";
import { Record } from "@kernel/kernel/record/Record";
import { bootstrapDatabase } from "@kernel/kernel/settings/bootstrap";
import { OperatorChanges } from "@kernel/kernel/settings/OperatorChanges";
import { PriceListsLive } from "@kernel/kernel/settings/priceLists";
import { type DbServices, freshDatabaseLayer } from "@kernel/test-utils/freshDatabase";
import { stubPack } from "@kernel/test-utils/stubPack";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";

const pack = packLayer(stubPack);

const scripted = (modelId: string): ModelReference => ({ provider: "scripted", modelId });
const student = scripted("basis-student");
const teacher = scripted("basis-teacher");
const scoring = scripted("basis-scoring");
const goTeacher: ModelReference = { provider: "opencode-go", modelId: "test-teacher-model" };

/** A bootstrap price: no basis stated, as a row stored before story 63. */
const priceOf = (reference: ModelReference, input: number, output: number): Price => ({
  ...reference,
  inputMicroUsdPerMillion: input,
  outputMicroUsdPerMillion: output,
  maxOutputTokens: 64_000,
});

const bootstrap = bootstrapDatabase(
  {
    mode: "simulation",
    anchorDate: "2026-11-26",
    student,
    teacher,
    scoring,
    prices: [priceOf(student, 250_000, 1_250_000), priceOf(teacher, 3_000_000, 15_000_000), priceOf(scoring, 1, 2)],
    users: [],
  },
  Effect.succeed(0),
).pipe(Effect.provide(pack));

const store = () => {
  const deps = Layer.mergeAll(Calendar.layer, pack);
  return OperatorChanges.layer.pipe(Layer.provide(Layer.mergeAll(Record.layer.pipe(Layer.provide(deps)), deps)));
};

const services = () => Layer.mergeAll(store(), PriceListsLive);

const operator = UserId.make(Bun.randomUUIDv7());

layer(freshDatabaseLayer("price_basis_story63"), { timeout: 120_000 })("The basis of a price (story 63)", (it) => {
  const real = <A, E>(name: string, body: () => Effect.Effect<A, E, DbServices>) =>
    it.effect(name, () => TestClock.withLive(body()));

  real("the database is bootstrapped", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* bootstrap)._tag, "Seeded");
    }),
  );

  real("REQ-591: after the bootstrap every entry states no basis and reads billed", () =>
    Effect.gen(function* () {
      const list = yield* (yield* PriceLists).current;
      assert.lengthOf(list.prices, 3);
      for (const price of list.prices) {
        assert.isFalse("basis" in price);
        assert.strictEqual(basisOf(price), "billed");
      }
      // Billed money has no basis key, as before the story.
      const money = convert(teacher, 1_000_000, 0, list);
      assert.deepStrictEqual(money, {
        microUsd: 3_000_000,
        label: "converted",
        priceListVersionId: list.priceListVersionId,
      });
    }).pipe(Effect.provide(services())),
  );

  real("REQ-591: an unknown basis is refused at propose, and nothing changes", () =>
    Effect.gen(function* () {
      const changes = yield* OperatorChanges;
      const prices = yield* PriceLists;
      const before = yield* prices.current;
      const refused = yield* Effect.flip(
        changes.propose({
          setting: "priceList",
          value: [...before.prices, { ...priceOf(goTeacher, 1, 2), basis: "free" }],
          who: operator,
          why: "a basis the list does not know",
        }),
      );
      assert.strictEqual(refused._tag, "ValueRefused");
      assert.strictEqual((yield* prices.current).priceListVersionId, before.priceListVersionId);
    }).pipe(Effect.provide(services())),
  );

  real("REQ-591: a change adds an opencode-go entry stated list-price equivalent; the others still read billed", () =>
    Effect.gen(function* () {
      const changes = yield* OperatorChanges;
      const prices = yield* PriceLists;
      const before = yield* prices.current;
      const goPrice: Price = { ...priceOf(goTeacher, 600_000, 2_500_000), basis: "list-price equivalent" };
      const { changeId } = yield* changes.propose({
        setting: "priceList",
        value: [...before.prices, goPrice],
        who: operator,
        why: "the subscription's notional prices",
      });
      yield* changes.apply(changeId);

      const after = yield* prices.current;
      assert.notStrictEqual(after.priceListVersionId, before.priceListVersionId);
      const bases = after.prices.map((price) => [`${price.provider}:${price.modelId}`, basisOf(price)]);
      assert.deepStrictEqual(bases, [
        ["scripted:basis-student", "billed"],
        ["scripted:basis-teacher", "billed"],
        ["scripted:basis-scoring", "billed"],
        ["opencode-go:test-teacher-model", "list-price equivalent"],
      ]);

      // Money converted through the list-price-equivalent entry carries the basis; billed money still has none.
      assert.deepStrictEqual(convert(goTeacher, 1_000_000, 1_000_000, after), {
        microUsd: 3_100_000,
        label: "converted",
        priceListVersionId: after.priceListVersionId,
        basis: "list-price equivalent",
      });
      const billed = convert(teacher, 1_000_000, 0, after);
      assert.isFalse(billed === undefined || "basis" in billed);
    }).pipe(Effect.provide(services())),
  );
});
