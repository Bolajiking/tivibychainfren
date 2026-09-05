-- Tivi unified access domains: additive expand/migrate/verify phase.
-- This migration intentionally preserves every legacy table, column, reader,
-- and writer. Contraction is deferred until the rollback window is closed.

create table if not exists channel_follows (
  id uuid primary key default gen_random_uuid(),
  creator_id text not null references creators(creator_id) on delete cascade,
  follower_address text not null,
  notification_preferences jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint channel_follows_creator_wallet check (
    creator_id = lower(creator_id) and creator_id ~ '^0x[0-9a-f]{40}$'
  ),
  constraint channel_follows_follower_wallet check (
    follower_address = lower(follower_address) and follower_address ~ '^0x[0-9a-f]{40}$'
  ),
  constraint channel_follows_identity unique (creator_id, follower_address)
);

create table if not exists channel_access_plans (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid not null,
  revision bigint not null check (revision > 0),
  creator_id text not null references creators(creator_id) on delete cascade,
  name text not null check (length(trim(name)) > 0),
  description text,
  status text not null default 'draft' check (status in ('draft', 'active', 'archived')),
  billing_kind text not null check (billing_kind in ('one_time', 'recurring')),
  duration_kind text check (duration_kind in ('permanent', 'fixed')),
  duration_days integer check (duration_days > 0),
  recurring_interval text check (recurring_interval in ('monthly', 'annual')),
  amount_usdc_units bigint not null check (amount_usdc_units > 0),
  payout_recipient text not null,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint channel_access_plans_creator_wallet check (
    creator_id = lower(creator_id) and creator_id ~ '^0x[0-9a-f]{40}$'
  ),
  constraint channel_access_plans_recipient_wallet check (
    payout_recipient = lower(payout_recipient) and payout_recipient ~ '^0x[0-9a-f]{40}$'
  ),
  constraint channel_access_plans_terms check (
    (billing_kind = 'one_time' and duration_kind in ('permanent', 'fixed') and recurring_interval is null
      and ((duration_kind = 'permanent' and duration_days is null)
        or (duration_kind = 'fixed' and duration_days is not null)))
    or
    (billing_kind = 'recurring' and duration_kind is null and duration_days is null
      and recurring_interval in ('monthly', 'annual'))
  ),
  constraint channel_access_plans_identity unique (plan_id, revision),
  constraint channel_access_plans_creator_identity unique (creator_id, plan_id, revision)
);

create table if not exists creator_payout_settings (
  creator_id text primary key references creators(creator_id) on delete cascade,
  payout_recipient text not null,
  updated_at timestamptz not null default now(),
  constraint creator_payout_settings_creator_wallet check (
    creator_id = lower(creator_id) and creator_id ~ '^0x[0-9a-f]{40}$'
  ),
  constraint creator_payout_settings_recipient_wallet check (
    payout_recipient = lower(payout_recipient) and payout_recipient ~ '^0x[0-9a-f]{40}$'
  )
);

create table if not exists channel_access_grants (
  id uuid primary key default gen_random_uuid(),
  creator_id text not null references creators(creator_id) on delete cascade,
  member_address text not null,
  source_plan_id uuid,
  source_plan_revision bigint,
  source_payment_id text not null,
  legacy_tx_hash text,
  legacy_source_subscription_id uuid unique references subscriptions(id),
  grant_kind text not null check (grant_kind in ('permanent', 'fixed_term', 'recurring_term')),
  starts_at timestamptz not null,
  paid_through timestamptz,
  expires_at timestamptz,
  status text not null check (status in ('scheduled', 'active', 'grace', 'expired', 'cancelled')),
  cancelled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint channel_access_grants_creator_wallet check (
    creator_id = lower(creator_id) and creator_id ~ '^0x[0-9a-f]{40}$'
  ),
  constraint channel_access_grants_member_wallet check (
    member_address = lower(member_address) and member_address ~ '^0x[0-9a-f]{40}$'
  ),
  constraint channel_access_grants_source check (
    ((source_plan_id is not null and source_plan_revision is not null and legacy_source_subscription_id is null)
      or (source_plan_id is null and source_plan_revision is null and legacy_source_subscription_id is not null))
    and length(trim(source_payment_id)) > 0
  ),
  constraint channel_access_grants_term check (
    (grant_kind = 'permanent' and paid_through is null and expires_at is null)
    or
    (grant_kind in ('fixed_term', 'recurring_term') and paid_through is not null
      and expires_at is not null and paid_through = expires_at and expires_at > starts_at)
  ),
  constraint channel_access_grants_source_payment unique (source_payment_id),
  constraint channel_access_grants_plan_revision foreign key
    (creator_id, source_plan_id, source_plan_revision)
    references channel_access_plans(creator_id, plan_id, revision)
);

-- Stable event identity is separate from mutable offer revisions. This makes
-- one livestream resource map to exactly one event forever and prevents an
-- event ID from being reused for another resource.
create table if not exists livestream_access_events (
  id uuid primary key default gen_random_uuid(),
  creator_id text not null references creators(creator_id) on delete restrict,
  resource_id text not null check (length(trim(resource_id)) > 0),
  created_at timestamptz not null default now(),
  constraint livestream_access_events_creator_wallet check (
    creator_id = lower(creator_id) and creator_id ~ '^0x[0-9a-f]{40}$'
  ),
  constraint livestream_access_events_resource unique (creator_id, resource_id),
  constraint livestream_access_events_reference unique (creator_id, resource_id, id)
);

