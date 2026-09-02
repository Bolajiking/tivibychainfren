import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";

const migration = new URL("../supabase/migrations/0020_unified_commerce.sql", import.meta.url);
const atomicWritesMigration = new URL("../supabase/migrations/0021_atomic_creator_product_writes.sql", import.meta.url);
const paymentSafetyMigration = new URL("../supabase/migrations/0023_payment_replay_and_retry_safety.sql", import.meta.url);
const paymentSingleFlightMigration = new URL("../supabase/migrations/0024_payment_single_flight.sql", import.meta.url);
const checkoutPaymentGapsMigration = new URL("../supabase/migrations/0025_checkout_payment_gaps.sql", import.meta.url);
const paymentQuoteIntegrityMigration = new URL("../supabase/migrations/0026_payment_quote_integrity.sql", import.meta.url);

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

test("legacy product type edits synchronize fulfillment and revision semantics", async () => {
  const sql = await readFile(migration, "utf8");
  assert.match(sql, /if new\.product_type is distinct from old\.product_type then[\s\S]*new\.fulfillment_kind := case/i);
  assert.match(sql, /when new\.product_type in \('physical', 'merch'\) then 'physical'::fulfillment_kind/i);
  assert.match(sql, /or new\.fulfillment_kind is distinct from old\.fulfillment_kind[\s\S]*new\.offer_revision := old\.offer_revision \+ 1/i);
});

test("physical fulfillment status is separate from legacy order_status and drives PII cleanup", async () => {
  const sql = await readFile(migration, "utf8");
  assert.match(sql, /add column if not exists fulfillment_status text/i);
  assert.match(sql, /fulfillment_status is null or fulfillment_status in \('pending', 'processing', 'shipped', 'delivered', 'cancelled', 'returned'\)/i);
  assert.match(sql, /new\.fulfillment_status = 'delivered'[\s\S]*new\.fulfilled_at/i);
  assert.match(sql, /new\.fulfillment_status = 'cancelled'[\s\S]*new\.cancelled_at/i);
  assert.match(sql, /case when v_product\.fulfillment_kind = 'physical' then 'pending' else null end/i);
  assert.match(sql, /coalesce\(o\.fulfilled_at, o\.cancelled_at\) <= now\(\) - interval '90 days'/i);
  assert.doesNotMatch(sql, /set status = 'delivered'|set status = 'cancelled'/i);
});

