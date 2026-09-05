-- Bounded Base Account recurring channel access.
-- Base mainnet USDC and the immutable accepted plan revision are authoritative.

alter table channel_access_plans
  add column if not exists sale_stopped_at timestamptz,
  add column if not exists retirement_notice_at timestamptz,
  add column if not exists retirement_effective_at timestamptz;

create table if not exists recurring_payment_agreements (
  id uuid primary key default gen_random_uuid(),
  creator_id text not null references creators(creator_id) on delete restrict,
  member_address text not null,
  privy_user_id text not null check (length(trim(privy_user_id)) > 0),
  payer_address text,
  plan_id uuid not null,
  plan_revision bigint not null,
  accepted_amount_usdc_units bigint not null check (accepted_amount_usdc_units > 0),
  accepted_recipient text not null,
  base_subscription_id text unique,
  permission_hash text unique,
  spender_address text,
  token_address text,
  allowance_usdc_units bigint,
  period_days integer not null check (period_days in (30, 365)),
  authorization_start timestamptz,
  authorization_end timestamptz,
  state text not null check (state in (
    'pending_authorization', 'scheduled', 'active', 'grace',
    'cancellation_pending', 'cancelled', 'expired', 'blocked'
  )),
  starts_at timestamptz not null,
  paid_through timestamptz,
  next_renewal_at timestamptz,
  next_attempt_at timestamptz,
  grace_ends_at timestamptz,
  disabled_at timestamptz,
  cancellation_requested_at timestamptz,
  revocation_tx_hash text,
  revoked_at timestamptz,
  claim_until timestamptz,
  retry_count integer not null default 0 check (retry_count >= 0 and retry_count <= 12),
  last_failure_stage text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint recurring_agreement_creator_wallet check (
    creator_id = lower(creator_id) and creator_id ~ '^0x[0-9a-f]{40}$'
  ),
  constraint recurring_agreement_member_wallet check (
    member_address = lower(member_address) and member_address ~ '^0x[0-9a-f]{40}$'
  ),
  constraint recurring_agreement_payer_wallet check (
    payer_address is null or (payer_address = lower(payer_address) and payer_address ~ '^0x[0-9a-f]{40}$')
  ),
  constraint recurring_agreement_recipient_wallet check (
    accepted_recipient = lower(accepted_recipient) and accepted_recipient ~ '^0x[0-9a-f]{40}$'
  ),
  constraint recurring_agreement_spender_wallet check (
    spender_address is null or (spender_address = lower(spender_address) and spender_address ~ '^0x[0-9a-f]{40}$')
  ),
  constraint recurring_agreement_token_wallet check (
    token_address is null or token_address = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
  ),
  constraint recurring_agreement_permission_hash check (
    permission_hash is null or permission_hash ~ '^0x[0-9a-f]{64}$'
  ),
  constraint recurring_agreement_revocation_hash check (
    revocation_tx_hash is null or revocation_tx_hash ~ '^0x[0-9a-f]{64}$'
  ),
  constraint recurring_agreement_authorization_bound check (
    (permission_hash is null and base_subscription_id is null and payer_address is null
      and spender_address is null and token_address is null and allowance_usdc_units is null
      and authorization_start is null and authorization_end is null and state = 'pending_authorization')
    or
    (permission_hash is not null and base_subscription_id = permission_hash
      and payer_address is not null and spender_address is not null and token_address is not null
      and allowance_usdc_units = accepted_amount_usdc_units
      and authorization_start is not null and authorization_end is not null
      and authorization_end > authorization_start
      and authorization_end <= authorization_start + interval '13 months')
  ),
  constraint recurring_agreement_plan_revision foreign key
    (creator_id, plan_id, plan_revision)
    references channel_access_plans(creator_id, plan_id, revision)
);

create unique index if not exists recurring_agreements_current_identity_idx
  on recurring_payment_agreements(creator_id, member_address)
  where state in ('pending_authorization', 'scheduled', 'active', 'grace', 'cancellation_pending');
create index if not exists recurring_agreements_due_idx
  on recurring_payment_agreements(next_attempt_at, next_renewal_at, claim_until)
  where state in ('scheduled', 'active', 'grace');
create index if not exists recurring_agreements_privy_idx
  on recurring_payment_agreements(privy_user_id, member_address);