create table if not exists content_access_policies (
  id uuid primary key default gen_random_uuid(),
  creator_id text not null references creators(creator_id) on delete cascade,
  resource_kind text not null check (resource_kind in ('livestream', 'vod')),
  resource_id text not null check (length(trim(resource_id)) > 0),
  policy text check (policy in ('public', 'members_only', 'one_time_only', 'members_or_one_time')),
  amount_usdc_units bigint,
  includes_replay boolean,
  canonical_replay_id text,
  livestream_event_id uuid,
  offer_revision bigint not null default 1 check (offer_revision > 0),
  is_current boolean not null default true,
  resolution_state text not null default 'active' check (resolution_state in ('active', 'legacy_only')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint content_access_policies_creator_wallet check (
    creator_id = lower(creator_id) and creator_id ~ '^0x[0-9a-f]{40}$'
  ),
  constraint content_access_policies_offer check (
    (resolution_state = 'legacy_only' and policy is null and amount_usdc_units is null)
    or
    (resolution_state = 'active' and policy in ('public', 'members_only') and amount_usdc_units is null)
    or
    (resolution_state = 'active' and policy in ('one_time_only', 'members_or_one_time')
      and amount_usdc_units is not null and amount_usdc_units > 0)
  ),
  constraint content_access_policies_replay check (
    (resource_kind = 'vod' and livestream_event_id is null
      and includes_replay is null and canonical_replay_id is null)
    or (resource_kind = 'livestream' and livestream_event_id is not null)
  ),
  constraint content_access_policies_identity unique (creator_id, resource_kind, resource_id, offer_revision),
  constraint content_access_policies_event_revision unique
    (creator_id, resource_kind, resource_id, offer_revision, livestream_event_id),
  constraint content_access_policies_livestream_event foreign key
    (creator_id, resource_id, livestream_event_id)
    references livestream_access_events(creator_id, resource_id, id)
);

create table if not exists content_entitlements (
  id uuid primary key default gen_random_uuid(),
  buyer_address text not null,
  creator_id text not null references creators(creator_id) on delete cascade,
  resource_kind text not null check (resource_kind in ('livestream', 'vod')),
  resource_id text not null check (length(trim(resource_id)) > 0),
  source_offer_revision bigint not null check (source_offer_revision > 0),
  source_payment_id text not null,
  livestream_event_id uuid,
  settled_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint content_entitlements_buyer_wallet check (
    buyer_address = lower(buyer_address) and buyer_address ~ '^0x[0-9a-f]{40}$'
  ),
  constraint content_entitlements_creator_wallet check (
    creator_id = lower(creator_id) and creator_id ~ '^0x[0-9a-f]{40}$'
  ),
  constraint content_entitlements_event_scope check (
    (resource_kind = 'livestream' and livestream_event_id is not null)
    or (resource_kind = 'vod' and livestream_event_id is null)
  ),
  constraint content_entitlements_identity unique (buyer_address, resource_kind, resource_id),
  constraint content_entitlements_source_payment unique (source_payment_id),
  constraint content_entitlements_policy_revision foreign key
    (creator_id, resource_kind, resource_id, source_offer_revision)
    references content_access_policies(creator_id, resource_kind, resource_id, offer_revision),
  constraint content_entitlements_livestream_event foreign key
    (creator_id, resource_kind, resource_id, source_offer_revision, livestream_event_id)
    references content_access_policies
      (creator_id, resource_kind, resource_id, offer_revision, livestream_event_id)
);

create table if not exists content_replay_replacement_audit (
  id uuid primary key default gen_random_uuid(),
  creator_id text not null references creators(creator_id) on delete restrict,
  livestream_event_id uuid not null,
  livestream_resource_id text not null check (length(trim(livestream_resource_id)) > 0),
  previous_replay_id text,
  new_replay_id text not null check (length(trim(new_replay_id)) > 0),
  policy_offer_revision bigint not null check (policy_offer_revision > 0),
  changed_at timestamptz not null default now(),
  constraint content_replay_replacement_audit_creator_wallet check (
    creator_id = lower(creator_id) and creator_id ~ '^0x[0-9a-f]{40}$'
  ),
  constraint content_replay_replacement_audit_event_scope foreign key
    (creator_id, livestream_resource_id, livestream_event_id)
    references livestream_access_events(creator_id, resource_id, id) on delete restrict,
  constraint content_replay_replacement_audit_identity unique
    (livestream_event_id, new_replay_id, policy_offer_revision)
);

create table if not exists access_migration_quarantine (
  id uuid primary key default gen_random_uuid(),
  source_table text not null check (source_table in ('subscriptions', 'streams', 'videos')),
  source_key text not null check (length(trim(source_key)) > 0),
  reason text not null check (reason in (
    'ambiguous_resource_policy',
    'ambiguous_legacy_subscription',
    'invalid_paid_user_wallet',
    'superseded_legacy_channel_grant',
    'invalid_wallet_identity',
    'orphan_creator'
  )),
  source_snapshot jsonb not null default '{}'::jsonb,
  status text not null default 'unresolved' check (status in ('unresolved', 'resolved', 'permanent_quarantine')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolution_note text,
  constraint access_migration_quarantine_identity unique (source_table, source_key, reason)
);

create table if not exists access_feature_state (
  feature_key text primary key,
  phase text not null check (phase in ('compare', 'new_reads', 'legacy_rollback_closed')),
  changed_at timestamptz not null default now(),
  changed_by text,
  constraint access_feature_state_key check (feature_key = 'unified_access')
);

-- Every FK and authorization/read predicate has an index that is not already
-- covered by a leading unique/primary-key column set.
create index if not exists channel_access_plans_creator_idx
  on channel_access_plans(creator_id, status);
create unique index if not exists channel_access_plans_one_active_revision_idx
  on channel_access_plans(creator_id, plan_id) where status = 'active';
create index if not exists channel_access_grants_member_idx
  on channel_access_grants(member_address, status, expires_at);
-- Preserve expired/cancelled history while allowing only one access-bearing
-- relationship for a creator/member pair at a time.
alter table channel_access_grants
  drop constraint if exists channel_access_grants_identity;
create unique index if not exists channel_access_grants_current_identity_idx
  on channel_access_grants(creator_id, member_address)
  where status in ('scheduled', 'active', 'grace');
create index if not exists channel_access_grants_plan_idx
  on channel_access_grants(creator_id, source_plan_id, source_plan_revision);
create index if not exists content_access_policies_creator_idx
  on content_access_policies(creator_id, resolution_state);
create unique index if not exists content_access_policies_current_idx
  on content_access_policies(resource_kind, resource_id) where is_current;
create index if not exists content_access_policies_current_replay_lookup_idx
  on content_access_policies(creator_id, canonical_replay_id, livestream_event_id)
  where resource_kind = 'livestream' and is_current and resolution_state = 'active'
    and canonical_replay_id is not null;
create index if not exists content_entitlements_creator_idx
  on content_entitlements(creator_id, buyer_address);
create index if not exists content_entitlements_resource_idx
  on content_entitlements(resource_kind, resource_id, buyer_address);
create index if not exists content_entitlements_policy_revision_idx
  on content_entitlements(creator_id, resource_kind, resource_id, source_offer_revision);
create index if not exists content_replay_replacement_audit_creator_idx
  on content_replay_replacement_audit(creator_id, changed_at desc);
create index if not exists access_migration_quarantine_status_idx
  on access_migration_quarantine(status, reason);

create or replace function protect_livestream_access_event()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'livestream event identities are immutable';
end;
$$;
drop trigger if exists livestream_access_event_immutable on livestream_access_events;
create trigger livestream_access_event_immutable
before update or delete on livestream_access_events
for each row execute function protect_livestream_access_event();
revoke all on function protect_livestream_access_event() from public, anon, authenticated;
grant execute on function protect_livestream_access_event() to service_role;

create or replace function protect_published_channel_access_plan_revision()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'DELETE' then
    if old.published_at is not null then
      raise exception 'channel access plan revisions are immutable';
    end if;
    return old;
  end if;
  if old.published_at is not null
    and new.status is distinct from old.status
    and not (old.status = 'active' and new.status = 'archived') then
    raise exception 'invalid channel access plan lifecycle transition';
  end if;
  if old.published_at is not null and (
    new.id is distinct from old.id
    or new.plan_id is distinct from old.plan_id
    or new.revision is distinct from old.revision
    or new.creator_id is distinct from old.creator_id
    or new.name is distinct from old.name
    or new.description is distinct from old.description
    or new.billing_kind is distinct from old.billing_kind
    or new.duration_kind is distinct from old.duration_kind
    or new.duration_days is distinct from old.duration_days
    or new.recurring_interval is distinct from old.recurring_interval
    or new.amount_usdc_units is distinct from old.amount_usdc_units
    or new.payout_recipient is distinct from old.payout_recipient
    or new.published_at is distinct from old.published_at
    or new.created_at is distinct from old.created_at
  ) then
    raise exception 'channel access plan revisions are immutable';
  end if;
  return new;
end;
$$;
drop trigger if exists channel_access_plan_revision_immutable on channel_access_plans;
create trigger channel_access_plan_revision_immutable
before update or delete on channel_access_plans
for each row execute function protect_published_channel_access_plan_revision();
revoke all on function protect_published_channel_access_plan_revision() from public, anon, authenticated;
grant execute on function protect_published_channel_access_plan_revision() to service_role;

-- Publish creates a new immutable revision and archives the prior sellable
-- revision in one transaction. Identity and payout are supplied only by the
-- authenticated server route; clients cannot call this RPC.
create or replace function publish_channel_access_plan(
  p_creator_id text,
  p_plan_id uuid,
  p_name text,
  p_description text,
  p_billing_kind text,
  p_duration_kind text,
  p_duration_days integer,
  p_recurring_interval text,
  p_amount_usdc_units bigint
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_revision bigint;
  v_payout_recipient text;
  v_row channel_access_plans%rowtype;
begin
  if p_creator_id <> lower(p_creator_id) or p_creator_id !~ '^0x[0-9a-f]{40}$' then
    raise exception 'invalid plan identity';
  end if;
  if not exists (select 1 from creators where creator_id = p_creator_id) then
    raise exception 'creator not found';
  end if;
  if exists (select 1 from channel_access_plans where plan_id = p_plan_id and creator_id <> p_creator_id) then
    raise exception 'plan belongs to another creator';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_creator_id || ':channel-plans', 0));
  select coalesce((select payout_recipient from creator_payout_settings where creator_id = p_creator_id), p_creator_id)
    into v_payout_recipient;
  select coalesce(max(revision), 0) + 1 into v_revision
  from channel_access_plans
  where creator_id = p_creator_id and plan_id = p_plan_id;

  update channel_access_plans
  set status = 'archived', updated_at = now()
  where creator_id = p_creator_id and plan_id = p_plan_id and status = 'active';

  insert into channel_access_plans (
    plan_id, revision, creator_id, name, description, status,
    billing_kind, duration_kind, duration_days, recurring_interval,
    amount_usdc_units, payout_recipient, published_at
  ) values (
    p_plan_id, v_revision, p_creator_id, trim(p_name), nullif(trim(p_description), ''), 'active',
    p_billing_kind, p_duration_kind, p_duration_days, p_recurring_interval,
    p_amount_usdc_units, v_payout_recipient, now()
  ) returning * into v_row;

  return to_jsonb(v_row);
end;
$$;
revoke all on function publish_channel_access_plan(text, uuid, text, text, text, text, integer, text, bigint) from public, anon, authenticated;
grant execute on function publish_channel_access_plan(text, uuid, text, text, text, text, integer, text, bigint) to service_role;

create or replace function archive_channel_access_plan(
  p_creator_id text,
  p_plan_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_changed bigint;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_creator_id || ':channel-plans', 0));
  update channel_access_plans
  set status = 'archived', updated_at = now()
  where creator_id = p_creator_id and plan_id = p_plan_id and status = 'active';
  get diagnostics v_changed = row_count;
  return v_changed > 0;
