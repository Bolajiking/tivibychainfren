import assert from "node:assert/strict";
import test from "node:test";

import {
  assertDisposableDatabaseName,
  buyerAddress,
  buyerIntentId,
  buyerTxHash,
  evaluateOversale,
  oversaleFixtureSql,
  scratchDatabaseName,
  workerSql,
} from "../scripts/commerce-oversale-stress-helpers.mjs";

const sellThroughState = { inventory: 0, orders: 5, entitlements: 5, consumedCheckouts: 5, recoveryCases: 35 };
const sellThroughOutcomes = [...Array(5).fill("settled"), ...Array(35).fill("oversold")];

test("a scratch database is only ever created next to a plainly disposable one", () => {
  assert.throws(() => assertDisposableDatabaseName("postgres"));
  assert.throws(() => assertDisposableDatabaseName("tivi_prod"));
  assert.throws(() => assertDisposableDatabaseName("tivi_test; drop database prod"));
  assert.doesNotThrow(() => assertDisposableDatabaseName("tivi_test"));
  assert.match(scratchDatabaseName("tivi_test", "abc123"), /^tivi_test_oversale_abc123$/);
  assert.ok(scratchDatabaseName(`tivi_test_${"x".repeat(80)}`, "abc").length <= 63);
});

test("each buyer has a distinct wallet, transaction and quote", () => {
  const ids = Array.from({ length: 300 }, (_, index) => index + 1);
  for (const make of [buyerAddress, buyerTxHash, buyerIntentId]) assert.equal(new Set(ids.map(make)).size, ids.length);
  assert.match(buyerAddress(7), /^0x[0-9a-f]{40}$/);
  assert.match(buyerTxHash(7), /^0x[0-9a-f]{64}$/);
  assert.match(buyerIntentId(7), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("the fixture seeds a limited physical product and a full paid checkout per buyer", () => {
  const sql = oversaleFixtureSql({ inventory: 3, buyers: 4 });
  assert.match(sql, /'physical', 3, false\)/);
  for (const index of [1, 2, 3, 4]) assert.ok(sql.includes(buyerAddress(index)));
  assert.match(sql, /order_delivery_envelopes/);
  assert.match(sql, /insert into payment_intents/);
  assert.throws(() => oversaleFixtureSql({ inventory: 3, buyers: 3 }));
  assert.throws(() => oversaleFixtureSql({ inventory: 0, buyers: 3 }));
});

test("workers queue behind the shared barrier and settle through the production RPC", () => {
  const sql = workerSql(2);
  assert.ok(sql.indexOf("pg_advisory_lock_shared") < sql.indexOf("settle_commerce_intent"));
  assert.ok(sql.includes(buyerIntentId(2)) && sql.includes(buyerTxHash(2)));
});

test("passes only when stock sells through exactly and every rejected payer is in recovery", () => {
  const ok = evaluateOversale({ inventory: 5, buyers: 40, outcomes: sellThroughOutcomes, state: sellThroughState });
  assert.deepEqual({ passed: ok.passed, noOversale: ok.noOversale, sellsThrough: ok.sellsThrough }, { passed: true, noOversale: true, sellsThrough: true });
});

test("selling more than the stock fails the safety verdict", () => {
  const result = evaluateOversale({
    inventory: 5, buyers: 40,
    outcomes: [...Array(6).fill("settled"), ...Array(34).fill("oversold")],
    state: { ...sellThroughState, inventory: -1, orders: 6, entitlements: 6, consumedCheckouts: 6, recoveryCases: 34 },
  });
  assert.equal(result.noOversale, false);
  assert.equal(result.passed, false);
});

test("paid buyers rejected while stock remains fail the sell-through verdict but not the safety one", () => {
  const result = evaluateOversale({
    inventory: 5, buyers: 40,
    outcomes: ["settled", ...Array(39).fill("price_or_product_changed")],
    state: { inventory: 4, orders: 1, entitlements: 1, consumedCheckouts: 1, recoveryCases: 39 },
  });
  assert.equal(result.noOversale, true);
  assert.equal(result.sellsThrough, false);
  assert.ok(result.failures.some((line) => line.includes("39 paid buyers got 'price_or_product_changed' while 4 units were still in stock")));
});

test("a rejected payer missing from manual recovery fails", () => {
  const result = evaluateOversale({ inventory: 5, buyers: 40, outcomes: sellThroughOutcomes, state: { ...sellThroughState, recoveryCases: 34 } });
  assert.equal(result.passed, false);
});
