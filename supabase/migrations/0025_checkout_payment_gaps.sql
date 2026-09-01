-- Close non-repeatable unlock, checkout recovery, and terminal transfer gaps.

alter table payment_intents
  add column if not exists settlement_outcome text;

alter table settled_payments drop constraint if exists settled_payments_commerce_outcome_check;
alter table settled_payments add constraint settled_payments_commerce_outcome_check check (
  commerce_outcome is null or commerce_outcome in
    ('settled', 'duplicate_purchase', 'oversold', 'checkout_expired', 'delivery_required',
     'price_or_product_changed', 'duplicate_payment_recovery_required')
);

create or replace function reserve_one_time_unlock_intent(
  p_payer text,
  p_resource_kind text,
  p_resource_id text
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_creator text;
  v_view_mode view_mode;
  v_units bigint;
  v_paid_users text[];
  v_disabled boolean := false;
  v_status text := 'ready';
  v_intent payment_intents%rowtype;
begin
  if p_resource_kind = 'stream' then
    select creator_id, view_mode, one_time_price_usdc_units, paid_users
      into v_creator, v_view_mode, v_units, v_paid_users
      from streams where playback_id = p_resource_id for update;
  elsif p_resource_kind = 'video' then
    select creator_id, view_mode, one_time_price_usdc_units, paid_users, disabled, status
      into v_creator, v_view_mode, v_units, v_paid_users, v_disabled, v_status
      from videos where playback_id = p_resource_id for update;
  else
    return jsonb_build_object('outcome', 'bad_resource');
  end if;
  if not found or v_view_mode <> 'one-time' or v_units is null or v_units <= 0
    or v_disabled or v_status <> 'ready' then
    return jsonb_build_object('outcome', 'bad_resource');
  end if;
  if lower(p_payer) = any(coalesce(v_paid_users, '{}'::text[])) then
    return jsonb_build_object('outcome', 'duplicate_purchase');
  end if;

  select * into v_intent from payment_intents
    where payer = lower(p_payer)
      and moment = 'unlock'
      and resource_kind = p_resource_kind
      and resource_id = p_resource_id
      and settled_at is null
      and expires_at > now()
    order by created_at desc limit 1;
  if not found then
    insert into payment_intents (
      payer, moment, recipient, amount_usdc_units, resource_kind, resource_id
    ) values (
      lower(p_payer), 'unlock', lower(v_creator), v_units, p_resource_kind, p_resource_id
    ) returning * into v_intent;
  end if;

  return jsonb_build_object(
    'outcome', 'reserved',
    'payment_intent_id', v_intent.id,
    'recipient', v_intent.recipient,
    'amount_usdc_units', v_intent.amount_usdc_units
  );
end;
$$;
revoke all on function reserve_one_time_unlock_intent(text, text, text)
  from public, anon, authenticated;
grant execute on function reserve_one_time_unlock_intent(text, text, text)
  to service_role;

create or replace function settle_creator_payment(p_payment_intent_id uuid, p_tx_hash text, p_paid_at timestamptz)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_intent payment_intents%rowtype;
  v_existing settled_payments%rowtype;
  v_had_active_subscription boolean := false;
  v_resource_creator text;
  v_resource_view_mode view_mode;
  v_resource_paid_users text[];
begin
  select * into v_intent from payment_intents
    where id = p_payment_intent_id
    for update;
  if not found then return jsonb_build_object('outcome', 'intent_not_found'); end if;

  if v_intent.moment = 'buy' then return jsonb_build_object('outcome', 'wrong_settlement_path'); end if;
  if v_intent.settled_at is not null then
    if lower(coalesce(v_intent.tx_hash, '')) = lower(p_tx_hash) then
      return jsonb_build_object('outcome', coalesce(v_intent.settlement_outcome, 'settled'));
    end if;
    return jsonb_build_object('outcome', 'intent_already_settled');
  end if;
  if p_paid_at is null or p_paid_at < v_intent.created_at then
    return jsonb_build_object('outcome', 'tx_before_intent');
  end if;
  if p_paid_at > v_intent.expires_at then return jsonb_build_object('outcome', 'intent_expired'); end if;

  if v_intent.moment = 'unlock' then
    if v_intent.resource_kind = 'stream' then
      select creator_id, view_mode, paid_users
        into v_resource_creator, v_resource_view_mode, v_resource_paid_users
        from streams where playback_id = v_intent.resource_id for update;
    elsif v_intent.resource_kind = 'video' then
      select creator_id, view_mode, paid_users
        into v_resource_creator, v_resource_view_mode, v_resource_paid_users
        from videos where playback_id = v_intent.resource_id for update;
    else
      return jsonb_build_object('outcome', 'unlock_resource_missing');
    end if;
    if not found then return jsonb_build_object('outcome', 'unlock_resource_missing'); end if;
    if lower(coalesce(v_resource_creator, '')) <> lower(v_intent.recipient) then
      return jsonb_build_object('outcome', 'resource_owner_changed');
    end if;
    if v_resource_view_mode <> 'one-time' then
      return jsonb_build_object('outcome', 'resource_not_one_time');
    end if;
    if lower(v_intent.payer) = any(coalesce(v_resource_paid_users, '{}'::text[])) then
      insert into settled_payments (
        tx_hash, moment, payer, recipient, amount, resource_id, commerce_outcome
      ) values (
        lower(p_tx_hash), 'unlock', lower(v_intent.payer), lower(v_intent.recipient),
        v_intent.amount_usdc_units::numeric / 1000000, v_intent.resource_id,
        'duplicate_payment_recovery_required'
      ) on conflict (tx_hash) do nothing returning * into v_existing;
      if not found then return jsonb_build_object('outcome', 'tx_already_settled'); end if;
      update payment_intents set
        settled_at = now(), tx_hash = lower(p_tx_hash),
        settlement_outcome = 'duplicate_payment_recovery_required'
        where id = v_intent.id;
      return jsonb_build_object('outcome', 'duplicate_payment_recovery_required');
    end if;
  end if;

  if v_intent.moment = 'subscribe' then
    perform pg_advisory_xact_lock(hashtextextended(
      'monthly:' || lower(v_intent.recipient) || ':' || lower(v_intent.payer), 0
    ));
    select exists(
      select 1 from subscriptions where creator_id = lower(v_intent.recipient)
        and subscriber_address = lower(v_intent.payer)
        and view_mode = 'monthly'
        and (expires_at is null or expires_at > now())
    ) into v_had_active_subscription;
  end if;

  insert into settled_payments (tx_hash, moment, payer, recipient, amount, resource_id, commerce_outcome)
  values (lower(p_tx_hash), v_intent.moment, lower(v_intent.payer), lower(v_intent.recipient),
    v_intent.amount_usdc_units::numeric / 1000000, coalesce(v_intent.resource_id, v_intent.recipient), 'settled')
  on conflict (tx_hash) do nothing returning * into v_existing;
  if not found then
    select * into v_existing from settled_payments where tx_hash = lower(p_tx_hash);
    if v_intent.tx_hash is not null and lower(v_intent.tx_hash) = lower(p_tx_hash) then
      return jsonb_build_object('outcome', coalesce(v_intent.settlement_outcome, 'settled'));
    end if;
    return jsonb_build_object('outcome', 'tx_already_settled');
  end if;

  if v_intent.moment = 'unlock' then
    if v_intent.resource_kind = 'stream' then
      update streams set paid_users = (select array(select distinct unnest(paid_users || array[lower(v_intent.payer)])))
        where playback_id = v_intent.resource_id;
    else
      update videos set paid_users = (select array(select distinct unnest(paid_users || array[lower(v_intent.payer)])))
        where playback_id = v_intent.resource_id;
    end if;
    insert into subscriptions (creator_id, subscriber_address, view_mode, amount, tx_hash, expires_at)
    values (lower(v_intent.recipient), lower(v_intent.payer), 'one-time',
      v_intent.amount_usdc_units::numeric / 1000000, lower(p_tx_hash), null);

  elsif v_intent.moment = 'subscribe' then
    insert into subscriptions (creator_id, subscriber_address, view_mode, amount, tx_hash, expires_at)
    values (lower(v_intent.recipient), lower(v_intent.payer), 'monthly',
      v_intent.amount_usdc_units::numeric / 1000000, lower(p_tx_hash), now() + interval '30 days')
    on conflict (lower(creator_id), lower(subscriber_address)) where view_mode = 'monthly'
    do update set
      amount = excluded.amount,
      tx_hash = excluded.tx_hash,
      subscribed_at = now(),
      expires_at = greatest(now(), coalesce(subscriptions.expires_at, now())) + interval '30 days';
    if not v_had_active_subscription then
      update creators set subscriber_count = subscriber_count + 1 where creator_id = lower(v_intent.recipient);
    end if;

  elsif v_intent.moment = 'tip' and v_intent.resource_id is not null then
    if v_intent.resource_kind = 'stream' then
      select creator_id into v_resource_creator from streams where playback_id = v_intent.resource_id;
    else
      select creator_id into v_resource_creator from videos where playback_id = v_intent.resource_id;
    end if;
    if lower(coalesce(v_resource_creator, '')) = lower(v_intent.recipient) then
      insert into chats (stream_id, sender, wallet_address, message, kind, amount, name_color)
      values (v_intent.resource_id, left(coalesce(v_intent.sender, 'Fan'), 80), lower(v_intent.payer),
        left(coalesce(v_intent.message, 'sent a tip'), 500), 'donation',
        v_intent.amount_usdc_units::numeric / 1000000, '#9fd3ff');
    end if;
  end if;

  insert into notifications (creator_id, type, title, message, wallet_address, tx_hash, amount)
  values (lower(v_intent.recipient),
    case when v_intent.moment = 'subscribe' then 'subscription'::notification_type
         when v_intent.moment = 'tip' then 'donation'::notification_type
         else 'payment'::notification_type end,
    case when v_intent.moment = 'subscribe' then 'New subscriber'
         when v_intent.moment = 'tip' then 'New tip'
         else 'Content unlocked' end,
    left(lower(v_intent.payer) || ' completed ' || v_intent.moment, 200),
    lower(v_intent.payer), lower(p_tx_hash), v_intent.amount_usdc_units::numeric / 1000000);

  update payment_intents set
    settled_at = now(), tx_hash = lower(p_tx_hash), settlement_outcome = 'settled'
    where id = v_intent.id;
  return jsonb_build_object('outcome', 'settled');
end;
$$;
revoke all on function settle_creator_payment(uuid, text, timestamptz) from public, anon, authenticated;
grant execute on function settle_creator_payment(uuid, text, timestamptz) to service_role;

alter table privy_transfer_actions
  add column if not exists transfer_key text,
  add column if not exists generation integer not null default 1,
  add column if not exists retired_at timestamptz;
update privy_transfer_actions set transfer_key = request_id where transfer_key is null;
alter table privy_transfer_actions alter column transfer_key set not null;

-- 0023 tied commerce attempts directly to the intent id. Generations keep that
-- intent as transfer_key while giving each provider attempt a fresh identity.
do $$
declare v_constraint record;
begin
  for v_constraint in
    select conname from pg_constraint
      where conrelid = 'privy_transfer_actions'::regclass
        and contype = 'c'
        and pg_get_constraintdef(oid) ilike '%payment_intent_id%'
        and pg_get_constraintdef(oid) ilike '%request_id%'
  loop
    execute format('alter table privy_transfer_actions drop constraint %I', v_constraint.conname);
  end loop;
end;
$$;

create unique index if not exists privy_transfer_actions_one_active_generation_idx
  on privy_transfer_actions (payer, transfer_key)
  where retired_at is null;

create or replace function reserve_privy_transfer_attempt(
  p_payer text,
  p_transfer_key text,
  p_request_id text,
  p_payment_intent_id uuid,
  p_recipient text,
  p_amount_usdc_units bigint,
  p_wallet_id text
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_attempt privy_transfer_actions%rowtype;
  v_inserted boolean := false;
  v_owns_create boolean := false;
begin
  insert into privy_transfer_actions (
    payer, transfer_key, request_id, payment_intent_id, recipient, amount_usdc_units,
    wallet_id, action_id, provider_status, create_lease_until
  ) values (
    lower(p_payer), p_transfer_key, p_request_id, p_payment_intent_id, lower(p_recipient),
    p_amount_usdc_units, p_wallet_id, null, 'creating', now() + interval '60 seconds'
  )
  on conflict (payer, request_id) do nothing
  returning true into v_inserted;

  select * into v_attempt from privy_transfer_actions
    where payer = lower(p_payer) and request_id = p_request_id and retired_at is null
    for update;
  if not found then return jsonb_build_object('outcome', 'unavailable'); end if;
  if v_attempt.transfer_key <> p_transfer_key
    or v_attempt.payment_intent_id is distinct from p_payment_intent_id
    or lower(v_attempt.recipient) <> lower(p_recipient)
    or v_attempt.amount_usdc_units <> p_amount_usdc_units
    or v_attempt.wallet_id <> p_wallet_id then
    return jsonb_build_object('outcome', 'conflict');
  end if;

  if v_attempt.action_id is null
    and v_attempt.provider_status <> 'failed'
    and (v_inserted or v_attempt.create_lease_until is null or v_attempt.create_lease_until <= now()) then
    v_owns_create := true;
    update privy_transfer_actions set
      provider_status = 'creating',
      create_lease_until = now() + interval '60 seconds',
      updated_at = now()
    where payer = lower(p_payer) and request_id = p_request_id
    returning * into v_attempt;
  end if;

  return jsonb_build_object(
    'outcome', 'reserved',
    'payer', v_attempt.payer,
    'transfer_key', v_attempt.transfer_key,
    'request_id', v_attempt.request_id,
    'payment_intent_id', v_attempt.payment_intent_id,
    'recipient', v_attempt.recipient,
    'amount_usdc_units', v_attempt.amount_usdc_units,
    'wallet_id', v_attempt.wallet_id,
    'action_id', v_attempt.action_id,
    'provider_status', v_attempt.provider_status,
    'tx_hash', v_attempt.tx_hash,
    'create_lease_until', v_attempt.create_lease_until,
    'generation', v_attempt.generation,
    'owns_create', v_owns_create
  );
end;
$$;
revoke all on function reserve_privy_transfer_attempt(text, text, text, uuid, text, bigint, text)
  from public, anon, authenticated;
grant execute on function reserve_privy_transfer_attempt(text, text, text, uuid, text, bigint, text)
  to service_role;

-- Mixed-version compatibility: old application instances use request_id as
-- both the logical transfer key and first provider attempt identity.
create or replace function reserve_privy_transfer_attempt(
  p_payer text,
  p_request_id text,
  p_payment_intent_id uuid,
  p_recipient text,
  p_amount_usdc_units bigint,
  p_wallet_id text
)
returns jsonb language sql security definer set search_path = public as $$
  select reserve_privy_transfer_attempt(
    p_payer, p_request_id, p_request_id, p_payment_intent_id,
    p_recipient, p_amount_usdc_units, p_wallet_id
  );
$$;
revoke all on function reserve_privy_transfer_attempt(text, text, uuid, text, bigint, text)
  from public, anon, authenticated;
grant execute on function reserve_privy_transfer_attempt(text, text, uuid, text, bigint, text)
  to service_role;

create or replace function reset_privy_transfer_attempt(
  p_payer text,
  p_transfer_key text,
  p_failed_request_id text
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_attempt privy_transfer_actions%rowtype;
  v_failed_was_retired boolean := false;
begin
  perform pg_advisory_xact_lock(hashtextextended(
    'privy-reset:' || lower(p_payer) || ':' || p_transfer_key, 0
  ));
  select * into v_attempt from privy_transfer_actions
    where payer = lower(p_payer) and transfer_key = p_transfer_key and retired_at is null
    for update;
  if not found then return jsonb_build_object('outcome', 'attempt_not_found'); end if;

  if v_attempt.request_id <> p_failed_request_id then
    select exists(
      select 1 from privy_transfer_actions
        where payer = lower(p_payer) and transfer_key = p_transfer_key
          and request_id = p_failed_request_id
          and provider_status = 'failed' and retired_at is not null
    ) into v_failed_was_retired;
    if not v_failed_was_retired then return jsonb_build_object('outcome', 'attempt_conflict'); end if;
    return jsonb_build_object(
      'outcome', 'reset', 'request_id', v_attempt.request_id,
      'generation', v_attempt.generation
    );
  end if;

  if v_attempt.provider_status <> 'failed' then
    return jsonb_build_object('outcome', 'terminal_status_required');
  end if;
  update privy_transfer_actions set retired_at = now(), updated_at = now()
    where payer = lower(p_payer) and request_id = v_attempt.request_id;
  insert into privy_transfer_actions (
    payer, transfer_key, request_id, payment_intent_id, recipient,
    amount_usdc_units, wallet_id, action_id, provider_status,
    create_lease_until, generation
  ) values (
    v_attempt.payer, v_attempt.transfer_key, gen_random_uuid()::text,
    v_attempt.payment_intent_id, v_attempt.recipient, v_attempt.amount_usdc_units,
    v_attempt.wallet_id, null, 'creating', null, v_attempt.generation + 1
  ) returning * into v_attempt;
  return jsonb_build_object(
    'outcome', 'reset', 'request_id', v_attempt.request_id,
    'generation', v_attempt.generation
  );
end;
$$;
revoke all on function reset_privy_transfer_attempt(text, text, text)
  from public, anon, authenticated;
grant execute on function reset_privy_transfer_attempt(text, text, text)
  to service_role;
