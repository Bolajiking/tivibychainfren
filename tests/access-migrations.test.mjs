import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const migrationUrl = new URL("../supabase/migrations/0031_access_domains.sql", import.meta.url);
const checkUrl = new URL("../scripts/access-migration-check.mjs", import.meta.url);

test("access migration creates separate least-privilege domains", async () => {
  const sql = await readFile(migrationUrl, "utf8");

  for (const table of [
    "channel_follows",
    "channel_access_plans",
    "channel_access_grants",
    "content_access_policies",
    "content_entitlements",
    "access_migration_quarantine",
    "access_feature_state",
  ]) {
    assert.match(sql, new RegExp(`create table if not exists ${table}`, "i"));
    assert.match(sql, new RegExp(`alter table ${table} enable row level security`, "i"));
    assert.match(sql, new RegExp(`revoke all on ${table} from public, anon, authenticated`, "i"));
    assert.match(sql, new RegExp(`grant all on ${table} to service_role`, "i"));
  }
});

test("wallets, money, plan terms, and scoped identities are constrained", async () => {
  const sql = await readFile(migrationUrl, "utf8");

  assert.match(sql, /check \(\s*creator_id = lower\(trim\(creator_id\)\)[\s\S]*?length\(trim\(creator_id\)\) > 0/i);
  assert.match(sql, /check \(\s*follower_address = lower\(trim\(follower_address\)\)[\s\S]*?length\(trim\(follower_address\)\) > 0/i);
  assert.match(sql, /check \(\s*member_address = lower\(trim\(member_address\)\)[\s\S]*?length\(trim\(member_address\)\) > 0/i);
  assert.match(sql, /check \(\s*buyer_address = lower\(trim\(buyer_address\)\)[\s\S]*?length\(trim\(buyer_address\)\) > 0/i);
  assert.match(sql, /amount_usdc_units bigint not null check \(amount_usdc_units > 0\)/i);
  assert.match(sql, /billing_kind = 'one_time'[\s\S]*duration_kind in \('permanent', 'fixed'\)[\s\S]*recurring_interval is null/i);
  assert.match(sql, /billing_kind = 'recurring'[\s\S]*duration_kind is null[\s\S]*recurring_interval in \('monthly', 'annual'\)/i);
  assert.match(sql, /unique \(creator_id, follower_address\)/i);
  assert.match(sql, /unique \(plan_id, revision\)/i);
  assert.match(sql, /unique \(creator_id, member_address\)/i);
  assert.match(sql, /unique \(resource_kind, resource_id\)/i);
  assert.match(sql, /unique \(buyer_address, resource_kind, resource_id\)/i);
  assert.match(sql, /unique \(source_payment_id\)/i);
});

test("migration backfills only proven access and quarantines ambiguity", async () => {
  const sql = await readFile(migrationUrl, "utf8");

  assert.match(sql, /insert into channel_follows[\s\S]*from subscriptions[\s\S]*where view_mode = 'free'[\s\S]*group by lower\(creator_id\), lower\(subscriber_address\)[\s\S]*on conflict do nothing/i);
  assert.match(sql, /insert into channel_access_grants[\s\S]*where s\.view_mode = 'monthly'[\s\S]*s\.expires_at is not null/i);
  assert.match(sql, /insert into content_entitlements[\s\S]*cross join lateral unnest\([sv]\.paid_users\)/i);
  assert.match(sql, /when (?:\w+\.)?view_mode = 'free' then 'public'/i);
  assert.match(sql, /when (?:\w+\.)?view_mode = 'one-time'[\s\S]*then 'one_time_only'/i);
  assert.match(sql, /one_time_price_usdc_units > 0/i);
  assert.match(sql, /ambiguous_resource_policy/i);
  assert.match(sql, /resolution_state = 'legacy_only'/i);
  assert.match(sql, /on conflict[\s\S]*do nothing/i);
  assert.doesNotMatch(sql, /delete from (subscriptions|streams|videos)|drop (table|column).*?(subscriptions|streams|videos)/i);
});

test("feature phase is explicit and retry-safe", async () => {
  const sql = await readFile(migrationUrl, "utf8");
  assert.match(sql, /phase in \('compare', 'new_reads', 'legacy_rollback_closed'\)/i);
  assert.match(sql, /values \('unified_access', 'compare'/i);
  assert.match(sql, /on conflict \(feature_key\) do nothing/i);
});

test("database checker proves migration, isolation, and rollback-only execution", async () => {
  const check = await readFile(checkUrl, "utf8");
  for (const proof of [
    "follow source count",
    "duplicate follows",
    "duplicate channel relationships",
    "duplicate source payments",
    "contradictory plan fields",
    "quarantine totals",
    "row level security",
    "store entitlement isolation",
    "legacy reader preservation",
  ]) assert.match(check, new RegExp(proof, "i"));
  assert.match(check, /ACCESS_TEST_DATABASE_CONFIRM/);
  assert.match(check, /rollback-only/);
  assert.match(check, /BEGIN;/);
  assert.match(check, /ROLLBACK;/);
  assert.match(check, /0031_access_domains\.sql/);
});
