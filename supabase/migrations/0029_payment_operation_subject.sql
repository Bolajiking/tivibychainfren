-- Bind a client operation ID to one exact canonical payment subject. Reusing
-- the key for another same-price resource, tip, or product is a conflict, not
-- recovery of the first intent.

create or replace function reserve_creator_payment_intent(
  p_payer text,
  p_moment text,
  p_recipient text,
  p_amount_usdc_units bigint,
  p_resource_kind text,
  p_resource_id text,
  p_message text,
  p_sender text,
  p_client_operation_id text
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
  v_has_transfer boolean := false;
begin
  if p_client_operation_id is null or p_client_operation_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' then
    return jsonb_build_object('outcome', 'bad_operation_id');
  end if;
  if p_moment not in ('unlock', 'subscribe', 'tip') then
    return jsonb_build_object('outcome', 'unknown_moment');
  end if;
  perform pg_advisory_xact_lock(hashtextextended(
    'payment-operation:' || lower(p_payer) || ':' || lower(p_client_operation_id), 0));

  select * into v_intent from payment_intents
    where payer = lower(p_payer) and client_operation_id = lower(p_client_operation_id)
    for update;
  if found then
    if v_intent.moment <> p_moment
      or v_intent.recipient <> lower(p_recipient)
      or v_intent.amount_usdc_units <> p_amount_usdc_units
      or v_intent.resource_kind is distinct from p_resource_kind
      or v_intent.resource_id is distinct from p_resource_id
      or v_intent.message is distinct from left(p_message, 500)
      or v_intent.sender is distinct from left(p_sender, 80) then
      return jsonb_build_object('outcome', 'operation_conflict');
    end if;
    return jsonb_build_object('outcome', 'reserved', 'payment_intent_id', v_intent.id,
      'recipient', v_intent.recipient, 'amount_usdc_units', v_intent.amount_usdc_units);
  end if;

  perform pg_advisory_xact_lock(hashtextextended(
    'creator-intent:' || lower(p_payer) || ':' || p_moment || ':'
      || case when p_resource_id is null then lower(p_recipient)
              else coalesce(p_resource_kind, '') || ':' || p_resource_id end, 0));
  select * into v_creator from creators where creator_id = lower(p_recipient) for update;
  if not found then return jsonb_build_object('outcome', 'bad_creator'); end if;

  v_resource_creator := lower(p_recipient);
  v_units := p_amount_usdc_units;
  if p_moment = 'subscribe' then
    v_units := v_creator.subscription_price_usdc_units;
    if exists (select 1 from subscriptions where creator_id = lower(p_recipient)
      and subscriber_address = lower(p_payer) and view_mode = 'monthly'
      and (expires_at is null or expires_at > now())) then
      return jsonb_build_object('outcome', 'duplicate_purchase');
    end if;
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
      or v_disabled or v_status <> 'ready' then return jsonb_build_object('outcome', 'bad_resource'); end if;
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
    where payer = lower(p_payer) and moment = p_moment and settled_at is null and superseded_at is null
      and (p_resource_id is not null or recipient = lower(p_recipient))
      and resource_kind is not distinct from p_resource_kind
      and resource_id is not distinct from p_resource_id
    order by created_at desc limit 1 for update;
  if found then
    select exists(select 1 from privy_transfer_actions a
      where a.payment_intent_id = v_intent.id and a.retired_at is null
        and a.provider_status <> 'failed') into v_has_transfer;
    if v_has_transfer then return jsonb_build_object('outcome', 'offer_changed_pending'); end if;
    if not exists (select 1 from privy_transfer_actions a
      where a.payment_intent_id = v_intent.id and a.retired_at is null
        and a.provider_status <> 'failed') then
      update privy_transfer_actions set retired_at = now(), updated_at = now()
        where payment_intent_id = v_intent.id and retired_at is null and provider_status = 'failed';
      update payment_intents set superseded_at = now(), settlement_outcome = 'superseded_unsent'
        where id = v_intent.id;
    end if;
  end if;

  insert into payment_intents (
    payer, moment, recipient, amount_usdc_units, resource_kind, resource_id,
    message, sender, client_operation_id
  ) values (
    lower(p_payer), p_moment, lower(v_resource_creator), v_units, p_resource_kind,
    p_resource_id, left(p_message, 500), left(p_sender, 80), lower(p_client_operation_id)
  ) returning * into v_intent;
  return jsonb_build_object('outcome', 'reserved', 'payment_intent_id', v_intent.id,
    'recipient', v_intent.recipient, 'amount_usdc_units', v_intent.amount_usdc_units);
end;
$$;
revoke all on function reserve_creator_payment_intent(text, text, text, bigint, text, text, text, text, text)
  from public, anon, authenticated;
grant execute on function reserve_creator_payment_intent(text, text, text, bigint, text, text, text, text, text)
  to service_role;

create or replace function reserve_commerce_payment_intent(
  p_payer text,
  p_product_id text,
  p_client_operation_id text,
  p_recipient text,
  p_amount_usdc_units bigint,
  p_offer_revision bigint
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_product products%rowtype;
  v_intent payment_intents%rowtype;
  v_has_transfer boolean := false;
begin
  if p_client_operation_id is null or p_client_operation_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' then
    return jsonb_build_object('outcome', 'bad_operation_id');
  end if;
  perform pg_advisory_xact_lock(hashtextextended(
    'payment-operation:' || lower(p_payer) || ':' || lower(p_client_operation_id), 0));
  select * into v_intent from payment_intents
    where payer = lower(p_payer) and client_operation_id = lower(p_client_operation_id)
    for update;
  if found then
    if v_intent.moment <> 'buy'
      or v_intent.product_id is distinct from p_product_id
      or v_intent.recipient <> lower(p_recipient)
      or v_intent.amount_usdc_units <> p_amount_usdc_units
      or v_intent.offer_revision <> p_offer_revision then
      return jsonb_build_object('outcome', 'operation_conflict');
    end if;
    select * into v_product from products where id = v_intent.product_id;
    return jsonb_build_object('outcome', 'reserved', 'payment_intent_id', v_intent.id,
      'recipient', v_intent.recipient, 'amount_usdc_units', v_intent.amount_usdc_units,
      'offer_revision', v_intent.offer_revision,
      'fulfillment_kind', coalesce(v_product.fulfillment_kind, 'digital'::fulfillment_kind));
  end if;

  perform pg_advisory_xact_lock(hashtextextended(
    'commerce-intent:' || lower(p_payer) || ':' || p_product_id, 0));
  select * into v_product from products where id = p_product_id for update;
  if not found or v_product.status <> 'active' or v_product.price_usdc_units is null
    or v_product.price_usdc_units <= 0 or v_product.creator_destination is null then
    return jsonb_build_object('outcome', 'bad_product');
  end if;
  if lower(v_product.creator_destination) <> lower(p_recipient)
    or v_product.price_usdc_units <> p_amount_usdc_units
    or v_product.offer_revision <> p_offer_revision then
    return jsonb_build_object('outcome', 'price_or_product_changed');
  end if;
  if v_product.fulfillment_kind = 'physical' then
    return jsonb_build_object('outcome', 'physical_payments_unavailable');
  end if;
  if not v_product.allow_repeat_purchase and exists (select 1 from commerce_purchase_claims
    where product_id = p_product_id and buyer_address = lower(p_payer)) then
    return jsonb_build_object('outcome', 'duplicate_purchase');
  end if;

  select * into v_intent from payment_intents
    where payer = lower(p_payer) and moment = 'buy' and product_id = p_product_id
      and settled_at is null and superseded_at is null
    order by created_at desc limit 1 for update;
  if found then
    select exists(select 1 from privy_transfer_actions a
      where a.payment_intent_id = v_intent.id and a.retired_at is null
        and a.provider_status <> 'failed') into v_has_transfer;
    if v_has_transfer then return jsonb_build_object('outcome', 'offer_changed_pending'); end if;
    if not exists (select 1 from privy_transfer_actions a
      where a.payment_intent_id = v_intent.id and a.retired_at is null
        and a.provider_status <> 'failed') then
      update privy_transfer_actions set retired_at = now(), updated_at = now()
        where payment_intent_id = v_intent.id and retired_at is null and provider_status = 'failed';
      update payment_intents set superseded_at = now(), settlement_outcome = 'superseded_unsent'
        where id = v_intent.id;
    end if;
  end if;

  insert into payment_intents (
    payer, moment, recipient, amount_usdc_units, product_id, offer_revision, client_operation_id
  ) values (
    lower(p_payer), 'buy', lower(v_product.creator_destination), v_product.price_usdc_units,
    v_product.id, v_product.offer_revision, lower(p_client_operation_id)
  ) returning * into v_intent;
  return jsonb_build_object('outcome', 'reserved', 'payment_intent_id', v_intent.id,
    'recipient', v_intent.recipient, 'amount_usdc_units', v_intent.amount_usdc_units,
    'offer_revision', v_intent.offer_revision, 'fulfillment_kind', v_product.fulfillment_kind);
end;
$$;
revoke all on function reserve_commerce_payment_intent(text, text, text, text, bigint, bigint)
  from public, anon, authenticated;
grant execute on function reserve_commerce_payment_intent(text, text, text, text, bigint, bigint)
  to service_role;

create or replace function payment_operation_subject_version()
returns integer language sql immutable security definer set search_path = public as $$ select 29 $$;
revoke all on function payment_operation_subject_version() from public, anon, authenticated;
grant execute on function payment_operation_subject_version() to service_role;
