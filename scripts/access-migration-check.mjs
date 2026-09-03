#!/usr/bin/env node
/**
 * Unified-access migration verifier.
 *
 * Disposable mode applies every application migration through 0031 twice in a
 * rollback-only transaction and verifies representative legacy backfills.
 * Live mode is read-only and checks invariants against an already migrated DB.
 */
import { readFile, readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";

const migrationsDir = new URL("../supabase/migrations/", import.meta.url);
const files = (await readdir(migrationsDir))
  .filter((name) => /^\d{4}_.+\.sql$/.test(name) && name <= "0031_access_domains.sql")
  .filter((name) => name !== "0009_channel_art_bucket.sql")
  .sort();

if (!files.includes("0031_access_domains.sql")) {
  throw new Error("0031_access_domains.sql is missing");
}

const databaseUrl = process.env.ACCESS_TEST_DATABASE_URL || process.env.ACCESS_DATABASE_URL;
const disposable = Boolean(process.env.ACCESS_TEST_DATABASE_URL);
if (!databaseUrl) {
  console.log("Access database check skipped: set ACCESS_TEST_DATABASE_URL for rollback-only verification or ACCESS_DATABASE_URL for live read-only checks.");
  process.exit(0);
}

if (disposable) {
  if (process.env.ACCESS_TEST_DATABASE_CONFIRM !== "rollback-only") {
    throw new Error("Refusing database access. Set ACCESS_TEST_DATABASE_CONFIRM=rollback-only for an isolated test database.");
  }
  const parsed = new URL(databaseUrl);
  const databaseName = parsed.pathname.replace(/^\//, "");
  if (!/(test|testing|ci|ephemeral|temp|tmp)/i.test(databaseName)) {
    throw new Error(`Refusing database '${databaseName}': its name must clearly identify a disposable test database.`);
  }
}

const invariantSql = String.raw`
DO $access_invariants$
DECLARE
  v_count bigint;
  v_quarantine bigint;
BEGIN
  -- follow source count: every valid unique legacy free pair maps exactly once.
  SELECT count(*) INTO v_count FROM (
    SELECT lower(creator_id), lower(subscriber_address)
    FROM subscriptions WHERE view_mode = 'free'
    GROUP BY lower(creator_id), lower(subscriber_address)
    EXCEPT
    SELECT creator_id, follower_address FROM channel_follows
  ) missing_follows;
  IF v_count <> 0 THEN RAISE EXCEPTION 'follow source count mismatch: %', v_count; END IF;

  SELECT count(*) INTO v_count FROM (
    SELECT creator_id, follower_address FROM channel_follows
    EXCEPT
    SELECT lower(creator_id), lower(subscriber_address)
    FROM subscriptions WHERE view_mode = 'free'
    GROUP BY lower(creator_id), lower(subscriber_address)
  ) extra_follows;
  IF v_count <> 0 THEN RAISE EXCEPTION 'follow target count mismatch: %', v_count; END IF;

  SELECT count(*) INTO v_count FROM (
    SELECT creator_id, follower_address FROM channel_follows
    GROUP BY creator_id, follower_address HAVING count(*) > 1
  ) duplicate_follows;
  IF v_count <> 0 THEN RAISE EXCEPTION 'duplicate follows: %', v_count; END IF;

  SELECT count(*) INTO v_count FROM (
    SELECT creator_id, member_address FROM channel_access_grants
    GROUP BY creator_id, member_address HAVING count(*) > 1
  ) duplicate_channel_relationships;
  IF v_count <> 0 THEN RAISE EXCEPTION 'duplicate channel relationships: %', v_count; END IF;

  SELECT count(*) INTO v_count FROM (
    SELECT source_payment_id FROM channel_access_grants GROUP BY source_payment_id HAVING count(*) > 1
    UNION ALL
    SELECT source_payment_id FROM content_entitlements GROUP BY source_payment_id HAVING count(*) > 1
  ) duplicate_source_payments;
  IF v_count <> 0 THEN RAISE EXCEPTION 'duplicate source payments: %', v_count; END IF;

  SELECT count(*) INTO v_count FROM (
    SELECT 'livestream'::text resource_kind, s.playback_id resource_id, lower(trim(p.wallet)) buyer_address
    FROM streams s CROSS JOIN LATERAL unnest(s.paid_users) p(wallet)
    WHERE p.wallet is not null and length(trim(p.wallet)) > 0
    UNION
    SELECT 'vod', v.playback_id, lower(trim(p.wallet))
    FROM videos v CROSS JOIN LATERAL unnest(v.paid_users) p(wallet)
    WHERE p.wallet is not null and length(trim(p.wallet)) > 0
    EXCEPT
    SELECT resource_kind, resource_id, buyer_address FROM content_entitlements
    WHERE source_payment_id like 'legacy-paid-user:%'
  ) missing_content_entitlements;
  IF v_count <> 0 THEN RAISE EXCEPTION 'paid_users entitlement source count mismatch: %', v_count; END IF;

  SELECT count(*) INTO v_count FROM (
    SELECT resource_kind, resource_id, buyer_address FROM content_entitlements
    WHERE source_payment_id like 'legacy-paid-user:%'
    EXCEPT
    (
      SELECT 'livestream'::text, s.playback_id, lower(trim(p.wallet))
      FROM streams s CROSS JOIN LATERAL unnest(s.paid_users) p(wallet)
      WHERE p.wallet is not null and length(trim(p.wallet)) > 0
      UNION
      SELECT 'vod', v.playback_id, lower(trim(p.wallet))
      FROM videos v CROSS JOIN LATERAL unnest(v.paid_users) p(wallet)
      WHERE p.wallet is not null and length(trim(p.wallet)) > 0
    )
  ) extra_content_entitlements;
  IF v_count <> 0 THEN RAISE EXCEPTION 'paid_users entitlement target count mismatch: %', v_count; END IF;

  SELECT count(*) INTO v_count FROM (
    SELECT 'livestream'::text resource_kind, playback_id resource_id FROM streams
    UNION ALL SELECT 'vod', playback_id FROM videos
    EXCEPT SELECT resource_kind, resource_id FROM content_access_policies
  ) missing_resource_policies;
  IF v_count <> 0 THEN RAISE EXCEPTION 'resource policy source count mismatch: %', v_count; END IF;

  SELECT count(*) INTO v_count FROM channel_access_plans
  WHERE NOT (
    (billing_kind = 'one_time' and duration_kind in ('permanent', 'fixed') and recurring_interval is null
      and ((duration_kind = 'permanent' and duration_days is null)
        or (duration_kind = 'fixed' and duration_days is not null and duration_days > 0)))
    or
    (billing_kind = 'recurring' and duration_kind is null and duration_days is null
      and recurring_interval in ('monthly', 'annual'))
  );
  IF v_count <> 0 THEN RAISE EXCEPTION 'contradictory plan fields: %', v_count; END IF;

  SELECT count(*) INTO v_count FROM (
    SELECT creator_id FROM channel_follows WHERE creator_id <> lower(trim(creator_id))
    UNION ALL SELECT follower_address FROM channel_follows WHERE follower_address <> lower(trim(follower_address))
    UNION ALL SELECT creator_id FROM channel_access_grants WHERE creator_id <> lower(trim(creator_id))
    UNION ALL SELECT member_address FROM channel_access_grants WHERE member_address <> lower(trim(member_address))
    UNION ALL SELECT buyer_address FROM content_entitlements WHERE buyer_address <> lower(trim(buyer_address))
  ) noncanonical_wallets;
  IF v_count <> 0 THEN RAISE EXCEPTION 'normalized wallet invariant failed: %', v_count; END IF;

  SELECT count(*) INTO v_count
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = any(array[
      'channel_follows', 'channel_access_plans', 'channel_access_grants',
      'content_access_policies', 'content_entitlements',
      'access_migration_quarantine', 'access_feature_state'
    ]) AND NOT c.relrowsecurity;
  IF v_count <> 0 THEN RAISE EXCEPTION 'row level security missing: %', v_count; END IF;

  SELECT count(*) INTO v_count
  FROM information_schema.role_table_grants
  WHERE table_schema = 'public'
    AND table_name = any(array[
      'channel_follows', 'channel_access_plans', 'channel_access_grants',
      'content_access_policies', 'content_entitlements',
      'access_migration_quarantine', 'access_feature_state'
    ])
    AND grantee in ('anon', 'authenticated')
    AND privilege_type in ('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE');
  IF v_count <> 0 THEN RAISE EXCEPTION 'direct client access privilege remains: %', v_count; END IF;

  SELECT count(*) INTO v_count FROM unnest(array[
    'channel_access_plans_creator_idx', 'channel_access_grants_member_idx',
    'channel_access_grants_plan_idx', 'content_access_policies_creator_idx',
    'content_entitlements_creator_idx', 'content_entitlements_resource_idx',
    'access_migration_quarantine_status_idx'
  ]) expected_index(name)
  WHERE to_regclass('public.' || expected_index.name) is null;
  IF v_count <> 0 THEN RAISE EXCEPTION 'access read/RLS indexes missing: %', v_count; END IF;

  -- Store entitlement isolation: content authorization has no Store identity or FK.
  SELECT count(*) INTO v_count
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name in ('channel_access_grants', 'content_access_policies', 'content_entitlements')
    AND column_name in ('product_id', 'order_id', 'commerce_entitlement_id');
  IF v_count <> 0 THEN RAISE EXCEPTION 'store entitlement isolation violated by columns: %', v_count; END IF;

  SELECT count(*) INTO v_count
  FROM pg_constraint c
  WHERE c.contype = 'f'
    AND c.conrelid in ('channel_access_grants'::regclass, 'content_access_policies'::regclass, 'content_entitlements'::regclass)
    AND c.confrelid in ('products'::regclass, 'orders'::regclass, 'commerce_entitlements'::regclass);
  IF v_count <> 0 THEN RAISE EXCEPTION 'store entitlement isolation violated by foreign keys: %', v_count; END IF;

  -- Legacy reader preservation: rollback remains possible during compare phase.
  IF to_regclass('public.subscriptions') IS NULL
    OR to_regclass('public.streams') IS NULL
    OR to_regclass('public.videos') IS NULL THEN
    RAISE EXCEPTION 'legacy reader preservation failed';
  END IF;
  PERFORM paid_users FROM streams LIMIT 1;
  PERFORM paid_users FROM videos LIMIT 1;

  IF (SELECT phase FROM access_feature_state WHERE feature_key = 'unified_access') <> 'compare' THEN
    RAISE EXCEPTION 'unexpected access feature phase';
  END IF;

  SELECT count(*) INTO v_count
  FROM content_access_policies p
  LEFT JOIN access_migration_quarantine q
    ON q.reason = 'ambiguous_resource_policy'
    AND q.source_table = case when p.resource_kind = 'livestream' then 'streams' else 'videos' end
    AND q.source_key = p.resource_id
  WHERE p.resolution_state = 'legacy_only' AND q.id is null;
  IF v_count <> 0 THEN RAISE EXCEPTION 'quarantine totals missing ambiguous resource policies: %', v_count; END IF;

  SELECT count(*) INTO v_quarantine FROM access_migration_quarantine WHERE status = 'unresolved';
  RAISE NOTICE 'quarantine totals: % unresolved', v_quarantine;
END
$access_invariants$;
`;

let sql;
if (disposable) {
  const before = files.filter((name) => name !== "0031_access_domains.sql");
  const migrations = await Promise.all(before.map((name) => readFile(new URL(name, migrationsDir), "utf8")));
  const accessMigration = await readFile(new URL("0031_access_domains.sql", migrationsDir), "utf8");
  sql = String.raw`
BEGIN;
DO $roles$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
END $roles$;
DO $publication$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN CREATE PUBLICATION supabase_realtime; END IF;
END $publication$;
${migrations.join("\n")}

INSERT INTO creators (creator_id, username, display_name) VALUES
  ('0x00000000000000000000000000000000000000a1', 'access-owner-a', 'Access Owner A'),
  ('0x00000000000000000000000000000000000000a2', 'access-owner-b', 'Access Owner B');
INSERT INTO subscriptions (creator_id, subscriber_address, view_mode, amount, tx_hash, subscribed_at, expires_at) VALUES
  ('0x00000000000000000000000000000000000000a1', '0x00000000000000000000000000000000000000f1', 'free', 0, null, now() - interval '2 days', null),
  ('0x00000000000000000000000000000000000000a1', '0x00000000000000000000000000000000000000f1', 'free', 0, null, now() - interval '1 day', null),
  ('0x00000000000000000000000000000000000000a1', '0x00000000000000000000000000000000000000f2', 'monthly', 9, '0xlegacyfixed', now() - interval '1 day', now() + interval '29 days'),
  ('0x00000000000000000000000000000000000000a2', '0x00000000000000000000000000000000000000f3', 'monthly', 9, null, now() - interval '1 day', null);
INSERT INTO streams (playback_id, creator_id, title, view_mode, amount, one_time_price_usdc_units, paid_users, record) VALUES
  ('access-public-live', '0x00000000000000000000000000000000000000a1', 'Public live', 'free', 0, 1, '{}', false),
  ('access-ticket-live', '0x00000000000000000000000000000000000000a1', 'Ticket live', 'one-time', 2, 2000000, array['0x00000000000000000000000000000000000000f4'], true),
  ('access-member-live', '0x00000000000000000000000000000000000000a1', 'Member live', 'monthly', 9, 1, '{}', true),
  ('access-ambiguous-live', '0x00000000000000000000000000000000000000a2', 'Ambiguous live', 'monthly', 9, 1, '{}', false);
INSERT INTO videos (playback_id, creator_id, title, view_mode, amount, one_time_price_usdc_units, paid_users) VALUES
  ('access-ticket-vod', '0x00000000000000000000000000000000000000a1', 'Ticket VOD', 'one-time', 3, 3000000,
    array['0x00000000000000000000000000000000000000f4', '0x00000000000000000000000000000000000000F4', '']);

${accessMigration}
${accessMigration}
${invariantSql}

DO $fixture_assertions$
DECLARE v_count bigint;
BEGIN
  SELECT count(*) INTO v_count FROM channel_follows
    WHERE creator_id = '0x00000000000000000000000000000000000000a1'
      AND follower_address = '0x00000000000000000000000000000000000000f1';
  IF v_count <> 1 THEN RAISE EXCEPTION 'follow source count fixture mismatch: %', v_count; END IF;

  SELECT count(*) INTO v_count FROM channel_access_grants
    WHERE creator_id = '0x00000000000000000000000000000000000000a1'
      AND member_address = '0x00000000000000000000000000000000000000f2'
      AND grant_kind = 'fixed_term';
  IF v_count <> 1 THEN RAISE EXCEPTION 'provable paid legacy grant mismatch: %', v_count; END IF;

  SELECT count(*) INTO v_count FROM content_access_policies
    WHERE resource_id like 'access-%';
  IF v_count <> 5 THEN RAISE EXCEPTION 'resource policy count mismatch: %', v_count; END IF;
  IF NOT EXISTS (SELECT 1 FROM content_access_policies WHERE resource_id = 'access-member-live' AND policy = 'members_only' AND resolution_state = 'active') THEN
    RAISE EXCEPTION 'provable membership resource was not mapped';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM content_access_policies WHERE resource_id = 'access-ambiguous-live' AND policy is null AND resolution_state = 'legacy_only') THEN
    RAISE EXCEPTION 'ambiguous resource policy did not remain legacy only';
  END IF;

  SELECT count(*) INTO v_count FROM content_entitlements
    WHERE resource_id in ('access-ticket-live', 'access-ticket-vod');
  IF v_count <> 2 THEN RAISE EXCEPTION 'exact paid_users entitlement count mismatch: %', v_count; END IF;
  IF NOT EXISTS (SELECT 1 FROM access_migration_quarantine WHERE reason = 'ambiguous_resource_policy' AND source_key = 'access-ambiguous-live') THEN
    RAISE EXCEPTION 'ambiguous resource policy quarantine missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM access_migration_quarantine WHERE reason = 'invalid_paid_user_wallet' AND source_table = 'videos') THEN
    RAISE EXCEPTION 'invalid paid user quarantine missing';
  END IF;
END
$fixture_assertions$;
ROLLBACK;
DO $rollback_assertion$ BEGIN
  IF to_regclass('public.channel_follows') IS NOT NULL THEN
    RAISE EXCEPTION 'rollback-only assertion failed: access tables persisted';
  END IF;
END $rollback_assertion$;
`;
} else {
  sql = invariantSql;
}

const result = spawnSync("psql", [databaseUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1"], {
  input: sql,
  encoding: "utf8",
  maxBuffer: 16 * 1024 * 1024,
});
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

console.log(disposable
  ? "Access migrations, retry, invariants, and rollback-only assertions passed."
  : "Access live-database invariants passed.");
