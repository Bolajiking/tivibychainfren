-- Final payment integrity: canonical quote recovery, durable paid-but-unfulfilled
-- cases, and late-mined transfer accounting.

alter table settled_payments
  add column if not exists payment_intent_id uuid references payment_intents(id);
create unique index if not exists settled_payments_payment_intent_idx
  on settled_payments(payment_intent_id) where payment_intent_id is not null;

alter table settled_payments drop constraint if exists settled_payments_commerce_outcome_check;
alter table settled_payments add constraint settled_payments_commerce_outcome_check check (
  commerce_outcome is null or commerce_outcome in
    ('settled', 'duplicate_purchase', 'oversold', 'checkout_expired', 'delivery_required',
     'price_or_product_changed', 'duplicate_payment_recovery_required', 'payment_recovery_required')
);

create table if not exists payment_recovery_cases (
  id uuid primary key default gen_random_uuid(),
  payment_intent_id uuid not null unique references payment_intents(id),
  tx_hash text not null unique,
  reason text not null check (reason in (
    'unlock_resource_missing', 'resource_owner_changed', 'resource_not_one_time',
    'payment_arrived_after_expiry', 'duplicate_purchase_already_granted'
  )),
  status text not null default 'pending_manual' check (status in ('pending_manual', 'refund_sent', 'resolved_manual')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
alter table payment_recovery_cases enable row level security;
revoke all on payment_recovery_cases from public, anon, authenticated;
grant select, update on payment_recovery_cases to service_role;

-- All creator-payment moments reserve one canonical active intent. The current
-- offer is read under lock here, rather than trusted from the browser/route.
create or replace function reserve_creator_payment_intent(
  p_payer text,
  p_moment text,
  p_recipient text,
  p_amount_usdc_units bigint,
  p_resource_kind text,
  p_resource_id text,
  p_message text,
  p_sender text
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_creator creators%rowtype;
  v_intent payment_intents%rowtype;
  v_resource_creator text;
  v_view_mode view_mode;
  v_units bigint;
  v_paid_users text[];
  v_disabled boolean := false;
  v_status text := 'ready';
begin
  if p_moment not in ('unlock', 'subscribe', 'tip') then
    return jsonb_build_object('outcome', 'unknown_moment');
  end if;
  perform pg_advisory_xact_lock(hashtextextended(
    'creator-intent:' || lower(p_payer) || ':' || p_moment || ':'
      || case when p_resource_id is null then lower(p_recipient)
              else coalesce(p_resource_kind, '') || ':' || p_resource_id end, 0
  ));
  select * into v_creator from creators where creator_id = lower(p_recipient) for update;
  if not found then return jsonb_build_object('outcome', 'bad_creator'); end if;

  v_resource_creator := lower(p_recipient);
  v_units := p_amount_usdc_units;
  if p_moment = 'subscribe' then
    v_units := v_creator.subscription_price_usdc_units;
    if exists (
      select 1 from subscriptions where creator_id = lower(p_recipient)
        and subscriber_address = lower(p_payer) and view_mode = 'monthly'
        and (expires_at is null or expires_at > now())
    ) then return jsonb_build_object('outcome', 'duplicate_purchase'); end if;
  elsif p_moment = 'unlock' then
    if p_resource_kind = 'stream' then
      select creator_id, view_mode, one_time_price_usdc_units, paid_users
        into v_resource_creator, v_view_mode, v_units, v_paid_users
        from streams where playback_id = p_resource_id for update;
    elsif p_resource_kind = 'video' then
      select creator_id, view_mode, one_time_price_usdc_units, paid_users, disabled, status
        into v_resource_creator, v_view_mode, v_units, v_paid_users, v_disabled, v_status
        from videos where playback_id = p_resource_id for update;
    else return jsonb_build_object('outcome', 'bad_resource');
    end if;
    if not found or lower(v_resource_creator) <> lower(p_recipient)
      or v_view_mode <> 'one-time' or v_units is null or v_units <= 0
      or v_disabled or v_status <> 'ready' then
      return jsonb_build_object('outcome', 'bad_resource');
    end if;
    if lower(p_payer) = any(coalesce(v_paid_users, '{}'::text[])) then
      return jsonb_build_object('outcome', 'duplicate_purchase');
    end if;
  elsif p_moment = 'tip' and p_resource_id is not null then
    if p_resource_kind = 'stream' then
      select creator_id into v_resource_creator from streams where playback_id = p_resource_id for update;
    elsif p_resource_kind = 'video' then
      select creator_id into v_resource_creator from videos where playback_id = p_resource_id for update;
    else return jsonb_build_object('outcome', 'bad_resource');
    end if;
    if not found or lower(v_resource_creator) <> lower(p_recipient) then
      return jsonb_build_object('outcome', 'bad_resource');
    end if;
  end if;
  if v_units is null or v_units <= 0 then return jsonb_build_object('outcome', 'bad_amount'); end if;

  select * into v_intent from payment_intents
    where payer = lower(p_payer) and moment = p_moment
      and (p_resource_id is not null or recipient = lower(p_recipient))
      and resource_kind is not distinct from p_resource_kind
      and resource_id is not distinct from p_resource_id
      and (settled_at is null or (p_moment = 'tip'
        and recipient = lower(p_recipient) and amount_usdc_units = v_units))
      and expires_at > now()
    order by case when settled_at is null then 0 else 1 end, created_at desc limit 1 for update;
  if found then
    if v_intent.recipient = lower(p_recipient)
      and v_intent.amount_usdc_units = v_units then
      return jsonb_build_object('outcome', 'reserved', 'payment_intent_id', v_intent.id,
        'recipient', v_intent.recipient, 'amount_usdc_units', v_intent.amount_usdc_units);
    end if;
    return jsonb_build_object('outcome', 'offer_changed_pending');
  end if;

  insert into payment_intents (
    payer, moment, recipient, amount_usdc_units, resource_kind, resource_id, message, sender
  ) values (
    lower(p_payer), p_moment, lower(v_resource_creator), v_units,
    p_resource_kind, p_resource_id, left(p_message, 500), left(p_sender, 80)
  ) returning * into v_intent;
  return jsonb_build_object('outcome', 'reserved', 'payment_intent_id', v_intent.id,
    'recipient', v_intent.recipient, 'amount_usdc_units', v_intent.amount_usdc_units);
end;
$$;
revoke all on function reserve_creator_payment_intent(text, text, text, bigint, text, text, text, text)
  from public, anon, authenticated;
grant execute on function reserve_creator_payment_intent(text, text, text, bigint, text, text, text, text)
  to service_role;

-- Repeatable and non-repeatable products share the same in-flight identity.
-- A successful repeat purchase can create a new intent; an unresolved one is
-- always recovered, never charged a second time.
create or replace function reserve_commerce_payment_intent(p_payer text, p_product_id text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_product products%rowtype;
  v_intent payment_intents%rowtype;
begin
  perform pg_advisory_xact_lock(hashtextextended(
    'commerce-intent:' || lower(p_payer) || ':' || p_product_id, 0
  ));
  select * into v_product from products where id = p_product_id for update;
  if not found or v_product.status <> 'active' or v_product.price_usdc_units is null
    or v_product.price_usdc_units <= 0 or v_product.creator_destination is null then
    return jsonb_build_object('outcome', 'bad_product');
  end if;
  if v_product.fulfillment_kind = 'physical' then
    return jsonb_build_object('outcome', 'physical_payments_unavailable');
  end if;
  if not v_product.allow_repeat_purchase and exists (
    select 1 from commerce_purchase_claims
      where product_id = p_product_id and buyer_address = lower(p_payer)
  ) then return jsonb_build_object('outcome', 'duplicate_purchase'); end if;

  select * into v_intent from payment_intents
    where payer = lower(p_payer) and moment = 'buy' and product_id = p_product_id
      and expires_at > now()
    order by created_at desc limit 1 for update;
  if found then
    if v_intent.recipient = lower(v_product.creator_destination)
      and v_intent.amount_usdc_units = v_product.price_usdc_units
      and v_intent.offer_revision = v_product.offer_revision then
      return jsonb_build_object('outcome', 'reserved', 'payment_intent_id', v_intent.id,
        'recipient', v_intent.recipient, 'amount_usdc_units', v_intent.amount_usdc_units,
        'offer_revision', v_intent.offer_revision, 'fulfillment_kind', v_product.fulfillment_kind);
    end if;
    return jsonb_build_object('outcome', 'offer_changed_pending');
  end if;

  insert into payment_intents (payer, moment, recipient, amount_usdc_units, product_id, offer_revision)
    values (lower(p_payer), 'buy', lower(v_product.creator_destination),
      v_product.price_usdc_units, v_product.id, v_product.offer_revision)
    returning * into v_intent;
  return jsonb_build_object('outcome', 'reserved', 'payment_intent_id', v_intent.id,
    'recipient', v_intent.recipient, 'amount_usdc_units', v_intent.amount_usdc_units,
    'offer_revision', v_intent.offer_revision, 'fulfillment_kind', v_product.fulfillment_kind);
end;
$$;
revoke all on function reserve_commerce_payment_intent(text, text)
  from public, anon, authenticated;
grant execute on function reserve_commerce_payment_intent(text, text) to service_role;

create or replace function finalize_payment_recovery(
  p_payment_intent_id uuid,
  p_tx_hash text,
  p_reason text
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_intent payment_intents%rowtype;
  v_existing settled_payments%rowtype;
  v_case payment_recovery_cases%rowtype;
begin
  select * into v_intent from payment_intents where id = p_payment_intent_id for update;
  if not found then return jsonb_build_object('outcome', 'intent_not_found'); end if;
  if p_reason not in ('unlock_resource_missing', 'resource_owner_changed', 'resource_not_one_time',
      'payment_arrived_after_expiry', 'duplicate_purchase_already_granted') then
    return jsonb_build_object('outcome', 'invalid_recovery_reason');
  end if;
  if v_intent.settled_at is not null then
    if lower(coalesce(v_intent.tx_hash, '')) <> lower(p_tx_hash) then
      return jsonb_build_object('outcome', 'intent_already_settled');
    end if;
    select * into v_case from payment_recovery_cases where payment_intent_id = v_intent.id;
    return jsonb_build_object('outcome', coalesce(v_intent.settlement_outcome, 'payment_recovery_required'),
      'recovery_reason', v_case.reason, 'recovery_status', v_case.status);
  end if;

  insert into settled_payments (
    tx_hash, moment, payer, recipient, amount, resource_id, commerce_outcome, payment_intent_id
  ) values (
    lower(p_tx_hash), v_intent.moment, lower(v_intent.payer), lower(v_intent.recipient),
    v_intent.amount_usdc_units::numeric / 1000000,
    coalesce(v_intent.resource_id, v_intent.product_id, v_intent.recipient),
    'payment_recovery_required', v_intent.id
  ) on conflict (tx_hash) do nothing returning * into v_existing;
  if not found then
    select * into v_existing from settled_payments where tx_hash = lower(p_tx_hash);
    if v_existing.payment_intent_id is distinct from v_intent.id then
      return jsonb_build_object('outcome', 'tx_already_settled');
    end if;
  end if;
  insert into payment_recovery_cases (payment_intent_id, tx_hash, reason)
    values (v_intent.id, lower(p_tx_hash), p_reason)
    on conflict (payment_intent_id) do update set reason = payment_recovery_cases.reason
    returning * into v_case;
  update payment_intents set settled_at = now(), tx_hash = lower(p_tx_hash),
    settlement_outcome = 'payment_recovery_required' where id = v_intent.id;
  return jsonb_build_object('outcome', 'payment_recovery_required',
    'recovery_reason', v_case.reason, 'recovery_status', v_case.status);
end;
$$;
revoke all on function finalize_payment_recovery(uuid, text, text) from public, anon, authenticated;
grant execute on function finalize_payment_recovery(uuid, text, text) to service_role;

-- Replace creator settlement so every verified transfer reaches a durable
-- terminal state even when the quoted resource changed before confirmation.
create or replace function settle_creator_payment(p_payment_intent_id uuid, p_tx_hash text, p_paid_at timestamptz)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_intent payment_intents%rowtype;
  v_existing settled_payments%rowtype;
  v_had_active_subscription boolean := false;
  v_resource_creator text;
  v_resource_view_mode view_mode;
  v_resource_paid_users text[];
  v_result jsonb;
begin
  select * into v_intent from payment_intents where id = p_payment_intent_id for update;
  if not found then return jsonb_build_object('outcome', 'intent_not_found'); end if;
  if v_intent.moment = 'buy' then return jsonb_build_object('outcome', 'wrong_settlement_path'); end if;
  if v_intent.settled_at is not null then
    if lower(coalesce(v_intent.tx_hash, '')) = lower(p_tx_hash) then
      if v_intent.settlement_outcome = 'payment_recovery_required' then
        select jsonb_build_object('outcome', 'payment_recovery_required',
          'recovery_reason', reason, 'recovery_status', status) into v_result
          from payment_recovery_cases where payment_intent_id = v_intent.id;
        return coalesce(v_result, jsonb_build_object('outcome', 'payment_recovery_required'));
      end if;
      return jsonb_build_object('outcome', coalesce(v_intent.settlement_outcome, 'settled'));
    end if;
    return jsonb_build_object('outcome', 'intent_already_settled');
  end if;
  if p_paid_at is null or p_paid_at < v_intent.created_at then
    return jsonb_build_object('outcome', 'tx_before_intent');
  end if;
  if p_paid_at > v_intent.expires_at then
    return finalize_payment_recovery(v_intent.id, p_tx_hash, 'payment_arrived_after_expiry');
  end if;

  if v_intent.moment = 'unlock' then
    if v_intent.resource_kind = 'stream' then
      select creator_id, view_mode, paid_users into v_resource_creator, v_resource_view_mode, v_resource_paid_users
        from streams where playback_id = v_intent.resource_id for update;
    elsif v_intent.resource_kind = 'video' then
      select creator_id, view_mode, paid_users into v_resource_creator, v_resource_view_mode, v_resource_paid_users
        from videos where playback_id = v_intent.resource_id for update;
    else return finalize_payment_recovery(v_intent.id, p_tx_hash, 'unlock_resource_missing');
    end if;
    if not found then return finalize_payment_recovery(v_intent.id, p_tx_hash, 'unlock_resource_missing'); end if;
    if lower(coalesce(v_resource_creator, '')) <> lower(v_intent.recipient) then
      return finalize_payment_recovery(v_intent.id, p_tx_hash, 'resource_owner_changed');
    end if;
    if v_resource_view_mode <> 'one-time' then
      return finalize_payment_recovery(v_intent.id, p_tx_hash, 'resource_not_one_time');
    end if;
    if lower(v_intent.payer) = any(coalesce(v_resource_paid_users, '{}'::text[])) then
      return finalize_payment_recovery(v_intent.id, p_tx_hash, 'duplicate_purchase_already_granted');
    end if;
  end if;

  if v_intent.moment = 'subscribe' then
    perform pg_advisory_xact_lock(hashtextextended(
      'monthly:' || lower(v_intent.recipient) || ':' || lower(v_intent.payer), 0));
    select exists(select 1 from subscriptions where creator_id = lower(v_intent.recipient)
      and subscriber_address = lower(v_intent.payer) and view_mode = 'monthly'
      and (expires_at is null or expires_at > now())) into v_had_active_subscription;
  end if;

  insert into settled_payments (
    tx_hash, moment, payer, recipient, amount, resource_id, commerce_outcome, payment_intent_id
  ) values (lower(p_tx_hash), v_intent.moment, lower(v_intent.payer), lower(v_intent.recipient),
    v_intent.amount_usdc_units::numeric / 1000000, coalesce(v_intent.resource_id, v_intent.recipient),
    'settled', v_intent.id)
  on conflict (tx_hash) do nothing returning * into v_existing;
  if not found then
    select * into v_existing from settled_payments where tx_hash = lower(p_tx_hash);
    if v_existing.payment_intent_id = v_intent.id then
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
      do update set amount = excluded.amount, tx_hash = excluded.tx_hash, subscribed_at = now(),
        expires_at = greatest(now(), coalesce(subscriptions.expires_at, now())) + interval '30 days';
    if not v_had_active_subscription then
      update creators set subscriber_count = subscriber_count + 1 where creator_id = lower(v_intent.recipient);
    end if;
  elsif v_intent.moment = 'tip' and v_intent.resource_id is not null then
    if v_intent.resource_kind = 'stream' then
      select creator_id into v_resource_creator from streams where playback_id = v_intent.resource_id;
    else select creator_id into v_resource_creator from videos where playback_id = v_intent.resource_id;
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
           when v_intent.moment = 'tip' then 'donation'::notification_type else 'payment'::notification_type end,
      case when v_intent.moment = 'subscribe' then 'New subscriber'
           when v_intent.moment = 'tip' then 'New tip' else 'Content unlocked' end,
      left(lower(v_intent.payer) || ' completed ' || v_intent.moment, 200),
      lower(v_intent.payer), lower(p_tx_hash), v_intent.amount_usdc_units::numeric / 1000000);
  update payment_intents set settled_at = now(), tx_hash = lower(p_tx_hash), settlement_outcome = 'settled'
    where id = v_intent.id;
  return jsonb_build_object('outcome', 'settled');
end;
$$;
revoke all on function settle_creator_payment(uuid, text, timestamptz) from public, anon, authenticated;
grant execute on function settle_creator_payment(uuid, text, timestamptz) to service_role;

create or replace function settle_commerce_intent(p_payment_intent_id uuid, p_tx_hash text, p_paid_at timestamptz)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_intent payment_intents%rowtype; v_result jsonb;
begin
  select * into v_intent from payment_intents where id = p_payment_intent_id for update;
  if not found then return jsonb_build_object('outcome', 'intent_not_found'); end if;
  if v_intent.moment <> 'buy' then return jsonb_build_object('outcome', 'wrong_settlement_path'); end if;
  if v_intent.settled_at is not null then
    if lower(coalesce(v_intent.tx_hash, '')) = lower(p_tx_hash) then
      if v_intent.settlement_outcome = 'payment_recovery_required' then
        select jsonb_build_object('outcome', 'payment_recovery_required',
          'recovery_reason', reason, 'recovery_status', status) into v_result
          from payment_recovery_cases where payment_intent_id = v_intent.id;
        return coalesce(v_result, jsonb_build_object('outcome', 'payment_recovery_required'));
      end if;
      select jsonb_build_object('outcome', commerce_outcome, 'order_id', order_id)
        into v_result from settled_payments where tx_hash = lower(p_tx_hash);
      return coalesce(v_result, jsonb_build_object('outcome', 'settled'));
    end if;
    return jsonb_build_object('outcome', 'intent_already_settled');
  end if;
  if p_paid_at is null or p_paid_at < v_intent.created_at then
    return jsonb_build_object('outcome', 'tx_before_intent');
  end if;
  if p_paid_at > v_intent.expires_at then
    return finalize_payment_recovery(v_intent.id, p_tx_hash, 'payment_arrived_after_expiry');
  end if;
  v_result := settle_commerce_payment(lower(p_tx_hash), lower(v_intent.payer), v_intent.product_id,
    v_intent.offer_revision, lower(v_intent.recipient), v_intent.amount_usdc_units, v_intent.checkout_session_id);
  update settled_payments set payment_intent_id = v_intent.id
    where tx_hash = lower(p_tx_hash) and payment_intent_id is null;
  update payment_intents set settled_at = now(), tx_hash = lower(p_tx_hash),
    settlement_outcome = coalesce(v_result->>'outcome', 'price_or_product_changed') where id = v_intent.id;
  return v_result;
end;
$$;
revoke all on function settle_commerce_intent(uuid, text, timestamptz) from public, anon, authenticated;
grant execute on function settle_commerce_intent(uuid, text, timestamptz) to service_role;