test("unknown products receive a durable transaction outcome before returning", async () => {
  const sql = await readFile(migration, "utf8");
  const ledgerInsert = sql.indexOf("insert into settled_payments (");
  const productLookup = sql.indexOf("select * into v_product from products where id = p_product_id for update");
  const unknownProductReturn = sql.indexOf("return jsonb_build_object('outcome', 'price_or_product_changed', 'order_id', null);");

  assert.ok(ledgerInsert >= 0 && productLookup >= 0 && unknownProductReturn >= 0);
  assert.ok(ledgerInsert < productLookup, "the hash is claimed before an unknown-product outcome");
  assert.ok(productLookup < unknownProductReturn, "the claimed hash is finalized as product changed");
  assert.match(sql, /on conflict \(tx_hash\) do nothing returning \* into v_existing;[\s\S]*return jsonb_build_object\('outcome', v_existing\.commerce_outcome/i);
});

test("creator product and protected-resource writes are one service-role transaction", async () => {
  const sql = await readFile(atomicWritesMigration, "utf8");
  assert.match(sql, /create or replace function write_creator_product_with_resource/i);
  assert.match(sql, /returns products[\s\S]*security definer/i);
  assert.match(sql, /insert into products[\s\S]*returning \* into v_product/i);
  assert.match(sql, /update products p set[\s\S]*returning \* into v_product/i);
  assert.match(sql, /insert into product_private_resources[\s\S]*on conflict \(product_id\) do update/i);
  assert.match(sql, /delete from product_private_resources where product_id = v_product\.id/i);
  assert.match(sql, /revoke all on function write_creator_product_with_resource[\s\S]*from public, anon, authenticated/i);
  assert.match(sql, /grant execute on function write_creator_product_with_resource[\s\S]*to service_role/i);
});

test("atomic creator writes enforce the effective physical inventory invariant in the transaction", async () => {
  const sql = await readFile(atomicWritesMigration, "utf8");
  assert.match(sql, /if v_product\.product_type in \('physical', 'merch'\)[\s\S]*v_product\.fulfillment_kind <> 'physical'/i);
  assert.match(sql, /elsif v_product\.product_type not in \('physical', 'merch'\)[\s\S]*v_product\.fulfillment_kind = 'physical'/i);
  assert.match(sql, /if v_product\.fulfillment_kind = 'physical' and \(v_product\.inventory is null or v_product\.inventory < 0\) then[\s\S]*raise exception 'physical inventory must be finite'/i);
  assert.ok(sql.indexOf("returning * into v_product") < sql.indexOf("physical inventory must be finite"), "the effective row must be checked after each insert/update");
  assert.match(sql, /if new\.product_type is distinct from old\.product_type[\s\S]*new\.fulfillment_kind is not distinct from old\.fulfillment_kind/i);
});

test("payment safety harness covers replay time, unlock mode, and duplicate subscription semantics", async () => {
  const sql = await readFile(paymentSafetyMigration, "utf8");
  const followup = await readFile(paymentSingleFlightMigration, "utf8").catch(() => "");
  const gaps = await readFile(checkoutPaymentGapsMigration, "utf8").catch(() => "");
  const quoteIntegrity = await readFile(paymentQuoteIntegrityMigration, "utf8").catch(() => "");
  const harness = await readFile(new URL("../scripts/commerce-db-integration.mjs", import.meta.url), "utf8");
  assert.match(sql, /p_paid_at < v_intent\.created_at/i);
  assert.match(sql, /resource_not_one_time/i);
  assert.match(sql, /pg_advisory_xact_lock/i);
  assert.match(followup, /reserve_privy_transfer_attempt/i);
  assert.match(followup, /create unique index[\s\S]*where view_mode\s*=\s*'monthly'/i);
  assert.match(gaps, /reserve_one_time_unlock_intent/i);
  assert.match(gaps, /reset_privy_transfer_attempt/i);
  assert.match(quoteIntegrity, /reserve_nonrepeatable_commerce_intent/i);
  assert.match(quoteIntegrity, /reserve_subscription_intent/i);
  for (const scenario of [
    "historical creator transfer",
    "historical commerce transfer",
    "free unlock rejection",
    "monthly unlock rejection",
    "one-time unlock success",
    "subscription renewal extension",
    "subscription active row count",
    "subscription follower count",
    "operation-scoped repeat purchase",
    "operation-scoped repeat tip",
    "unsent supersession",
    "pending provider transfer did not block supersession",
    "unfulfilled commerce payment recovery case",
    "same-price cross-resource operation conflict",
    "conflicting tip operation",
    "conflicting product operation",
    "transfer attempt single winner",
    "transfer attempt stable retry",
    "unlock quote single intent",
    "duplicate unlock recovery required",
    "terminal transfer reset",
    "concurrent reset generation",
    "non-repeatable buy quote single intent",
    "subscription quote single intent",
  ]) assert.match(harness, new RegExp(scenario, "i"));
});

test("database harness calls all legacy reservation overloads and expects fail-closed outcomes", async () => {
  const harness = await readFile(new URL("../scripts/commerce-db-integration.mjs", import.meta.url), "utf8");
  assert.match(harness, /payment_reservation_integrity_version\(\)\s*<>\s*30/i);
  assert.ok((harness.match(/operation_identity_required/g) ?? []).length >= 3);
  assert.match(harness, /reserve_commerce_payment_intent\([\s\S]{0,120}'legacy-product'\s*\)/i);
  assert.match(harness, /reserve_creator_payment_intent\([\s\S]{0,260}'Legacy Fan'\s*\)/i);
});
