-- One intentional checkout action has one durable identity from quote through
-- provider transfer and settlement. Different operation IDs are deliberate
-- repeats; the same operation ID is always recovery, even after expiry/settle.

alter table payment_intents
  add column if not exists client_operation_id text,
  add column if not exists superseded_at timestamptz;

alter table payment_intents drop constraint if exists payment_intents_client_operation_id_check;
alter table payment_intents add constraint payment_intents_client_operation_id_check check (
  client_operation_id is null or client_operation_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
);
create unique index if not exists payment_intents_payer_client_operation_idx
  on payment_intents (payer, client_operation_id) where client_operation_id is not null;
create index if not exists payment_intents_unsuperseded_subject_idx
  on payment_intents (payer, moment, resource_kind, resource_id, product_id, created_at desc)
  where settled_at is null and superseded_at is null;

alter table payment_recovery_cases drop constraint if exists payment_recovery_cases_reason_check;
alter table payment_recovery_cases add constraint payment_recovery_cases_reason_check check (reason in (
  'unlock_resource_missing', 'resource_owner_changed', 'resource_not_one_time',
  'payment_arrived_after_expiry', 'duplicate_purchase_already_granted',
  'duplicate_purchase', 'oversold', 'checkout_expired', 'delivery_required',
  'price_or_product_changed', 'payment_sent_after_supersession'
));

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

  -- Exact operation recovery precedes current-offer/entitlement validation.
  select * into v_intent from payment_intents
    where payer = lower(p_payer) and client_operation_id = lower(p_client_operation_id)
    for update;
  if found then
    if v_intent.moment <> p_moment then return jsonb_build_object('outcome', 'operation_conflict'); end if;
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
    if v_has_transfer then
      return jsonb_build_object('outcome', 'offer_changed_pending');
    end if;
    -- No provider action exists: this quote never began a transfer and is safe
    -- to supersede immediately, even if it has not reached expires_at yet.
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
  p_payer text, p_product_id text, p_client_operation_id text
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_product products%rowtype;
  v_intent payment_intents%rowtype;
  v_has_transfer boolean := false;
  v_fulfillment_kind text;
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
    if v_intent.moment <> 'buy' or v_intent.product_id is distinct from p_product_id then
      return jsonb_build_object('outcome', 'operation_conflict');
    end if;
    select fulfillment_kind into v_fulfillment_kind from products where id = v_intent.product_id;
    return jsonb_build_object('outcome', 'reserved', 'payment_intent_id', v_intent.id,
      'recipient', v_intent.recipient, 'amount_usdc_units', v_intent.amount_usdc_units,
      'offer_revision', v_intent.offer_revision, 'fulfillment_kind', coalesce(v_fulfillment_kind, 'digital'));
  end if;

  perform pg_advisory_xact_lock(hashtextextended(
    'commerce-intent:' || lower(p_payer) || ':' || p_product_id, 0));
  select * into v_product from products where id = p_product_id for update;
  if not found or v_product.status <> 'active' or v_product.price_usdc_units is null
    or v_product.price_usdc_units <= 0 or v_product.creator_destination is null then
    return jsonb_build_object('outcome', 'bad_product');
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
revoke all on function reserve_commerce_payment_intent(text, text, text) from public, anon, authenticated;
grant execute on function reserve_commerce_payment_intent(text, text, text) to service_role;

-- Serialize provider-attempt creation against unsent quote supersession. The
-- row lock closes the race where quote B supersedes quote A while A is between
-- authorization preparation and durable provider reservation.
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
  v_intent payment_intents%rowtype;
  v_inserted boolean := false;
  v_owns_create boolean := false;
