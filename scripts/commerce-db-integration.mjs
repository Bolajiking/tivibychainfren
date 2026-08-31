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
  IF expired_result->>'outcome' <> 'intent_expired' THEN RAISE EXCEPTION 'expired intent settled: %', expired_result; END IF;
  IF EXISTS (SELECT 1 FROM settled_payments WHERE tx_hash = '0xexpired-payment-test') THEN
    RAISE EXCEPTION 'expired intent wrote a ledger entry';
  END IF;
END $creator_payment_test$;
ROLLBACK;
`;

const result = spawnSync("psql", [databaseUrl, "--no-psqlrc", "--set", "ON_ERROR_STOP=1", "--quiet"], { input: sql, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
if (result.error) throw result.error;
if (result.status !== 0) {
  process.stderr.write(result.stderr);
  process.exit(result.status ?? 1);
}
console.log("Commerce migrations and rollback-only transaction assertions passed.");
