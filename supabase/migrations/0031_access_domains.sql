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
    creator_id = lower(trim(creator_id)) and length(trim(creator_id)) > 0
  ),
  constraint channel_follows_follower_wallet check (
    follower_address = lower(trim(follower_address)) and length(trim(follower_address)) > 0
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
    creator_id = lower(trim(creator_id)) and length(trim(creator_id)) > 0
  ),
  constraint channel_access_plans_recipient_wallet check (
    payout_recipient = lower(trim(payout_recipient)) and length(trim(payout_recipient)) > 0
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

create table if not exists channel_access_grants (
  id uuid primary key default gen_random_uuid(),
  creator_id text not null references creators(creator_id) on delete cascade,
  member_address text not null,
  source_plan_id uuid,
  source_plan_revision bigint,
  source_payment_id text not null,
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
    creator_id = lower(trim(creator_id)) and length(trim(creator_id)) > 0
  ),
  constraint channel_access_grants_member_wallet check (
    member_address = lower(trim(member_address)) and length(trim(member_address)) > 0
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
  constraint channel_access_grants_identity unique (creator_id, member_address),
  constraint channel_access_grants_source_payment unique (source_payment_id),
  constraint channel_access_grants_plan_revision foreign key
    (creator_id, source_plan_id, source_plan_revision)
    references channel_access_plans(creator_id, plan_id, revision)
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
  offer_revision bigint not null default 1 check (offer_revision > 0),
  resolution_state text not null default 'active' check (resolution_state in ('active', 'legacy_only')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint content_access_policies_creator_wallet check (
    creator_id = lower(trim(creator_id)) and length(trim(creator_id)) > 0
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
    (resource_kind = 'vod' and includes_replay is null and canonical_replay_id is null)
    or resource_kind = 'livestream'
  ),
  constraint content_access_policies_identity unique (resource_kind, resource_id)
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
    buyer_address = lower(trim(buyer_address)) and length(trim(buyer_address)) > 0
  ),
  constraint content_entitlements_creator_wallet check (
    creator_id = lower(trim(creator_id)) and length(trim(creator_id)) > 0
  ),
  constraint content_entitlements_event_scope check (
    livestream_event_id is null or resource_kind = 'livestream'
  ),
  constraint content_entitlements_identity unique (buyer_address, resource_kind, resource_id),
  constraint content_entitlements_source_payment unique (source_payment_id)
);

create table if not exists access_migration_quarantine (
  id uuid primary key default gen_random_uuid(),
  source_table text not null check (source_table in ('subscriptions', 'streams', 'videos')),
  source_key text not null check (length(trim(source_key)) > 0),
  reason text not null check (reason in (
    'ambiguous_resource_policy',
    'ambiguous_legacy_subscription',
    'invalid_paid_user_wallet',
    'superseded_legacy_channel_grant'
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
create index if not exists channel_access_grants_member_idx
  on channel_access_grants(member_address, status, expires_at);
create index if not exists channel_access_grants_plan_idx
  on channel_access_grants(creator_id, source_plan_id, source_plan_revision);
create index if not exists content_access_policies_creator_idx
  on content_access_policies(creator_id, resolution_state);
create index if not exists content_entitlements_creator_idx
  on content_entitlements(creator_id, buyer_address);
create index if not exists content_entitlements_resource_idx
  on content_entitlements(resource_kind, resource_id, buyer_address);
create index if not exists access_migration_quarantine_status_idx
  on access_migration_quarantine(status, reason);

-- Start in compare mode. A later explicitly authorized release migration may
-- advance this row; retries never move it forwards or backwards implicitly.
insert into access_feature_state (feature_key, phase)
values ('unified_access', 'compare')
on conflict (feature_key) do nothing;

-- Free legacy subscriptions are relationships only. Preserve the exact set of
-- unique normalized creator/follower pairs and their earliest known timestamp.
insert into channel_follows (creator_id, follower_address, created_at, updated_at)
select lower(creator_id), lower(subscriber_address), min(coalesce(subscribed_at, now())), max(coalesce(subscribed_at, now()))
from subscriptions
where view_mode = 'free'
group by lower(creator_id), lower(subscriber_address)
on conflict do nothing;

-- A paid legacy monthly row proves only a fixed paid-through term. It does not
-- prove automatic renewal. Consolidate duplicate rows to the longest known
-- term so the new unique creator/member relationship cannot double-authorize.
with ranked_legacy_grants as (
  select s.*,
    row_number() over (
      partition by lower(s.creator_id), lower(s.subscriber_address)
      order by s.expires_at desc, s.subscribed_at desc, s.id desc
    ) as relationship_rank
  from subscriptions s
  where s.view_mode = 'monthly'
    and s.amount > 0
    and s.expires_at is not null
    and s.expires_at > s.subscribed_at
    and length(trim(s.creator_id)) > 0
    and length(trim(s.subscriber_address)) > 0
    and exists (select 1 from creators c where c.creator_id = lower(s.creator_id))
)
insert into channel_access_grants (
  creator_id, member_address, source_payment_id, legacy_source_subscription_id,
  grant_kind, starts_at, paid_through, expires_at, status, created_at, updated_at
)
select
  lower(creator_id), lower(subscriber_address),
  coalesce(nullif(lower(tx_hash), ''), 'legacy-subscription:' || id::text), id,
  'fixed_term', subscribed_at, expires_at, expires_at,
  case when expires_at > now() then 'active' else 'expired' end,
  subscribed_at, subscribed_at
from ranked_legacy_grants
where relationship_rank = 1
on conflict do nothing;

-- Preserve every non-winning duplicate for human review instead of silently
-- discarding its payment history or creating overlapping grants.
with ranked_legacy_grants as (
  select s.*,
    row_number() over (
      partition by lower(s.creator_id), lower(s.subscriber_address)
      order by s.expires_at desc nulls last, s.subscribed_at desc, s.id desc
    ) as relationship_rank
  from subscriptions s
  where s.view_mode = 'monthly'
    and s.amount > 0 and s.expires_at is not null and s.expires_at > s.subscribed_at
)
insert into access_migration_quarantine (source_table, source_key, reason, source_snapshot)
select 'subscriptions', id::text, 'superseded_legacy_channel_grant',
  jsonb_build_object('creator_id', lower(creator_id), 'subscriber_address', lower(subscriber_address), 'expires_at', expires_at)
from ranked_legacy_grants
where relationship_rank > 1
on conflict do nothing;

-- Rows without a provable fixed paid term or exact resource identity remain on
-- the legacy resolver. Quarantine makes the incomplete evidence observable.
insert into access_migration_quarantine (source_table, source_key, reason, source_snapshot)
select 'subscriptions', s.id::text, 'ambiguous_legacy_subscription',
  jsonb_build_object(
    'creator_id', lower(s.creator_id),
    'subscriber_address', lower(s.subscriber_address),
    'view_mode', s.view_mode::text,
    'expires_at', s.expires_at
  )
from subscriptions s
where s.view_mode <> 'free'
  and not (
    s.view_mode = 'monthly' and s.amount > 0 and s.expires_at is not null
    and s.expires_at > s.subscribed_at
    and length(trim(s.creator_id)) > 0
    and length(trim(s.subscriber_address)) > 0
    and exists (select 1 from creators c where c.creator_id = lower(s.creator_id))
  )
on conflict do nothing;

-- Build one explicit policy record for every stream and VOD. Public and exact
-- one-time offers are active immediately. A legacy monthly policy is active as
-- members-only only where an exact paid creator-membership price is evidenced;
-- everything else is marked legacy_only and deny-safe in the new resolver.
with provable_membership_creators as (
  select distinct lower(s.creator_id) as creator_id
  from subscriptions s
  join creators c on c.creator_id = lower(s.creator_id)
  where s.view_mode = 'monthly'
    and s.amount > 0 and s.expires_at is not null and s.expires_at > s.subscribed_at
    and s.amount * 1000000 = trunc(s.amount * 1000000)
    and s.amount * 1000000 <= 9223372036854775807::numeric
    and c.subscription_price_usdc_units = (s.amount * 1000000)::bigint
), legacy_resources as (
  select 'livestream'::text as resource_kind, s.playback_id as resource_id,
    lower(s.creator_id) as creator_id, s.view_mode, s.amount,
    s.one_time_price_usdc_units, s.record as includes_replay, s.created_at
  from streams s
  union all
  select 'vod', v.playback_id, lower(v.creator_id), v.view_mode, v.amount,
    v.one_time_price_usdc_units, null::boolean, v.created_at
  from videos v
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
  includes_replay, offer_revision, resolution_state, created_at, updated_at
)
select creator_id, resource_kind, resource_id, mapped_policy,
  case when mapped_policy = 'one_time_only' then one_time_price_usdc_units else null end,
  case when resource_kind = 'livestream' then includes_replay else null end,
  1, case when mapped_policy is null then 'legacy_only' else 'active' end,
  created_at, created_at
from classified
on conflict do nothing;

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
on conflict do nothing;

-- paid_users is the only exact legacy evidence tying a buyer to a particular
-- resource. Normalize and deduplicate valid wallets; invent no channel access.
insert into content_entitlements (
  buyer_address, creator_id, resource_kind, resource_id,
  source_offer_revision, source_payment_id, settled_at, created_at
)
select lower(trim(paid.wallet)), lower(trim(s.creator_id)), 'livestream', s.playback_id, 1,
  'legacy-paid-user:livestream:' || s.playback_id || ':' || lower(trim(paid.wallet)),
  s.created_at, s.created_at
from streams s
cross join lateral unnest(s.paid_users) as paid(wallet)
where paid.wallet is not null and length(trim(paid.wallet)) > 0
on conflict do nothing;

insert into content_entitlements (
  buyer_address, creator_id, resource_kind, resource_id,
  source_offer_revision, source_payment_id, settled_at, created_at
)
select lower(trim(paid.wallet)), lower(trim(v.creator_id)), 'vod', v.playback_id, 1,
  'legacy-paid-user:vod:' || v.playback_id || ':' || lower(trim(paid.wallet)),
  v.created_at, v.created_at
from videos v
cross join lateral unnest(v.paid_users) as paid(wallet)
where paid.wallet is not null and length(trim(paid.wallet)) > 0
on conflict do nothing;

insert into access_migration_quarantine (source_table, source_key, reason, source_snapshot)
select 'streams', s.playback_id || ':' || md5(coalesce(paid.wallet, '<null>')), 'invalid_paid_user_wallet',
  jsonb_build_object('resource_id', s.playback_id, 'wallet_fingerprint', md5(coalesce(paid.wallet, '<null>')))
from streams s
cross join lateral unnest(s.paid_users) as paid(wallet)
where paid.wallet is null or length(trim(paid.wallet)) = 0
on conflict do nothing;

insert into access_migration_quarantine (source_table, source_key, reason, source_snapshot)
select 'videos', v.playback_id || ':' || md5(coalesce(paid.wallet, '<null>')), 'invalid_paid_user_wallet',
  jsonb_build_object('resource_id', v.playback_id, 'wallet_fingerprint', md5(coalesce(paid.wallet, '<null>')))
from videos v
cross join lateral unnest(v.paid_users) as paid(wallet)
where paid.wallet is null or length(trim(paid.wallet)) = 0
on conflict do nothing;

-- New access records are server-owned. RLS plus explicit privilege revocation
-- prevents direct anon/authenticated reads and mutations; server routes expose
-- only narrow projections and service-role mutation paths.
alter table channel_follows enable row level security;
alter table channel_access_plans enable row level security;
alter table channel_access_grants enable row level security;
alter table content_access_policies enable row level security;
alter table content_entitlements enable row level security;
alter table access_migration_quarantine enable row level security;
alter table access_feature_state enable row level security;

revoke all on channel_follows from public, anon, authenticated;
revoke all on channel_access_plans from public, anon, authenticated;
revoke all on channel_access_grants from public, anon, authenticated;
revoke all on content_access_policies from public, anon, authenticated;
revoke all on content_entitlements from public, anon, authenticated;
revoke all on access_migration_quarantine from public, anon, authenticated;
revoke all on access_feature_state from public, anon, authenticated;

grant all on channel_follows to service_role;
grant all on channel_access_plans to service_role;
grant all on channel_access_grants to service_role;
grant all on content_access_policies to service_role;
grant all on content_entitlements to service_role;
grant all on access_migration_quarantine to service_role;
grant all on access_feature_state to service_role;
