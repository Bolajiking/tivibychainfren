#!/usr/bin/env node
/**
 * Unified-access migration verifier.
 *
 * Disposable mode applies every application migration through 0038 twice in a
 * rollback-only transaction and verifies representative legacy backfills.
 * Live mode is read-only and checks invariants against an already migrated DB.
 */
import { readFile, readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";

const migrationsDir = new URL("../supabase/migrations/", import.meta.url);
const files = (await readdir(migrationsDir))
  .filter((name) => /^\d{4}_.+\.sql$/.test(name) && name <= "0038_physical_checkout.sql")
  .filter((name) => name !== "0009_channel_art_bucket.sql")
  .sort();

if (!files.includes("0031_access_domains.sql") || !files.includes("0032_access_settlement.sql") || !files.includes("0033_recurring_access.sql") || !files.includes("0034_store_scope_cleanup.sql") || !files.includes("0035_release_blockers.sql") || !files.includes("0036_release_blocker_followups.sql") || !files.includes("0038_physical_checkout.sql")) {
  throw new Error("access migrations through 0038 are missing");
}

const databaseUrl = process.env.ACCESS_TEST_DATABASE_URL || process.env.ACCESS_DATABASE_URL;
const disposable = Boolean(process.env.ACCESS_TEST_DATABASE_URL);
if (!databaseUrl) {
  if (process.env.REQUIRE_ACCESS_DATABASE_CHECK === "1") {
    throw new Error("Access database check is required but ACCESS_TEST_DATABASE_URL or ACCESS_DATABASE_URL is missing.");
  }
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
  v_phase text;
BEGIN
  -- follow source count: every valid, non-orphan legacy free pair maps.
  SELECT count(*) INTO v_count FROM (
    SELECT lower(trim(s.creator_id)), lower(trim(s.subscriber_address))
    FROM subscriptions s
    WHERE s.view_mode = 'free'
      AND lower(trim(s.creator_id)) ~ '^0x[0-9a-f]{40}$'
      AND lower(trim(s.subscriber_address)) ~ '^0x[0-9a-f]{40}$'
      AND EXISTS (SELECT 1 FROM creators c WHERE c.creator_id = lower(trim(s.creator_id))
        AND c.creator_id = lower(c.creator_id) AND c.creator_id ~ '^0x[0-9a-f]{40}$')
    GROUP BY lower(trim(s.creator_id)), lower(trim(s.subscriber_address))
    EXCEPT
    SELECT creator_id, follower_address FROM channel_follows
  ) missing_follows;
  IF v_count <> 0 THEN RAISE EXCEPTION 'follow source count mismatch: %', v_count; END IF;

  SELECT count(*) INTO v_count FROM (
    SELECT creator_id, follower_address FROM channel_follows
    GROUP BY creator_id, follower_address HAVING count(*) > 1
  ) duplicate_follows;
  IF v_count <> 0 THEN RAISE EXCEPTION 'duplicate follows: %', v_count; END IF;

  SELECT count(*) INTO v_count FROM (
    SELECT creator_id, member_address FROM channel_access_grants
    WHERE status in ('scheduled', 'active', 'grace')
    GROUP BY creator_id, member_address HAVING count(*) > 1
  ) duplicate_channel_relationships;
  IF v_count <> 0 THEN RAISE EXCEPTION 'duplicate channel relationships: %', v_count; END IF;

  -- provable grant source count: every winning fixed legacy term maps by source id.
  WITH ranked AS (
    SELECT s.id, row_number() over (
      PARTITION BY lower(trim(s.creator_id)), lower(trim(s.subscriber_address))
      ORDER BY s.expires_at desc, s.subscribed_at desc, s.id desc
    ) relationship_rank
    FROM subscriptions s
    WHERE s.view_mode = 'monthly' AND s.amount > 0
      AND s.expires_at IS NOT NULL AND s.expires_at > s.subscribed_at
      AND lower(trim(s.creator_id)) ~ '^0x[0-9a-f]{40}$'
      AND lower(trim(s.subscriber_address)) ~ '^0x[0-9a-f]{40}$'
      AND EXISTS (SELECT 1 FROM creators c WHERE c.creator_id = lower(trim(s.creator_id))
        AND c.creator_id = lower(c.creator_id) AND c.creator_id ~ '^0x[0-9a-f]{40}$')
  )
  SELECT count(*) INTO v_count FROM (
    SELECT id FROM ranked WHERE relationship_rank = 1
    EXCEPT SELECT legacy_source_subscription_id FROM channel_access_grants
      WHERE legacy_source_subscription_id IS NOT NULL
  ) missing_grants;
  IF v_count <> 0 THEN RAISE EXCEPTION 'provable grant source count mismatch: %', v_count; END IF;

  WITH ranked AS (
    SELECT s.id, row_number() over (
      PARTITION BY lower(trim(s.creator_id)), lower(trim(s.subscriber_address))
      ORDER BY s.expires_at desc, s.subscribed_at desc, s.id desc
    ) relationship_rank
    FROM subscriptions s
    WHERE s.view_mode = 'monthly' AND s.amount > 0
      AND s.expires_at IS NOT NULL AND s.expires_at > s.subscribed_at
      AND lower(trim(s.creator_id)) ~ '^0x[0-9a-f]{40}$'
      AND lower(trim(s.subscriber_address)) ~ '^0x[0-9a-f]{40}$'
      AND EXISTS (SELECT 1 FROM creators c WHERE c.creator_id = lower(trim(s.creator_id))
        AND c.creator_id = lower(c.creator_id) AND c.creator_id ~ '^0x[0-9a-f]{40}$')
  )
  SELECT count(*) INTO v_count FROM (
    SELECT legacy_source_subscription_id FROM channel_access_grants
      WHERE legacy_source_subscription_id IS NOT NULL
    EXCEPT SELECT id FROM ranked WHERE relationship_rank = 1
  ) extra_grants;
  IF v_count <> 0 THEN RAISE EXCEPTION 'provable grant target count mismatch: %', v_count; END IF;

  -- superseded legacy grant quarantine count: non-winning valid rows are visible.
  WITH ranked AS (
    SELECT s.id, row_number() over (
      PARTITION BY lower(trim(s.creator_id)), lower(trim(s.subscriber_address))
      ORDER BY s.expires_at desc nulls last, s.subscribed_at desc, s.id desc
    ) relationship_rank
    FROM subscriptions s
    WHERE s.view_mode = 'monthly' AND s.amount > 0
      AND s.expires_at IS NOT NULL AND s.expires_at > s.subscribed_at
      AND lower(trim(s.creator_id)) ~ '^0x[0-9a-f]{40}$'
      AND lower(trim(s.subscriber_address)) ~ '^0x[0-9a-f]{40}$'
      AND EXISTS (SELECT 1 FROM creators c WHERE c.creator_id = lower(trim(s.creator_id))
        AND c.creator_id = lower(c.creator_id) AND c.creator_id ~ '^0x[0-9a-f]{40}$')
  )
  SELECT count(*) INTO v_count FROM ranked r
  LEFT JOIN access_migration_quarantine q ON q.source_table = 'subscriptions'
    AND q.source_key = r.id::text AND q.reason = 'superseded_legacy_channel_grant'
  WHERE r.relationship_rank > 1 AND q.id IS NULL;
  IF v_count <> 0 THEN RAISE EXCEPTION 'superseded legacy grant quarantine count mismatch: %', v_count; END IF;

  -- Source payment collision parity: duplicate legacy hashes cannot collapse grants.
  WITH duplicate_hashes AS (
    SELECT lower(tx_hash) tx_hash FROM subscriptions
    WHERE tx_hash IS NOT NULL AND view_mode = 'monthly'
    GROUP BY lower(tx_hash) HAVING count(*) > 1
  )
  SELECT count(*) INTO v_count
  FROM channel_access_grants g
  JOIN subscriptions s ON s.id = g.legacy_source_subscription_id
  JOIN duplicate_hashes d ON d.tx_hash = lower(s.tx_hash)
  WHERE g.source_payment_id <> 'legacy-subscription:' || s.id::text
     OR g.legacy_tx_hash IS DISTINCT FROM lower(s.tx_hash);
  IF v_count <> 0 THEN RAISE EXCEPTION 'source payment collision parity mismatch: %', v_count; END IF;

  SELECT count(*) INTO v_count FROM (
    SELECT source_payment_id FROM channel_access_grants GROUP BY source_payment_id HAVING count(*) > 1
    UNION ALL
    SELECT source_payment_id FROM content_entitlements GROUP BY source_payment_id HAVING count(*) > 1
  ) duplicate_source_payments;
  IF v_count <> 0 THEN RAISE EXCEPTION 'duplicate source payments: %', v_count; END IF;

  SELECT count(*) INTO v_count FROM (
    SELECT 'livestream'::text resource_kind, s.playback_id resource_id, lower(trim(p.wallet)) buyer_address
    FROM streams s CROSS JOIN LATERAL unnest(s.paid_users) p(wallet)
    JOIN content_access_policies policy ON policy.creator_id = lower(trim(s.creator_id))
      AND policy.resource_kind = 'livestream' AND policy.resource_id = s.playback_id
      AND policy.offer_revision = 1
    WHERE p.wallet is not null AND lower(trim(p.wallet)) ~ '^0x[0-9a-f]{40}$'
    UNION
    SELECT 'vod', v.playback_id, lower(trim(p.wallet))
    FROM videos v CROSS JOIN LATERAL unnest(v.paid_users) p(wallet)
    JOIN content_access_policies policy ON policy.creator_id = lower(trim(v.creator_id))
      AND policy.resource_kind = 'vod' AND policy.resource_id = v.playback_id
      AND policy.offer_revision = 1
    WHERE p.wallet is not null AND lower(trim(p.wallet)) ~ '^0x[0-9a-f]{40}$'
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
      JOIN content_access_policies policy ON policy.creator_id = lower(trim(s.creator_id))
        AND policy.resource_kind = 'livestream' AND policy.resource_id = s.playback_id
        AND policy.offer_revision = 1
      WHERE p.wallet is not null AND lower(trim(p.wallet)) ~ '^0x[0-9a-f]{40}$'
      UNION
      SELECT 'vod', v.playback_id, lower(trim(p.wallet))
      FROM videos v CROSS JOIN LATERAL unnest(v.paid_users) p(wallet)
      JOIN content_access_policies policy ON policy.creator_id = lower(trim(v.creator_id))
        AND policy.resource_kind = 'vod' AND policy.resource_id = v.playback_id
        AND policy.offer_revision = 1
      WHERE p.wallet is not null AND lower(trim(p.wallet)) ~ '^0x[0-9a-f]{40}$'
    )
  ) extra_content_entitlements;
  IF v_count <> 0 THEN RAISE EXCEPTION 'paid_users entitlement target count mismatch: %', v_count; END IF;

  SELECT count(*) INTO v_count FROM (
    SELECT 'livestream'::text resource_kind, s.playback_id resource_id
    FROM streams s JOIN creators c ON c.creator_id = lower(trim(s.creator_id))
    WHERE lower(trim(s.creator_id)) ~ '^0x[0-9a-f]{40}$'
      AND c.creator_id = lower(c.creator_id) AND c.creator_id ~ '^0x[0-9a-f]{40}$'
    UNION ALL
    SELECT 'vod', v.playback_id FROM videos v JOIN creators c ON c.creator_id = lower(trim(v.creator_id))
    WHERE lower(trim(v.creator_id)) ~ '^0x[0-9a-f]{40}$'
      AND c.creator_id = lower(c.creator_id) AND c.creator_id ~ '^0x[0-9a-f]{40}$'
    EXCEPT SELECT resource_kind, resource_id FROM content_access_policies WHERE is_current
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
    SELECT creator_id FROM channel_follows WHERE creator_id !~ '^0x[0-9a-f]{40}$'
    UNION ALL SELECT follower_address FROM channel_follows WHERE follower_address !~ '^0x[0-9a-f]{40}$'
    UNION ALL SELECT creator_id FROM channel_access_plans WHERE creator_id !~ '^0x[0-9a-f]{40}$'
    UNION ALL SELECT payout_recipient FROM channel_access_plans WHERE payout_recipient !~ '^0x[0-9a-f]{40}$'
    UNION ALL SELECT creator_id FROM channel_access_grants WHERE creator_id !~ '^0x[0-9a-f]{40}$'
    UNION ALL SELECT member_address FROM channel_access_grants WHERE member_address !~ '^0x[0-9a-f]{40}$'
    UNION ALL SELECT creator_id FROM content_access_policies WHERE creator_id !~ '^0x[0-9a-f]{40}$'
    UNION ALL SELECT buyer_address FROM content_entitlements WHERE buyer_address !~ '^0x[0-9a-f]{40}$'
  ) noncanonical_wallets;
  IF v_count <> 0 THEN RAISE EXCEPTION 'normalized wallet invariant failed: %', v_count; END IF;

  -- Livestream event identity is mandatory and immutable across every policy
  -- revision and ticket; VOD rows can never carry an event identity.
  SELECT count(*) INTO v_count FROM (
    SELECT id FROM content_access_policies
    WHERE (resource_kind = 'livestream' AND livestream_event_id IS NULL)
       OR (resource_kind = 'vod' AND livestream_event_id IS NOT NULL)
    UNION ALL
    SELECT p.id FROM content_access_policies p
    LEFT JOIN livestream_access_events event
      ON event.creator_id = p.creator_id
      AND event.resource_id = p.resource_id
      AND event.id = p.livestream_event_id
    WHERE p.resource_kind = 'livestream' AND event.id IS NULL
    UNION ALL
    SELECT id FROM content_entitlements
    WHERE (resource_kind = 'livestream' AND livestream_event_id IS NULL)
       OR (resource_kind = 'vod' AND livestream_event_id IS NOT NULL)
    UNION ALL
    SELECT e.id
    FROM content_entitlements e
    LEFT JOIN content_access_policies p
      ON p.creator_id = e.creator_id
      AND p.resource_kind = e.resource_kind
      AND p.resource_id = e.resource_id
      AND p.offer_revision = e.source_offer_revision
      AND p.livestream_event_id = e.livestream_event_id
    WHERE e.resource_kind = 'livestream' AND p.id IS NULL
  ) invalid_livestream_event_identity;
  IF v_count <> 0 THEN RAISE EXCEPTION 'livestream event identity mismatch: %', v_count; END IF;

  SELECT count(*) INTO v_count
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = any(array[
      'channel_follows', 'channel_access_plans', 'channel_access_grants',
      'creator_payout_settings',
      'livestream_access_events', 'content_access_policies', 'content_entitlements',
      'content_replay_replacement_audit',
      'access_migration_quarantine', 'access_feature_state',
      'recurring_payment_agreements', 'recurring_renewal_attempts'
    ]) AND NOT c.relrowsecurity;
  IF v_count <> 0 THEN RAISE EXCEPTION 'row level security missing: %', v_count; END IF;

  SELECT count(*) INTO v_count
  FROM pg_class rel
  JOIN pg_namespace ns ON ns.oid = rel.relnamespace
  CROSS JOIN LATERAL aclexplode(coalesce(rel.relacl, acldefault('r', rel.relowner))) acl
  WHERE ns.nspname = 'public'
    AND rel.relname = any(array[
      'channel_follows', 'channel_access_plans', 'channel_access_grants',
      'creator_payout_settings',
      'livestream_access_events', 'content_access_policies', 'content_entitlements',
      'content_replay_replacement_audit',
      'access_migration_quarantine', 'access_feature_state',
      'recurring_payment_agreements', 'recurring_renewal_attempts'
    ])
    AND (acl.grantee = 0 -- PUBLIC pseudo-role
      OR pg_get_userbyid(acl.grantee) in ('anon', 'authenticated'))
    AND acl.privilege_type in ('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE');
  IF v_count <> 0 THEN RAISE EXCEPTION 'direct client access privilege remains: %', v_count; END IF;

  SELECT count(*) INTO v_count
  FROM pg_proc proc
  JOIN pg_namespace ns ON ns.oid = proc.pronamespace
  CROSS JOIN LATERAL aclexplode(coalesce(proc.proacl, acldefault('f', proc.proowner))) acl
  WHERE ns.nspname = 'public'
    AND proc.proname = any(array[
      'follow_channel', 'get_channel_audience_counts', 'get_followed_channel_summaries',
      'publish_channel_access_plan', 'archive_channel_access_plan',
      'archive_all_channel_access_plans', 'get_channel_access_plans',
      'change_creator_payout_recipient', 'get_creator_payout_recipient',
      'ensure_content_access_policy', 'initialize_content_access_policy',
      'publish_content_access_policy', 'get_content_access_policy',
      'replace_content_canonical_replay'
      , 'reserve_access_payment_intent', 'confirm_access_payment',
      'settle_channel_access_intent', 'settle_content_access_intent',
      'mark_access_payment_provisioned', 'mark_access_payment_provision_failure',
      'reject_access_payment_evidence', 'claim_pending_access_payments',
      'access_settlement_integrity_version', 'reserve_recurring_agreement',
      'activate_recurring_agreement', 'claim_due_recurring_agreements',
      'begin_recurring_renewal_attempt', 'mark_recurring_charge_submitted',
      'mark_recurring_charge_started', 'write_stream_with_policy',
      'write_video_with_policy', 'create_video_with_policy',
      'settle_recurring_renewal', 'fail_recurring_renewal',
      'disable_recurring_agreement', 'confirm_recurring_revocation',
      'claim_pending_recurring_revocations', 'request_channel_plan_transition',
      'get_channel_viewer_access', 'retire_recurring_plan_revision',
      'recurring_access_integrity_version', 'release_blocker_integrity_version',
      'physical_units_held', 'physical_checkout_integrity_version'
    ])
    AND (acl.grantee = 0 OR pg_get_userbyid(acl.grantee) in ('anon', 'authenticated'))
    AND acl.privilege_type = 'EXECUTE';
  IF v_count <> 0 THEN RAISE EXCEPTION 'direct client function execution privilege remains: %', v_count; END IF;

  SELECT count(*) INTO v_count FROM unnest(array[
    'channel_access_plans_creator_idx', 'channel_access_plans_one_active_revision_idx', 'channel_access_grants_member_idx',
    'channel_access_grants_current_identity_idx', 'channel_access_grants_plan_idx', 'content_access_policies_creator_idx',
    'content_access_policies_current_idx', 'content_access_policies_current_replay_lookup_idx',
    'content_entitlements_policy_revision_idx',
    'content_entitlements_creator_idx', 'content_entitlements_resource_idx',
    'content_replay_replacement_audit_creator_idx',
    'access_migration_quarantine_status_idx', 'payment_intents_pending_access_idx',
    'payment_intents_confirmed_tx_idx', 'recurring_agreements_current_identity_idx',
    'recurring_agreements_due_idx', 'recurring_agreements_privy_idx',
    'recurring_renewal_attempts_period_key', 'recurring_renewal_attempts_tx_hash'
  ]) expected_index(name)
  WHERE to_regclass('public.' || expected_index.name) is null;
  IF v_count <> 0 THEN RAISE EXCEPTION 'access read/RLS indexes missing: %', v_count; END IF;

  -- Constraint definition checks query the catalogs, not just current rows.
  SELECT count(*) INTO v_count FROM (VALUES
    ('channel_follows', 'channel_follows_creator_wallet', 'c'),
    ('channel_follows', 'channel_follows_follower_wallet', 'c'),
    ('channel_follows', 'channel_follows_identity', 'u'),
    ('channel_access_plans', 'channel_access_plans_creator_wallet', 'c'),
    ('channel_access_plans', 'channel_access_plans_recipient_wallet', 'c'),
    ('channel_access_plans', 'channel_access_plans_terms', 'c'),
    ('channel_access_plans', 'channel_access_plans_identity', 'u'),
    ('creator_payout_settings', 'creator_payout_settings_creator_wallet', 'c'),
    ('creator_payout_settings', 'creator_payout_settings_recipient_wallet', 'c'),
    ('channel_access_grants', 'channel_access_grants_creator_wallet', 'c'),
    ('channel_access_grants', 'channel_access_grants_member_wallet', 'c'),
    ('channel_access_grants', 'channel_access_grants_source', 'c'),
    ('channel_access_grants', 'channel_access_grants_term', 'c'),
    ('channel_access_grants', 'channel_access_grants_source_payment', 'u'),
    ('channel_access_grants', 'channel_access_grants_plan_revision', 'f'),
    ('livestream_access_events', 'livestream_access_events_creator_wallet', 'c'),
    ('livestream_access_events', 'livestream_access_events_resource', 'u'),
    ('livestream_access_events', 'livestream_access_events_reference', 'u'),
    ('content_access_policies', 'content_access_policies_creator_wallet', 'c'),
    ('content_access_policies', 'content_access_policies_offer', 'c'),
    ('content_access_policies', 'content_access_policies_identity', 'u'),
    ('content_access_policies', 'content_access_policies_event_revision', 'u'),
    ('content_access_policies', 'content_access_policies_livestream_event', 'f'),
    ('content_entitlements', 'content_entitlements_buyer_wallet', 'c'),
    ('content_entitlements', 'content_entitlements_creator_wallet', 'c'),
    ('content_entitlements', 'content_entitlements_event_scope', 'c'),
    ('content_entitlements', 'content_entitlements_identity', 'u'),
    ('content_entitlements', 'content_entitlements_source_payment', 'u'),
    ('content_entitlements', 'content_entitlements_policy_revision', 'f'),
    ('content_entitlements', 'content_entitlements_livestream_event', 'f'),
    ('content_replay_replacement_audit', 'content_replay_replacement_audit_creator_wallet', 'c'),
    ('content_replay_replacement_audit', 'content_replay_replacement_audit_event_scope', 'f'),
    ('content_replay_replacement_audit', 'content_replay_replacement_audit_identity', 'u'),
    ('payment_intents', 'payment_intents_subject_kind_check', 'c'),
    ('payment_intents', 'payment_intents_subject_resource_kind_check', 'c'),
    ('payment_intents', 'payment_intents_provisioning_state_check', 'c'),
    ('payment_intents', 'payment_intents_subject_scope_check', 'c'),
    ('payment_intents', 'payment_intents_confirmed_evidence_check', 'c'),
    ('recurring_payment_agreements', 'recurring_agreement_creator_wallet', 'c'),
    ('recurring_payment_agreements', 'recurring_agreement_member_wallet', 'c'),
    ('recurring_payment_agreements', 'recurring_agreement_payer_wallet', 'c'),
    ('recurring_payment_agreements', 'recurring_agreement_recipient_wallet', 'c'),
    ('recurring_payment_agreements', 'recurring_agreement_spender_wallet', 'c'),
    ('recurring_payment_agreements', 'recurring_agreement_token_wallet', 'c'),
    ('recurring_payment_agreements', 'recurring_agreement_permission_hash', 'c'),
    ('recurring_payment_agreements', 'recurring_agreement_revocation_hash', 'c'),
    ('recurring_payment_agreements', 'recurring_agreement_authorization_bound', 'c'),
    ('recurring_payment_agreements', 'recurring_agreement_plan_revision', 'f'),
    ('recurring_renewal_attempts', 'recurring_renewal_attempts_period', 'c'),
    ('recurring_renewal_attempts', 'recurring_renewal_attempts_period_key', 'u'),
    ('recurring_renewal_attempts', 'recurring_renewal_attempts_tx_hash', 'c')
  ) required(table_name, name, kind)
  LEFT JOIN pg_namespace ns ON ns.nspname = 'public'
  LEFT JOIN pg_class rel ON rel.relnamespace = ns.oid AND rel.relname = required.table_name
  LEFT JOIN pg_constraint c ON c.conrelid = rel.oid
    AND c.conname = required.name AND c.contype::text = required.kind
  WHERE c.oid IS NULL;
  IF v_count <> 0 THEN RAISE EXCEPTION 'constraint definition missing or wrong type: %', v_count; END IF;

  SELECT count(*) INTO v_count FROM (VALUES
    ('channel_follows', 'channel_follows_creator_wallet', '^0x[0-9a-f]{40}$'),
    ('channel_follows', 'channel_follows_follower_wallet', '^0x[0-9a-f]{40}$'),
    ('channel_access_plans', 'channel_access_plans_creator_wallet', '^0x[0-9a-f]{40}$'),
    ('channel_access_plans', 'channel_access_plans_recipient_wallet', '^0x[0-9a-f]{40}$'),
    ('channel_access_grants', 'channel_access_grants_creator_wallet', '^0x[0-9a-f]{40}$'),
    ('channel_access_grants', 'channel_access_grants_member_wallet', '^0x[0-9a-f]{40}$'),
    ('content_access_policies', 'content_access_policies_creator_wallet', '^0x[0-9a-f]{40}$'),
    ('content_access_policies', 'content_access_policies_identity',
      'UNIQUE (creator_id, resource_kind, resource_id, offer_revision)'),
    ('content_access_policies', 'content_access_policies_livestream_event',
      'FOREIGN KEY (creator_id, resource_id, livestream_event_id)'),
    ('content_entitlements', 'content_entitlements_buyer_wallet', '^0x[0-9a-f]{40}$'),
    ('content_entitlements', 'content_entitlements_creator_wallet', '^0x[0-9a-f]{40}$'),
    ('content_entitlements', 'content_entitlements_policy_revision',
      'FOREIGN KEY (creator_id, resource_kind, resource_id, source_offer_revision)'),
    ('content_entitlements', 'content_entitlements_livestream_event',
      'FOREIGN KEY (creator_id, resource_kind, resource_id, source_offer_revision, livestream_event_id)')
  ) required_definition(table_name, name, expected_fragment)
  LEFT JOIN pg_namespace ns ON ns.nspname = 'public'
  LEFT JOIN pg_class rel ON rel.relnamespace = ns.oid
    AND rel.relname = required_definition.table_name
  LEFT JOIN pg_constraint c ON c.conrelid = rel.oid
    AND c.conname = required_definition.name
  WHERE c.oid IS NULL
    OR position(required_definition.expected_fragment in pg_get_constraintdef(c.oid)) = 0;
  IF v_count <> 0 THEN RAISE EXCEPTION 'constraint definition does not enforce exact scope: %', v_count; END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class idx ON idx.oid = i.indexrelid
    WHERE idx.relname = 'channel_access_plans_one_active_revision_idx'
      AND i.indisunique
      AND i.indpred is not null
      AND position('status' in pg_get_expr(i.indpred, i.indrelid)) > 0
      AND position('active' in pg_get_expr(i.indpred, i.indrelid)) > 0
      AND (SELECT array_agg(a.attname::text ORDER BY keys.ordinality)
           FROM unnest(i.indkey) WITH ORDINALITY keys(attnum, ordinality)
           JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = keys.attnum
           WHERE keys.attnum > 0) = ARRAY['creator_id', 'plan_id']::text[]
  ) THEN
    RAISE EXCEPTION 'single active plan revision index definition mismatch';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class idx ON idx.oid = i.indexrelid
    JOIN pg_namespace idx_ns ON idx_ns.oid = idx.relnamespace
    JOIN pg_class rel ON rel.oid = i.indrelid
    JOIN pg_namespace rel_ns ON rel_ns.oid = rel.relnamespace
    WHERE idx_ns.nspname = 'public'
      AND idx.relname = 'content_access_policies_current_idx'
      AND rel_ns.nspname = 'public'
      AND rel.relname = 'content_access_policies'
      AND i.indisunique
      AND i.indpred is not null
      AND pg_get_expr(i.indpred, i.indrelid) = 'is_current'
      AND (SELECT array_agg(a.attname::text ORDER BY keys.ordinality)
           FROM unnest(i.indkey) WITH ORDINALITY keys(attnum, ordinality)
           JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = keys.attnum
           WHERE keys.attnum > 0) = ARRAY['resource_kind', 'resource_id']::text[]
  ) THEN
    RAISE EXCEPTION 'constraint definition missing one current policy revision';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class idx ON idx.oid = i.indexrelid
    JOIN pg_namespace idx_ns ON idx_ns.oid = idx.relnamespace
    JOIN pg_class rel ON rel.oid = i.indrelid
    JOIN pg_namespace rel_ns ON rel_ns.oid = rel.relnamespace
    WHERE idx_ns.nspname = 'public'
      AND idx.relname = 'channel_access_grants_current_identity_idx'
      AND rel_ns.nspname = 'public'
      AND rel.relname = 'channel_access_grants'
      AND i.indisunique
      AND i.indpred is not null
      AND position('status' in pg_get_expr(i.indpred, i.indrelid)) > 0
      AND position('scheduled' in pg_get_expr(i.indpred, i.indrelid)) > 0
      AND position('active' in pg_get_expr(i.indpred, i.indrelid)) > 0
      AND position('grace' in pg_get_expr(i.indpred, i.indrelid)) > 0
      AND (SELECT array_agg(a.attname::text ORDER BY keys.ordinality)
           FROM unnest(i.indkey) WITH ORDINALITY keys(attnum, ordinality)
           JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = keys.attnum
           WHERE keys.attnum > 0) = ARRAY['creator_id', 'member_address']::text[]
  ) THEN
    RAISE EXCEPTION 'constraint definition missing one current channel relationship';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class idx ON idx.oid = i.indexrelid
    JOIN pg_namespace idx_ns ON idx_ns.oid = idx.relnamespace
    JOIN pg_class rel ON rel.oid = i.indrelid
    JOIN pg_namespace rel_ns ON rel_ns.oid = rel.relnamespace
    WHERE idx_ns.nspname = 'public'
      AND idx.relname = 'content_access_policies_current_replay_lookup_idx'
      AND rel_ns.nspname = 'public'
      AND rel.relname = 'content_access_policies'
      AND i.indpred is not null
      AND position('resource_kind' in pg_get_expr(i.indpred, i.indrelid)) > 0
      AND position('livestream' in pg_get_expr(i.indpred, i.indrelid)) > 0
      AND position('is_current' in pg_get_expr(i.indpred, i.indrelid)) > 0
      AND position('resolution_state' in pg_get_expr(i.indpred, i.indrelid)) > 0
      AND position('active' in pg_get_expr(i.indpred, i.indrelid)) > 0
      AND position('canonical_replay_id IS NOT NULL' in pg_get_expr(i.indpred, i.indrelid)) > 0
      AND (SELECT array_agg(a.attname::text ORDER BY keys.ordinality)
           FROM unnest(i.indkey) WITH ORDINALITY keys(attnum, ordinality)
           JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = keys.attnum
           WHERE keys.attnum > 0) = ARRAY['creator_id', 'canonical_replay_id', 'livestream_event_id']::text[]
  ) THEN
    RAISE EXCEPTION 'current replay lookup index definition mismatch';
  END IF;

  -- Store entitlement isolation: content authorization has no Store identity or FK.
  SELECT count(*) INTO v_count
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name in ('channel_access_grants', 'livestream_access_events', 'content_access_policies', 'content_entitlements', 'content_replay_replacement_audit')
    AND column_name in ('product_id', 'order_id', 'commerce_entitlement_id');
  IF v_count <> 0 THEN RAISE EXCEPTION 'store entitlement isolation violated by columns: %', v_count; END IF;

  SELECT count(*) INTO v_count
  FROM pg_constraint c
  WHERE c.contype = 'f'
    AND c.conrelid in ('channel_access_grants'::regclass, 'livestream_access_events'::regclass,
      'content_access_policies'::regclass, 'content_entitlements'::regclass,
      'content_replay_replacement_audit'::regclass)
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

  IF (SELECT count(*) FROM access_feature_state WHERE feature_key = 'unified_access'
      AND phase in ('compare', 'new_reads', 'legacy_rollback_closed')) <> 1 THEN
    RAISE EXCEPTION 'unexpected access feature phase';
  END IF;
  IF access_settlement_integrity_version() <> 32 THEN
    RAISE EXCEPTION 'access settlement integrity version mismatch';
  END IF;
  IF recurring_access_integrity_version() <> 33 THEN
    RAISE EXCEPTION 'recurring access integrity version mismatch';
  END IF;
  IF release_blocker_integrity_version() <> 36 THEN
    RAISE EXCEPTION 'release blocker integrity version mismatch';
  END IF;

  -- Resource creator quarantine parity: every resource excluded because its
  -- creator is malformed or absent has the exact review record it requires.
  WITH resource_sources AS (
    SELECT 'streams'::text source_table, s.playback_id source_key,
      lower(trim(s.creator_id)) normalized_creator
    FROM streams s
    UNION ALL
    SELECT 'videos', v.playback_id, lower(trim(v.creator_id))
    FROM videos v
  ), expected AS (
    SELECT r.*,
      case when coalesce(r.normalized_creator, '') !~ '^0x[0-9a-f]{40}$'
        then 'invalid_wallet_identity' else 'orphan_creator' end reason
    FROM resource_sources r
    WHERE coalesce(r.normalized_creator, '') !~ '^0x[0-9a-f]{40}$'
      OR NOT EXISTS (
        SELECT 1 FROM creators c
        WHERE c.creator_id = r.normalized_creator
          AND c.creator_id = lower(c.creator_id)
          AND c.creator_id ~ '^0x[0-9a-f]{40}$'
      )
  )
  SELECT count(*) INTO v_count
  FROM expected e
  LEFT JOIN access_migration_quarantine q
    ON q.source_table = e.source_table
    AND q.source_key = e.source_key
    AND q.reason = e.reason
  WHERE q.id is null;
  IF v_count <> 0 THEN RAISE EXCEPTION 'resource creator quarantine parity mismatch: %', v_count; END IF;

  SELECT count(*) INTO v_count
  FROM content_access_policies p
  LEFT JOIN access_migration_quarantine q
    ON q.reason = 'ambiguous_resource_policy'
    AND q.source_table = case when p.resource_kind = 'livestream' then 'streams' else 'videos' end
    AND q.source_key = p.resource_id
  WHERE p.resolution_state = 'legacy_only' AND q.id is null;
  IF v_count <> 0 THEN RAISE EXCEPTION 'quarantine totals missing ambiguous resource policies: %', v_count; END IF;

  -- ambiguous subscription quarantine count: every otherwise-valid non-free
  -- source without a provable fixed term is represented exactly once.
  SELECT count(*) INTO v_count FROM subscriptions s
  LEFT JOIN access_migration_quarantine q ON q.source_table = 'subscriptions'
    AND q.source_key = s.id::text AND q.reason = 'ambiguous_legacy_subscription'
  WHERE s.view_mode <> 'free'
    AND lower(trim(s.creator_id)) ~ '^0x[0-9a-f]{40}$'
    AND lower(trim(s.subscriber_address)) ~ '^0x[0-9a-f]{40}$'
    AND EXISTS (SELECT 1 FROM creators c WHERE c.creator_id = lower(trim(s.creator_id))
      AND c.creator_id = lower(c.creator_id) AND c.creator_id ~ '^0x[0-9a-f]{40}$')
    AND NOT (s.view_mode = 'monthly' AND s.amount > 0 AND s.expires_at IS NOT NULL
      AND s.expires_at > s.subscribed_at)
    AND q.id IS NULL;
  IF v_count <> 0 THEN RAISE EXCEPTION 'ambiguous subscription quarantine count mismatch: %', v_count; END IF;

  -- invalid wallet quarantine count covers malformed subscription identities.
  SELECT count(*) INTO v_count FROM subscriptions s
  LEFT JOIN access_migration_quarantine q ON q.source_table = 'subscriptions'
    AND q.source_key = s.id::text AND q.reason = 'invalid_wallet_identity'
  WHERE (lower(trim(s.creator_id)) !~ '^0x[0-9a-f]{40}$'
      OR lower(trim(s.subscriber_address)) !~ '^0x[0-9a-f]{40}$') AND q.id IS NULL;
  IF v_count <> 0 THEN RAISE EXCEPTION 'invalid wallet quarantine count mismatch: %', v_count; END IF;

  SELECT count(*) INTO v_count FROM subscriptions s
  LEFT JOIN access_migration_quarantine q ON q.source_table = 'subscriptions'
    AND q.source_key = s.id::text AND q.reason = 'orphan_creator'
  WHERE lower(trim(s.creator_id)) ~ '^0x[0-9a-f]{40}$'
    AND lower(trim(s.subscriber_address)) ~ '^0x[0-9a-f]{40}$'
    AND NOT EXISTS (SELECT 1 FROM creators c WHERE c.creator_id = lower(trim(s.creator_id))
      AND c.creator_id = lower(c.creator_id) AND c.creator_id ~ '^0x[0-9a-f]{40}$')
    AND q.id IS NULL;
  IF v_count <> 0 THEN RAISE EXCEPTION 'orphan creator quarantine count mismatch: %', v_count; END IF;

  SELECT count(*) INTO v_count FROM (
    SELECT 'streams' source_table, s.playback_id || ':' || md5(coalesce(p.wallet, '<null>')) source_key
    FROM streams s CROSS JOIN LATERAL unnest(s.paid_users) p(wallet)
    WHERE p.wallet IS NULL OR lower(trim(p.wallet)) !~ '^0x[0-9a-f]{40}$'
    UNION ALL
    SELECT 'videos', v.playback_id || ':' || md5(coalesce(p.wallet, '<null>'))
    FROM videos v CROSS JOIN LATERAL unnest(v.paid_users) p(wallet)
    WHERE p.wallet IS NULL OR lower(trim(p.wallet)) !~ '^0x[0-9a-f]{40}$'
  ) invalid_paid
  LEFT JOIN access_migration_quarantine q ON q.source_table = invalid_paid.source_table
    AND q.source_key = invalid_paid.source_key AND q.reason = 'invalid_paid_user_wallet'
  WHERE q.id IS NULL;
  IF v_count <> 0 THEN RAISE EXCEPTION 'invalid paid user wallet quarantine count mismatch: %', v_count; END IF;

  SELECT count(*) INTO v_quarantine FROM access_migration_quarantine WHERE status = 'unresolved';
  RAISE NOTICE 'quarantine totals: % unresolved', v_quarantine;

  -- Authorization-impacting quarantine may remain deny-safe only while the
  -- patched legacy resolver is still authoritative. A new_reads or
  -- legacy_rollback_closed release must resolve every ambiguous policy or
  -- relationship instead of silently removing previously intended access.
  SELECT phase INTO v_phase FROM access_feature_state WHERE feature_key = 'unified_access';
  SELECT count(*) INTO v_quarantine
  FROM access_migration_quarantine
  WHERE status = 'unresolved'
    AND reason in ('ambiguous_resource_policy', 'ambiguous_legacy_subscription');
  IF v_phase in ('new_reads', 'legacy_rollback_closed') AND v_quarantine <> 0 THEN
    RAISE EXCEPTION 'authorization-impacting quarantine has % unresolved rows in phase %', v_quarantine, v_phase;
  END IF;

  -- Store access products are acceptable only as permanent deny-safe history:
  -- they must stay archived, unfeatured, and detached from private resources.
  SELECT count(*) INTO v_count
  FROM store_scope_quarantine q
  LEFT JOIN products p ON p.id = q.product_id
  WHERE p.id IS NULL OR p.status <> 'archived'
    OR EXISTS (SELECT 1 FROM featured_products f WHERE f.product_id = q.product_id)
    OR EXISTS (SELECT 1 FROM product_private_resources r WHERE r.product_id = q.product_id);
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'authorization-impacting Store quarantine is not deny-safe: %', v_count;
  END IF;
