import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";

const migration = new URL("../supabase/migrations/0020_unified_commerce.sql", import.meta.url);

test("unified commerce migration has the required transaction and privacy boundaries", async () => {
  const sql = await readFile(migration, "utf8");

  for (const invariant of [
    /add column if not exists fulfillment_kind/i,
    /add column if not exists offer_revision bigint not null default 1/i,
    /price_usdc_units bigint/i,
    /product_private_resources/i,
    /commerce_entitlements/i,
    /commerce_purchase_claims/i,
    /commerce_checkout_sessions/i,
    /order_delivery_envelopes/i,
    /create or replace function settle_commerce_payment/i,
    /security definer/i,
    /for update/i,
    /on conflict \(tx_hash\)/i,
    /price_or_product_changed/i,
    /checkout_expired/i,
    /delivery_required/i,
    /inventory = inventory - 1/i,
    /revoke all on orders from anon, authenticated/i,
    /revoke all on order_delivery_envelopes from anon, authenticated/i,
    /cleanup_unified_commerce_data/i,
  ]) assert.match(sql, invariant);
});

test("physical settlement only consumes a claim after a delivery envelope and stock reservation", async () => {
  const sql = await readFile(migration, "utf8");

  const deliveryCheck = sql.indexOf("from order_delivery_envelopes");
  const claimInsert = sql.indexOf("insert into commerce_purchase_claims");
  const reserve = sql.indexOf("update products set inventory = inventory - 1");
  assert.ok(deliveryCheck >= 0, "physical checkout must require an encrypted delivery envelope");
  assert.ok(claimInsert >= 0 && reserve >= 0, "settlement must claim and reserve atomically");
  assert.match(sql, /checkout_session_id = p_checkout_session_id[\s\S]*deleted_at is null/i);
  assert.match(sql, /if not found then[\s\S]*commerce_outcome = 'delivery_required'/i);
  assert.match(sql, /if not found then[\s\S]*delete from commerce_purchase_claims[\s\S]*commerce_outcome = 'oversold'/i);
  assert.ok(claimInsert < reserve, "claim must be released when the conditional final-stock reserve fails");
  assert.match(sql, /where id = p_product_id and inventory is not null and inventory > 0/i);
});

test("final-stock contention locks the offer and durably leaves one winner and one oversold result", async () => {
  const sql = await readFile(migration, "utf8");
  const productLock = sql.indexOf("from products where id = p_product_id for update");
  const reserve = sql.indexOf("update products set inventory = inventory - 1");
  const durableOversold = sql.indexOf("commerce_outcome = 'oversold'");

  assert.ok(productLock >= 0 && reserve >= 0 && durableOversold >= 0);
  assert.ok(productLock < reserve, "the second final-stock contender waits on the same product row");
  assert.ok(reserve < durableOversold, "a failed conditional reserve is durably recorded as oversold");
  assert.match(sql, /returning inventory into v_reserved;[\s\S]*if not found then[\s\S]*'oversold'/i);
  assert.match(sql, /commerce_outcome = 'settled'[\s\S]*return jsonb_build_object\('outcome', 'settled'/i);
});