create table if not exists recurring_renewal_attempts (
  id uuid primary key default gen_random_uuid(),
  agreement_id uuid not null references recurring_payment_agreements(id) on delete restrict,
  period_start timestamptz not null,
  period_end timestamptz not null,
  accepted_amount_usdc_units bigint not null check (accepted_amount_usdc_units > 0),
  accepted_recipient text not null,
  permission_hash text not null,
  idempotency_key text not null unique,
  provider_charge_id text unique,
  tx_hash text,
  state text not null check (state in ('claimed', 'charging', 'submitted', 'settled', 'failed')),
  failure_stage text,
  attempt_count integer not null default 1 check (attempt_count > 0 and attempt_count <= 12),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  settled_at timestamptz,
  constraint recurring_renewal_attempts_period check (period_end > period_start),
  constraint recurring_renewal_attempts_period_key unique (agreement_id, period_start),
  constraint recurring_renewal_attempts_tx_hash check (
    tx_hash is null or tx_hash ~ '^0x[0-9a-f]{64}$'
  )
);
create unique index if not exists recurring_renewal_attempts_tx_hash
  on recurring_renewal_attempts(lower(tx_hash)) where tx_hash is not null;

alter table recurring_payment_agreements enable row level security;
alter table recurring_renewal_attempts enable row level security;
revoke all on recurring_payment_agreements, recurring_renewal_attempts from public, anon, authenticated;
grant select, insert, update on recurring_payment_agreements, recurring_renewal_attempts to service_role;

-- Grace has a paid-through boundary and a later effective access expiry.
alter table channel_access_grants drop constraint if exists channel_access_grants_term;
alter table channel_access_grants add constraint channel_access_grants_term check (
  (grant_kind = 'permanent' and paid_through is null and expires_at is null)
  or
  (grant_kind in ('fixed_term', 'recurring_term') and paid_through is not null
    and expires_at is not null and expires_at >= paid_through and paid_through > starts_at)
);