begin
  if p_payment_intent_id is not null then
    select * into v_intent from payment_intents where id = p_payment_intent_id for update;
    if not found or v_intent.superseded_at is not null then
      return jsonb_build_object('outcome', 'intent_superseded');
    end if;
    if lower(v_intent.payer) <> lower(p_payer)
      or lower(v_intent.recipient) <> lower(p_recipient)
      or v_intent.amount_usdc_units <> p_amount_usdc_units
      or p_transfer_key <> coalesce(v_intent.client_operation_id, v_intent.id::text) then
      return jsonb_build_object('outcome', 'conflict');
    end if;
  end if;

  insert into privy_transfer_actions (
    payer, transfer_key, request_id, payment_intent_id, recipient, amount_usdc_units,
    wallet_id, action_id, provider_status, create_lease_until
  ) values (
    lower(p_payer), p_transfer_key, p_request_id, p_payment_intent_id, lower(p_recipient),
    p_amount_usdc_units, p_wallet_id, null, 'creating', now() + interval '60 seconds'
  ) on conflict (payer, request_id) do nothing returning true into v_inserted;

  select * into v_attempt from privy_transfer_actions
    where payer = lower(p_payer) and request_id = p_request_id and retired_at is null
    for update;
  if not found then return jsonb_build_object('outcome', 'unavailable'); end if;
  if v_attempt.transfer_key <> p_transfer_key
    or v_attempt.payment_intent_id is distinct from p_payment_intent_id
    or lower(v_attempt.recipient) <> lower(p_recipient)
    or v_attempt.amount_usdc_units <> p_amount_usdc_units
    or v_attempt.wallet_id <> p_wallet_id then return jsonb_build_object('outcome', 'conflict'); end if;

  if v_attempt.action_id is null and v_attempt.provider_status <> 'failed'
    and (v_inserted or v_attempt.create_lease_until is null or v_attempt.create_lease_until <= now()) then
    v_owns_create := true;
    update privy_transfer_actions set provider_status = 'creating',
      create_lease_until = now() + interval '60 seconds', updated_at = now()
      where payer = lower(p_payer) and request_id = p_request_id returning * into v_attempt;
  end if;

  return jsonb_build_object('outcome', 'reserved', 'payer', v_attempt.payer,
    'transfer_key', v_attempt.transfer_key, 'request_id', v_attempt.request_id,
    'payment_intent_id', v_attempt.payment_intent_id, 'recipient', v_attempt.recipient,
    'amount_usdc_units', v_attempt.amount_usdc_units, 'wallet_id', v_attempt.wallet_id,
    'action_id', v_attempt.action_id, 'provider_status', v_attempt.provider_status,
    'tx_hash', v_attempt.tx_hash, 'create_lease_until', v_attempt.create_lease_until,
    'generation', v_attempt.generation, 'owns_create', v_owns_create);
end;
$$;
revoke all on function reserve_privy_transfer_attempt(text, text, text, uuid, text, bigint, text)
  from public, anon, authenticated;
grant execute on function reserve_privy_transfer_attempt(text, text, text, uuid, text, bigint, text)
  to service_role;

-- Commerce already writes a terminal settled_payments receipt. Also enqueue
-- every verified-but-unfulfilled outcome for explicit manual/refund handling.
create or replace function settle_commerce_intent(p_payment_intent_id uuid, p_tx_hash text, p_paid_at timestamptz)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_intent payment_intents%rowtype;
  v_result jsonb;
  v_case payment_recovery_cases%rowtype;
  v_outcome text;
begin
  select * into v_intent from payment_intents where id = p_payment_intent_id for update;
  if not found then return jsonb_build_object('outcome', 'intent_not_found'); end if;
  if v_intent.moment <> 'buy' then return jsonb_build_object('outcome', 'wrong_settlement_path'); end if;
  if v_intent.settled_at is not null then
    if lower(coalesce(v_intent.tx_hash, '')) = lower(p_tx_hash) then
      select jsonb_build_object('outcome', sp.commerce_outcome, 'order_id', sp.order_id,
        'recovery_reason', rc.reason, 'recovery_status', rc.status)
        into v_result from settled_payments sp left join payment_recovery_cases rc
          on rc.payment_intent_id = v_intent.id where sp.tx_hash = lower(p_tx_hash);
      return coalesce(v_result, jsonb_build_object('outcome', coalesce(v_intent.settlement_outcome, 'settled')));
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
  v_outcome := coalesce(v_result->>'outcome', 'price_or_product_changed');
  update settled_payments set payment_intent_id = v_intent.id
    where tx_hash = lower(p_tx_hash) and payment_intent_id is null;
  if v_outcome in ('duplicate_purchase', 'oversold', 'checkout_expired', 'delivery_required', 'price_or_product_changed') then
    insert into payment_recovery_cases (payment_intent_id, tx_hash, reason, status)
      values (v_intent.id, lower(p_tx_hash), v_result->>'outcome', 'pending_manual')
      on conflict (payment_intent_id) do update set reason = payment_recovery_cases.reason
      returning * into v_case;
    v_result := v_result || jsonb_build_object('recovery_reason', v_case.reason, 'recovery_status', v_case.status);
  end if;
  update payment_intents set settled_at = now(), tx_hash = lower(p_tx_hash), settlement_outcome = v_outcome
    where id = v_intent.id;
  return v_result;
end;
$$;
revoke all on function settle_commerce_intent(uuid, text, timestamptz) from public, anon, authenticated;
grant execute on function settle_commerce_intent(uuid, text, timestamptz) to service_role;
