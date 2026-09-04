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
    "livestream_access_events",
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

  for (const column of ["creator_id", "follower_address", "member_address", "buyer_address", "payout_recipient"]) {
    assert.match(sql, new RegExp(`${column} = lower\\(${column}\\)[\\s\\S]*?${column} ~ '\\^0x\\[0-9a-f\\]\\{40\\}\\$'`, "i"));
  }
  assert.match(sql, /amount_usdc_units bigint not null check \(amount_usdc_units > 0\)/i);
  assert.match(sql, /billing_kind = 'one_time'[\s\S]*duration_kind in \('permanent', 'fixed'\)[\s\S]*recurring_interval is null/i);
  assert.match(sql, /billing_kind = 'recurring'[\s\S]*duration_kind is null[\s\S]*recurring_interval in \('monthly', 'annual'\)/i);
  assert.match(sql, /unique \(creator_id, follower_address\)/i);
  assert.match(sql, /unique \(plan_id, revision\)/i);
  assert.match(sql, /create unique index[\s\S]*channel_access_grants_current_identity_idx[\s\S]*\(creator_id, member_address\)[\s\S]*where status in \('scheduled', 'active', 'grace'\)/i);
  assert.doesNotMatch(sql, /constraint channel_access_grants_identity unique \(creator_id, member_address\)/i);
  assert.match(sql, /unique \(creator_id, resource_kind, resource_id, offer_revision\)/i);
  assert.match(sql, /unique index[\s\S]*\(resource_kind, resource_id\)[\s\S]*where is_current/i);
  assert.match(sql, /unique \(buyer_address, resource_kind, resource_id\)/i);
  assert.match(sql, /unique \(source_payment_id\)/i);
  assert.match(sql, /foreign key[\s\S]*\(creator_id, resource_kind, resource_id, source_offer_revision\)[\s\S]*references content_access_policies/i);
  assert.match(sql, /livestream_event_id uuid/i);
  assert.match(sql, /create table if not exists livestream_access_events/i);
  assert.match(sql, /unique \(creator_id, resource_id\)/i);
  assert.match(sql, /foreign key[\s\S]*\(creator_id, resource_id, livestream_event_id\)[\s\S]*references livestream_access_events/i);
  assert.match(sql, /protect_livestream_access_event[\s\S]*livestream event identities are immutable/i);
  assert.match(sql, /resource_kind = 'livestream' and livestream_event_id is not null/i);
  assert.match(sql, /resource_kind = 'vod' and livestream_event_id is null/i);
  assert.match(sql, /foreign key[\s\S]*\(creator_id, resource_kind, resource_id, source_offer_revision, livestream_event_id\)[\s\S]*references content_access_policies/i);
  assert.match(sql, /content_access_policies_current_replay_lookup_idx[\s\S]*creator_id, canonical_replay_id, livestream_event_id[\s\S]*where resource_kind = 'livestream'[\s\S]*is_current[\s\S]*resolution_state = 'active'/i);
  assert.match(sql, /new\.livestream_event_id is distinct from old\.livestream_event_id/i);
  assert.match(sql, /create trigger content_access_policy_revision_immutable/i);
  assert.match(sql, /before update or delete on content_access_policies/i);
  assert.match(sql, /tg_op = 'DELETE'[\s\S]*content access policy revisions are immutable/i);
  assert.match(sql, /protect_published_channel_access_plan_revision/i);
  assert.match(sql, /old\.published_at is not null[\s\S]*channel access plan revisions are immutable/i);
});