end;
$$;
revoke all on function archive_channel_access_plan(text, uuid) from public, anon, authenticated;
grant execute on function archive_channel_access_plan(text, uuid) to service_role;

create or replace function archive_all_channel_access_plans(p_creator_id text)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  v_changed bigint;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_creator_id || ':channel-plans', 0));
  update channel_access_plans
  set status = 'archived', updated_at = now()
  where creator_id = p_creator_id and status = 'active';
  get diagnostics v_changed = row_count;
  return v_changed;
end;
$$;
revoke all on function archive_all_channel_access_plans(text) from public, anon, authenticated;
grant execute on function archive_all_channel_access_plans(text) to service_role;

create or replace function change_creator_payout_recipient(p_creator_id text, p_payout_recipient text)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  v_current text;
  v_revision bigint;
  v_changed bigint := 0;
  v_plan channel_access_plans%rowtype;
begin
  if p_creator_id <> lower(p_creator_id) or p_creator_id !~ '^0x[0-9a-f]{40}$'
    or p_payout_recipient <> lower(p_payout_recipient) or p_payout_recipient !~ '^0x[0-9a-f]{40}$' then
    raise exception 'invalid payout identity';
  end if;
  if not exists (select 1 from creators where creator_id = p_creator_id) then
    raise exception 'creator not found';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_creator_id || ':channel-plans', 0));
  select coalesce((select payout_recipient from creator_payout_settings where creator_id = p_creator_id), p_creator_id)
    into v_current;
  if v_current = p_payout_recipient then return 0; end if;

  insert into creator_payout_settings (creator_id, payout_recipient, updated_at)
  values (p_creator_id, p_payout_recipient, now())
  on conflict (creator_id) do update
    set payout_recipient = excluded.payout_recipient, updated_at = excluded.updated_at;

  for v_plan in
    select * from channel_access_plans
    where creator_id = p_creator_id and status = 'active'
    order by plan_id for update
  loop
    update channel_access_plans set status = 'archived', updated_at = now() where id = v_plan.id;
    select coalesce(max(revision), 0) + 1 into v_revision
      from channel_access_plans where creator_id = p_creator_id and plan_id = v_plan.plan_id;
    insert into channel_access_plans (
      plan_id, revision, creator_id, name, description, status,
      billing_kind, duration_kind, duration_days, recurring_interval,
      amount_usdc_units, payout_recipient, published_at
    ) values (
      v_plan.plan_id, v_revision, v_plan.creator_id, v_plan.name, v_plan.description, 'active',
      v_plan.billing_kind, v_plan.duration_kind, v_plan.duration_days, v_plan.recurring_interval,
      v_plan.amount_usdc_units, p_payout_recipient, now()
    );
    v_changed := v_changed + 1;
  end loop;
  return v_changed;
end;
$$;
revoke all on function change_creator_payout_recipient(text, text) from public, anon, authenticated;
grant execute on function change_creator_payout_recipient(text, text) to service_role;

create or replace function get_creator_payout_recipient(p_creator_id text)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((select payout_recipient from creator_payout_settings where creator_id = p_creator_id), p_creator_id);
$$;
revoke all on function get_creator_payout_recipient(text) from public, anon, authenticated;
grant execute on function get_creator_payout_recipient(text) to service_role;