create or replace function reserve_recurring_agreement(
  p_creator_id text,
  p_member_address text,
  p_privy_user_id text,
  p_payer_address text,
  p_plan_id uuid,
  p_plan_revision bigint,
  p_subscription_id text,
  p_permission_hash text,
  p_spender_address text,
  p_token_address text,
  p_allowance_usdc_units bigint,
  p_authorization_start timestamptz,
  p_authorization_end timestamptz
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_plan channel_access_plans%rowtype;
  v_current channel_access_grants%rowtype;
  v_existing recurring_payment_agreements%rowtype;
  v_start timestamptz := now();
  v_period integer;
  v_state text;
  v_row recurring_payment_agreements%rowtype;
  v_has_permission boolean := p_permission_hash is not null;
begin
  p_creator_id := lower(p_creator_id);
  p_member_address := lower(p_member_address);
  p_payer_address := nullif(lower(coalesce(p_payer_address, '')), '');
  p_spender_address := nullif(lower(coalesce(p_spender_address, '')), '');
  p_token_address := nullif(lower(coalesce(p_token_address, '')), '');
  p_permission_hash := nullif(lower(coalesce(p_permission_hash, '')), '');
  p_subscription_id := nullif(lower(coalesce(p_subscription_id, '')), '');
  perform pg_advisory_xact_lock(hashtextextended(p_creator_id || ':' || p_member_address || ':recurring', 0));

  select * into v_plan from channel_access_plans
    where creator_id=p_creator_id and plan_id=p_plan_id and revision=p_plan_revision
      and status='active' and billing_kind='recurring' for update;
  if not found then return jsonb_build_object('outcome','plan_unavailable'); end if;
  v_period := case v_plan.recurring_interval when 'monthly' then 30 else 365 end;

  if exists (select 1 from channel_access_grants where creator_id=p_creator_id
    and member_address=p_member_address and grant_kind='permanent' and status='active') then
    return jsonb_build_object('outcome','permanent_access');
  end if;
  select * into v_existing from recurring_payment_agreements where creator_id=p_creator_id
    and member_address=p_member_address and state in
      ('pending_authorization','scheduled','active','grace','cancellation_pending') for update;
  if found then
    if v_existing.plan_id=p_plan_id and v_existing.plan_revision=p_plan_revision then
      return jsonb_build_object('outcome','existing','agreement_id',v_existing.id,'state',v_existing.state);
    end if;
  end if;

  select * into v_current from channel_access_grants where creator_id=p_creator_id
    and member_address=p_member_address and status in ('scheduled','active','grace') for update;
  if found and v_current.paid_through is not null then v_start := greatest(now(), v_current.paid_through); end if;

  -- Authorization horizon: no Spend Permission may be created more than 30 days before start.
  if v_start > now() + interval '30 days' then
    if v_has_permission then return jsonb_build_object('outcome','authorization_too_early'); end if;
    v_state := 'pending_authorization';
  else
    if not v_has_permission then return jsonb_build_object('outcome','authorization_required'); end if;
    if p_subscription_id is distinct from p_permission_hash
      or p_spender_address is null or p_token_address is null or p_payer_address is null
      or p_allowance_usdc_units <> v_plan.amount_usdc_units
      or p_authorization_start is null or p_authorization_end is null
      or abs(extract(epoch from (p_authorization_start-v_start))) > 300
      or p_authorization_end > p_authorization_start + interval '13 months' then
      return jsonb_build_object('outcome','permission_mismatch');
    end if;
    v_state := case when v_start > now() + interval '1 minute' then 'scheduled' else 'scheduled' end;
  end if;

  if v_existing.id is not null then
    -- Cadence/price changes are no-proration boundary changes with fresh consent.
    -- Reuse the one creator/member agreement and preserve paid-through access.
    update recurring_payment_agreements set
      privy_user_id=p_privy_user_id,payer_address=p_payer_address,plan_id=p_plan_id,plan_revision=p_plan_revision,
      accepted_amount_usdc_units=v_plan.amount_usdc_units,accepted_recipient=v_plan.payout_recipient,
      base_subscription_id=p_subscription_id,permission_hash=p_permission_hash,spender_address=p_spender_address,
      token_address=p_token_address,allowance_usdc_units=p_allowance_usdc_units,period_days=v_period,
      authorization_start=p_authorization_start,authorization_end=p_authorization_end,state=v_state,
      starts_at=v_start,next_renewal_at=case when v_state='pending_authorization' then null else v_start end,
      next_attempt_at=case when v_state='pending_authorization' then null else v_start end,
      disabled_at=null,cancellation_requested_at=null,revocation_tx_hash=null,revoked_at=null,
      grace_ends_at=null,retry_count=0,last_failure_stage=null,claim_until=null,updated_at=now()
      where id=v_existing.id returning * into v_row;
    return jsonb_build_object('outcome','transitioned','agreement_id',v_row.id,'state',v_row.state,
      'authorization_required',v_row.state='pending_authorization','starts_at',v_row.starts_at);
  end if;

  insert into recurring_payment_agreements (
    creator_id, member_address, privy_user_id, payer_address, plan_id, plan_revision,
    accepted_amount_usdc_units, accepted_recipient, base_subscription_id, permission_hash,
    spender_address, token_address, allowance_usdc_units, period_days,
    authorization_start, authorization_end, state, starts_at, next_renewal_at, next_attempt_at
  ) values (
    p_creator_id,p_member_address,p_privy_user_id,p_payer_address,p_plan_id,p_plan_revision,
    v_plan.amount_usdc_units,v_plan.payout_recipient,p_subscription_id,p_permission_hash,
    p_spender_address,p_token_address,p_allowance_usdc_units,v_period,
    p_authorization_start,p_authorization_end,v_state,v_start,
    case when v_state='pending_authorization' then null else v_start end,
    case when v_state='pending_authorization' then null else v_start end
  ) returning * into v_row;
  return jsonb_build_object('outcome','reserved','agreement_id',v_row.id,'state',v_row.state,
    'authorization_required',v_row.state='pending_authorization','starts_at',v_row.starts_at);
end;
$$;

create or replace function activate_recurring_agreement(
  p_agreement_id uuid,
  p_subscription_id text,
  p_permission_hash text,
  p_payer_address text,
  p_spender_address text,
  p_token_address text,
  p_allowance_usdc_units bigint,
  p_authorization_start timestamptz,
  p_authorization_end timestamptz
) returns jsonb language plpgsql security definer set search_path=public as $$
declare v recurring_payment_agreements%rowtype;
begin
  select * into v from recurring_payment_agreements where id=p_agreement_id for update;
  if not found then return jsonb_build_object('outcome','agreement_not_found'); end if;
  if v.state <> 'pending_authorization' then return jsonb_build_object('outcome','invalid_state'); end if;
  if v.starts_at > now()+interval '30 days' then return jsonb_build_object('outcome','authorization_too_early'); end if;
  if lower(p_subscription_id) <> lower(p_permission_hash)
    or p_allowance_usdc_units <> v.accepted_amount_usdc_units
    or p_authorization_end > p_authorization_start + interval '13 months'
    or abs(extract(epoch from (p_authorization_start-v.starts_at))) > 300 then
    return jsonb_build_object('outcome','permission_mismatch');
  end if;
  update recurring_payment_agreements set
    base_subscription_id=lower(p_subscription_id),permission_hash=lower(p_permission_hash),
    payer_address=lower(p_payer_address),spender_address=lower(p_spender_address),
    token_address=lower(p_token_address),allowance_usdc_units=p_allowance_usdc_units,
    authorization_start=p_authorization_start,authorization_end=p_authorization_end,
    state='scheduled',next_renewal_at=starts_at,next_attempt_at=starts_at,updated_at=now() where id=v.id;
  return jsonb_build_object('outcome','activated','agreement_id',v.id,'state','scheduled');
end;
$$;

create or replace function claim_due_recurring_agreements(p_limit integer default 25)
returns setof recurring_payment_agreements language plpgsql security definer set search_path=public as $$
begin
  update recurring_payment_agreements set state='expired',next_renewal_at=null,next_attempt_at=null,
    claim_until=null,updated_at=now() where state='grace' and grace_ends_at <= now();
  update channel_access_grants g set status='expired',expires_at=greatest(g.paid_through,now()),updated_at=now()
    from recurring_payment_agreements a where a.creator_id=g.creator_id and a.member_address=g.member_address
      and a.state='expired' and g.grant_kind='recurring_term' and g.status='grace';
  update recurring_payment_agreements set state='pending_authorization',next_renewal_at=null,next_attempt_at=null,
    claim_until=null,updated_at=now() where state in ('scheduled','active','grace')
      and disabled_at is null and authorization_end <= now();
  -- Retirement takes effect only at a period boundary and never shortens paid-through access.
  update recurring_payment_agreements a set state='cancellation_pending', disabled_at=now(),
    cancellation_requested_at=coalesce(cancellation_requested_at,now()), next_renewal_at=null,next_attempt_at=null, updated_at=now()
  from channel_access_plans p where p.creator_id=a.creator_id and p.plan_id=a.plan_id and p.revision=a.plan_revision
    and p.retirement_effective_at is not null and a.next_renewal_at is not null
    and a.next_renewal_at >= p.retirement_effective_at and a.state in ('scheduled','active','grace');
  return query
  with due as (
    select id from recurring_payment_agreements
    where state in ('scheduled','active','grace') and disabled_at is null
      and next_renewal_at <= now() and (claim_until is null or claim_until < now())
      and coalesce(next_attempt_at,next_renewal_at) <= now()
      and authorization_end > now()
    order by next_renewal_at for update skip locked limit greatest(1,least(p_limit,100))
  ), claimed as (
    update recurring_payment_agreements a set claim_until=now()+interval '5 minutes',updated_at=now()
    from due where a.id=due.id returning a.*
  ) select * from claimed;
end;
$$;

create or replace function begin_recurring_renewal_attempt(p_agreement_id uuid)
returns jsonb language plpgsql security definer set search_path=public as $$
declare v recurring_payment_agreements%rowtype; v_attempt recurring_renewal_attempts%rowtype;
  v_period_start timestamptz; v_period_end timestamptz; v_key text;
begin
  select * into v from recurring_payment_agreements where id=p_agreement_id for update;
  if not found then return jsonb_build_object('outcome','agreement_not_found'); end if;
  if v.state not in ('scheduled','active','grace') or v.disabled_at is not null
    or v.next_renewal_at is null or v.next_renewal_at > now()
    or coalesce(v.next_attempt_at,v.next_renewal_at) > now() then
    return jsonb_build_object('outcome','not_due');
  end if;
  v_period_start := v.next_renewal_at;
  v_period_end := v_period_start + make_interval(days=>v.period_days);
  v_key := 'tivi-renewal:'||v.id::text||':'||extract(epoch from v_period_start)::bigint::text;
  insert into recurring_renewal_attempts(agreement_id,period_start,period_end,
    accepted_amount_usdc_units,accepted_recipient,permission_hash,idempotency_key,state)
  values(v.id,v_period_start,v_period_end,v.accepted_amount_usdc_units,v.accepted_recipient,
    v.permission_hash,v_key,'claimed')
  on conflict (agreement_id,period_start) do update set
    attempt_count=case when recurring_renewal_attempts.state='failed'
      then least(recurring_renewal_attempts.attempt_count+1,12) else recurring_renewal_attempts.attempt_count end,
    state=case when recurring_renewal_attempts.state='failed' then 'claimed' else recurring_renewal_attempts.state end,
    updated_at=now() returning * into v_attempt;
  if v_attempt.state = 'submitted' then
    return jsonb_build_object('outcome','reconcile','attempt_id',v_attempt.id,'tx_hash',v_attempt.tx_hash,
      'period_start',v_attempt.period_start,'period_end',v_attempt.period_end);
  end if;
  if v_attempt.state = 'settled' then
    return jsonb_build_object('outcome','already_charged','attempt_id',v_attempt.id);
  end if;
  update recurring_payment_agreements set claim_until=null,updated_at=now() where id=v.id;
  return jsonb_build_object('outcome','charge','attempt_id',v_attempt.id,'idempotency_key',v_attempt.idempotency_key,
    'period_start',v_attempt.period_start,'period_end',v_attempt.period_end);
end;
$$;

create or replace function mark_recurring_charge_submitted(p_attempt_id uuid,p_provider_charge_id text,p_tx_hash text)
returns boolean language plpgsql security definer set search_path=public as $$
begin
  update recurring_renewal_attempts set provider_charge_id=p_provider_charge_id,tx_hash=lower(p_tx_hash),
    state='submitted',updated_at=now() where id=p_attempt_id and state in ('claimed','charging','submitted');
  return found;
end;
$$;

create or replace function settle_recurring_renewal(p_attempt_id uuid,p_tx_hash text,p_confirmed_at timestamptz)
returns jsonb language plpgsql security definer set search_path=public as $$
declare v_attempt recurring_renewal_attempts%rowtype; v recurring_payment_agreements%rowtype;
  v_grant channel_access_grants%rowtype; v_paid_through timestamptz; v_subscription_id uuid;
begin
  select * into v_attempt from recurring_renewal_attempts where id=p_attempt_id for update;
  if not found then return jsonb_build_object('outcome','attempt_not_found'); end if;
  select * into v from recurring_payment_agreements where id=v_attempt.agreement_id for update;
  if v_attempt.state='settled' then return jsonb_build_object('outcome','settled'); end if;
  if lower(coalesce(v_attempt.tx_hash,p_tx_hash)) <> lower(p_tx_hash) then return jsonb_build_object('outcome','tx_mismatch'); end if;
  if exists(select 1 from settled_payments where lower(tx_hash)=lower(p_tx_hash)) then
    return jsonb_build_object('outcome','tx_already_settled');
  end if;
  v_paid_through := greatest(coalesce(v.paid_through,v_attempt.period_start),v_attempt.period_end);
  select * into v_grant from channel_access_grants where creator_id=v.creator_id
    and member_address=v.member_address and status in ('scheduled','active','grace') for update;
  if found and v_grant.grant_kind='recurring_term'
    and v_grant.source_plan_id=v.plan_id and v_grant.source_plan_revision=v.plan_revision then
    update channel_access_grants set source_plan_id=v.plan_id,source_plan_revision=v.plan_revision,
      legacy_source_subscription_id=null,grant_kind='recurring_term',
      starts_at=least(starts_at,v_attempt.period_start),paid_through=greatest(coalesce(paid_through,v_paid_through),v_paid_through),
      expires_at=greatest(coalesce(expires_at,v_paid_through),v_paid_through),status='active',updated_at=now()
      where id=v_grant.id;
  else
    if found then
      update channel_access_grants set status='expired',expires_at=greatest(paid_through,v_attempt.period_start),updated_at=now()
        where id=v_grant.id;
    end if;
    insert into channel_access_grants(creator_id,member_address,source_plan_id,source_plan_revision,
      source_payment_id,legacy_tx_hash,grant_kind,starts_at,paid_through,expires_at,status)
    values(v.creator_id,v.member_address,v.plan_id,v.plan_revision,
      'recurring:'||v.id::text||':'||v.plan_id::text||':'||v.plan_revision::text,lower(p_tx_hash),
      'recurring_term',v_attempt.period_start,v_paid_through,v_paid_through,'active');
  end if;
  select id into v_subscription_id from subscriptions where creator_id=v.creator_id
    and subscriber_address=v.member_address and view_mode <> 'free' order by subscribed_at desc limit 1 for update;
  if found then
    update subscriptions set amount=v.accepted_amount_usdc_units::numeric/1000000,tx_hash=lower(p_tx_hash),
      expires_at=v_paid_through,subscribed_at=now() where id=v_subscription_id;
  else
    insert into subscriptions(creator_id,subscriber_address,view_mode,amount,tx_hash,expires_at)
    values(v.creator_id,v.member_address,'monthly',v.accepted_amount_usdc_units::numeric/1000000,lower(p_tx_hash),v_paid_through);
  end if;
  insert into settled_payments(tx_hash,moment,payer,recipient,amount,resource_id,commerce_outcome)
    values(lower(p_tx_hash),'subscribe',v.payer_address,v.accepted_recipient,
      v.accepted_amount_usdc_units::numeric/1000000,v.plan_id::text,'settled');
  update recurring_renewal_attempts set tx_hash=lower(p_tx_hash),state='settled',settled_at=p_confirmed_at,updated_at=now()
    where id=v_attempt.id;
  update recurring_payment_agreements set state='active',paid_through=v_paid_through,next_renewal_at=v_paid_through,
    next_attempt_at=v_paid_through,grace_ends_at=null,retry_count=0,last_failure_stage=null,claim_until=null,updated_at=now() where id=v.id;
  return jsonb_build_object('outcome','settled','paid_through',v_paid_through);
end;
$$;

create or replace function fail_recurring_renewal(p_attempt_id uuid,p_failure_stage text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare v_attempt recurring_renewal_attempts%rowtype; v recurring_payment_agreements%rowtype; v_grace_end timestamptz;
begin
  select * into v_attempt from recurring_renewal_attempts where id=p_attempt_id for update;
  if not found then return jsonb_build_object('outcome','attempt_not_found'); end if;
  select * into v from recurring_payment_agreements where id=v_attempt.agreement_id for update;
  if v_attempt.state='settled' then return jsonb_build_object('outcome','settled'); end if;
  update recurring_renewal_attempts set state='failed',failure_stage=left(regexp_replace(p_failure_stage,'[^a-z0-9_:-]','','gi'),80),updated_at=now()
    where id=v_attempt.id;
  v_grace_end := v_attempt.period_start + interval '7 days';
  if now() < v_grace_end then
    update recurring_payment_agreements set state='grace',grace_ends_at=v_grace_end,retry_count=retry_count+1,
      last_failure_stage=left(regexp_replace(p_failure_stage,'[^a-z0-9_:-]','','gi'),80),
      next_attempt_at=case when retry_count>=11 then v_grace_end else least(now()+interval '6 hours',v_grace_end) end,
      claim_until=null,updated_at=now() where id=v.id;
    update channel_access_grants set status='grace',expires_at=greatest(expires_at,v_grace_end),updated_at=now()
      where creator_id=v.creator_id and member_address=v.member_address and status in ('active','grace');
    update subscriptions set expires_at=greatest(coalesce(expires_at,v_grace_end),v_grace_end)
      where creator_id=v.creator_id and subscriber_address=v.member_address and view_mode <> 'free';
    return jsonb_build_object('outcome','grace','grace_ends_at',v_grace_end);
  end if;
  update recurring_payment_agreements set state='expired',next_renewal_at=null,next_attempt_at=null,claim_until=null,
    last_failure_stage=left(regexp_replace(p_failure_stage,'[^a-z0-9_:-]','','gi'),80),updated_at=now() where id=v.id;
  update channel_access_grants set status='expired',expires_at=greatest(paid_through,now()),updated_at=now()
    where creator_id=v.creator_id and member_address=v.member_address and grant_kind='recurring_term' and status in ('active','grace');
  return jsonb_build_object('outcome','expired');
end;
$$;

create or replace function disable_recurring_agreement(p_agreement_id uuid,p_member_address text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare v recurring_payment_agreements%rowtype;
begin
  select * into v from recurring_payment_agreements where id=p_agreement_id and member_address=lower(p_member_address) for update;
  if not found then return jsonb_build_object('outcome','agreement_not_found'); end if;
  if v.state in ('cancelled','expired') then return jsonb_build_object('outcome',v.state,'paid_through',v.paid_through); end if;
  update recurring_payment_agreements set state='cancellation_pending',disabled_at=coalesce(disabled_at,now()),
    cancellation_requested_at=coalesce(cancellation_requested_at,now()),next_renewal_at=null,next_attempt_at=null,
    claim_until=now()+interval '2 minutes',updated_at=now() where id=v.id;
  return jsonb_build_object('outcome','cancellation_pending','subscription_id',v.base_subscription_id,
    'payer_address',v.payer_address,'spender_address',v.spender_address,'paid_through',v.paid_through);
end;
$$;

create or replace function confirm_recurring_revocation(p_agreement_id uuid,p_tx_hash text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare v recurring_payment_agreements%rowtype;
begin
  select * into v from recurring_payment_agreements where id=p_agreement_id for update;
  if not found then return jsonb_build_object('outcome','agreement_not_found'); end if;
  if p_tx_hash is not null and p_tx_hash !~* '^0x[0-9a-f]{64}$' then return jsonb_build_object('outcome','bad_tx_hash'); end if;
  if v.state='cancelled' then return jsonb_build_object('outcome','cancelled','paid_through',v.paid_through); end if;
  if v.state <> 'cancellation_pending' then return jsonb_build_object('outcome','invalid_state'); end if;
  update recurring_payment_agreements set state='cancelled',revocation_tx_hash=lower(p_tx_hash),revoked_at=now(),claim_until=null,updated_at=now() where id=v.id;
  return jsonb_build_object('outcome','cancelled','paid_through',v.paid_through);
end;
$$;

create or replace function claim_pending_recurring_revocations(p_limit integer default 25)
returns setof recurring_payment_agreements language plpgsql security definer set search_path=public as $$
begin
  return query
  with due as (
    select id from recurring_payment_agreements
    where state='cancellation_pending' and base_subscription_id is not null and revoked_at is null
      and (claim_until is null or claim_until<now())
    order by cancellation_requested_at for update skip locked limit greatest(1,least(p_limit,100))
  ), claimed as (
    update recurring_payment_agreements a set claim_until=now()+interval '5 minutes',updated_at=now()
    from due where a.id=due.id returning a.*
  ) select * from claimed;
end;
$$;

create or replace function cancel_recurring_after_permanent_grant()
returns trigger language plpgsql security definer set search_path=public as $$
begin
  if new.grant_kind='permanent' and new.status='active' then
    update recurring_payment_agreements set
      state=case when permission_hash is null then 'cancelled' else 'cancellation_pending' end,
      disabled_at=coalesce(disabled_at,now()),cancellation_requested_at=coalesce(cancellation_requested_at,now()),
      next_renewal_at=null,next_attempt_at=null,claim_until=null,updated_at=now()
      where creator_id=new.creator_id and member_address=new.member_address
        and state in ('pending_authorization','scheduled','active','grace');
  end if;
  return new;
end;
$$;
drop trigger if exists channel_grant_cancel_recurring_after_permanent on channel_access_grants;
create trigger channel_grant_cancel_recurring_after_permanent
after insert or update of grant_kind,status on channel_access_grants
for each row execute function cancel_recurring_after_permanent_grant();

create or replace function request_channel_plan_transition(
  p_creator_id text,p_member_address text,p_target_plan_id uuid,p_target_revision bigint
) returns jsonb language plpgsql security definer set search_path=public as $$
declare v_plan channel_access_plans%rowtype; v_current channel_access_grants%rowtype; v_start timestamptz;
begin
  select * into v_plan from channel_access_plans where creator_id=lower(p_creator_id)
    and plan_id=p_target_plan_id and revision=p_target_revision and status='active' for update;
  if not found then return jsonb_build_object('outcome','plan_unavailable'); end if;
  if exists(select 1 from channel_access_grants where creator_id=lower(p_creator_id)
    and member_address=lower(p_member_address) and grant_kind='permanent' and status='active') then
    return jsonb_build_object('outcome','permanent_access');
  end if;
  select * into v_current from channel_access_grants where creator_id=lower(p_creator_id)
    and member_address=lower(p_member_address) and status in ('scheduled','active','grace') for update;
  v_start := greatest(now(),coalesce(v_current.paid_through,now()));
  -- no_proration: every change begins at the existing period boundary.
  return jsonb_build_object('outcome','transition','billing_kind',v_plan.billing_kind,
    'starts_at',v_start,'authorization_required',v_plan.billing_kind='recurring' and v_start<=now()+interval '30 days',
    'authorization_deferred',v_plan.billing_kind='recurring' and v_start>now()+interval '30 days',
    'period_boundary',true,'no_proration',true);
end;
$$;

create or replace function get_channel_viewer_access(p_creator_id text,p_member_address text)
returns jsonb language sql security definer set search_path=public stable as $$
  select jsonb_build_object(
    'follows',exists(select 1 from channel_follows where creator_id=lower(p_creator_id) and follower_address=lower(p_member_address)),
    'grant',(select to_jsonb(g) from channel_access_grants g where g.creator_id=lower(p_creator_id)
      and g.member_address=lower(p_member_address) order by g.created_at desc limit 1),
    'agreement',(select to_jsonb(a)-'privy_user_id'-'claim_until'-'last_failure_stage' from recurring_payment_agreements a
      where a.creator_id=lower(p_creator_id) and a.member_address=lower(p_member_address) order by a.created_at desc limit 1)
  );
$$;

create or replace function retire_recurring_plan_revision(
  p_creator_id text,p_plan_id uuid,p_revision bigint,p_effective_at timestamptz
) returns jsonb language plpgsql security definer set search_path=public as $$
declare v_plan channel_access_plans%rowtype;
begin
  select * into v_plan from channel_access_plans where creator_id=lower(p_creator_id)
    and plan_id=p_plan_id and revision=p_revision and billing_kind='recurring' for update;
  if not found then return jsonb_build_object('outcome','plan_not_found'); end if;
  if p_effective_at < now()+interval '30 days' then
    return jsonb_build_object('outcome','notice_or_paid_term_violation');
  end if;
  update channel_access_plans set status='archived',sale_stopped_at=coalesce(sale_stopped_at,now()),
    retirement_notice_at=coalesce(retirement_notice_at,now()),retirement_effective_at=p_effective_at,updated_at=now()
    where id=v_plan.id;
  return jsonb_build_object('outcome','retirement_scheduled','retirement_effective_at',p_effective_at);
end;
$$;

create or replace function recurring_access_integrity_version()
returns integer language sql security definer set search_path=public immutable as $$ select 33 $$;

revoke all on function reserve_recurring_agreement(text,text,text,text,uuid,bigint,text,text,text,text,bigint,timestamptz,timestamptz) from public,anon,authenticated;
revoke all on function activate_recurring_agreement(uuid,text,text,text,text,text,bigint,timestamptz,timestamptz) from public,anon,authenticated;
revoke all on function claim_due_recurring_agreements(integer) from public,anon,authenticated;
revoke all on function begin_recurring_renewal_attempt(uuid) from public,anon,authenticated;
revoke all on function mark_recurring_charge_submitted(uuid,text,text) from public,anon,authenticated;
revoke all on function settle_recurring_renewal(uuid,text,timestamptz) from public,anon,authenticated;
revoke all on function fail_recurring_renewal(uuid,text) from public,anon,authenticated;
revoke all on function disable_recurring_agreement(uuid,text) from public,anon,authenticated;
revoke all on function confirm_recurring_revocation(uuid,text) from public,anon,authenticated;
revoke all on function claim_pending_recurring_revocations(integer) from public,anon,authenticated;
revoke all on function cancel_recurring_after_permanent_grant() from public,anon,authenticated;
revoke all on function request_channel_plan_transition(text,text,uuid,bigint) from public,anon,authenticated;
revoke all on function get_channel_viewer_access(text,text) from public,anon,authenticated;
revoke all on function retire_recurring_plan_revision(text,uuid,bigint,timestamptz) from public,anon,authenticated;
revoke all on function recurring_access_integrity_version() from public,anon,authenticated;
grant execute on function reserve_recurring_agreement(text,text,text,text,uuid,bigint,text,text,text,text,bigint,timestamptz,timestamptz) to service_role;
grant execute on function activate_recurring_agreement(uuid,text,text,text,text,text,bigint,timestamptz,timestamptz) to service_role;
grant execute on function claim_due_recurring_agreements(integer) to service_role;
grant execute on function begin_recurring_renewal_attempt(uuid) to service_role;
grant execute on function mark_recurring_charge_submitted(uuid,text,text) to service_role;
grant execute on function settle_recurring_renewal(uuid,text,timestamptz) to service_role;
grant execute on function fail_recurring_renewal(uuid,text) to service_role;
grant execute on function disable_recurring_agreement(uuid,text) to service_role;
grant execute on function confirm_recurring_revocation(uuid,text) to service_role;
grant execute on function claim_pending_recurring_revocations(integer) to service_role;
grant execute on function cancel_recurring_after_permanent_grant() to service_role;
grant execute on function request_channel_plan_transition(text,text,uuid,bigint) to service_role;
grant execute on function get_channel_viewer_access(text,text) to service_role;
grant execute on function retire_recurring_plan_revision(text,uuid,bigint,timestamptz) to service_role;
grant execute on function recurring_access_integrity_version() to service_role;