END
$access_invariants$;
`;

let sql;
if (disposable) {
  const before = files.filter((name) => !["0031_access_domains.sql", "0032_access_settlement.sql", "0033_recurring_access.sql", "0034_store_scope_cleanup.sql", "0035_release_blockers.sql", "0036_release_blocker_followups.sql", "0037_access_comparison_divergences.sql", "0038_physical_checkout.sql"].includes(name));
  const migrations = await Promise.all(before.map((name) => readFile(new URL(name, migrationsDir), "utf8")));
  const accessMigration = await readFile(new URL("0031_access_domains.sql", migrationsDir), "utf8");
  const settlementMigration = await readFile(new URL("0032_access_settlement.sql", migrationsDir), "utf8");
  const recurringMigration = await readFile(new URL("0033_recurring_access.sql", migrationsDir), "utf8");
  const storeMigration = await readFile(new URL("0034_store_scope_cleanup.sql", migrationsDir), "utf8");
  const blockerMigration = await readFile(new URL("0035_release_blockers.sql", migrationsDir), "utf8");
  const followupMigration = await readFile(new URL("0036_release_blocker_followups.sql", migrationsDir), "utf8");
  const divergenceMigration = await readFile(new URL("0037_access_comparison_divergences.sql", migrationsDir), "utf8");
  const physicalMigration = await readFile(new URL("0038_physical_checkout.sql", migrationsDir), "utf8");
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
  ('0x00000000000000000000000000000000000000a2', 'access-owner-b', 'Access Owner B'),
  ('legacy-mock-owner', 'legacy-mock-owner', 'Legacy Mock Owner');
DROP INDEX subscriptions_one_monthly_relationship_idx;
INSERT INTO subscriptions (creator_id, subscriber_address, view_mode, amount, tx_hash, subscribed_at, expires_at) VALUES
  ('0x00000000000000000000000000000000000000a1', '0x00000000000000000000000000000000000000f1', 'free', 0, null, now() - interval '2 days', null),
  ('0x00000000000000000000000000000000000000a1', '0x00000000000000000000000000000000000000f1', 'free', 0, null, now() - interval '1 day', null),
  ('  0x00000000000000000000000000000000000000A1  ', '  0x00000000000000000000000000000000000000F1  ', 'free', 0, null, now(), null),
  ('0x00000000000000000000000000000000000000a1', 'not-a-wallet', 'free', 0, null, now(), null),
  ('0x00000000000000000000000000000000000000ff', '0x00000000000000000000000000000000000000f8', 'free', 0, null, now(), null),
  ('0x00000000000000000000000000000000000000a1', '0x00000000000000000000000000000000000000f2', 'monthly', 9, '0xsharedlegacyhash', now() - interval '2 days', now() + interval '28 days'),
  ('0x00000000000000000000000000000000000000a1', '0x00000000000000000000000000000000000000f2', 'monthly', 9, '0xnewerlegacyhash', now() - interval '1 day', now() + interval '59 days'),
  ('  0x00000000000000000000000000000000000000A1  ', '  0x00000000000000000000000000000000000000F5  ', 'monthly', 9, '0xnewerlegacyhash', now() - interval '1 day', now() + interval '29 days'),
  ('0x00000000000000000000000000000000000000a2', '0x00000000000000000000000000000000000000f3', 'monthly', 9, null, now() - interval '1 day', null),
  ('legacy-mock-owner', '0x00000000000000000000000000000000000000f7', 'monthly', 9, null, now(), now() + interval '30 days');
INSERT INTO streams (playback_id, creator_id, title, view_mode, amount, one_time_price_usdc_units, paid_users, record) VALUES
  ('access-public-live', '0x00000000000000000000000000000000000000a1', 'Public live', 'free', 0, 1, '{}', false),
  ('access-ticket-live', '0x00000000000000000000000000000000000000a1', 'Ticket live', 'one-time', 2, 2000000, array['0x00000000000000000000000000000000000000f4'], true),
  ('access-member-live', '0x00000000000000000000000000000000000000a1', 'Member live', 'monthly', 9, 1, '{}', true),
  ('access-ambiguous-live', '0x00000000000000000000000000000000000000a2', 'Ambiguous live', 'monthly', 9, 1, '{}', false),
  ('access-invalid-owner-live', 'legacy-mock-owner', 'Invalid owner live', 'free', 0, 1, array['0x00000000000000000000000000000000000000f4'], false);
INSERT INTO videos (playback_id, creator_id, title, view_mode, amount, one_time_price_usdc_units, paid_users) VALUES
  ('access-ticket-vod', '0x00000000000000000000000000000000000000a1', 'Ticket VOD', 'one-time', 3, 3000000,
    array['0x00000000000000000000000000000000000000f4', '  0x00000000000000000000000000000000000000F4  ', '']);

${accessMigration}
${accessMigration}
${settlementMigration}
${settlementMigration}
${recurringMigration}
${recurringMigration}
INSERT INTO products(id,playback_id,creator_id,name,price,product_type,fulfillment_kind,inventory,subs_only,allow_repeat_purchase,status) VALUES
  ('store-legacy-membership','access-public-live','0x00000000000000000000000000000000000000a1','Legacy membership',5,'digital','membership',null,true,false,'active'),
  ('store-legacy-live','access-public-live','0x00000000000000000000000000000000000000a1','Legacy live',5,'digital','live',null,false,false,'active'),
  ('store-legacy-merch','access-public-live','0x00000000000000000000000000000000000000a1','Legacy shirt',5,'merch','physical',5,true,true,'active'),
  ('store-valid-digital','access-public-live','0x00000000000000000000000000000000000000a1','Valid guide',5,'digital','digital',null,false,false,'active'),
  ('store-archived-digital','access-public-live','0x00000000000000000000000000000000000000a1','Archived guide',5,'digital','digital',null,false,false,'archived');
INSERT INTO product_private_resources(product_id,resource_kind,resource_reference) VALUES
  ('store-legacy-live','live','access-ticket-live'),
  ('store-valid-digital','external','https://downloads.example/guide.pdf'),
  ('store-archived-digital','external','https://downloads.example/archive.pdf');
INSERT INTO featured_products(playback_id,product_id,creator_id) VALUES
  ('access-public-live','store-legacy-live','0x00000000000000000000000000000000000000a1');
INSERT INTO orders(product_id,buyer_address,seller_address,amount,tx_hash,status,product_snapshot) VALUES
  ('store-legacy-live','0x00000000000000000000000000000000000000f1','0x00000000000000000000000000000000000000a1',5,'store-history-tx','completed','{"name":"Legacy live"}'),
  ('store-valid-digital','0x00000000000000000000000000000000000000f2','0x00000000000000000000000000000000000000a1',5,'store-digital-tx','completed','{"name":"Valid guide"}'),
  ('store-archived-digital','0x00000000000000000000000000000000000000f3','0x00000000000000000000000000000000000000a1',5,'store-archived-tx','completed','{"name":"Archived guide"}');
${storeMigration}
${storeMigration}
${blockerMigration}
${blockerMigration}
${followupMigration}
${followupMigration}
${divergenceMigration}
${divergenceMigration}
${physicalMigration}
${physicalMigration}
-- The fixture predates immutable commerce entitlements. Resolve it exactly as
-- an operator would after checking the known purchase-time setup.
INSERT INTO commerce_entitlements(order_id,product_id,buyer_address,fulfillment_kind)
SELECT id,product_id,lower(buyer_address),'digital' FROM orders
WHERE tx_hash='store-digital-tx' ON CONFLICT(order_id) DO NOTHING;
UPDATE commerce_entitlement_quarantine SET resolved_at=now(),resolution_note='verified test fixture'
WHERE order_id IN (SELECT id FROM orders WHERE tx_hash IN ('store-digital-tx','store-history-tx'));
DO $store_fixture_assertions$
DECLARE v_creator_price bigint;
BEGIN
  BEGIN
    PERFORM release_blocker_integrity_version();
    RAISE EXCEPTION 'archived digital quarantine was not release-blocking';
  EXCEPTION WHEN others THEN
    IF sqlerrm <> 'unresolved commerce entitlement quarantine' THEN RAISE; END IF;
  END;
  UPDATE commerce_entitlement_quarantine SET resolved_at=now(),resolution_note='verified archived digital fixture'
  WHERE order_id=(SELECT id FROM orders WHERE tx_hash='store-archived-tx');
  IF store_scope_integrity_version() <> 34 THEN RAISE EXCEPTION 'Store scope integrity version mismatch'; END IF;
  IF release_blocker_integrity_version() <> 36 THEN RAISE EXCEPTION 'Release blocker integrity version mismatch'; END IF;
  SELECT subscription_price_usdc_units INTO v_creator_price FROM creators
  WHERE creator_id='0x00000000000000000000000000000000000000a1';
  PERFORM write_stream_with_policy(
    '0x00000000000000000000000000000000000000a1','access-public-live',
    '{"title":"Atomic live","view_mode":"monthly","amount":99}'::jsonb,'public',null,false
  );
  PERFORM write_video_with_policy(
    '0x00000000000000000000000000000000000000a1','access-ticket-vod',
    '{"title":"Atomic VOD","view_mode":"monthly","amount":99}'::jsonb,'one_time_only',3000000,null
  );
  PERFORM create_video_with_policy(
    '{"playback_id":"atomic-created-vod","creator_id":"0x00000000000000000000000000000000000000a1","asset_name":"Atomic create","title":"Atomic create","view_mode":"free","amount":0,"views":0,"duration_sec":0,"thumb_color":"#111111","thumbnail_url":null,"paid_users":[],"disabled":false,"status":"processing"}'::jsonb,
    true,'public',null,null
  );
  INSERT INTO videos(playback_id,creator_id,title,view_mode,amount,one_time_price_usdc_units)
  VALUES
    ('shared-replay-old','0x00000000000000000000000000000000000000a1','Shared old','free',0,7000000),
    ('shared-replay-new','0x00000000000000000000000000000000000000a1','Shared new','free',0,7000000);
  INSERT INTO streams(playback_id,creator_id,title,view_mode,amount,one_time_price_usdc_units,record)
  VALUES
    ('shared-live-a','0x00000000000000000000000000000000000000a1','Shared A','one-time',1,1000000,true),
    ('shared-live-b','0x00000000000000000000000000000000000000a1','Shared B','one-time',1,1000000,true);
  PERFORM publish_content_access_policy('0x00000000000000000000000000000000000000a1','livestream','shared-live-a','one_time_only',1000000,true);
  PERFORM publish_content_access_policy('0x00000000000000000000000000000000000000a1','livestream','shared-live-b','one_time_only',1000000,true);
  PERFORM replace_content_canonical_replay('0x00000000000000000000000000000000000000a1','shared-live-a','shared-replay-old');
  PERFORM replace_content_canonical_replay('0x00000000000000000000000000000000000000a1','shared-live-b','shared-replay-old');
  INSERT INTO content_entitlements(buyer_address,creator_id,resource_kind,resource_id,source_offer_revision,source_payment_id,livestream_event_id,settled_at)
  SELECT '0x00000000000000000000000000000000000000f6',creator_id,resource_kind,resource_id,offer_revision,
    'shared-ticket-'||right(resource_id,1),livestream_event_id,now()
  FROM content_access_policies WHERE resource_id IN ('shared-live-a','shared-live-b') AND is_current;
  PERFORM publish_content_access_policy('0x00000000000000000000000000000000000000a1','livestream','shared-live-b','one_time_only',2000000,true);
  UPDATE videos SET paid_users=array['0x00000000000000000000000000000000000000f6'] WHERE playback_id='shared-replay-old';
  PERFORM replace_content_canonical_replay('0x00000000000000000000000000000000000000a1','shared-live-a','shared-replay-new');
  IF (SELECT title <> 'Atomic live' OR view_mode::text <> 'free' OR amount <> 0::numeric
      FROM streams WHERE playback_id='access-public-live')
    OR (SELECT title <> 'Atomic VOD' OR view_mode::text <> 'one-time' OR amount <> 3::numeric
      FROM videos WHERE playback_id='access-ticket-vod')
    OR NOT EXISTS (SELECT 1 FROM content_access_policies WHERE resource_kind='vod'
      AND resource_id='atomic-created-vod' AND policy='public' AND is_current)
    OR (SELECT subscription_price_usdc_units FROM creators
      WHERE creator_id='0x00000000000000000000000000000000000000a1') <> v_creator_price
  THEN RAISE EXCEPTION 'atomic media policy functions did not persist a consistent result'; END IF;
  IF NOT EXISTS (SELECT 1 FROM videos v, unnest(v.paid_users) buyer(wallet)
      WHERE v.playback_id='shared-replay-old'
        AND buyer.wallet='0x00000000000000000000000000000000000000f6')
    OR NOT EXISTS (SELECT 1 FROM videos v, unnest(v.paid_users) buyer(wallet)
      WHERE v.playback_id='shared-replay-new'
        AND buyer.wallet='0x00000000000000000000000000000000000000f6')
  THEN RAISE EXCEPTION 'shared canonical replay access was not preserved'; END IF;
  -- Keep the shared-replay scenario isolated from the later legacy paid_users
  -- parity invariant; its access evidence is the new entitlement model.
  UPDATE videos SET paid_users='{}'::text[]
  WHERE playback_id IN ('shared-replay-old','shared-replay-new');
  IF EXISTS (SELECT 1 FROM products WHERE product_type::text NOT IN ('physical','digital')
      OR fulfillment_kind::text NOT IN ('physical','digital') OR subs_only) THEN
    RAISE EXCEPTION 'Store scope cleanup left a forbidden public offer';
  END IF;
  IF (SELECT status::text FROM products WHERE id='store-legacy-live') <> 'archived'
      OR NOT EXISTS (SELECT 1 FROM store_scope_quarantine WHERE product_id='store-legacy-live')
      OR EXISTS (SELECT 1 FROM featured_products WHERE product_id='store-legacy-live')
      OR NOT EXISTS (SELECT 1 FROM orders WHERE product_id='store-legacy-live') THEN
    RAISE EXCEPTION 'legacy Store access cleanup did not preserve history';
  END IF;
  IF (SELECT product_type::text FROM products WHERE id='store-legacy-merch') <> 'physical'
      OR (SELECT subs_only FROM products WHERE id='store-legacy-merch') THEN
    RAISE EXCEPTION 'legacy physical item was not normalized';
  END IF;
  IF (SELECT status::text FROM products WHERE id='store-valid-digital') <> 'active' THEN
    RAISE EXCEPTION 'valid digital item was incorrectly archived';
  END IF;
  BEGIN
    UPDATE product_private_resources SET resource_reference='https://downloads.example/replacement.pdf'
      WHERE product_id='store-valid-digital';
    RAISE EXCEPTION 'sold digital resource mutation was accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'sold digital Store resources are immutable' THEN RAISE; END IF;
  END;
  BEGIN
    UPDATE products SET product_type='physical',fulfillment_kind='physical',inventory=1
      WHERE id='store-valid-digital';
    RAISE EXCEPTION 'sold product fulfillment mutation was accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'sold products cannot change fulfillment kind' THEN RAISE; END IF;
  END;
END
$store_fixture_assertions$;
-- A wrong-table constraint-name fixture must not affect exact definition proof.
ALTER TABLE channel_follows ADD CONSTRAINT content_access_policies_creator_wallet CHECK (true);
-- Published plan revision immutability fixture and historical-grant coexistence.
INSERT INTO channel_access_plans (
  plan_id, revision, creator_id, name, status, billing_kind, duration_kind,
  amount_usdc_units, payout_recipient, published_at
) VALUES (
  '00000000-0000-0000-0000-000000000001', 1,
  '0x00000000000000000000000000000000000000a1', 'Fixture plan', 'active',
  'one_time', 'permanent', 1000000,
  '0x00000000000000000000000000000000000000a1', now()
);
DO $inherited_video_assertions$
DECLARE v_result jsonb;
BEGIN
  v_result := create_video_with_policy(
    '{"playback_id":"inherited-created-vod","creator_id":"0x00000000000000000000000000000000000000a1","asset_name":"Inherited create","title":"Inherited create","view_mode":"free","amount":0,"views":0,"duration_sec":0,"thumb_color":"#111111","thumbnail_url":null,"paid_users":[],"disabled":false,"status":"processing"}'::jsonb,
    false,null,null,null
  );
  IF v_result->>'view_mode' <> 'monthly' OR (v_result->>'amount')::numeric <> 0
    OR (SELECT view_mode::text FROM videos WHERE playback_id='inherited-created-vod') <> 'monthly'
  THEN RAISE EXCEPTION 'video creation returned stale pre-trigger access fields'; END IF;
END
$inherited_video_assertions$;
INSERT INTO channel_access_grants (
  creator_id, member_address, source_plan_id, source_plan_revision,
  source_payment_id, grant_kind, starts_at, status
) VALUES
  ('0x00000000000000000000000000000000000000a1',
   '0x00000000000000000000000000000000000000f9',
   '00000000-0000-0000-0000-000000000001', 1, 'historical-grant-payment',
   'permanent', now() - interval '1 year', 'expired'),
  ('0x00000000000000000000000000000000000000a1',
   '0x00000000000000000000000000000000000000f9',
   '00000000-0000-0000-0000-000000000001', 1, 'current-grant-payment',
   'permanent', now(), 'active');
GRANT SELECT ON channel_follows TO PUBLIC;
DO $public_privilege_probe$
DECLARE v_count bigint;
BEGIN
  SELECT count(*) INTO v_count
  FROM pg_class rel
  JOIN pg_namespace ns ON ns.oid = rel.relnamespace
  CROSS JOIN LATERAL aclexplode(coalesce(rel.relacl, acldefault('r', rel.relowner))) acl
  WHERE ns.nspname = 'public' AND rel.relname = 'channel_follows'
    AND acl.grantee = 0 AND acl.privilege_type = 'SELECT';
  IF v_count = 0 THEN RAISE EXCEPTION 'PUBLIC privilege drift probe was not detected'; END IF;
END
$public_privilege_probe$;
REVOKE SELECT ON channel_follows FROM PUBLIC;
${invariantSql}
-- Simulate the required operator review before enabling new authorization
-- reads; compare mode is intentionally allowed to retain these records.
UPDATE access_migration_quarantine
SET status='resolved',resolved_at=now(),resolution_note='verified disposable migration fixture'
WHERE status='unresolved'
  AND reason IN ('ambiguous_resource_policy','ambiguous_legacy_subscription');
UPDATE access_feature_state SET phase = 'new_reads' WHERE feature_key = 'unified_access';
${invariantSql}
UPDATE access_feature_state SET phase = 'legacy_rollback_closed' WHERE feature_key = 'unified_access';
${invariantSql}
UPDATE access_feature_state SET phase = 'compare' WHERE feature_key = 'unified_access';

DO $fixture_assertions$
DECLARE
  v_count bigint;
  v_follower_count bigint;
  v_member_count bigint;
BEGIN
  -- fixture phase remains compare after proving every allowed live phase above.
  IF (SELECT phase FROM access_feature_state WHERE feature_key = 'unified_access') <> 'compare' THEN
    RAISE EXCEPTION 'fixture phase must return to compare';
  END IF;
  SELECT count(*) INTO v_count FROM channel_follows
    WHERE creator_id = '0x00000000000000000000000000000000000000a1'
      AND follower_address = '0x00000000000000000000000000000000000000f1';
  IF v_count <> 1 THEN RAISE EXCEPTION 'follow source count fixture mismatch: %', v_count; END IF;
  PERFORM follow_channel(
    '0x00000000000000000000000000000000000000a1',
    '0x00000000000000000000000000000000000000f6'
  );
  PERFORM follow_channel(
    '0x00000000000000000000000000000000000000a1',
    '0x00000000000000000000000000000000000000f6'
  );
  IF (SELECT count(*) FROM channel_follows
      WHERE creator_id = '0x00000000000000000000000000000000000000a1'
        AND follower_address = '0x00000000000000000000000000000000000000f6') <> 1
    OR (SELECT count(*) FROM subscriptions s
      WHERE lower(s.creator_id) = '0x00000000000000000000000000000000000000a1'
        AND lower(s.subscriber_address) = '0x00000000000000000000000000000000000000f6'
        AND s.view_mode = 'free') <> 1
    OR EXISTS (SELECT 1 FROM channel_access_grants
      WHERE member_address = '0x00000000000000000000000000000000000000f6') THEN
    RAISE EXCEPTION 'follow transaction rollback mirror was not idempotent and access-ineligible';
  END IF;
  UPDATE access_feature_state SET phase = 'legacy_rollback_closed'
    WHERE feature_key = 'unified_access';
  PERFORM follow_channel(
    '0x00000000000000000000000000000000000000a1',
    '0x00000000000000000000000000000000000000f7'
  );
  IF NOT EXISTS (SELECT 1 FROM channel_follows
      WHERE follower_address = '0x00000000000000000000000000000000000000f7')
    OR EXISTS (SELECT 1 FROM subscriptions s
      WHERE lower(s.creator_id) = '0x00000000000000000000000000000000000000a1'
        AND lower(s.subscriber_address) = '0x00000000000000000000000000000000000000f7'
        AND s.view_mode = 'free') THEN
    RAISE EXCEPTION 'follow transaction wrote a mirror after rollback closed';
  END IF;
  UPDATE access_feature_state SET phase = 'compare'
    WHERE feature_key = 'unified_access';
  SELECT follower_count, active_member_count
    INTO v_follower_count, v_member_count
  FROM get_channel_audience_counts(array['0x00000000000000000000000000000000000000a1']);
  IF v_follower_count <> (SELECT count(*) FROM channel_follows
      WHERE creator_id = '0x00000000000000000000000000000000000000a1')
    OR v_member_count <> (SELECT count(distinct member_address) FROM channel_access_grants
      WHERE creator_id = '0x00000000000000000000000000000000000000a1'
        AND starts_at <= now()
        AND ((status = 'active' AND ((grant_kind = 'permanent' AND expires_at IS NULL)
          OR (grant_kind in ('fixed_term', 'recurring_term') AND expires_at > now())))
          OR (status = 'grace' AND grant_kind = 'recurring_term' AND expires_at > now()))) THEN
    RAISE EXCEPTION 'database-side audience aggregation mismatch';
  END IF;
  IF jsonb_array_length(get_followed_channel_summaries(
      '0x00000000000000000000000000000000000000f6')) <> 1 THEN
    RAISE EXCEPTION 'canonical follow hydration projection mismatch';
  END IF;
  PERFORM publish_channel_access_plan(
    '0x00000000000000000000000000000000000000a2',
    '10000000-0000-4000-8000-000000000001', 'Permanent', 'First revision',
    'one_time', 'permanent', null, null, 5000000
  );
  PERFORM change_creator_payout_recipient(
    '0x00000000000000000000000000000000000000a2',
    '0x00000000000000000000000000000000000000f8'
  );
  IF (SELECT count(*) FROM channel_access_plans
      WHERE plan_id = '10000000-0000-4000-8000-000000000001') <> 2
    OR NOT EXISTS (SELECT 1 FROM channel_access_plans
      WHERE plan_id = '10000000-0000-4000-8000-000000000001'
        AND revision = 1 AND status = 'archived'
        AND payout_recipient = '0x00000000000000000000000000000000000000a2')
    OR NOT EXISTS (SELECT 1 FROM channel_access_plans
      WHERE plan_id = '10000000-0000-4000-8000-000000000001'
        AND revision = 2 AND status = 'active' AND amount_usdc_units = 5000000
        AND payout_recipient = '0x00000000000000000000000000000000000000f8') THEN
    RAISE EXCEPTION 'plan revision or payout-recipient revisioning mismatch';
  END IF;
  IF (SELECT amount_usdc_units FROM get_channel_access_plans(
      '0x00000000000000000000000000000000000000a2', true)
      WHERE plan_id = '10000000-0000-4000-8000-000000000001' AND revision = 2) <> '5000000' THEN
    RAISE EXCEPTION 'plan list did not preserve exact USDC units';
  END IF;
  BEGIN
    INSERT INTO channel_access_plans (
      plan_id, revision, creator_id, name, status, billing_kind, duration_kind,
      amount_usdc_units, payout_recipient, published_at
    ) VALUES (
      '10000000-0000-4000-8000-000000000001', 3,
      '0x00000000000000000000000000000000000000a2', 'Conflicting active revision', 'active',
      'one_time', 'permanent', 5000000,
      '0x00000000000000000000000000000000000000f8', now()
    );
    RAISE EXCEPTION 'multiple active plan revisions unexpectedly succeeded';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  SELECT archive_all_channel_access_plans(
    '0x00000000000000000000000000000000000000a2') INTO v_count;
  IF v_count < 1 OR EXISTS (SELECT 1 FROM channel_access_plans
      WHERE creator_id = '0x00000000000000000000000000000000000000a2' AND status = 'active') THEN
    RAISE EXCEPTION 'free-channel archive did not atomically retire active plans';
  END IF;
  IF EXISTS (
    SELECT 1 FROM access_migration_quarantine q
    JOIN subscriptions s ON q.source_table = 'subscriptions' AND q.source_key = s.id::text
    WHERE q.reason = 'invalid_wallet_identity' AND s.creator_id like '  0x%'
  ) THEN RAISE EXCEPTION 'normalizable subscription identity was quarantined'; END IF;

  SELECT count(*) INTO v_count FROM channel_access_grants
    WHERE creator_id = '0x00000000000000000000000000000000000000a1'
      AND grant_kind = 'fixed_term';
  IF v_count <> 2 THEN RAISE EXCEPTION 'provable paid legacy grant mismatch: %', v_count; END IF;
  IF (SELECT count(distinct source_payment_id) FROM channel_access_grants WHERE legacy_tx_hash = '0xnewerlegacyhash') <> 2 THEN
    RAISE EXCEPTION 'source payment collision fixture collapsed a valid grant';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM access_migration_quarantine WHERE reason = 'superseded_legacy_channel_grant') THEN
    RAISE EXCEPTION 'superseded legacy grant fixture was not quarantined';
  END IF;
  IF (SELECT count(*) FROM channel_follows WHERE follower_address = 'not-a-wallet') <> 0
    OR NOT EXISTS (SELECT 1 FROM access_migration_quarantine WHERE reason = 'invalid_wallet_identity' AND source_table = 'subscriptions') THEN
    RAISE EXCEPTION 'invalid subscription wallet fixture was not deny-safe';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM access_migration_quarantine WHERE reason = 'orphan_creator' AND source_table = 'subscriptions') THEN
    RAISE EXCEPTION 'orphan subscription fixture was not quarantined';
  END IF;

  SELECT count(*) INTO v_count FROM content_access_policies
    WHERE resource_id like 'access-%';
  IF v_count <> 5 THEN RAISE EXCEPTION 'resource policy count mismatch: %', v_count; END IF;
  IF EXISTS (SELECT 1 FROM content_access_policies WHERE resource_id = 'access-invalid-owner-live')
    OR NOT EXISTS (SELECT 1 FROM access_migration_quarantine WHERE source_key = 'access-invalid-owner-live' AND reason = 'invalid_wallet_identity') THEN
    RAISE EXCEPTION 'invalid resource creator fixture was not deny-safe';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM content_access_policies WHERE resource_id = 'access-member-live' AND policy = 'members_only' AND resolution_state = 'active') THEN
    RAISE EXCEPTION 'provable membership resource was not mapped';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM content_access_policies WHERE resource_id = 'access-ambiguous-live' AND policy is null AND resolution_state = 'legacy_only') THEN
    RAISE EXCEPTION 'ambiguous resource policy did not remain legacy only';
  END IF;

  SELECT count(*) INTO v_count FROM content_entitlements
    WHERE resource_id in ('access-ticket-live', 'access-ticket-vod');
  IF v_count <> 2 THEN RAISE EXCEPTION 'exact paid_users entitlement count mismatch: %', v_count; END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM content_entitlements e
    JOIN content_access_policies p
      ON p.creator_id = e.creator_id
      AND p.resource_kind = e.resource_kind
      AND p.resource_id = e.resource_id
      AND p.offer_revision = e.source_offer_revision
      AND p.livestream_event_id = e.livestream_event_id
    WHERE e.resource_id = 'access-ticket-live'
      AND e.livestream_event_id = md5(
        'tivi-livestream-event:' || e.creator_id || ':' || e.resource_id
      )::uuid
  ) THEN RAISE EXCEPTION 'livestream event identity fixture mismatch'; END IF;
  INSERT INTO videos (playback_id, creator_id, title, view_mode, amount, one_time_price_usdc_units, paid_users, disabled, status) VALUES
    ('access-ticket-live-replay', '0x00000000000000000000000000000000000000a1', 'First canonical replay', 'free', 0, 1, '{}', false, 'ready'),
    ('access-ticket-live-replay-v2', '0x00000000000000000000000000000000000000a1', 'Replacement canonical replay', 'free', 0, 1, '{}', false, 'ready'),
    ('access-ticket-live-highlight', '0x00000000000000000000000000000000000000a1', 'Detached highlight', 'free', 0, 1, '{}', false, 'ready');
  PERFORM replace_content_canonical_replay(
    '0x00000000000000000000000000000000000000a1',
    'access-ticket-live', 'access-ticket-live-replay'
  );
  PERFORM replace_content_canonical_replay(
    '0x00000000000000000000000000000000000000a1',
    'access-ticket-live', 'access-ticket-live-replay'
  );
  IF (SELECT count(*) FROM content_replay_replacement_audit
      WHERE livestream_resource_id = 'access-ticket-live') <> 1
    OR NOT EXISTS (SELECT 1 FROM videos
      WHERE playback_id = 'access-ticket-live-replay'
        AND '0x00000000000000000000000000000000000000f4' = any(paid_users)) THEN
    RAISE EXCEPTION 'initial canonical replay mirror was not complete and retry-safe';
  END IF;
  PERFORM replace_content_canonical_replay(
    '0x00000000000000000000000000000000000000a1',
    'access-ticket-live', 'access-ticket-live-replay-v2'
  );
  IF EXISTS (SELECT 1 FROM videos WHERE playback_id = 'access-ticket-live-replay' AND disabled)
    OR NOT EXISTS (SELECT 1 FROM videos
      WHERE playback_id = 'access-ticket-live-replay-v2' AND not disabled
        AND '0x00000000000000000000000000000000000000f4' = any(paid_users))
    OR EXISTS (SELECT 1 FROM videos
      WHERE playback_id = 'access-ticket-live-highlight' AND cardinality(paid_users) > 0)
    OR (SELECT count(*) FROM content_replay_replacement_audit
      WHERE livestream_resource_id = 'access-ticket-live') <> 2 THEN
    RAISE EXCEPTION 'canonical replay replacement widened or lost promised ticket access';
  END IF;
  PERFORM publish_content_access_policy(
    '0x00000000000000000000000000000000000000a1',
    'livestream', 'access-ticket-live', 'one_time_only', 2000000, false
  );
  IF NOT EXISTS (
    SELECT 1
    FROM content_entitlements e
    JOIN content_access_policies accepted
      ON accepted.creator_id = e.creator_id
      AND accepted.resource_kind = e.resource_kind
      AND accepted.resource_id = e.resource_id
      AND accepted.offer_revision = e.source_offer_revision
      AND accepted.livestream_event_id = e.livestream_event_id
      AND accepted.includes_replay
    JOIN content_access_policies current_policy
      ON current_policy.creator_id = e.creator_id
      AND current_policy.resource_kind = 'livestream'
      AND current_policy.resource_id = e.resource_id
      AND current_policy.livestream_event_id = e.livestream_event_id
      AND current_policy.is_current
      AND current_policy.canonical_replay_id = 'access-ticket-live-replay-v2'
    WHERE e.resource_id = 'access-ticket-live'
  ) THEN RAISE EXCEPTION 'settled replay right did not survive later policy revision'; END IF;
  BEGIN
    INSERT INTO content_access_policies (
      creator_id, resource_kind, resource_id, policy, amount_usdc_units,
      includes_replay, livestream_event_id, offer_revision, is_current, resolution_state
    ) VALUES (
      '0x00000000000000000000000000000000000000a1', 'livestream',
      'access-ticket-live', 'one_time_only', 2000000, true,
      '33333333-3333-4333-8333-333333333333', 5, false, 'active'
    );
    RAISE EXCEPTION 'later event revision changed immutable event identity';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  BEGIN
    UPDATE livestream_access_events SET resource_id = 'changed-event-resource'
      WHERE resource_id = 'access-ticket-live';
    RAISE EXCEPTION 'livestream event identity row unexpectedly changed';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'livestream event identities are immutable' THEN RAISE; END IF;
  END;
  IF (SELECT count(*) FROM content_entitlements
      WHERE resource_id = 'access-ticket-vod'
        AND buyer_address = '0x00000000000000000000000000000000000000f4') <> 1 THEN
    RAISE EXCEPTION 'normalizable paid_users entries were not canonicalized and deduplicated';
  END IF;
  IF EXISTS (SELECT 1 FROM access_migration_quarantine
      WHERE reason = 'invalid_paid_user_wallet' AND source_table = 'videos'
        AND source_key = 'access-ticket-vod:' || md5('  0x00000000000000000000000000000000000000F4  ')) THEN
    RAISE EXCEPTION 'normalizable paid_users entry was quarantined';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM access_migration_quarantine WHERE reason = 'ambiguous_resource_policy' AND source_key = 'access-ambiguous-live') THEN
    RAISE EXCEPTION 'ambiguous resource policy quarantine missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM access_migration_quarantine WHERE reason = 'invalid_paid_user_wallet' AND source_table = 'videos') THEN
    RAISE EXCEPTION 'invalid paid user quarantine missing';
  END IF;
  IF (SELECT count(*) FROM channel_access_grants
      WHERE creator_id = '0x00000000000000000000000000000000000000a1'
        AND member_address = '0x00000000000000000000000000000000000000f9') <> 2 THEN
    RAISE EXCEPTION 'historical and current grants did not coexist';
  END IF;
  BEGIN
    INSERT INTO channel_access_grants (
      creator_id, member_address, source_plan_id, source_plan_revision,
      source_payment_id, grant_kind, starts_at, status
    ) VALUES (
      '0x00000000000000000000000000000000000000a1',
      '0x00000000000000000000000000000000000000f9',
      '00000000-0000-0000-0000-000000000001', 1, 'duplicate-current-grant-payment',
      'permanent', now(), 'grace'
    );
    RAISE EXCEPTION 'second access-bearing relationship unexpectedly succeeded';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    UPDATE channel_access_plans SET amount_usdc_units = 2000000
      WHERE plan_id = '00000000-0000-0000-0000-000000000001';
    RAISE EXCEPTION 'published plan revision mutation unexpectedly succeeded';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'channel access plan revisions are immutable' THEN RAISE; END IF;
  END;
  BEGIN
    DELETE FROM channel_access_plans
      WHERE plan_id = '00000000-0000-0000-0000-000000000001';
    RAISE EXCEPTION 'published plan revision delete unexpectedly succeeded';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'channel access plan revisions are immutable' THEN RAISE; END IF;
  END;
  UPDATE channel_access_plans SET status = 'archived', updated_at = now()
    WHERE plan_id = '00000000-0000-0000-0000-000000000001';
  IF (SELECT status FROM channel_access_plans
      WHERE plan_id = '00000000-0000-0000-0000-000000000001') <> 'archived' THEN
    RAISE EXCEPTION 'published plan lifecycle update was blocked';
  END IF;
  BEGIN
    UPDATE channel_access_plans SET status = 'active'
      WHERE plan_id = '00000000-0000-0000-0000-000000000001';
    RAISE EXCEPTION 'archived plan revision was reactivated';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'invalid channel access plan lifecycle transition' THEN RAISE; END IF;
  END;
  BEGIN
    INSERT INTO channel_follows (creator_id, follower_address)
    VALUES ('0x00000000000000000000000000000000000000a1', 'not-a-wallet');
    RAISE EXCEPTION 'invalid wallet constraint unexpectedly accepted a row';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO content_access_policies (
      creator_id, resource_kind, resource_id, policy, offer_revision, is_current, resolution_state
    ) VALUES (
      '0x00000000000000000000000000000000000000a1',
      'vod', 'access-ticket-vod', 'public', 2, true, 'active'
    );
    RAISE EXCEPTION 'second current policy revision unexpectedly succeeded';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    UPDATE content_access_policies SET policy = 'public' WHERE resource_id = 'access-ticket-vod';
    RAISE EXCEPTION 'immutable policy revision update unexpectedly succeeded';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'content access policy revisions are immutable' THEN RAISE; END IF;
  END;
  BEGIN
    DELETE FROM content_access_policies WHERE resource_id = 'access-public-live';
    RAISE EXCEPTION 'immutable policy revision delete unexpectedly succeeded';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'content access policy revisions are immutable' THEN RAISE; END IF;
  END;
  UPDATE content_access_policies
    SET is_current = false, updated_at = now()
    WHERE resource_id = 'access-public-live';
  IF (SELECT is_current FROM content_access_policies WHERE resource_id = 'access-public-live') THEN
    RAISE EXCEPTION 'policy current-state retirement was blocked';
  END IF;
  UPDATE content_access_policies
    SET is_current = true, updated_at = now()
    WHERE resource_id = 'access-public-live';
  BEGIN
    INSERT INTO content_entitlements (
      buyer_address, creator_id, resource_kind, resource_id, source_offer_revision, source_payment_id, settled_at
    ) VALUES (
      '0x00000000000000000000000000000000000000f9',
      '0x00000000000000000000000000000000000000a1', 'vod', 'missing-policy', 1, 'missing-policy-payment', now()
    );
    RAISE EXCEPTION 'entitlement without exact policy unexpectedly succeeded';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO content_entitlements (
      buyer_address, creator_id, resource_kind, resource_id, source_offer_revision,
      source_payment_id, livestream_event_id, settled_at
    ) VALUES (
      '0x00000000000000000000000000000000000000f9',
      '0x00000000000000000000000000000000000000a1',
      'livestream', 'access-ticket-live', 1, 'wrong-event-payment',
      '22222222-2222-4222-8222-222222222222', now()
    );
    RAISE EXCEPTION 'entitlement with wrong livestream event unexpectedly succeeded';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
END
$fixture_assertions$;
DO $settlement_assertions$
DECLARE
  v_quote jsonb;
  v_confirm jsonb;
  v_settle jsonb;
  v_intent uuid;
BEGIN
  INSERT INTO channel_access_plans (
    plan_id, revision, creator_id, name, status, billing_kind, duration_kind,
    amount_usdc_units, payout_recipient, published_at
  ) VALUES (
    'dddddddd-dddd-4ddd-8ddd-dddddddddddd', 1,
    '0x00000000000000000000000000000000000000a1', 'Settlement fixture pass', 'active',
    'one_time', 'permanent', 1000000,
    '0x00000000000000000000000000000000000000a1', now()
  );
  INSERT INTO channel_access_plans (
    plan_id, revision, creator_id, name, status, billing_kind, duration_kind, duration_days,
    amount_usdc_units, payout_recipient, published_at
  ) VALUES (
    'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 1,
    '0x00000000000000000000000000000000000000a1', 'Ten day fixture pass', 'active',
    'one_time', 'fixed', 10, 500000,
    '0x00000000000000000000000000000000000000a1', now()
  );
  v_quote := reserve_access_payment_intent(
    '0x00000000000000000000000000000000000000f9', 'content_offer',
    'access-ticket-vod', 'vod', null,
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', null, null, null
  );
  IF v_quote->>'outcome' <> 'reserved' OR (v_quote->>'amount_usdc_units')::bigint <> 3000000 THEN
    RAISE EXCEPTION 'content quote was not canonical: %', v_quote;
  END IF;
  v_intent := (v_quote->>'payment_intent_id')::uuid;
  v_confirm := confirm_access_payment(v_intent, '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', now());
  IF v_confirm->>'outcome' <> 'payment_confirmed' THEN RAISE EXCEPTION 'content confirmation failed: %', v_confirm; END IF;
  v_settle := settle_content_access_intent(v_intent);
  IF v_settle->>'outcome' <> 'settled' OR settle_content_access_intent(v_intent)->>'outcome' <> 'settled'
    OR NOT EXISTS (SELECT 1 FROM content_entitlements WHERE source_payment_id = v_intent::text)
    OR NOT EXISTS (SELECT 1 FROM videos WHERE playback_id = 'access-ticket-vod'
      AND '0x00000000000000000000000000000000000000f9' = any(paid_users)) THEN
    RAISE EXCEPTION 'content provisioning or replay was not atomic and idempotent';
  END IF;

  v_quote := reserve_access_payment_intent(
    '0x00000000000000000000000000000000000000f8', 'channel_plan',
    'dddddddd-dddd-4ddd-8ddd-dddddddddddd', null, null,
    'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', null, null, null
  );
  v_intent := (v_quote->>'payment_intent_id')::uuid;
  PERFORM confirm_access_payment(v_intent, '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', now());
  v_settle := settle_channel_access_intent(v_intent);
  IF v_settle->>'outcome' <> 'settled'
    OR NOT EXISTS (SELECT 1 FROM channel_access_grants WHERE source_payment_id = v_intent::text AND grant_kind = 'permanent')
    OR NOT EXISTS (SELECT 1 FROM subscriptions WHERE tx_hash = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb') THEN
    RAISE EXCEPTION 'channel provisioning mirrors were not atomic (quote %, settle %, grants %, mirrors %)',
      v_quote, v_settle,
      (SELECT count(*) FROM channel_access_grants WHERE source_payment_id = v_intent::text AND grant_kind = 'permanent'),
      (SELECT count(*) FROM subscriptions WHERE tx_hash = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  END IF;
  v_quote := reserve_access_payment_intent(
    '0x00000000000000000000000000000000000000f8', 'channel_plan',
    'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', null, null,
    '99999999-9999-4999-8999-999999999999', null, null, null
  );
  IF v_quote->>'outcome' <> 'duplicate_purchase' THEN
    RAISE EXCEPTION 'permanent access accepted a downgrade purchase: %', v_quote;
  END IF;

  v_quote := reserve_access_payment_intent(
    '0x00000000000000000000000000000000000000f6', 'channel_plan',
    'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', null, null,
    'dddddddd-dddd-4ddd-8ddd-dddddddddddd', null, null, null
  );
  v_intent := (v_quote->>'payment_intent_id')::uuid;
  PERFORM confirm_access_payment(v_intent, '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd', now());
  PERFORM settle_channel_access_intent(v_intent);
  v_quote := reserve_access_payment_intent(
    '0x00000000000000000000000000000000000000f6', 'channel_plan',
    'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', null, null,
    'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', null, null, null
  );
  v_intent := (v_quote->>'payment_intent_id')::uuid;
  PERFORM confirm_access_payment(v_intent, '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', now());
  PERFORM settle_channel_access_intent(v_intent);
  IF NOT EXISTS (SELECT 1 FROM channel_access_grants
      WHERE creator_id='0x00000000000000000000000000000000000000a1'
        AND member_address='0x00000000000000000000000000000000000000f6'
        AND grant_kind='fixed_term' AND expires_at > now() + interval '19 days') THEN
    RAISE EXCEPTION 'fixed channel pass did not extend from paid-through';
  END IF;

  v_quote := reserve_access_payment_intent(
    '0x00000000000000000000000000000000000000f7', 'channel_plan',
    'dddddddd-dddd-4ddd-8ddd-dddddddddddd', null, null,
    'cccccccc-cccc-4ccc-8ccc-cccccccccccc', null, null, null
  );
  v_intent := (v_quote->>'payment_intent_id')::uuid;
  v_confirm := confirm_access_payment(v_intent, '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', now() + interval '31 minutes');
  IF v_confirm->>'outcome' <> 'payment_arrived_after_expiry'
    OR (SELECT provisioning_state FROM payment_intents WHERE id = v_intent) <> 'rejected'
    OR NOT EXISTS (
      SELECT 1 FROM settled_payments
      WHERE payment_intent_id = v_intent AND commerce_outcome = 'payment_recovery_required'
    )
    OR NOT EXISTS (
      SELECT 1 FROM payment_recovery_cases
      WHERE payment_intent_id = v_intent
        AND reason = 'payment_arrived_after_expiry'
        AND status = 'pending_manual'
    ) THEN
    RAISE EXCEPTION 'late payment did not enter terminal recorded recovery: %', v_confirm;
  END IF;
END
$settlement_assertions$;

INSERT INTO channel_access_plans (
  plan_id,revision,creator_id,name,status,billing_kind,recurring_interval,
  amount_usdc_units,payout_recipient,published_at
) VALUES
  ('11111111-1111-4111-8111-111111111111',1,'0x00000000000000000000000000000000000000a1',
   'Monthly recurring fixture','active','recurring','monthly',2500000,
   '0x00000000000000000000000000000000000000a1',now()),
  ('22222222-2222-4222-8222-222222222222',1,'0x00000000000000000000000000000000000000a2',
   'Annual recurring fixture','active','recurring','annual',30000000,
   '0x00000000000000000000000000000000000000a2',now());

DO $recurring_assertions$
DECLARE
  v_result jsonb;
  v_agreement uuid;
  v_attempt uuid;
  v_paid_through timestamptz;
BEGIN
  v_result := reserve_recurring_agreement(
    '0x00000000000000000000000000000000000000a1',
    '0x00000000000000000000000000000000000000e1',
    'did:privy:recurring-fixture-1',
    '0x00000000000000000000000000000000000000e2',
    '11111111-1111-4111-8111-111111111111',1,
    '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    '0x00000000000000000000000000000000000000e3',
    '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',2500000,
    now(),now()+interval '12 months'
  );
  IF v_result->>'outcome' <> 'reserved' THEN
    RAISE EXCEPTION 'recurring reservation failed: %',v_result;
  END IF;
  v_agreement := (v_result->>'agreement_id')::uuid;
  v_result := begin_recurring_renewal_attempt(v_agreement);
  IF v_result->>'outcome' <> 'charge' THEN RAISE EXCEPTION 'initial recurring charge was not due: %',v_result; END IF;
  v_attempt := (v_result->>'attempt_id')::uuid;
  IF NOT mark_recurring_charge_submitted(v_attempt,'fixture-charge-1',
    '0x1111111111111111111111111111111111111111111111111111111111111111') THEN
    RAISE EXCEPTION 'recurring charge submission was not recorded';
  END IF;
  v_result := settle_recurring_renewal(v_attempt,
    '0x1111111111111111111111111111111111111111111111111111111111111111',now());
  IF v_result->>'outcome' <> 'settled' THEN RAISE EXCEPTION 'recurring settlement failed: %',v_result; END IF;
  SELECT paid_through INTO v_paid_through FROM recurring_payment_agreements WHERE id=v_agreement;
  IF v_paid_through <= now()+interval '29 days'
    OR NOT EXISTS(SELECT 1 FROM channel_access_grants WHERE creator_id='0x00000000000000000000000000000000000000a1'
      AND member_address='0x00000000000000000000000000000000000000e1' AND grant_kind='recurring_term' AND status='active')
    OR NOT EXISTS(SELECT 1 FROM settled_payments WHERE tx_hash='0x1111111111111111111111111111111111111111111111111111111111111111') THEN
    RAISE EXCEPTION 'recurring settlement did not produce the exact durable access scope';
  END IF;
  v_result := settle_recurring_renewal(v_attempt,
    '0x1111111111111111111111111111111111111111111111111111111111111111',now());
  IF v_result->>'outcome' <> 'settled' THEN RAISE EXCEPTION 'recurring settlement was not idempotent'; END IF;

  v_result := disable_recurring_agreement(v_agreement,'0x00000000000000000000000000000000000000e1');
  IF v_result->>'outcome' <> 'cancellation_pending' OR (v_result->>'paid_through')::timestamptz <> v_paid_through THEN
    RAISE EXCEPTION 'recurring cancellation did not preserve paid-through: %',v_result;
  END IF;
  v_result := confirm_recurring_revocation(v_agreement,
    '0x2222222222222222222222222222222222222222222222222222222222222222');
  IF v_result->>'outcome' <> 'cancelled'
    OR NOT EXISTS(SELECT 1 FROM channel_access_grants WHERE creator_id='0x00000000000000000000000000000000000000a1'
      AND member_address='0x00000000000000000000000000000000000000e1' AND paid_through=v_paid_through) THEN
    RAISE EXCEPTION 'confirmed revocation shortened paid access';
  END IF;

  v_result := reserve_recurring_agreement(
    '0x00000000000000000000000000000000000000a2',
    '0x00000000000000000000000000000000000000e4',
    'did:privy:recurring-fixture-2',
    '0x00000000000000000000000000000000000000e5',
    '22222222-2222-4222-8222-222222222222',1,
    '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    '0x00000000000000000000000000000000000000e3',
    '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',30000000,
    now(),now()+interval '12 months'
  );
  v_agreement := (v_result->>'agreement_id')::uuid;
  v_result := begin_recurring_renewal_attempt(v_agreement);
  v_attempt := (v_result->>'attempt_id')::uuid;
  v_result := fail_recurring_renewal(v_attempt,'provider_unavailable');
  IF v_result->>'outcome' <> 'grace'
    OR NOT EXISTS(SELECT 1 FROM recurring_payment_agreements WHERE id=v_agreement AND state='grace'
      AND grace_ends_at > now()+interval '6 days') THEN
    RAISE EXCEPTION 'failed renewal did not enter seven-day grace: %',v_result;
  END IF;

  v_result := reserve_recurring_agreement(
    '0x00000000000000000000000000000000000000a1',
    '0x00000000000000000000000000000000000000f9',
    'did:privy:permanent-fixture',null,
    '11111111-1111-4111-8111-111111111111',1,null,null,null,null,null,null,null
  );
  IF v_result->>'outcome' <> 'permanent_access' THEN RAISE EXCEPTION 'permanent access did not suppress recurring checkout'; END IF;

  v_result := retire_recurring_plan_revision(
    '0x00000000000000000000000000000000000000a1',
    '11111111-1111-4111-8111-111111111111',1,now()+interval '31 days');
  IF v_result->>'outcome' <> 'retirement_scheduled'
    OR NOT EXISTS(SELECT 1 FROM channel_access_plans WHERE plan_id='11111111-1111-4111-8111-111111111111'
      AND revision=1 AND status='archived' AND retirement_notice_at IS NOT NULL) THEN
    RAISE EXCEPTION 'recurring retirement notice failed: %',v_result;
  END IF;
END
$recurring_assertions$;
INSERT INTO products(id,creator_id,name,price,product_type,fulfillment_kind,inventory,subs_only,allow_repeat_purchase,status) VALUES
  ('physical-hold','0x00000000000000000000000000000000000000a1','Hold tee',10,'physical','physical',1,false,true,'active'),
  ('physical-digital-guide','0x00000000000000000000000000000000000000a1','Guide',4,'digital','digital',null,false,false,'archived');
INSERT INTO product_private_resources(product_id,resource_kind,resource_reference) VALUES
  ('physical-digital-guide','external','https://downloads.example/physical-guide.pdf');
UPDATE products SET status='active' WHERE id='physical-digital-guide';

DO $physical_checkout_assertions$
DECLARE
  v_revision bigint;
  v_s1 uuid; v_s2 uuid; v_s3 uuid; v_s4 uuid;
  v_quote jsonb; v_again jsonb; v_result jsonb;
  v_intent uuid; v_intent2 uuid;
  v_order uuid;
BEGIN
  IF physical_checkout_integrity_version() <> 38 THEN RAISE EXCEPTION 'physical checkout integrity version mismatch'; END IF;
  SELECT offer_revision INTO v_revision FROM products WHERE id='physical-hold';
  INSERT INTO commerce_checkout_sessions(product_id,buyer_address,offer_revision)
    VALUES ('physical-hold','0x00000000000000000000000000000000000000b1',v_revision) RETURNING id INTO v_s1;
  INSERT INTO commerce_checkout_sessions(product_id,buyer_address,offer_revision)
    VALUES ('physical-hold','0x00000000000000000000000000000000000000b2',v_revision) RETURNING id INTO v_s2;
  INSERT INTO commerce_checkout_sessions(product_id,buyer_address,offer_revision)
    VALUES ('physical-hold','0x00000000000000000000000000000000000000b3',v_revision) RETURNING id INTO v_s3;
  INSERT INTO commerce_checkout_sessions(product_id,buyer_address,offer_revision)
    VALUES ('physical-hold','0x00000000000000000000000000000000000000b4',v_revision) RETURNING id INTO v_s4;
  INSERT INTO order_delivery_envelopes(checkout_session_id,key_version,envelope)
    SELECT id,'v1','{"ciphertext":"x","iv":"y","authTag":"z","keyVersion":"v1"}'::jsonb
    FROM commerce_checkout_sessions WHERE id IN (v_s1,v_s2,v_s3);

  v_result := reserve_access_payment_intent('0x00000000000000000000000000000000000000b1','store_product','physical-hold',
    null,null,'b1000000-0000-4000-8000-000000000001',null,null,null);
  IF v_result->>'outcome' <> 'checkout_required' THEN RAISE EXCEPTION 'physical quote without checkout: %',v_result; END IF;
  v_result := reserve_access_payment_intent('0x00000000000000000000000000000000000000b1','store_product','physical-hold',
    null,null,'b1000000-0000-4000-8000-000000000002',null,null,null,v_s2);
  IF v_result->>'outcome' <> 'checkout_expired' THEN RAISE EXCEPTION 'physical quote used another buyer session: %',v_result; END IF;
  v_result := reserve_access_payment_intent('0x00000000000000000000000000000000000000b4','store_product','physical-hold',
    null,null,'b4000000-0000-4000-8000-000000000001',null,null,null,v_s4);
  IF v_result->>'outcome' <> 'checkout_expired' THEN RAISE EXCEPTION 'physical quote without delivery envelope: %',v_result; END IF;
  v_result := reserve_access_payment_intent('0x00000000000000000000000000000000000000b1','store_product','physical-digital-guide',
    null,null,'b1000000-0000-4000-8000-000000000003',null,null,null,v_s1);
  IF v_result->>'outcome' <> 'bad_checkout' THEN RAISE EXCEPTION 'digital quote accepted a delivery session: %',v_result; END IF;

  v_quote := reserve_access_payment_intent('0x00000000000000000000000000000000000000b1','store_product','physical-hold',
    null,null,'b1000000-0000-4000-8000-000000000004',null,null,null,v_s1);
  v_intent := (v_quote->>'payment_intent_id')::uuid;
  IF v_quote->>'outcome' <> 'reserved' OR v_quote->>'fulfillment_kind' <> 'physical'
    OR NOT EXISTS (SELECT 1 FROM payment_intents pi JOIN commerce_checkout_sessions c ON c.id=pi.checkout_session_id
      WHERE pi.id=v_intent AND c.id=v_s1 AND c.payment_intent_id=v_intent AND pi.expires_at <= c.expires_at) THEN
    RAISE EXCEPTION 'physical quote was not bound to its checkout session: %',v_quote;
  END IF;
  v_again := reserve_access_payment_intent('0x00000000000000000000000000000000000000b1','store_product','physical-hold',
    null,null,'b1000000-0000-4000-8000-000000000004',null,null,null,v_s1);
  IF v_again->>'payment_intent_id' <> v_quote->>'payment_intent_id' OR v_again->>'fulfillment_kind' <> 'physical' THEN
    RAISE EXCEPTION 'physical quote retry was not idempotent: %',v_again;
  END IF;
  v_again := reserve_access_payment_intent('0x00000000000000000000000000000000000000b1','store_product','physical-hold',
    null,null,'b1000000-0000-4000-8000-000000000004',null,null,null,v_s2);
  IF v_again->>'outcome' <> 'operation_conflict' THEN RAISE EXCEPTION 'physical quote retry swapped sessions: %',v_again; END IF;

  v_result := reserve_access_payment_intent('0x00000000000000000000000000000000000000b2','store_product','physical-hold',
    null,null,'b2000000-0000-4000-8000-000000000001',null,null,null,v_s2);
  IF v_result->>'outcome' <> 'sold_out' THEN RAISE EXCEPTION 'last unit was quoted twice: %',v_result; END IF;

  v_result := confirm_access_payment(v_intent,'0xb1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1',now());
  IF v_result->>'outcome' <> 'payment_confirmed' THEN RAISE EXCEPTION 'physical payment confirmation failed: %',v_result; END IF;
  -- The daily reconcile run can settle after the 30-minute session expired.
  UPDATE commerce_checkout_sessions SET expires_at = now() - interval '1 second' WHERE id=v_s1;
  v_result := settle_commerce_intent(v_intent,'0xb1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1',now());
  v_order := (v_result->>'order_id')::uuid;
  IF v_result->>'outcome' <> 'settled'
    OR NOT EXISTS (SELECT 1 FROM order_delivery_envelopes WHERE order_id=v_order AND checkout_session_id=v_s1)
    OR (SELECT fulfillment_status FROM orders WHERE id=v_order) <> 'pending'
    OR (SELECT inventory FROM products WHERE id='physical-hold') <> 0
    OR (SELECT offer_revision FROM products WHERE id='physical-hold') <> v_revision
    OR physical_units_held('physical-hold') <> 0 THEN
    RAISE EXCEPTION 'bound physical payment did not settle into an order with its delivery: %',v_result;
  END IF;

  -- Restocking keeps open sessions valid and frees exactly one more hold.
  UPDATE products SET inventory=1 WHERE id='physical-hold';
  IF (SELECT offer_revision FROM products WHERE id='physical-hold') <> v_revision THEN
    RAISE EXCEPTION 'inventory change still bumps the offer revision';
  END IF;
  v_result := reserve_access_payment_intent('0x00000000000000000000000000000000000000b2','store_product','physical-hold',
    null,null,'b2000000-0000-4000-8000-000000000002',null,null,null,v_s2);
  v_intent2 := (v_result->>'payment_intent_id')::uuid;
  IF v_result->>'outcome' <> 'reserved' THEN RAISE EXCEPTION 'restocked unit was not quotable: %',v_result; END IF;
  v_result := reserve_access_payment_intent('0x00000000000000000000000000000000000000b3','store_product','physical-hold',
    null,null,'b3000000-0000-4000-8000-000000000001',null,null,null,v_s3);
  IF v_result->>'outcome' <> 'sold_out' THEN RAISE EXCEPTION 'held restocked unit was quoted twice: %',v_result; END IF;

  -- Cleanup keeps a paid, unsettled delivery and deletes an abandoned one.
  v_result := confirm_access_payment(v_intent2,'0xb2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2',now());
  UPDATE commerce_checkout_sessions SET expires_at = now() - interval '1 second' WHERE id IN (v_s2,v_s3);
  PERFORM cleanup_unified_commerce_data();
  IF NOT EXISTS (SELECT 1 FROM order_delivery_envelopes WHERE checkout_session_id=v_s2)
    OR EXISTS (SELECT 1 FROM order_delivery_envelopes WHERE checkout_session_id=v_s3)
    OR NOT EXISTS (SELECT 1 FROM order_delivery_envelopes WHERE order_id=v_order) THEN
    RAISE EXCEPTION 'delivery cleanup removed the wrong envelopes';
  END IF;

  -- A session bound to one intent cannot settle another payment.
  UPDATE payment_intents SET checkout_session_id=v_s1 WHERE id=v_intent2;
  v_result := settle_commerce_intent(v_intent2,'0xb2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2',now());
  IF v_result->>'outcome' NOT IN ('checkout_expired','duplicate_purchase') THEN
    RAISE EXCEPTION 'foreign bound session settled a payment: %',v_result;
  END IF;
END
$physical_checkout_assertions$;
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
