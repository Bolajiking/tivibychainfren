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
    /inventory = inventory - 1/i,
    /revoke all on orders from anon, authenticated/i,
    /revoke all on order_delivery_envelopes from anon, authenticated/i,
    /cleanup_unified_commerce_data/i,
  ]) assert.match(sql, invariant);
});
