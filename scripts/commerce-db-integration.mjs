#!/usr/bin/env node
/** Rollback-only migration and commerce transaction harness for a disposable Postgres DB. */
import { readFile, readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";

const migrationsDir = new URL("../supabase/migrations/", import.meta.url);
const files = (await readdir(migrationsDir)).filter((name) => /^\d{4}_.+\.sql$/.test(name)).sort();
const commerceSql = await readFile(new URL("0020_unified_commerce.sql", migrationsDir), "utf8");
for (const invariant of ["settle_commerce_payment", "price_or_product_changed", "order_delivery_envelopes", "cleanup_unified_commerce_data"]) {
  if (!commerceSql.includes(invariant)) throw new Error(`missing commerce SQL invariant: ${invariant}`);
}
console.log("Commerce SQL static invariants passed.");

const databaseUrl = process.env.COMMERCE_TEST_DATABASE_URL;
if (!databaseUrl) {
  console.log("Database transaction integration skipped: set COMMERCE_TEST_DATABASE_URL to an isolated test database.");
  process.exit(0);
}
if (process.env.COMMERCE_TEST_DATABASE_CONFIRM !== "rollback-only") {
  throw new Error("Refusing database access. Set COMMERCE_TEST_DATABASE_CONFIRM=rollback-only for an isolated test database.");
}
const parsed = new URL(databaseUrl);
const databaseName = parsed.pathname.replace(/^\//, "");
if (!/(test|testing|ci|ephemeral|temp|tmp)/i.test(databaseName)) {
  throw new Error(`Refusing database '${databaseName}': its name must clearly identify a disposable test database.`);
}

// Supabase's storage migration needs the platform-owned storage schema and is
// unrelated to commerce. Every application migration otherwise runs in one
// transaction, followed by a real RPC call and durable replay assertion.
const migrations = await Promise.all(files.filter((name) => name !== "0009_channel_art_bucket.sql").map((name) => readFile(new URL(name, migrationsDir), "utf8")));
const sql = `
BEGIN;
DO $roles$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
END $roles$;
DO $publication$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    CREATE PUBLICATION supabase_realtime;
  END IF;
END $publication$;
${migrations.join("\n")}
DO $legacy_rpc_lockdown_test$
DECLARE legacy_buy jsonb; legacy_operation_buy jsonb; legacy_creator jsonb;
BEGIN
  IF payment_reservation_integrity_version() <> 30 THEN
    RAISE EXCEPTION 'payment reservation integrity migration missing';
  END IF;
  legacy_buy := reserve_commerce_payment_intent(
    '0x0000000000000000000000000000000000000030', 'legacy-product');
  legacy_operation_buy := reserve_commerce_payment_intent(
    '0x0000000000000000000000000000000000000030', 'legacy-product',
    '30000000-0000-4000-8000-000000000030');
  legacy_creator := reserve_creator_payment_intent(
    '0x0000000000000000000000000000000000000030', 'tip',
    '0x0000000000000000000000000000000000000002', 1000000,
    null, null, 'legacy', 'Legacy Fan');
  IF legacy_buy->>'outcome' <> 'operation_identity_required'
    OR legacy_operation_buy->>'outcome' <> 'operation_identity_required'
    OR legacy_creator->>'outcome' <> 'operation_identity_required' THEN
    RAISE EXCEPTION 'legacy reservation RPCs are not fail closed: %, %, %',
      legacy_buy, legacy_operation_buy, legacy_creator;
  END IF;
END $legacy_rpc_lockdown_test$;
DO $commerce_test$
DECLARE first_result jsonb; replay_result jsonb;
BEGIN
  first_result := settle_commerce_payment('0xcommerce-db-test', '0x0000000000000000000000000000000000000001', 'missing-product', 1, '0x0000000000000000000000000000000000000002', 1000000, null);
  replay_result := settle_commerce_payment('0xcommerce-db-test', '0x0000000000000000000000000000000000000001', 'missing-product', 1, '0x0000000000000000000000000000000000000002', 1000000, null);
  IF first_result->>'outcome' <> 'price_or_product_changed' THEN RAISE EXCEPTION 'unexpected first outcome: %', first_result; END IF;
  IF replay_result->>'outcome' <> first_result->>'outcome' THEN RAISE EXCEPTION 'settlement replay was not durable'; END IF;
  IF NOT EXISTS (SELECT 1 FROM settled_payments WHERE tx_hash = '0xcommerce-db-test') THEN RAISE EXCEPTION 'settlement ledger was not written'; END IF;
END $commerce_test$;
DO $creator_payment_test$
DECLARE first_result jsonb; replay_result jsonb; expired_result jsonb;
BEGIN
  insert into creators (creator_id, username, display_name)
    values ('0x0000000000000000000000000000000000000002', 'payment-test', 'Payment Test');
  insert into videos (playback_id, creator_id, title, view_mode, amount)
    values ('paid-video-test', '0x0000000000000000000000000000000000000002', 'Paid video', 'one-time', 7);
  insert into payment_intents (id, payer, moment, recipient, amount_usdc_units, resource_kind, resource_id)
    values ('00000000-0000-0000-0000-000000000022', '0x0000000000000000000000000000000000000001',
      'unlock', '0x0000000000000000000000000000000000000002', 7000000, 'video', 'paid-video-test');
  first_result := settle_creator_payment('00000000-0000-0000-0000-000000000022', '0xcreator-payment-test', now());
  replay_result := settle_creator_payment('00000000-0000-0000-0000-000000000022', '0xcreator-payment-test', now());
  IF first_result->>'outcome' <> 'settled' THEN RAISE EXCEPTION 'creator settlement failed: %', first_result; END IF;
  IF replay_result->>'outcome' <> 'settled' THEN RAISE EXCEPTION 'creator settlement replay failed: %', replay_result; END IF;
  IF NOT EXISTS (SELECT 1 FROM videos WHERE playback_id = 'paid-video-test'
      AND paid_users @> ARRAY['0x0000000000000000000000000000000000000001']) THEN
    RAISE EXCEPTION 'paid_users access was not granted';
  END IF;
  IF (SELECT count(*) FROM settled_payments WHERE tx_hash = '0xcreator-payment-test') <> 1 THEN
    RAISE EXCEPTION 'creator settlement replay duplicated the ledger';
  END IF;
  IF (SELECT count(*) FROM subscriptions WHERE tx_hash = '0xcreator-payment-test') <> 1 THEN
    RAISE EXCEPTION 'creator settlement replay duplicated access';
  END IF;
  insert into payment_intents (id, payer, moment, recipient, amount_usdc_units, resource_kind, resource_id)
    values ('00000000-0000-0000-0000-000000000023', '0x0000000000000000000000000000000000000001',
      'unlock', '0x0000000000000000000000000000000000000002', 7000000, 'video', 'paid-video-test');
  expired_result := settle_creator_payment('00000000-0000-0000-0000-000000000023', '0xexpired-payment-test', now() + interval '31 minutes');
  IF expired_result->>'outcome' <> 'payment_recovery_required'
    OR expired_result->>'recovery_reason' <> 'payment_arrived_after_expiry' THEN
    RAISE EXCEPTION 'late payment was not queued for recovery: %', expired_result;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM settled_payments WHERE tx_hash = '0xexpired-payment-test'
      AND commerce_outcome = 'payment_recovery_required') THEN
    RAISE EXCEPTION 'late payment did not write its durable ledger entry';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM payment_recovery_cases WHERE tx_hash = '0xexpired-payment-test'
      AND status = 'pending_manual') THEN
    RAISE EXCEPTION 'late payment did not create a manual recovery case';
  END IF;
END $creator_payment_test$;
DO $payment_time_bounds_test$
DECLARE creator_result jsonb; commerce_result jsonb;
BEGIN
  insert into payment_intents (id, payer, moment, recipient, amount_usdc_units)
    values ('00000000-0000-0000-0000-000000000024', '0x0000000000000000000000000000000000000001',
      'tip', '0x0000000000000000000000000000000000000002', 1000000);
  creator_result := settle_creator_payment(
    '00000000-0000-0000-0000-000000000024', '0xhistorical-creator-payment-test', now() - interval '1 minute');
  IF creator_result->>'outcome' <> 'tx_before_intent' THEN
    RAISE EXCEPTION 'historical creator transfer settled: %', creator_result;
  END IF;
  IF EXISTS (SELECT 1 FROM settled_payments WHERE tx_hash = '0xhistorical-creator-payment-test') THEN
    RAISE EXCEPTION 'historical creator transfer wrote a ledger entry';
  END IF;

  insert into payment_intents (id, payer, moment, recipient, amount_usdc_units, product_id, offer_revision)
    values ('00000000-0000-0000-0000-000000000025', '0x0000000000000000000000000000000000000001',
      'buy', '0x0000000000000000000000000000000000000002', 1000000, 'missing-product', 1);
  commerce_result := settle_commerce_intent(
    '00000000-0000-0000-0000-000000000025', '0xhistorical-commerce-payment-test', now() - interval '1 minute');
  IF commerce_result->>'outcome' <> 'tx_before_intent' THEN
    RAISE EXCEPTION 'historical commerce transfer settled: %', commerce_result;
  END IF;
  IF EXISTS (SELECT 1 FROM settled_payments WHERE tx_hash = '0xhistorical-commerce-payment-test') THEN
    RAISE EXCEPTION 'historical commerce transfer wrote a ledger entry';
  END IF;
END $payment_time_bounds_test$;
DO $unlock_mode_test$
DECLARE free_result jsonb; monthly_result jsonb; one_time_result jsonb;
BEGIN
  insert into videos (playback_id, creator_id, title, view_mode, amount, one_time_price_usdc_units)
    values
      ('free-video-test', '0x0000000000000000000000000000000000000002', 'Free video', 'free', 0, 7000000),
      ('monthly-video-test', '0x0000000000000000000000000000000000000002', 'Monthly video', 'monthly', 9, 7000000),
      ('one-time-video-test', '0x0000000000000000000000000000000000000002', 'One-time video', 'one-time', 7, 7000000);
  insert into payment_intents (id, payer, moment, recipient, amount_usdc_units, resource_kind, resource_id)
    values
      ('00000000-0000-0000-0000-000000000026', '0x0000000000000000000000000000000000000003', 'unlock', '0x0000000000000000000000000000000000000002', 7000000, 'video', 'free-video-test'),
      ('00000000-0000-0000-0000-000000000027', '0x0000000000000000000000000000000000000003', 'unlock', '0x0000000000000000000000000000000000000002', 7000000, 'video', 'monthly-video-test'),
      ('00000000-0000-0000-0000-000000000028', '0x0000000000000000000000000000000000000003', 'unlock', '0x0000000000000000000000000000000000000002', 7000000, 'video', 'one-time-video-test');
  free_result := settle_creator_payment('00000000-0000-0000-0000-000000000026', '0xfree-unlock-test', now());
  monthly_result := settle_creator_payment('00000000-0000-0000-0000-000000000027', '0xmonthly-unlock-test', now());
  one_time_result := settle_creator_payment('00000000-0000-0000-0000-000000000028', '0xone-time-unlock-test', now());
  IF free_result->>'outcome' <> 'payment_recovery_required'
    OR free_result->>'recovery_reason' <> 'resource_not_one_time' THEN RAISE EXCEPTION 'free unlock rejection failed: %', free_result; END IF;
  IF monthly_result->>'outcome' <> 'payment_recovery_required'
    OR monthly_result->>'recovery_reason' <> 'resource_not_one_time' THEN RAISE EXCEPTION 'monthly unlock rejection failed: %', monthly_result; END IF;
  IF one_time_result->>'outcome' <> 'settled' THEN RAISE EXCEPTION 'one-time unlock success failed: %', one_time_result; END IF;
  IF (SELECT count(*) FROM settled_payments WHERE tx_hash in ('0xfree-unlock-test', '0xmonthly-unlock-test')
      AND commerce_outcome = 'payment_recovery_required') <> 2 THEN
    RAISE EXCEPTION 'non-one-time paid unlocks were not durably queued for recovery';
  END IF;
END $unlock_mode_test$;
DO $unlock_single_flight_test$
DECLARE first_quote jsonb; second_quote jsonb; first_result jsonb; second_result jsonb; replay_result jsonb;
BEGIN
  insert into videos (playback_id, creator_id, title, view_mode, amount, one_time_price_usdc_units)
    values ('duplicate-unlock-video-test', '0x0000000000000000000000000000000000000002',
      'Duplicate unlock', 'one-time', 7, 7000000);
  first_quote := reserve_one_time_unlock_intent(
    '0x0000000000000000000000000000000000000008', 'video', 'duplicate-unlock-video-test');
  second_quote := reserve_one_time_unlock_intent(
    '0x0000000000000000000000000000000000000008', 'video', 'duplicate-unlock-video-test');
  IF first_quote->>'payment_intent_id' IS NULL
    OR first_quote->>'payment_intent_id' <> second_quote->>'payment_intent_id' THEN
    RAISE EXCEPTION 'unlock quote single intent failed: %, %', first_quote, second_quote;
  END IF;

  insert into payment_intents (id, payer, moment, recipient, amount_usdc_units, resource_kind, resource_id)
    values
      ('00000000-0000-0000-0000-000000000031', '0x0000000000000000000000000000000000000007', 'unlock', '0x0000000000000000000000000000000000000002', 7000000, 'video', 'duplicate-unlock-video-test'),
      ('00000000-0000-0000-0000-000000000032', '0x0000000000000000000000000000000000000007', 'unlock', '0x0000000000000000000000000000000000000002', 7000000, 'video', 'duplicate-unlock-video-test');
  first_result := settle_creator_payment('00000000-0000-0000-0000-000000000031', '0xduplicate-unlock-first', now());
  second_result := settle_creator_payment('00000000-0000-0000-0000-000000000032', '0xduplicate-unlock-second', now());
  replay_result := settle_creator_payment('00000000-0000-0000-0000-000000000032', '0xduplicate-unlock-second', now());
  IF first_result->>'outcome' <> 'settled'
    OR second_result->>'outcome' <> 'payment_recovery_required'
    OR second_result->>'recovery_reason' <> 'duplicate_purchase_already_granted'
    OR replay_result->>'outcome' <> 'payment_recovery_required' THEN
    RAISE EXCEPTION 'duplicate unlock recovery required failed: %, %, %', first_result, second_result, replay_result;
  END IF;
  IF (SELECT count(*) FROM subscriptions
      WHERE subscriber_address = '0x0000000000000000000000000000000000000007'
        AND view_mode = 'one-time') <> 1 THEN
    RAISE EXCEPTION 'duplicate unlock wrote more than one access row';
  END IF;
  IF (SELECT count(*) FROM notifications
      WHERE tx_hash in ('0xduplicate-unlock-first', '0xduplicate-unlock-second')) <> 1 THEN
    RAISE EXCEPTION 'duplicate unlock wrote more than one notification';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM settled_payments
      WHERE tx_hash = '0xduplicate-unlock-second'
        AND commerce_outcome = 'payment_recovery_required') THEN
    RAISE EXCEPTION 'duplicate unlock payment was not recorded for recovery';
  END IF;
END $unlock_single_flight_test$;
DO $nonrepeatable_buy_quote_test$
DECLARE first_quote jsonb; second_quote jsonb;
BEGIN
  insert into products (id, creator_id, name, price, product_type, inventory, allow_repeat_purchase)
    values ('single-flight-digital-product', '0x0000000000000000000000000000000000000002',
      'Single flight download', 5, 'digital', null, false);
  first_quote := reserve_nonrepeatable_commerce_intent(
    '0x0000000000000000000000000000000000000012', 'single-flight-digital-product');
  second_quote := reserve_nonrepeatable_commerce_intent(
    '0x0000000000000000000000000000000000000012', 'single-flight-digital-product');
  IF first_quote->>'payment_intent_id' IS NULL
    OR first_quote->>'payment_intent_id' <> second_quote->>'payment_intent_id' THEN
    RAISE EXCEPTION 'non-repeatable buy quote single intent failed: %, %', first_quote, second_quote;
  END IF;
END $nonrepeatable_buy_quote_test$;
DO $subscription_quote_test$
DECLARE first_quote jsonb; second_quote jsonb;
BEGIN
  first_quote := reserve_subscription_intent(
    '0x0000000000000000000000000000000000000013', '0x0000000000000000000000000000000000000002');
  second_quote := reserve_subscription_intent(
    '0x0000000000000000000000000000000000000013', '0x0000000000000000000000000000000000000002');
  IF first_quote->>'payment_intent_id' IS NULL
    OR first_quote->>'payment_intent_id' <> second_quote->>'payment_intent_id' THEN
    RAISE EXCEPTION 'subscription quote single intent failed: %, %', first_quote, second_quote;
  END IF;
END $subscription_quote_test$;
DO $stale_offer_quote_test$
DECLARE first_resource jsonb; changed_resource jsonb; first_product jsonb; changed_product jsonb;
BEGIN
  insert into creators (creator_id, username, display_name)
    values ('0x0000000000000000000000000000000000000014', 'payment-owner-two', 'Payment Owner Two');
  insert into videos (playback_id, creator_id, title, view_mode, amount, one_time_price_usdc_units)
    values ('reowned-video-test', '0x0000000000000000000000000000000000000002',
      'Reowned video', 'one-time', 7, 7000000);
  first_resource := reserve_creator_payment_intent(
    '0x0000000000000000000000000000000000000015', 'unlock',
    '0x0000000000000000000000000000000000000002', 7000000,
    'video', 'reowned-video-test', null, null,
    '51000000-0000-4000-8000-000000000001');
  update videos set creator_id = '0x0000000000000000000000000000000000000014'
    where playback_id = 'reowned-video-test';
  changed_resource := reserve_creator_payment_intent(
    '0x0000000000000000000000000000000000000015', 'unlock',
    '0x0000000000000000000000000000000000000014', 7000000,
    'video', 'reowned-video-test', null, null,
    '51000000-0000-4000-8000-000000000002');
  IF first_resource->>'payment_intent_id' IS NULL
    OR changed_resource->>'outcome' <> 'reserved'
    OR changed_resource->>'payment_intent_id' = first_resource->>'payment_intent_id'
    OR NOT EXISTS (select 1 from payment_intents where id = (first_resource->>'payment_intent_id')::uuid
      and superseded_at is not null) THEN
    RAISE EXCEPTION 'reowned resource stale quote was reused or duplicated: %, %', first_resource, changed_resource;
  END IF;

  insert into products (id, creator_id, name, price, product_type, inventory, allow_repeat_purchase)
    values ('changed-offer-product', '0x0000000000000000000000000000000000000002',
      'Changed offer', 5, 'digital', null, true);
  first_product := reserve_commerce_payment_intent(
    '0x0000000000000000000000000000000000000016', 'changed-offer-product',
    '52000000-0000-4000-8000-000000000001',
    '0x0000000000000000000000000000000000000002', 5000000, 1);
  update products set price = 6 where id = 'changed-offer-product';
  changed_product := reserve_commerce_payment_intent(
    '0x0000000000000000000000000000000000000016', 'changed-offer-product',
    '52000000-0000-4000-8000-000000000002',
    '0x0000000000000000000000000000000000000002', 6000000, 2);
  IF first_product->>'payment_intent_id' IS NULL
    OR changed_product->>'outcome' <> 'reserved'
    OR changed_product->>'payment_intent_id' = first_product->>'payment_intent_id'
    OR NOT EXISTS (select 1 from payment_intents where id = (first_product->>'payment_intent_id')::uuid
      and superseded_at is not null) THEN
    RAISE EXCEPTION 'changed product stale quote was reused or duplicated: %, %', first_product, changed_product;
  END IF;
END $stale_offer_quote_test$;
DO $settled_quote_recovery_test$
DECLARE first_tip jsonb; recovered_tip jsonb; tip_settlement jsonb;
  first_buy jsonb; recovered_buy jsonb; buy_settlement jsonb;
BEGIN
  first_tip := reserve_creator_payment_intent(
    '0x0000000000000000000000000000000000000017', 'tip',
    '0x0000000000000000000000000000000000000002', 2000000,
    null, null, 'great stream', 'Recovery Fan',
    '53000000-0000-4000-8000-000000000001');
  tip_settlement := settle_creator_payment(
    (first_tip->>'payment_intent_id')::uuid, '0xsettled-tip-recovery', now());
  recovered_tip := reserve_creator_payment_intent(
    '0x0000000000000000000000000000000000000017', 'tip',
    '0x0000000000000000000000000000000000000002', 2000000,
    null, null, 'great stream', 'Recovery Fan',
    '53000000-0000-4000-8000-000000000001');
  IF tip_settlement->>'outcome' <> 'settled'
    OR recovered_tip->>'payment_intent_id' <> first_tip->>'payment_intent_id' THEN
    RAISE EXCEPTION 'settled tip quote was not recovered: %, %, %', first_tip, tip_settlement, recovered_tip;
  END IF;

  insert into products (id, creator_id, name, price, product_type, inventory, allow_repeat_purchase)
    values ('repeat-recovery-product', '0x0000000000000000000000000000000000000002',
      'Repeat recovery', 4, 'digital', null, true);
  first_buy := reserve_commerce_payment_intent(
    '0x0000000000000000000000000000000000000018', 'repeat-recovery-product',
    '54000000-0000-4000-8000-000000000001',
    '0x0000000000000000000000000000000000000002', 4000000, 1);
  buy_settlement := settle_commerce_intent(
    (first_buy->>'payment_intent_id')::uuid, '0xsettled-buy-recovery', now());
  recovered_buy := reserve_commerce_payment_intent(
    '0x0000000000000000000000000000000000000018', 'repeat-recovery-product',
    '54000000-0000-4000-8000-000000000001',
    '0x0000000000000000000000000000000000000002', 4000000, 1);
  IF buy_settlement->>'outcome' <> 'settled'
    OR recovered_buy->>'payment_intent_id' <> first_buy->>'payment_intent_id' THEN
    RAISE EXCEPTION 'settled repeat purchase quote was not recovered: %, %, %', first_buy, buy_settlement, recovered_buy;
  END IF;
END $settled_quote_recovery_test$;
DO $transfer_attempt_test$
DECLARE first_attempt jsonb; follower_attempt jsonb; retry_attempt jsonb;
BEGIN
  first_attempt := reserve_privy_transfer_attempt(
    '0x0000000000000000000000000000000000000005', 'stable-withdrawal-test', null,
    '0x0000000000000000000000000000000000000006', 1000000, 'wallet-single-flight');
  follower_attempt := reserve_privy_transfer_attempt(
    '0x0000000000000000000000000000000000000005', 'stable-withdrawal-test', null,
    '0x0000000000000000000000000000000000000006', 1000000, 'wallet-single-flight');
  IF (first_attempt->>'owns_create')::boolean IS NOT TRUE
    OR (follower_attempt->>'owns_create')::boolean IS NOT FALSE THEN
    RAISE EXCEPTION 'transfer attempt single winner failed: %, %', first_attempt, follower_attempt;
  END IF;
  IF (SELECT count(*) FROM privy_transfer_actions
      WHERE payer = '0x0000000000000000000000000000000000000005'
        AND request_id = 'stable-withdrawal-test') <> 1 THEN
    RAISE EXCEPTION 'transfer attempt single winner duplicated its durable identity';
  END IF;

  update privy_transfer_actions set create_lease_until = now() - interval '1 second'
    where payer = '0x0000000000000000000000000000000000000005'
      and request_id = 'stable-withdrawal-test';
  retry_attempt := reserve_privy_transfer_attempt(
    '0x0000000000000000000000000000000000000005', 'stable-withdrawal-test', null,
    '0x0000000000000000000000000000000000000006', 1000000, 'wallet-single-flight');
  IF (retry_attempt->>'owns_create')::boolean IS NOT TRUE
    OR retry_attempt->>'request_id' <> first_attempt->>'request_id' THEN
    RAISE EXCEPTION 'transfer attempt stable retry failed: %, %', first_attempt, retry_attempt;
  END IF;
END $transfer_attempt_test$;
DO $terminal_transfer_reset_test$
DECLARE initial_attempt jsonb; intruder_reset jsonb; first_reset jsonb; concurrent_reset jsonb; retry_owner jsonb; retry_follower jsonb;
BEGIN
  initial_attempt := reserve_privy_transfer_attempt(
    '0x0000000000000000000000000000000000000009', 'terminal-transfer-key', 'terminal-attempt-one', null,
    '0x0000000000000000000000000000000000000010', 2000000, 'wallet-terminal-reset');
  update privy_transfer_actions set provider_status = 'failed', action_id = 'provider-failed-action', create_lease_until = null
    where payer = '0x0000000000000000000000000000000000000009'
      and request_id = 'terminal-attempt-one';
  intruder_reset := reset_privy_transfer_attempt(
    '0x0000000000000000000000000000000000000011', 'terminal-transfer-key', 'terminal-attempt-one');
  IF intruder_reset->>'outcome' <> 'attempt_not_found' THEN
    RAISE EXCEPTION 'terminal transfer reset crossed payer scope: %', intruder_reset;
  END IF;
  first_reset := reset_privy_transfer_attempt(
    '0x0000000000000000000000000000000000000009', 'terminal-transfer-key', 'terminal-attempt-one');
  concurrent_reset := reset_privy_transfer_attempt(
    '0x0000000000000000000000000000000000000009', 'terminal-transfer-key', 'terminal-attempt-one');
  IF first_reset->>'request_id' IS NULL
    OR first_reset->>'request_id' = 'terminal-attempt-one'
    OR first_reset->>'request_id' <> concurrent_reset->>'request_id'
    OR (first_reset->>'generation')::integer <> 2 THEN
    RAISE EXCEPTION 'concurrent reset generation failed: %, %', first_reset, concurrent_reset;
  END IF;

  retry_owner := reserve_privy_transfer_attempt(
    '0x0000000000000000000000000000000000000009', 'terminal-transfer-key', first_reset->>'request_id', null,
    '0x0000000000000000000000000000000000000010', 2000000, 'wallet-terminal-reset');
  retry_follower := reserve_privy_transfer_attempt(
    '0x0000000000000000000000000000000000000009', 'terminal-transfer-key', first_reset->>'request_id', null,
    '0x0000000000000000000000000000000000000010', 2000000, 'wallet-terminal-reset');
  IF (retry_owner->>'owns_create')::boolean IS NOT TRUE
    OR (retry_follower->>'owns_create')::boolean IS NOT FALSE
    OR (SELECT count(*) FROM privy_transfer_actions
        WHERE payer = '0x0000000000000000000000000000000000000009'
          AND transfer_key = 'terminal-transfer-key' and retired_at is null) <> 1 THEN
    RAISE EXCEPTION 'terminal transfer reset did not stay single-flight: %, %', retry_owner, retry_follower;
  END IF;
  update privy_transfer_actions set
    action_id = 'provider-retry-success', provider_status = 'succeeded', tx_hash = '0xterminal-retry-success'
    where payer = '0x0000000000000000000000000000000000000009'
      and request_id = first_reset->>'request_id';
  IF NOT EXISTS (SELECT 1 FROM privy_transfer_actions
      WHERE payer = '0x0000000000000000000000000000000000000009'
        AND request_id = first_reset->>'request_id'
        AND provider_status = 'succeeded') THEN
    RAISE EXCEPTION 'terminal transfer reset failed to reach retry success';
  END IF;
END $terminal_transfer_reset_test$;
DO $subscription_renewal_test$
DECLARE first_result jsonb; second_result jsonb; paid_through timestamptz;
BEGIN
  insert into payment_intents (id, payer, moment, recipient, amount_usdc_units)
    values
      ('00000000-0000-0000-0000-000000000029', '0x0000000000000000000000000000000000000004', 'subscribe', '0x0000000000000000000000000000000000000002', 9000000),
      ('00000000-0000-0000-0000-000000000030', '0x0000000000000000000000000000000000000004', 'subscribe', '0x0000000000000000000000000000000000000002', 9000000);
  first_result := settle_creator_payment('00000000-0000-0000-0000-000000000029', '0xsubscription-renewal-one', now());
  second_result := settle_creator_payment('00000000-0000-0000-0000-000000000030', '0xsubscription-renewal-two', now());
  IF first_result->>'outcome' <> 'settled' OR second_result->>'outcome' <> 'settled' THEN
    RAISE EXCEPTION 'subscription renewal settlement failed: %, %', first_result, second_result;
  END IF;
  select max(expires_at) into paid_through from subscriptions
    where creator_id = '0x0000000000000000000000000000000000000002'
      and subscriber_address = '0x0000000000000000000000000000000000000004'
      and view_mode = 'monthly';
  IF paid_through < now() + interval '59 days' THEN
    RAISE EXCEPTION 'subscription renewal extension failed: %', paid_through;
  END IF;
  IF (SELECT count(*) FROM subscriptions
      WHERE creator_id = '0x0000000000000000000000000000000000000002'
        AND subscriber_address = '0x0000000000000000000000000000000000000004'
        AND view_mode = 'monthly') <> 1 THEN
    RAISE EXCEPTION 'subscription active row count was not canonical';
  END IF;
  IF (SELECT subscriber_count FROM creators WHERE creator_id = '0x0000000000000000000000000000000000000002') <> 1 THEN
    RAISE EXCEPTION 'subscription follower count incremented more than once';
  END IF;
END $subscription_renewal_test$;
DO $operation_identity_test$
DECLARE first_buy jsonb; same_buy jsonb; repeat_buy jsonb; settled jsonb;
  first_tip jsonb; same_tip jsonb; repeat_tip jsonb;
BEGIN
  insert into products (id, creator_id, name, price, product_type, inventory, allow_repeat_purchase)
    values ('operation-repeat-product', '0x0000000000000000000000000000000000000002',
      'Operation repeat', 4, 'digital', null, true);
  first_buy := reserve_commerce_payment_intent(
    '0x0000000000000000000000000000000000000020', 'operation-repeat-product',
    '10000000-0000-4000-8000-000000000001',
    '0x0000000000000000000000000000000000000002', 4000000, 1);
  settled := settle_commerce_intent((first_buy->>'payment_intent_id')::uuid, '0xoperation-buy-one', now());
  same_buy := reserve_commerce_payment_intent(
    '0x0000000000000000000000000000000000000020', 'operation-repeat-product',
    '10000000-0000-4000-8000-000000000001',
    '0x0000000000000000000000000000000000000002', 4000000, 1);
  repeat_buy := reserve_commerce_payment_intent(
    '0x0000000000000000000000000000000000000020', 'operation-repeat-product',
    '10000000-0000-4000-8000-000000000002',
    '0x0000000000000000000000000000000000000002', 4000000, 1);
  IF settled->>'outcome' <> 'settled'
    OR same_buy->>'payment_intent_id' <> first_buy->>'payment_intent_id'
    OR repeat_buy->>'payment_intent_id' = first_buy->>'payment_intent_id' THEN
    RAISE EXCEPTION 'operation-scoped repeat purchase failed: %, %, %', first_buy, same_buy, repeat_buy;
  END IF;

  first_tip := reserve_creator_payment_intent(
    '0x0000000000000000000000000000000000000021', 'tip',
    '0x0000000000000000000000000000000000000002', 1000000,
    null, null, 'one', 'Fan', '20000000-0000-4000-8000-000000000001');
  same_tip := reserve_creator_payment_intent(
    '0x0000000000000000000000000000000000000021', 'tip',
    '0x0000000000000000000000000000000000000002', 1000000,
    null, null, 'one', 'Fan', '20000000-0000-4000-8000-000000000001');
  repeat_tip := reserve_creator_payment_intent(
    '0x0000000000000000000000000000000000000021', 'tip',
    '0x0000000000000000000000000000000000000002', 1000000,
    null, null, 'two', 'Fan', '20000000-0000-4000-8000-000000000002');
  IF same_tip->>'payment_intent_id' <> first_tip->>'payment_intent_id'
    OR repeat_tip->>'payment_intent_id' = first_tip->>'payment_intent_id'
    OR NOT EXISTS (select 1 from payment_intents where id = (first_tip->>'payment_intent_id')::uuid
      and superseded_at is not null) THEN
    RAISE EXCEPTION 'operation-scoped repeat tip and unsent supersession failed: %, %, %', first_tip, same_tip, repeat_tip;
  END IF;
END $operation_identity_test$;
DO $pending_transfer_blocks_supersession_test$
DECLARE first_quote jsonb; blocked_quote jsonb; attempt jsonb;
BEGIN
  insert into products (id, creator_id, name, price, product_type, inventory, allow_repeat_purchase)
    values ('pending-operation-product', '0x0000000000000000000000000000000000000002',
      'Pending operation', 5, 'digital', null, true);
  first_quote := reserve_commerce_payment_intent(
    '0x0000000000000000000000000000000000000022', 'pending-operation-product',
    '30000000-0000-4000-8000-000000000001',
    '0x0000000000000000000000000000000000000002', 5000000, 1);
  attempt := reserve_privy_transfer_attempt(
    '0x0000000000000000000000000000000000000022',
    '30000000-0000-4000-8000-000000000001',
    '30000000-0000-4000-8000-000000000001',
    (first_quote->>'payment_intent_id')::uuid,
    '0x0000000000000000000000000000000000000002', 5000000, 'operation-wallet');
  update products set price = 6 where id = 'pending-operation-product';
  blocked_quote := reserve_commerce_payment_intent(
    '0x0000000000000000000000000000000000000022', 'pending-operation-product',
    '30000000-0000-4000-8000-000000000002',
    '0x0000000000000000000000000000000000000002', 6000000, 2);
  IF attempt->>'outcome' <> 'reserved' OR blocked_quote->>'outcome' <> 'offer_changed_pending'
    OR EXISTS (select 1 from payment_intents where id = (first_quote->>'payment_intent_id')::uuid
      and superseded_at is not null) THEN
    RAISE EXCEPTION 'pending provider transfer did not block supersession: %, %', attempt, blocked_quote;
  END IF;
END $pending_transfer_blocks_supersession_test$;
DO $commerce_recovery_case_test$
DECLARE payment_quote jsonb; payment_result jsonb;
BEGIN
  insert into products (id, creator_id, name, price, product_type, inventory, allow_repeat_purchase)
    values ('recovery-case-product', '0x0000000000000000000000000000000000000002',
      'Recovery case', 5, 'digital', null, true);
  payment_quote := reserve_commerce_payment_intent(
    '0x0000000000000000000000000000000000000023', 'recovery-case-product',
    '40000000-0000-4000-8000-000000000001',
    '0x0000000000000000000000000000000000000002', 5000000, 1);
  update products set price = 6 where id = 'recovery-case-product';
  payment_result := settle_commerce_intent(
    (payment_quote->>'payment_intent_id')::uuid, '0xcommerce-recovery-case', now());
  IF payment_result->>'outcome' <> 'price_or_product_changed'
    OR payment_result->>'recovery_status' <> 'pending_manual'
    OR NOT EXISTS (select 1 from payment_recovery_cases
      where payment_intent_id = (payment_quote->>'payment_intent_id')::uuid
        and reason = 'price_or_product_changed' and status = 'pending_manual') THEN
    RAISE EXCEPTION 'unfulfilled commerce payment recovery case failed: %', payment_result;
  END IF;
END $commerce_recovery_case_test$;
DO $operation_subject_conflict_test$
DECLARE first_unlock jsonb; same_unlock jsonb; crossed_unlock jsonb;
  first_tip jsonb; crossed_tip jsonb; first_buy jsonb; crossed_buy jsonb;
BEGIN
  IF payment_operation_subject_version() <> 29 THEN
    RAISE EXCEPTION 'operation subject migration version missing';
  END IF;
  insert into videos (playback_id, creator_id, title, view_mode, amount, one_time_price_usdc_units)
    values
      ('operation-vod-one', '0x0000000000000000000000000000000000000002', 'Operation VOD one', 'one-time', 3, 3000000),
      ('operation-vod-two', '0x0000000000000000000000000000000000000002', 'Operation VOD two', 'one-time', 3, 3000000);
  first_unlock := reserve_creator_payment_intent(
    '0x0000000000000000000000000000000000000024', 'unlock',
    '0x0000000000000000000000000000000000000002', 3000000,
    'video', 'operation-vod-one', null, null, '70000000-0000-4000-8000-000000000001');
  same_unlock := reserve_creator_payment_intent(
    '0x0000000000000000000000000000000000000024', 'unlock',
    '0x0000000000000000000000000000000000000002', 3000000,
    'video', 'operation-vod-one', null, null, '70000000-0000-4000-8000-000000000001');
  crossed_unlock := reserve_creator_payment_intent(
    '0x0000000000000000000000000000000000000024', 'unlock',
    '0x0000000000000000000000000000000000000002', 3000000,
    'video', 'operation-vod-two', null, null, '70000000-0000-4000-8000-000000000001');
  IF same_unlock->>'payment_intent_id' <> first_unlock->>'payment_intent_id'
    OR crossed_unlock->>'outcome' <> 'operation_conflict' THEN
    RAISE EXCEPTION 'same-price cross-resource operation conflict failed: %, %, %', first_unlock, same_unlock, crossed_unlock;
  END IF;

  first_tip := reserve_creator_payment_intent(
    '0x0000000000000000000000000000000000000025', 'tip',
    '0x0000000000000000000000000000000000000002', 1000000,
    null, null, 'first tip', 'Fan', '80000000-0000-4000-8000-000000000001');
  crossed_tip := reserve_creator_payment_intent(
    '0x0000000000000000000000000000000000000025', 'tip',
    '0x0000000000000000000000000000000000000002', 2000000,
    null, null, 'second tip', 'Fan', '80000000-0000-4000-8000-000000000001');
  IF first_tip->>'outcome' <> 'reserved' OR crossed_tip->>'outcome' <> 'operation_conflict' THEN
    RAISE EXCEPTION 'conflicting tip operation was reused: %, %', first_tip, crossed_tip;
  END IF;

  insert into products (id, creator_id, name, price, product_type, inventory, allow_repeat_purchase)
    values
      ('operation-product-one', '0x0000000000000000000000000000000000000002', 'Operation product one', 5, 'digital', null, true),
      ('operation-product-two', '0x0000000000000000000000000000000000000002', 'Operation product two', 5, 'digital', null, true);
  first_buy := reserve_commerce_payment_intent(
    '0x0000000000000000000000000000000000000026', 'operation-product-one',
    '90000000-0000-4000-8000-000000000001',
    '0x0000000000000000000000000000000000000002', 5000000, 1);
  crossed_buy := reserve_commerce_payment_intent(
    '0x0000000000000000000000000000000000000026', 'operation-product-two',
    '90000000-0000-4000-8000-000000000001',
    '0x0000000000000000000000000000000000000002', 5000000, 1);
  IF first_buy->>'outcome' <> 'reserved' OR crossed_buy->>'outcome' <> 'operation_conflict' THEN
    RAISE EXCEPTION 'conflicting product operation was reused: %, %', first_buy, crossed_buy;
  END IF;
END $operation_subject_conflict_test$;
ROLLBACK;
`;

const result = spawnSync("psql", [databaseUrl, "--no-psqlrc", "--set", "ON_ERROR_STOP=1", "--quiet"], { input: sql, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
if (result.error) throw result.error;
if (result.status !== 0) {
  process.stderr.write(result.stderr);
  process.exit(result.status ?? 1);
}
console.log("Commerce migrations and rollback-only transaction assertions passed.");