test("migration backfills only proven access and quarantines ambiguity", async () => {
  const sql = await readFile(migrationUrl, "utf8");

  assert.match(sql, /insert into channel_follows[\s\S]*from subscriptions[\s\S]*where view_mode = 'free'[\s\S]*\^0x\[0-9a-f\]\{40\}\$[\s\S]*exists \(select 1 from creators/i);
  assert.match(sql, /insert into channel_access_grants[\s\S]*where s\.view_mode = 'monthly'[\s\S]*s\.expires_at is not null/i);
  assert.match(sql, /insert into content_entitlements[\s\S]*cross join lateral unnest\([sv]\.paid_users\)[\s\S]*\^0x\[0-9a-f\]\{40\}\$/i);
  assert.match(sql, /select lower\(trim\(paid\.wallet\)\)[\s\S]*legacy-paid-user:[\s\S]*lower\(trim\(paid\.wallet\)\)/i);
  assert.match(sql, /where paid\.wallet is not null and lower\(trim\(paid\.wallet\)\) ~ '\^0x\[0-9a-f\]\{40\}\$'/i);
  assert.match(sql, /where paid\.wallet is null or lower\(trim\(paid\.wallet\)\) !~ '\^0x\[0-9a-f\]\{40\}\$'/i);
  assert.match(sql, /select lower\(trim\(s\.creator_id\)\), lower\(trim\(s\.subscriber_address\)\)/i);
  assert.match(sql, /invalid_paid_user_wallet/i);
  assert.match(sql, /invalid_wallet_identity/i);
  assert.match(sql, /orphan_creator/i);
  assert.match(sql, /'legacy-subscription:' \|\| id::text/i);
  assert.match(sql, /legacy_tx_hash/i);
  assert.match(sql, /when (?:\w+\.)?view_mode = 'free' then 'public'/i);
  assert.match(sql, /md5\('tivi-livestream-event:'[\s\S]*playback_id[\s\S]*::uuid/i);
  assert.match(sql, /when (?:\w+\.)?view_mode = 'one-time'[\s\S]*then 'one_time_only'/i);
  assert.match(sql, /one_time_price_usdc_units > 0/i);
  assert.match(sql, /ambiguous_resource_policy/i);
  assert.match(sql, /resolution_state = 'legacy_only'/i);
  assert.match(sql, /on conflict \(creator_id, follower_address\) do nothing/i);
  assert.match(sql, /on conflict \(legacy_source_subscription_id\) do nothing/i);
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
    "provable grant source count",
    "ambiguous subscription quarantine count",
    "superseded legacy grant quarantine count",
    "source payment collision parity",
    "invalid wallet quarantine count",
    "resource creator quarantine parity",
    "duplicate follows",
    "duplicate channel relationships",
    "duplicate source payments",
    "contradictory plan fields",
    "quarantine totals",
    "row level security",
    "store entitlement isolation",
    "legacy reader preservation",
    "constraint definition",
    "livestream event identity",
    "later event revision",
    "current replay lookup index",
  ]) assert.match(check, new RegExp(proof, "i"));
  assert.match(check, /pg_constraint/i);
  assert.match(check, /pg_get_constraintdef/i);
  assert.match(check, /pg_namespace/i);
  assert.match(check, /conrelid[\s\S]*rel\.oid/i);
  assert.match(check, /nspname = 'public'/i);
  assert.match(check, /required_definition\(table_name, name, expected_fragment\)[\s\S]*c\.conrelid = rel\.oid[\s\S]*pg_get_constraintdef\(c\.oid\)/i);
  assert.match(check, /\('channel_follows', 'channel_follows_creator_wallet', '\^0x\[0-9a-f\]\{40\}\$'\)/i);
  assert.match(check, /wrong-table constraint-name fixture/i);
  const definitionProof = check.slice(
    check.indexOf("required_definition(table_name, name, expected_fragment)"),
    check.indexOf("content_access_policies_current_idx"),
  );
  assert.doesNotMatch(definitionProof, /rel\.relname in\s*\(/i);
  assert.match(check, /content_access_policies_current_idx[\s\S]*indrelid[\s\S]*content_access_policies[\s\S]*indisunique[\s\S]*indpred/i);
  assert.match(check, /published plan revision immutability fixture/i);
  assert.match(check, /acl\.grantee = 0[\s\S]*PUBLIC/i);
  assert.match(check, /phase[\s\S]*in \('compare', 'new_reads', 'legacy_rollback_closed'\)/i);
  const liveInvariant = check.slice(check.indexOf("const invariantSql"), check.indexOf("let sql;"));
  assert.doesNotMatch(liveInvariant, /access_feature_state[^;]*<> 'compare'/i);
  assert.match(check, /fixture[\s\S]*phase[\s\S]*<> 'compare'/i);
  assert.match(check, /ACCESS_TEST_DATABASE_CONFIRM/);
  assert.match(check, /rollback-only/);
  assert.match(check, /BEGIN;/);
  assert.match(check, /ROLLBACK;/);
  assert.match(check, /0031_access_domains\.sql/);
});