-- Return bigint amounts as text so the API never loses USDC precision in JSON.
create or replace function get_channel_access_plans(p_creator_id text, p_include_archived boolean default false)
returns table (
  plan_id uuid, revision bigint, creator_id text, payout_recipient text,
  name text, description text, status text, billing_kind text,
  duration_kind text, duration_days integer, recurring_interval text,
  amount_usdc_units text, published_at timestamptz, created_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select p.plan_id, p.revision, p.creator_id, p.payout_recipient,
    p.name, p.description, p.status, p.billing_kind,
    p.duration_kind, p.duration_days, p.recurring_interval,
    p.amount_usdc_units::text, p.published_at, p.created_at
  from channel_access_plans p
  where p.creator_id = p_creator_id
    and p.published_at is not null
    and ((not p_include_archived and p.status = 'active')
      or (p_include_archived and p.status in ('active', 'archived')))
  order by p.created_at desc, p.revision desc;
$$;
revoke all on function get_channel_access_plans(text, boolean) from public, anon, authenticated;
grant execute on function get_channel_access_plans(text, boolean) to service_role;

create or replace function protect_content_access_policy_revision()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'content access policy revisions are immutable';
  end if;
  if new.id is distinct from old.id
    or new.creator_id is distinct from old.creator_id
    or new.resource_kind is distinct from old.resource_kind
    or new.resource_id is distinct from old.resource_id
    or new.policy is distinct from old.policy
    or new.amount_usdc_units is distinct from old.amount_usdc_units
    or new.includes_replay is distinct from old.includes_replay
    or new.canonical_replay_id is distinct from old.canonical_replay_id
    or new.livestream_event_id is distinct from old.livestream_event_id
    or new.offer_revision is distinct from old.offer_revision
    or new.resolution_state is distinct from old.resolution_state
    or new.created_at is distinct from old.created_at then
    raise exception 'content access policy revisions are immutable';
  end if;
  return new;
end;
$$;
drop trigger if exists content_access_policy_revision_immutable on content_access_policies;
create trigger content_access_policy_revision_immutable
before update or delete on content_access_policies
for each row execute function protect_content_access_policy_revision();
revoke all on function protect_content_access_policy_revision() from public, anon, authenticated;
grant execute on function protect_content_access_policy_revision() to service_role;

-- Snapshot the creator's current channel default exactly once, when a resource
-- first enters the system. Later channel-plan changes never rewrite published
-- content; only the explicit revision function below may change its policy.
create or replace function ensure_content_access_policy(
  p_creator_id text,
  p_resource_kind text,
  p_resource_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_creator_id text := lower(trim(p_creator_id));
  v_event_id uuid;
  v_policy text;
  v_row content_access_policies%rowtype;
begin
  if v_creator_id !~ '^0x[0-9a-f]{40}$'
    or p_resource_kind not in ('livestream', 'vod')
    or length(trim(p_resource_id)) = 0 then
    raise exception 'invalid content policy identity';
  end if;
  if (p_resource_kind = 'livestream' and not exists (
      select 1 from streams where creator_id = v_creator_id and playback_id = p_resource_id
    )) or (p_resource_kind = 'vod' and not exists (
      select 1 from videos where creator_id = v_creator_id and playback_id = p_resource_id
    )) then
    raise exception 'content resource not found';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('content-policy:' || p_resource_kind || ':' || p_resource_id, 0));
  select * into v_row from content_access_policies
  where creator_id = v_creator_id and resource_kind = p_resource_kind
    and resource_id = p_resource_id and is_current
  for update;
  if found then
    return to_jsonb(v_row) || jsonb_build_object('amount_usdc_units', v_row.amount_usdc_units::text);
  end if;

  if p_resource_kind = 'livestream' then
    insert into livestream_access_events (creator_id, resource_id)
    values (v_creator_id, p_resource_id)
    on conflict (creator_id, resource_id) do nothing;
    select id into strict v_event_id from livestream_access_events
      where creator_id = v_creator_id and resource_id = p_resource_id;
  end if;
  v_policy := case when exists (
    select 1 from channel_access_plans
    where creator_id = v_creator_id and status = 'active' and published_at is not null
  ) then 'members_only' else 'public' end;

  insert into content_access_policies (
    creator_id, resource_kind, resource_id, policy, amount_usdc_units,
    includes_replay, canonical_replay_id, livestream_event_id,
    offer_revision, is_current, resolution_state
  ) values (
    v_creator_id, p_resource_kind, p_resource_id, v_policy, null,
    case when p_resource_kind = 'livestream' then true else null end,
    null, v_event_id, 1, true, 'active'
  ) returning * into v_row;

  if p_resource_kind = 'livestream' then
    update streams set view_mode = (case when v_policy = 'public' then 'free' else 'monthly' end)::view_mode, amount = 0
      where creator_id = v_creator_id and playback_id = p_resource_id;
  else
    update videos set view_mode = (case when v_policy = 'public' then 'free' else 'monthly' end)::view_mode, amount = 0
      where creator_id = v_creator_id and playback_id = p_resource_id;
  end if;
  return to_jsonb(v_row) || jsonb_build_object('amount_usdc_units', null);
end;
$$;
revoke all on function ensure_content_access_policy(text, text, text) from public, anon, authenticated;
grant execute on function ensure_content_access_policy(text, text, text) to service_role;

create or replace function initialize_content_access_policy()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform ensure_content_access_policy(new.creator_id, tg_argv[0], new.playback_id);
  return new;
end;
$$;
drop trigger if exists streams_content_access_policy_after_insert on streams;
create trigger streams_content_access_policy_after_insert
after insert on streams for each row
execute function initialize_content_access_policy('livestream');
drop trigger if exists videos_content_access_policy_after_insert on videos;
create trigger videos_content_access_policy_after_insert
after insert on videos for each row
execute function initialize_content_access_policy('vod');
revoke all on function initialize_content_access_policy() from public, anon, authenticated;
grant execute on function initialize_content_access_policy() to service_role;

create or replace function publish_content_access_policy(
  p_creator_id text,
  p_resource_kind text,
  p_resource_id text,
  p_policy text,
  p_amount_usdc_units bigint,
  p_includes_replay boolean
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_creator_id text := lower(trim(p_creator_id));
  v_current content_access_policies%rowtype;
  v_row content_access_policies%rowtype;
  v_revision bigint;
  v_legacy_mode view_mode;
  v_legacy_amount numeric;
begin
  if p_policy not in ('public', 'members_only', 'one_time_only', 'members_or_one_time')
    or (p_policy in ('public', 'members_only') and p_amount_usdc_units is not null)
    or (p_policy in ('one_time_only', 'members_or_one_time') and coalesce(p_amount_usdc_units, 0) <= 0)
    or (p_resource_kind = 'vod' and p_includes_replay is not null)
    or (p_resource_kind = 'livestream' and p_includes_replay is null) then
    raise exception 'invalid content policy terms';
  end if;
  perform ensure_content_access_policy(v_creator_id, p_resource_kind, p_resource_id);
  perform pg_advisory_xact_lock(hashtextextended('content-policy:' || p_resource_kind || ':' || p_resource_id, 0));
  select * into strict v_current from content_access_policies
    where creator_id = v_creator_id and resource_kind = p_resource_kind
      and resource_id = p_resource_id and is_current
    for update;

  if v_current.resolution_state = 'active'
    and v_current.policy = p_policy
    and v_current.amount_usdc_units is not distinct from p_amount_usdc_units
    and v_current.includes_replay is not distinct from p_includes_replay then
    return to_jsonb(v_current) || jsonb_build_object('amount_usdc_units', v_current.amount_usdc_units::text);
  end if;

  select coalesce(max(offer_revision), 0) + 1 into v_revision
    from content_access_policies
    where creator_id = v_creator_id and resource_kind = p_resource_kind and resource_id = p_resource_id;
  update content_access_policies set is_current = false, updated_at = now() where id = v_current.id;
  insert into content_access_policies (
    creator_id, resource_kind, resource_id, policy, amount_usdc_units,
    includes_replay, canonical_replay_id, livestream_event_id,
    offer_revision, is_current, resolution_state
  ) values (
    v_creator_id, p_resource_kind, p_resource_id, p_policy, p_amount_usdc_units,
    p_includes_replay, v_current.canonical_replay_id, v_current.livestream_event_id,
    v_revision, true, 'active'
  ) returning * into v_row;

  v_legacy_mode := case when p_policy = 'public' then 'free'
    when p_policy = 'members_only' then 'monthly' else 'one-time' end;
  v_legacy_amount := coalesce(p_amount_usdc_units, 0)::numeric / 1000000;
  if p_resource_kind = 'livestream' then
    update streams set view_mode = v_legacy_mode, amount = v_legacy_amount
      where creator_id = v_creator_id and playback_id = p_resource_id;
  else
    update videos set view_mode = v_legacy_mode, amount = v_legacy_amount
      where creator_id = v_creator_id and playback_id = p_resource_id;
  end if;
  return to_jsonb(v_row) || jsonb_build_object('amount_usdc_units', v_row.amount_usdc_units::text);
end;
$$;
revoke all on function publish_content_access_policy(text, text, text, text, bigint, boolean) from public, anon, authenticated;
grant execute on function publish_content_access_policy(text, text, text, text, bigint, boolean) to service_role;

create or replace function get_content_access_policy(p_resource_kind text, p_resource_id text)
returns table (
  resource_kind text, resource_id text, policy text, amount_usdc_units text,
  includes_replay boolean, canonical_replay_id text, livestream_event_id uuid,
  offer_revision bigint, resolution_state text, created_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select p.resource_kind, p.resource_id, p.policy, p.amount_usdc_units::text,
    p.includes_replay, p.canonical_replay_id, p.livestream_event_id,
    p.offer_revision, p.resolution_state, p.created_at
  from content_access_policies p
  where p.resource_kind = p_resource_kind and p.resource_id = p_resource_id and p.is_current;
$$;
revoke all on function get_content_access_policy(text, text) from public, anon, authenticated;
grant execute on function get_content_access_policy(text, text) to service_role;

create or replace function replace_content_canonical_replay(
  p_creator_id text,
  p_livestream_resource_id text,
  p_new_replay_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_creator_id text := lower(trim(p_creator_id));
  v_current content_access_policies%rowtype;
  v_row content_access_policies%rowtype;
  v_revision bigint;
  v_phase text;
  v_buyers text[] := '{}'::text[];
begin
  perform pg_advisory_xact_lock(hashtextextended('content-policy:livestream:' || p_livestream_resource_id, 0));
  select * into strict v_current from content_access_policies
    where creator_id = v_creator_id and resource_kind = 'livestream'
      and resource_id = p_livestream_resource_id and is_current
      and resolution_state = 'active'
    for update;
  if not exists (
    select 1 from videos where creator_id = v_creator_id and playback_id = p_new_replay_id
  ) then raise exception 'canonical replay not found'; end if;
  if v_current.canonical_replay_id = p_new_replay_id then
    return to_jsonb(v_current) || jsonb_build_object('amount_usdc_units', v_current.amount_usdc_units::text);
  end if;

  select coalesce(max(offer_revision), 0) + 1 into v_revision from content_access_policies
    where creator_id = v_creator_id and resource_kind = 'livestream' and resource_id = p_livestream_resource_id;
  if v_current.canonical_replay_id is not null then
    update videos set disabled = true
      where creator_id = v_creator_id and playback_id = v_current.canonical_replay_id;
  end if;
  update videos set disabled = false
    where creator_id = v_creator_id and playback_id = p_new_replay_id;
  update content_access_policies set is_current = false, updated_at = now() where id = v_current.id;
  insert into content_access_policies (
    creator_id, resource_kind, resource_id, policy, amount_usdc_units,
    includes_replay, canonical_replay_id, livestream_event_id,
    offer_revision, is_current, resolution_state
  ) values (
    v_creator_id, 'livestream', p_livestream_resource_id, v_current.policy,
    v_current.amount_usdc_units, v_current.includes_replay, p_new_replay_id,
    v_current.livestream_event_id, v_revision, true, 'active'
  ) returning * into v_row;

  select phase into strict v_phase from access_feature_state
    where feature_key = 'unified_access' for share;
  if v_phase <> 'legacy_rollback_closed' then
    select coalesce(array_agg(distinct e.buyer_address), '{}'::text[]) into v_buyers
    from content_entitlements e
    join content_access_policies accepted
      on accepted.creator_id = e.creator_id
      and accepted.resource_kind = e.resource_kind
      and accepted.resource_id = e.resource_id
      and accepted.offer_revision = e.source_offer_revision
      and accepted.livestream_event_id = e.livestream_event_id
    where e.creator_id = v_creator_id
      and e.resource_kind = 'livestream'
      and e.resource_id = p_livestream_resource_id
      and e.livestream_event_id = v_current.livestream_event_id
      and accepted.includes_replay = true;
    update videos v set paid_users = (
      select coalesce(array_agg(distinct lower(wallet)), '{}'::text[])
      from unnest(coalesce(v.paid_users, '{}'::text[]) || v_buyers) as buyer(wallet)
      where lower(wallet) ~ '^0x[0-9a-f]{40}$'
    ) where v.creator_id = v_creator_id and v.playback_id = p_new_replay_id;
  end if;

  insert into content_replay_replacement_audit (
    creator_id, livestream_event_id, livestream_resource_id,
    previous_replay_id, new_replay_id, policy_offer_revision
  ) values (
    v_creator_id, v_current.livestream_event_id, p_livestream_resource_id,
    v_current.canonical_replay_id, p_new_replay_id, v_revision
  );
  return to_jsonb(v_row) || jsonb_build_object('amount_usdc_units', v_row.amount_usdc_units::text);
end;
$$;
revoke all on function replace_content_canonical_replay(text, text, text) from public, anon, authenticated;
grant execute on function replace_content_canonical_replay(text, text, text) to service_role;

-- Start in compare mode. A later explicitly authorized release migration may
-- advance this row; retries never move it forwards or backwards implicitly.
insert into access_feature_state (feature_key, phase)
values ('unified_access', 'compare')
on conflict (feature_key) do nothing;

-- One transaction owns both the canonical free relationship and its temporary
-- rollback mirror. The mirror is deliberately view_mode=free, which the
-- patched legacy playback reader rejects, so following can never grant access.
create or replace function follow_channel(p_creator_id text, p_follower_address text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_creator_id text := lower(trim(p_creator_id));
  v_follower_address text := lower(trim(p_follower_address));
  v_phase text;
  v_inserted boolean := false;
  v_follower_count bigint;
begin
  if v_creator_id !~ '^0x[0-9a-f]{40}$'
     or v_follower_address !~ '^0x[0-9a-f]{40}$' then
    raise exception 'invalid follow identity';
  end if;
  if v_creator_id = v_follower_address then
    raise exception 'a creator cannot follow their own channel';
  end if;
  if not exists (select 1 from creators where creator_id = v_creator_id) then
    raise exception 'channel not found';
  end if;

  select phase into strict v_phase
  from access_feature_state
  where feature_key = 'unified_access'
  for share;

  -- Serialize a creator/follower pair so an existing canonical row cannot let
  -- concurrent compatibility writes create duplicate legacy mirrors.
  perform pg_advisory_xact_lock(hashtextextended('follow:' || v_creator_id || ':' || v_follower_address, 0));

  insert into channel_follows (creator_id, follower_address)
  values (v_creator_id, v_follower_address)
  on conflict (creator_id, follower_address) do nothing;
  v_inserted := found;

  if v_phase <> 'legacy_rollback_closed' and not exists (
    select 1 from subscriptions s
    where lower(s.creator_id) = v_creator_id
      and lower(s.subscriber_address) = v_follower_address
      and s.view_mode = 'free'
  ) then
    insert into subscriptions (
      creator_id, subscriber_address, view_mode, amount, expires_at
    ) values (
      v_creator_id, v_follower_address, 'free', 0, null
    );
  end if;

  select count(*) into v_follower_count
  from channel_follows
  where creator_id = v_creator_id;

  return jsonb_build_object(
    'following', true,
    'inserted', v_inserted,
    'follower_count', v_follower_count
  );
end;
$$;
revoke all on function follow_channel(text, text) from public, anon, authenticated;
grant execute on function follow_channel(text, text) to service_role;

-- Server-side aggregation prevents PostgREST row limits from truncating
-- public follower rankings or creator member totals.
create or replace function get_channel_audience_counts(p_creator_ids text[] default null)
returns table (creator_id text, follower_count bigint, active_member_count bigint)
language sql
stable
security definer
set search_path = public
as $$
  select c.creator_id,
    (select count(*) from channel_follows f where f.creator_id = c.creator_id) as follower_count,
    (select count(distinct g.member_address)
      from channel_access_grants g
      where g.creator_id = c.creator_id
        and g.starts_at <= now()
        and (
          (g.status = 'active' and (
            (g.grant_kind = 'permanent' and g.expires_at is null)
            or (g.grant_kind in ('fixed_term', 'recurring_term') and g.expires_at > now())
          ))
          or (g.status = 'grace' and g.grant_kind = 'recurring_term' and g.expires_at > now())
        )
    ) as active_member_count
  from creators c
  where p_creator_ids is null or c.creator_id = any(p_creator_ids);
$$;
revoke all on function get_channel_audience_counts(text[]) from public, anon, authenticated;
grant execute on function get_channel_audience_counts(text[]) to service_role;

create or replace function get_followed_channel_summaries(p_follower_address text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'creatorId', c.creator_id,
    'username', c.username,
    'displayName', c.display_name,
    'avatarColor', c.avatar_color,
    'avatarUrl', c.avatar_url
  ) order by f.created_at desc), '[]'::jsonb)
  from channel_follows f
  join creators c on c.creator_id = f.creator_id
  where f.follower_address = lower(trim(p_follower_address));
$$;
revoke all on function get_followed_channel_summaries(text) from public, anon, authenticated;
grant execute on function get_followed_channel_summaries(text) to service_role;

-- Free legacy subscriptions are relationships only. Canonicalizable EVM pairs
-- with an existing canonical creator map exactly once; malformed and orphaned
-- source rows remain available to the legacy reader and are quarantined below.
insert into channel_follows (creator_id, follower_address, created_at, updated_at)
select lower(trim(s.creator_id)), lower(trim(s.subscriber_address)),
  min(coalesce(s.subscribed_at, now())), max(coalesce(s.subscribed_at, now()))
from subscriptions s
join creators c on c.creator_id = lower(trim(s.creator_id))
where view_mode = 'free'
  and lower(trim(s.creator_id)) ~ '^0x[0-9a-f]{40}$'
  and c.creator_id = lower(c.creator_id) and c.creator_id ~ '^0x[0-9a-f]{40}$'
  and lower(trim(s.subscriber_address)) ~ '^0x[0-9a-f]{40}$'
group by lower(trim(s.creator_id)), lower(trim(s.subscriber_address))
on conflict (creator_id, follower_address) do nothing;

-- A paid legacy monthly row proves only a fixed paid-through term. It does not
-- prove automatic renewal. Consolidate duplicate rows to the longest known
-- term so the new unique creator/member relationship cannot double-authorize.
with ranked_legacy_grants as (
  select s.*,
    row_number() over (
      partition by lower(trim(s.creator_id)), lower(trim(s.subscriber_address))
      order by s.expires_at desc, s.subscribed_at desc, s.id desc
    ) as relationship_rank
  from subscriptions s
  where s.view_mode = 'monthly'
    and s.amount > 0
    and s.expires_at is not null
    and s.expires_at > s.subscribed_at
    and lower(trim(s.creator_id)) ~ '^0x[0-9a-f]{40}$'
    and lower(trim(s.subscriber_address)) ~ '^0x[0-9a-f]{40}$'
    and exists (select 1 from creators c where c.creator_id = lower(trim(s.creator_id))
      and c.creator_id = lower(c.creator_id) and c.creator_id ~ '^0x[0-9a-f]{40}$')
)
insert into channel_access_grants (
  creator_id, member_address, source_payment_id, legacy_tx_hash, legacy_source_subscription_id,
  grant_kind, starts_at, paid_through, expires_at, status, created_at, updated_at
)
select
  lower(trim(creator_id)), lower(trim(subscriber_address)),
  'legacy-subscription:' || id::text, nullif(lower(tx_hash), ''), id,
  'fixed_term', subscribed_at, expires_at, expires_at,
  case when expires_at > now() then 'active' else 'expired' end,
  subscribed_at, subscribed_at
from ranked_legacy_grants
where relationship_rank = 1
on conflict (legacy_source_subscription_id) do nothing;

-- Preserve every non-winning duplicate for human review instead of silently
-- discarding its payment history or creating overlapping grants.
with ranked_legacy_grants as (
  select s.*,
    row_number() over (
      partition by lower(trim(s.creator_id)), lower(trim(s.subscriber_address))
      order by s.expires_at desc nulls last, s.subscribed_at desc, s.id desc
    ) as relationship_rank
  from subscriptions s
  where s.view_mode = 'monthly'
    and s.amount > 0 and s.expires_at is not null and s.expires_at > s.subscribed_at
    and lower(trim(s.creator_id)) ~ '^0x[0-9a-f]{40}$'
    and lower(trim(s.subscriber_address)) ~ '^0x[0-9a-f]{40}$'
    and exists (select 1 from creators c where c.creator_id = lower(trim(s.creator_id))
      and c.creator_id = lower(c.creator_id) and c.creator_id ~ '^0x[0-9a-f]{40}$')
)
insert into access_migration_quarantine (source_table, source_key, reason, source_snapshot)
select 'subscriptions', id::text, 'superseded_legacy_channel_grant',
  jsonb_build_object('creator_id', lower(trim(creator_id)), 'subscriber_address', lower(trim(subscriber_address)), 'expires_at', expires_at)
from ranked_legacy_grants
where relationship_rank > 1
on conflict (source_table, source_key, reason) do nothing;

-- Invalid wallet-shaped identities never enter the new access domains.
insert into access_migration_quarantine (source_table, source_key, reason, source_snapshot)
select 'subscriptions', s.id::text, 'invalid_wallet_identity',
  jsonb_build_object('creator_fingerprint', md5(coalesce(s.creator_id, '<null>')),
    'member_fingerprint', md5(coalesce(s.subscriber_address, '<null>')), 'view_mode', s.view_mode::text)
from subscriptions s
where lower(trim(s.creator_id)) !~ '^0x[0-9a-f]{40}$'
   or lower(trim(s.subscriber_address)) !~ '^0x[0-9a-f]{40}$'
on conflict (source_table, source_key, reason) do nothing;

-- A syntactically valid source may still reference no canonical creator.
insert into access_migration_quarantine (source_table, source_key, reason, source_snapshot)
select 'subscriptions', s.id::text, 'orphan_creator',
  jsonb_build_object('creator_id', lower(trim(s.creator_id)), 'view_mode', s.view_mode::text)
from subscriptions s
where lower(trim(s.creator_id)) ~ '^0x[0-9a-f]{40}$'
  and lower(trim(s.subscriber_address)) ~ '^0x[0-9a-f]{40}$'
  and not exists (select 1 from creators c where c.creator_id = lower(trim(s.creator_id))
    and c.creator_id = lower(c.creator_id) and c.creator_id ~ '^0x[0-9a-f]{40}$')
on conflict (source_table, source_key, reason) do nothing;

-- Rows without a provable fixed paid term or exact resource identity remain on
-- the legacy resolver. Quarantine makes the incomplete evidence observable.
insert into access_migration_quarantine (source_table, source_key, reason, source_snapshot)
select 'subscriptions', s.id::text, 'ambiguous_legacy_subscription',
  jsonb_build_object(
    'creator_id', lower(trim(s.creator_id)),
    'subscriber_address', lower(trim(s.subscriber_address)),
    'view_mode', s.view_mode::text,
    'expires_at', s.expires_at
  )
from subscriptions s
where s.view_mode <> 'free'
  and lower(trim(s.creator_id)) ~ '^0x[0-9a-f]{40}$'
  and lower(trim(s.subscriber_address)) ~ '^0x[0-9a-f]{40}$'
  and exists (select 1 from creators c where c.creator_id = lower(trim(s.creator_id))
    and c.creator_id = lower(c.creator_id) and c.creator_id ~ '^0x[0-9a-f]{40}$')
  and not (
    s.view_mode = 'monthly' and s.amount > 0 and s.expires_at is not null
    and s.expires_at > s.subscribed_at
  )
on conflict (source_table, source_key, reason) do nothing;

-- Deterministic legacy IDs make retries stable while the dedicated relation
-- prevents later policy revisions from changing the event identity.
insert into livestream_access_events (id, creator_id, resource_id, created_at)
select md5('tivi-livestream-event:' || lower(trim(s.creator_id)) || ':' || s.playback_id)::uuid,
  lower(trim(s.creator_id)), s.playback_id, s.created_at
from streams s
join creators c on c.creator_id = lower(trim(s.creator_id))
  and c.creator_id = lower(c.creator_id) and c.creator_id ~ '^0x[0-9a-f]{40}$'
where lower(trim(s.creator_id)) ~ '^0x[0-9a-f]{40}$'
on conflict (creator_id, resource_id) do nothing;

-- Build one explicit policy record for every stream and VOD. Public and exact
-- one-time offers are active immediately. A legacy monthly policy is active as
-- members-only only where an exact paid creator-membership price is evidenced;
-- everything else is marked legacy_only and deny-safe in the new resolver.
with provable_membership_creators as (
  select distinct lower(trim(s.creator_id)) as creator_id
  from subscriptions s
  join creators c on c.creator_id = lower(trim(s.creator_id))
  where s.view_mode = 'monthly'
    and s.amount > 0 and s.expires_at is not null and s.expires_at > s.subscribed_at
    and lower(trim(s.creator_id)) ~ '^0x[0-9a-f]{40}$'
    and c.creator_id = lower(c.creator_id) and c.creator_id ~ '^0x[0-9a-f]{40}$'
    and s.amount * 1000000 = trunc(s.amount * 1000000)
    and s.amount * 1000000 <= 9223372036854775807::numeric
    and c.subscription_price_usdc_units = (s.amount * 1000000)::bigint
), legacy_resources as (
  select 'livestream'::text as resource_kind, s.playback_id as resource_id,
    lower(trim(s.creator_id)) as creator_id, s.view_mode, s.amount,
    s.one_time_price_usdc_units, s.record as includes_replay,
    md5('tivi-livestream-event:' || lower(trim(s.creator_id)) || ':' || s.playback_id)::uuid
      as livestream_event_id,
    s.created_at
  from streams s
  join creators c on c.creator_id = lower(trim(s.creator_id))
    and c.creator_id = lower(c.creator_id) and c.creator_id ~ '^0x[0-9a-f]{40}$'
  where lower(trim(s.creator_id)) ~ '^0x[0-9a-f]{40}$'
  union all
  select 'vod', v.playback_id, lower(trim(v.creator_id)), v.view_mode, v.amount,
    v.one_time_price_usdc_units, null::boolean, null::uuid, v.created_at
  from videos v
  join creators c on c.creator_id = lower(trim(v.creator_id))
    and c.creator_id = lower(c.creator_id) and c.creator_id ~ '^0x[0-9a-f]{40}$'
  where lower(trim(v.creator_id)) ~ '^0x[0-9a-f]{40}$'
), classified as (
  select r.*,
    case
      when r.view_mode = 'free' then 'public'
      when r.view_mode = 'one-time'
        and r.amount > 0
        and r.one_time_price_usdc_units > 0
        and r.amount * 1000000 = trunc(r.amount * 1000000)
        and r.amount * 1000000 <= 9223372036854775807::numeric
        and r.one_time_price_usdc_units = (r.amount * 1000000)::bigint
        then 'one_time_only'
      when r.view_mode = 'monthly' and p.creator_id is not null then 'members_only'
      else null
    end as mapped_policy
  from legacy_resources r
  left join provable_membership_creators p on p.creator_id = r.creator_id
)
insert into content_access_policies (
  creator_id, resource_kind, resource_id, policy, amount_usdc_units,
  includes_replay, livestream_event_id, offer_revision, is_current, resolution_state, created_at, updated_at
)
select creator_id, resource_kind, resource_id, mapped_policy,
  case when mapped_policy = 'one_time_only' then one_time_price_usdc_units else null end,
  case when resource_kind = 'livestream' then includes_replay else null end,
  livestream_event_id,
  1, true, case when mapped_policy is null then 'legacy_only' else 'active' end,
  created_at, created_at
from classified
on conflict (creator_id, resource_kind, resource_id, offer_revision) do nothing;

-- Resources whose creator identity cannot be represented safely stay entirely
-- on the legacy resolver and are visible for manual repair.
insert into access_migration_quarantine (source_table, source_key, reason, source_snapshot)
select 'streams', s.playback_id,
  case when coalesce(lower(trim(s.creator_id)), '') !~ '^0x[0-9a-f]{40}$' then 'invalid_wallet_identity' else 'orphan_creator' end,
  jsonb_build_object('resource_kind', 'livestream', 'creator_fingerprint', md5(coalesce(s.creator_id, '<null>')))
from streams s
where coalesce(lower(trim(s.creator_id)), '') !~ '^0x[0-9a-f]{40}$'
   or not exists (select 1 from creators c where c.creator_id = lower(trim(s.creator_id))
     and c.creator_id = lower(c.creator_id) and c.creator_id ~ '^0x[0-9a-f]{40}$')
on conflict (source_table, source_key, reason) do nothing;

insert into access_migration_quarantine (source_table, source_key, reason, source_snapshot)
select 'videos', v.playback_id,
  case when coalesce(lower(trim(v.creator_id)), '') !~ '^0x[0-9a-f]{40}$' then 'invalid_wallet_identity' else 'orphan_creator' end,
  jsonb_build_object('resource_kind', 'vod', 'creator_fingerprint', md5(coalesce(v.creator_id, '<null>')))
from videos v
where coalesce(lower(trim(v.creator_id)), '') !~ '^0x[0-9a-f]{40}$'
   or not exists (select 1 from creators c where c.creator_id = lower(trim(v.creator_id))
     and c.creator_id = lower(c.creator_id) and c.creator_id ~ '^0x[0-9a-f]{40}$')
on conflict (source_table, source_key, reason) do nothing;

insert into access_migration_quarantine (source_table, source_key, reason, source_snapshot)
select case when p.resource_kind = 'livestream' then 'streams' else 'videos' end,
  p.resource_id, 'ambiguous_resource_policy',
  jsonb_build_object('creator_id', p.creator_id, 'resource_kind', p.resource_kind, 'legacy_view_mode', r.view_mode::text)
from content_access_policies p
join (
  select 'livestream'::text as resource_kind, playback_id as resource_id, view_mode from streams
  union all
  select 'vod', playback_id, view_mode from videos
) r on r.resource_kind = p.resource_kind and r.resource_id = p.resource_id
where p.resolution_state = 'legacy_only'
on conflict (source_table, source_key, reason) do nothing;

-- paid_users is the only exact legacy evidence tying a buyer to a particular
-- resource. Normalize and deduplicate valid wallets; invent no channel access.
insert into content_entitlements (
  buyer_address, creator_id, resource_kind, resource_id,
  source_offer_revision, source_payment_id, livestream_event_id, settled_at, created_at
)
select lower(trim(paid.wallet)), p.creator_id, 'livestream', s.playback_id, p.offer_revision,
  'legacy-paid-user:' || md5('livestream' || chr(31) || s.playback_id || chr(31) || lower(trim(paid.wallet))),
  p.livestream_event_id, s.created_at, s.created_at
from streams s
cross join lateral unnest(s.paid_users) as paid(wallet)
join content_access_policies p on p.creator_id = lower(trim(s.creator_id))
  and p.resource_kind = 'livestream' and p.resource_id = s.playback_id
  and p.offer_revision = 1
where paid.wallet is not null and lower(trim(paid.wallet)) ~ '^0x[0-9a-f]{40}$'
on conflict (buyer_address, resource_kind, resource_id) do nothing;

insert into content_entitlements (
  buyer_address, creator_id, resource_kind, resource_id,
  source_offer_revision, source_payment_id, settled_at, created_at
)
select lower(trim(paid.wallet)), p.creator_id, 'vod', v.playback_id, p.offer_revision,
  'legacy-paid-user:' || md5('vod' || chr(31) || v.playback_id || chr(31) || lower(trim(paid.wallet))),
  v.created_at, v.created_at
from videos v
cross join lateral unnest(v.paid_users) as paid(wallet)
join content_access_policies p on p.creator_id = lower(trim(v.creator_id))
  and p.resource_kind = 'vod' and p.resource_id = v.playback_id
  and p.offer_revision = 1
where paid.wallet is not null and lower(trim(paid.wallet)) ~ '^0x[0-9a-f]{40}$'
on conflict (buyer_address, resource_kind, resource_id) do nothing;

insert into access_migration_quarantine (source_table, source_key, reason, source_snapshot)
select 'streams', s.playback_id || ':' || md5(coalesce(paid.wallet, '<null>')), 'invalid_paid_user_wallet',
  jsonb_build_object('resource_id', s.playback_id, 'wallet_fingerprint', md5(coalesce(paid.wallet, '<null>')))
from streams s
cross join lateral unnest(s.paid_users) as paid(wallet)
where paid.wallet is null or lower(trim(paid.wallet)) !~ '^0x[0-9a-f]{40}$'
on conflict (source_table, source_key, reason) do nothing;

insert into access_migration_quarantine (source_table, source_key, reason, source_snapshot)
select 'videos', v.playback_id || ':' || md5(coalesce(paid.wallet, '<null>')), 'invalid_paid_user_wallet',
  jsonb_build_object('resource_id', v.playback_id, 'wallet_fingerprint', md5(coalesce(paid.wallet, '<null>')))
from videos v
cross join lateral unnest(v.paid_users) as paid(wallet)
where paid.wallet is null or lower(trim(paid.wallet)) !~ '^0x[0-9a-f]{40}$'
on conflict (source_table, source_key, reason) do nothing;

-- New access records are server-owned. RLS plus explicit privilege revocation
-- prevents direct anon/authenticated reads and mutations; server routes expose
-- only narrow projections and service-role mutation paths.
alter table channel_follows enable row level security;
alter table channel_access_plans enable row level security;
alter table creator_payout_settings enable row level security;
alter table channel_access_grants enable row level security;
alter table livestream_access_events enable row level security;
alter table content_access_policies enable row level security;
alter table content_entitlements enable row level security;
alter table content_replay_replacement_audit enable row level security;
alter table access_migration_quarantine enable row level security;
alter table access_feature_state enable row level security;

revoke all on channel_follows from public, anon, authenticated;
revoke all on channel_access_plans from public, anon, authenticated;
revoke all on creator_payout_settings from public, anon, authenticated;
revoke all on channel_access_grants from public, anon, authenticated;
revoke all on livestream_access_events from public, anon, authenticated;
revoke all on content_access_policies from public, anon, authenticated;
revoke all on content_entitlements from public, anon, authenticated;
revoke all on content_replay_replacement_audit from public, anon, authenticated;
revoke all on access_migration_quarantine from public, anon, authenticated;
revoke all on access_feature_state from public, anon, authenticated;

grant all on channel_follows to service_role;
grant all on channel_access_plans to service_role;
grant all on creator_payout_settings to service_role;
grant all on channel_access_grants to service_role;
grant all on livestream_access_events to service_role;
grant all on content_access_policies to service_role;
grant all on content_entitlements to service_role;
grant all on content_replay_replacement_audit to service_role;
grant all on access_migration_quarantine to service_role;
grant all on access_feature_state to service_role;
