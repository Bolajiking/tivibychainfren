-- Close replay, entitlement-scope, provider-retry, and subscription races in
-- the mainnet payment baseline without rewriting the already-applied 0022.

create table if not exists privy_transfer_actions (
  payer text not null,
  request_id text not null,
  payment_intent_id uuid references payment_intents(id) on delete cascade,
  recipient text not null,
  amount_usdc_units bigint not null check (amount_usdc_units > 0),
  wallet_id text not null,
  action_id text not null,
  provider_status text not null default 'pending',
  tx_hash text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (payer, request_id),
  unique (action_id),
  check (payment_intent_id is null or request_id = payment_intent_id::text)
);
create index if not exists privy_transfer_actions_intent_idx
  on privy_transfer_actions(payment_intent_id) where payment_intent_id is not null;
alter table privy_transfer_actions enable row level security;
revoke all on privy_transfer_actions from public, anon, authenticated;

create or replace function settle_creator_payment(p_payment_intent_id uuid, p_tx_hash text, p_paid_at timestamptz)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_intent payment_intents%rowtype;
  v_existing settled_payments%rowtype;
  v_had_active_subscription boolean := false;
  v_paid_through timestamptz;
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

  -- Lock and re-check the exact quoted resource before claiming the receipt.
  -- A mode change after quote creation must not turn an unlock into broad access.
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

  -- All monthly writes for one creator/payer pair serialize. A second paid
  -- intent becomes a deterministic renewal instead of overlapping access.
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
    select expires_at into v_paid_through from subscriptions
      where creator_id = lower(v_intent.recipient)
        and subscriber_address = lower(v_intent.payer)
        and view_mode = 'monthly' and expires_at is not null
      order by expires_at desc limit 1 for update;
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
      v_intent.amount_usdc_units::numeric / 1000000, lower(p_tx_hash),
      greatest(now(), coalesce(v_paid_through, now())) + interval '30 days');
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

create or replace function settle_commerce_intent(p_payment_intent_id uuid, p_tx_hash text, p_paid_at timestamptz)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_intent payment_intents%rowtype;
  v_result jsonb;
begin
  select * into v_intent from payment_intents where id = p_payment_intent_id for update;
  if not found then return jsonb_build_object('outcome', 'intent_not_found'); end if;
  if v_intent.moment <> 'buy' then return jsonb_build_object('outcome', 'wrong_settlement_path'); end if;
  if v_intent.settled_at is not null then
    if lower(coalesce(v_intent.tx_hash, '')) = lower(p_tx_hash) then
      select jsonb_build_object('outcome', commerce_outcome, 'order_id', order_id)
        into v_result from settled_payments where tx_hash = lower(p_tx_hash);
      return coalesce(v_result, jsonb_build_object('outcome', 'settled'));
    end if;
    return jsonb_build_object('outcome', 'intent_already_settled');
  end if;
  if p_paid_at is null or p_paid_at < v_intent.created_at then
    return jsonb_build_object('outcome', 'tx_before_intent');
  end if;
  if p_paid_at > v_intent.expires_at then return jsonb_build_object('outcome', 'intent_expired'); end if;
  v_result := settle_commerce_payment(
    lower(p_tx_hash), lower(v_intent.payer), v_intent.product_id, v_intent.offer_revision,
    lower(v_intent.recipient), v_intent.amount_usdc_units, v_intent.checkout_session_id
  );
  update payment_intents set settled_at = now(), tx_hash = lower(p_tx_hash) where id = v_intent.id;
  return v_result;
end;
$$;
revoke all on function settle_commerce_intent(uuid, text, timestamptz) from public, anon, authenticated;
grant execute on function settle_commerce_intent(uuid, text, timestamptz) to service_role;
