-- Server-issued payment intents and atomic creator-payment settlement.
-- The browser never decides a paid resource's destination, price, or access mode.

alter table creators
  add column if not exists subscription_price_usdc_units bigint not null default 9000000;
update creators c set subscription_price_usdc_units = coalesce(
  (select (s.amount * 1000000)::bigint from streams s
    where s.creator_id = c.creator_id and s.view_mode = 'monthly' and s.amount > 0
    order by s.is_active desc, s.created_at desc limit 1),
  (select (v.amount * 1000000)::bigint from videos v
    where v.creator_id = c.creator_id and v.view_mode = 'monthly' and v.amount > 0
    order by v.published_at desc limit 1),
  c.subscription_price_usdc_units
);
alter table creators drop constraint if exists creators_subscription_price_positive;
alter table creators add constraint creators_subscription_price_positive
  check (subscription_price_usdc_units > 0);

alter table streams add column if not exists one_time_price_usdc_units bigint;
update streams set one_time_price_usdc_units = case
  when view_mode = 'one-time' and amount > 0 then (amount * 1000000)::bigint
  else 3000000
end where one_time_price_usdc_units is null;
alter table streams alter column one_time_price_usdc_units set not null;
alter table streams drop constraint if exists streams_one_time_price_positive;
alter table streams add constraint streams_one_time_price_positive check (one_time_price_usdc_units > 0);

alter table videos add column if not exists one_time_price_usdc_units bigint;
update videos set one_time_price_usdc_units = case
  when view_mode = 'one-time' and amount > 0 then (amount * 1000000)::bigint
  else 7000000
end where one_time_price_usdc_units is null;
alter table videos alter column one_time_price_usdc_units set not null;
alter table videos drop constraint if exists videos_one_time_price_positive;
alter table videos add constraint videos_one_time_price_positive check (one_time_price_usdc_units > 0);

create or replace function sync_creator_payment_prices()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.view_mode = 'one-time' and new.amount > 0 then
    if new.amount <> trunc(new.amount, 6) then raise exception 'content amount supports at most 6 decimals'; end if;
    new.one_time_price_usdc_units := (new.amount * 1000000)::bigint;
  elsif new.view_mode = 'monthly' and new.amount > 0 then
    if new.amount <> trunc(new.amount, 6) then raise exception 'content amount supports at most 6 decimals'; end if;
    update creators set subscription_price_usdc_units = (new.amount * 1000000)::bigint
      where creator_id = lower(new.creator_id);
  end if;
  return new;
end;
$$;

drop trigger if exists streams_sync_payment_prices on streams;
create trigger streams_sync_payment_prices before insert or update of view_mode, amount on streams
for each row execute function sync_creator_payment_prices();
drop trigger if exists videos_sync_payment_prices on videos;
create trigger videos_sync_payment_prices before insert or update of view_mode, amount on videos
for each row execute function sync_creator_payment_prices();
revoke all on function sync_creator_payment_prices() from public, anon, authenticated;

create table if not exists payment_intents (
  id uuid primary key default gen_random_uuid(),
  payer text not null,
  moment text not null check (moment in ('unlock', 'subscribe', 'tip', 'buy')),
  recipient text not null,
  amount_usdc_units bigint not null check (amount_usdc_units > 0),
  resource_kind text check (resource_kind in ('stream', 'video')),
  resource_id text,
  product_id text,
  checkout_session_id uuid,
  offer_revision bigint,
  message text,
  sender text,
  expires_at timestamptz not null default (now() + interval '30 minutes'),
  settled_at timestamptz,
  tx_hash text unique,
  created_at timestamptz not null default now(),
  check ((resource_kind is null) = (resource_id is null)),
  check ((moment = 'buy') = (product_id is not null))
);
create index if not exists payment_intents_payer_created_idx on payment_intents(payer, created_at desc);
create index if not exists payment_intents_expiry_idx on payment_intents(expires_at) where settled_at is null;
alter table payment_intents enable row level security;
revoke all on payment_intents from public, anon, authenticated;

drop function if exists settle_creator_payment(uuid, text);
create or replace function settle_creator_payment(p_payment_intent_id uuid, p_tx_hash text, p_paid_at timestamptz)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_intent payment_intents%rowtype;
  v_existing settled_payments%rowtype;
  v_had_active_subscription boolean := false;
  v_resource_creator text;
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
  if p_paid_at is null or p_paid_at > v_intent.expires_at then return jsonb_build_object('outcome', 'intent_expired'); end if;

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
      select creator_id into v_resource_creator from streams where playback_id = v_intent.resource_id for update;
      if lower(coalesce(v_resource_creator, '')) <> lower(v_intent.recipient) then raise exception 'resource_owner_changed'; end if;
      update streams set paid_users = (select array(select distinct unnest(paid_users || array[lower(v_intent.payer)])))
        where playback_id = v_intent.resource_id;
    elsif v_intent.resource_kind = 'video' then
      select creator_id into v_resource_creator from videos where playback_id = v_intent.resource_id for update;
      if lower(coalesce(v_resource_creator, '')) <> lower(v_intent.recipient) then raise exception 'resource_owner_changed'; end if;
      update videos set paid_users = (select array(select distinct unnest(paid_users || array[lower(v_intent.payer)])))
        where playback_id = v_intent.resource_id;
    else
      raise exception 'unlock_resource_missing';
    end if;
    insert into subscriptions (creator_id, subscriber_address, view_mode, amount, tx_hash, expires_at)
    values (lower(v_intent.recipient), lower(v_intent.payer), 'one-time',
      v_intent.amount_usdc_units::numeric / 1000000, lower(p_tx_hash), null);

  elsif v_intent.moment = 'subscribe' then
    select exists(
      select 1 from subscriptions where creator_id = lower(v_intent.recipient)
        and subscriber_address = lower(v_intent.payer) and view_mode = 'monthly'
        and (expires_at is null or expires_at > now())
    ) into v_had_active_subscription;
    insert into subscriptions (creator_id, subscriber_address, view_mode, amount, tx_hash, expires_at)
    values (lower(v_intent.recipient), lower(v_intent.payer), 'monthly',
      v_intent.amount_usdc_units::numeric / 1000000, lower(p_tx_hash), now() + interval '30 days');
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

drop function if exists settle_commerce_intent(uuid, text);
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
  if p_paid_at is null or p_paid_at > v_intent.expires_at then return jsonb_build_object('outcome', 'intent_expired'); end if;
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

create or replace function cleanup_expired_payment_intents()
returns integer language plpgsql security definer set search_path = public as $$
declare v_count integer;
begin
  delete from payment_intents where settled_at is null and expires_at < now() - interval '7 days';
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;
revoke all on function cleanup_expired_payment_intents() from public, anon, authenticated;
grant execute on function cleanup_expired_payment_intents() to service_role;
