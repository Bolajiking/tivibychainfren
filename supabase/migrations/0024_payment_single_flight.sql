-- Make Privy transfer creation and monthly renewals single-flight. Payment
-- history remains immutable in payment_intents and settled_payments.

alter table privy_transfer_actions alter column action_id drop not null;
alter table privy_transfer_actions
  add column if not exists create_lease_until timestamptz;

create or replace function reserve_privy_transfer_attempt(
  p_payer text,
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
    payer, request_id, payment_intent_id, recipient, amount_usdc_units,
    wallet_id, action_id, provider_status, create_lease_until
  ) values (
    lower(p_payer), p_request_id, p_payment_intent_id, lower(p_recipient),
    p_amount_usdc_units, p_wallet_id, null, 'creating', now() + interval '60 seconds'
  )
  on conflict (payer, request_id) do nothing
  returning true into v_inserted;

  select * into v_attempt from privy_transfer_actions
    where payer = lower(p_payer) and request_id = p_request_id
    for update;
  if not found then return jsonb_build_object('outcome', 'unavailable'); end if;
  if v_attempt.payment_intent_id is distinct from p_payment_intent_id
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
    'request_id', v_attempt.request_id,
    'payment_intent_id', v_attempt.payment_intent_id,
    'recipient', v_attempt.recipient,
    'amount_usdc_units', v_attempt.amount_usdc_units,
    'wallet_id', v_attempt.wallet_id,
    'action_id', v_attempt.action_id,
    'provider_status', v_attempt.provider_status,
    'tx_hash', v_attempt.tx_hash,
    'create_lease_until', v_attempt.create_lease_until,
    'owns_create', v_owns_create
  );
end;
$$;
revoke all on function reserve_privy_transfer_attempt(text, text, uuid, text, bigint, text)
  from public, anon, authenticated;
grant execute on function reserve_privy_transfer_attempt(text, text, uuid, text, bigint, text)
  to service_role;

-- Keep the furthest paid-through row for each case-insensitive monthly
-- relationship, then enforce one canonical row for all future renewals.
with ranked_monthly as (
  select id, row_number() over (
    partition by lower(creator_id), lower(subscriber_address)
    order by expires_at desc nulls last, subscribed_at desc, id
  ) as row_rank
  from subscriptions
  where view_mode = 'monthly'
)
delete from subscriptions s using ranked_monthly r
  where s.id = r.id and r.row_rank > 1;

create unique index if not exists subscriptions_one_monthly_relationship_idx
  on subscriptions (lower(creator_id), lower(subscriber_address))
  where view_mode = 'monthly';

create or replace function settle_creator_payment(p_payment_intent_id uuid, p_tx_hash text, p_paid_at timestamptz)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_intent payment_intents%rowtype;
  v_existing settled_payments%rowtype;
  v_had_active_subscription boolean := false;
  v_resource_creator text;
  v_resource_view_mode view_mode;
begin
  select * into v_intent from payment_intents
    where id = p_payment_intent_id
    for update;
  if not found then return jsonb_build_object('outcome', 'intent_not_found'); end if;

  if v_intent.moment = 'buy' then return jsonb_build_object('outcome', 'wrong_settlement_path'); end if;
  if v_intent.settled_at is not null then
    if lower(coalesce(v_intent.tx_hash, '')) = lower(p_tx_hash) then
      return jsonb_build_object('outcome', 'settled');
    end if;
    return jsonb_build_object('outcome', 'intent_already_settled');
  end if;
  if p_paid_at is null or p_paid_at < v_intent.created_at then
    return jsonb_build_object('outcome', 'tx_before_intent');
  end if;
  if p_paid_at > v_intent.expires_at then return jsonb_build_object('outcome', 'intent_expired'); end if;

  if v_intent.moment = 'unlock' then
    if v_intent.resource_kind = 'stream' then
      select creator_id, view_mode into v_resource_creator, v_resource_view_mode
        from streams where playback_id = v_intent.resource_id for update;
    elsif v_intent.resource_kind = 'video' then
      select creator_id, view_mode into v_resource_creator, v_resource_view_mode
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

  insert into settled_payments (tx_hash, moment, payer, recipient, amount, resource_id)
  values (lower(p_tx_hash), v_intent.moment, lower(v_intent.payer), lower(v_intent.recipient),
    v_intent.amount_usdc_units::numeric / 1000000, coalesce(v_intent.resource_id, v_intent.recipient))
  on conflict (tx_hash) do nothing returning * into v_existing;
  if not found then
    select * into v_existing from settled_payments where tx_hash = lower(p_tx_hash);
    if v_intent.tx_hash is not null and lower(v_intent.tx_hash) = lower(p_tx_hash) then
      return jsonb_build_object('outcome', 'settled');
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

  update payment_intents set settled_at = now(), tx_hash = lower(p_tx_hash) where id = v_intent.id;
  return jsonb_build_object('outcome', 'settled');
end;
$$;
revoke all on function settle_creator_payment(uuid, text, timestamptz) from public, anon, authenticated;
grant execute on function settle_creator_payment(uuid, text, timestamptz) to service_role;
