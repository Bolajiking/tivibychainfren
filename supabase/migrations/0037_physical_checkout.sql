-- Physical Store checkout: bind each quote to its encrypted delivery envelope
-- and hold one unit of stock while the buyer pays.
--
-- * reserve_access_payment_intent accepts a checkout session for physical
--   products, verifies it belongs to this buyer/product/offer revision and has
--   a live delivery envelope, binds it to the new intent, and caps the payment
--   window at the session's expiry.
-- * Stock holds are derived from open physical intents (no release job): a
--   quoted intent holds a unit until 15 minutes after it expires, so a timely
--   payment confirmed slightly late still finds its unit; a confirmed but not
--   yet settled intent holds it until settlement.
-- * Settlement accepts a bound session after its 30-minute expiry only for
--   the payment confirmed on that exact intent, so the daily reconcile run
--   cannot turn a timely payment into checkout_expired.
-- * Inventory changes no longer bump offer_revision. Stock is not part of the
--   accepted price terms, and bumping it made every settlement invalidate the
--   other open quotes for the same item.
-- * cleanup_unified_commerce_data keeps envelopes that a paid, unsettled
--   intent still needs, and is now run by the daily reconcile cron.
--
-- Whether production quotes physical products at all is still decided by the
-- TVINBIO_PHYSICAL_CHECKOUT server switch (off by default).

alter table commerce_checkout_sessions
  add column if not exists payment_intent_id uuid unique references payment_intents(id) on delete set null;

create index if not exists payment_intents_open_physical_hold_idx
  on payment_intents(product_id)
  where checkout_session_id is not null and settled_at is null;

create or replace function bump_product_offer_revision()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.product_type is distinct from old.product_type
     and new.fulfillment_kind is not distinct from old.fulfillment_kind then
    new.fulfillment_kind := case
      when new.product_type in ('physical', 'merch') then 'physical'::fulfillment_kind
      else 'digital'::fulfillment_kind
    end;
  end if;
  if new.price is distinct from old.price then
    if new.price < 0 or new.price <> trunc(new.price, 6) then
      raise exception 'products.price must be non-negative with no more than 6 decimal places';
    end if;
    new.price_usdc_units := (new.price * 1000000)::bigint;
  elsif new.price_usdc_units is distinct from old.price_usdc_units then
    new.price := new.price_usdc_units::numeric / 1000000;
  end if;
  if new.price is distinct from old.price
     or new.price_usdc_units is distinct from old.price_usdc_units
     or new.creator_destination is distinct from old.creator_destination
     or new.fulfillment_kind is distinct from old.fulfillment_kind
     or new.allow_repeat_purchase is distinct from old.allow_repeat_purchase
     or new.status is distinct from old.status then
    new.offer_revision := old.offer_revision + 1;
  end if;
  return new;
end;
$$;

create or replace function physical_units_held(p_product_id text)
returns integer language sql stable security definer set search_path = public as $$
  select count(*)::integer from payment_intents
  where product_id = p_product_id
    and subject_kind = 'store_product'
    and checkout_session_id is not null
    and settled_at is null
    and ((provisioning_state = 'quoted' and expires_at > now() - interval '15 minutes')
      or provisioning_state in ('payment_confirmed', 'grant_pending'));
$$;
revoke all on function physical_units_held(text) from public, anon, authenticated;
grant execute on function physical_units_held(text) to service_role;

drop function if exists reserve_access_payment_intent(text,text,text,text,text,text,bigint,text,text);
create or replace function reserve_access_payment_intent(
  p_payer text,
  p_subject_kind text,
  p_subject_id text,
  p_resource_kind text,
  p_resource_id text,
  p_client_operation_id text,
  p_tip_amount_usdc_units bigint,
  p_message text,
  p_sender text,
  p_checkout_session_id uuid default null
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_payer text := lower(trim(p_payer));
  v_creator text;
  v_recipient text;
  v_units bigint;
  v_revision bigint;
  v_plan_id uuid;
  v_product_id text;
  v_moment text;
  v_legacy_kind text;
  v_intent payment_intents%rowtype;
  v_policy content_access_policies%rowtype;
  v_plan channel_access_plans%rowtype;
  v_product products%rowtype;
  v_checkout commerce_checkout_sessions%rowtype;
  v_expires_at timestamptz := now() + interval '30 minutes';
begin
  if v_payer !~ '^0x[0-9a-f]{40}$' or p_client_operation_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    or p_subject_kind not in ('channel_plan', 'content_offer', 'store_product', 'tip') then
    return jsonb_build_object('outcome', 'invalid_subject');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('payment-operation:' || v_payer || ':' || lower(p_client_operation_id), 0));
  select * into v_intent from payment_intents
    where payer = v_payer and client_operation_id = lower(p_client_operation_id) for update;
  if found then
    if v_intent.subject_kind is distinct from p_subject_kind
      or (p_subject_kind = 'channel_plan' and v_intent.subject_plan_id::text is distinct from p_subject_id)
      or (p_subject_kind = 'content_offer' and (v_intent.subject_resource_id is distinct from p_subject_id
        or v_intent.subject_resource_kind is distinct from p_resource_kind))
      or (p_subject_kind = 'store_product' and (v_intent.product_id is distinct from p_subject_id
        or v_intent.checkout_session_id is distinct from p_checkout_session_id))
      or (p_subject_kind = 'tip' and (v_intent.subject_creator_id is distinct from lower(p_subject_id)
        or v_intent.subject_resource_kind is distinct from p_resource_kind
        or v_intent.subject_resource_id is distinct from p_resource_id
        or v_intent.amount_usdc_units is distinct from p_tip_amount_usdc_units
        or v_intent.message is distinct from left(p_message, 500)
        or v_intent.sender is distinct from left(p_sender, 80))) then
      return jsonb_build_object('outcome', 'operation_conflict');
    end if;
    return jsonb_build_object('outcome', 'reserved', 'payment_intent_id', v_intent.id,
      'recipient', v_intent.recipient, 'amount_usdc_units', v_intent.amount_usdc_units,
      'offer_revision', v_intent.accepted_offer_revision, 'subject_kind', v_intent.subject_kind,
      'fulfillment_kind', case when v_intent.subject_kind = 'store_product'
        then (select p.fulfillment_kind::text from products p where p.id = v_intent.product_id) else 'creator' end);
  end if;

  if p_subject_kind = 'channel_plan' then
    begin v_plan_id := p_subject_id::uuid; exception when others then return jsonb_build_object('outcome', 'bad_plan'); end;
    select * into v_plan from channel_access_plans where plan_id = v_plan_id and status = 'active'
      and published_at is not null
      order by revision desc limit 1 for update;
    if not found or v_plan.billing_kind <> 'one_time' then return jsonb_build_object('outcome', 'bad_plan'); end if;
    v_creator := v_plan.creator_id; v_recipient := v_plan.payout_recipient;
    v_units := v_plan.amount_usdc_units; v_revision := v_plan.revision; v_moment := 'subscribe';
    if exists (select 1 from channel_access_grants where creator_id=v_creator and member_address=v_payer
      and grant_kind='permanent' and status in ('scheduled','active','grace')) then
      return jsonb_build_object('outcome', 'duplicate_purchase');
    end if;
  elsif p_subject_kind = 'content_offer' then
    if p_resource_kind not in ('livestream', 'vod') then return jsonb_build_object('outcome', 'bad_resource'); end if;
    select * into v_policy from content_access_policies where resource_kind = p_resource_kind
      and resource_id = p_subject_id and is_current and resolution_state = 'active' for update;
    if not found or v_policy.policy not in ('one_time_only', 'members_or_one_time')
      or coalesce(v_policy.amount_usdc_units, 0) <= 0 then return jsonb_build_object('outcome', 'bad_resource'); end if;
    if p_resource_kind = 'vod' and not exists (select 1 from videos where creator_id = v_policy.creator_id
      and playback_id = p_subject_id and not disabled and status = 'ready') then return jsonb_build_object('outcome', 'bad_resource'); end if;
    if exists (select 1 from content_entitlements where buyer_address = v_payer
      and resource_kind = p_resource_kind and resource_id = p_subject_id) then return jsonb_build_object('outcome', 'duplicate_purchase'); end if;
    v_creator := v_policy.creator_id; v_units := v_policy.amount_usdc_units;
    v_revision := v_policy.offer_revision; v_moment := 'unlock';
    select payout_recipient into v_recipient from creator_payout_settings where creator_id = v_creator;
    v_recipient := coalesce(v_recipient, v_creator);
    v_legacy_kind := case when p_resource_kind = 'livestream' then 'stream' else 'video' end;
  elsif p_subject_kind = 'store_product' then
    select * into v_product from products where id = p_subject_id and status = 'active' for update;
    if not found or coalesce(v_product.price_usdc_units, 0) <= 0
      or v_product.creator_destination is null then return jsonb_build_object('outcome', 'bad_product'); end if;
    if not v_product.allow_repeat_purchase and exists (select 1 from commerce_purchase_claims
      where buyer_address = v_payer and product_id = v_product.id) then return jsonb_build_object('outcome', 'duplicate_purchase'); end if;
    if v_product.fulfillment_kind = 'physical' then
      -- A physical quote is bound to exactly one server-encrypted delivery
      -- envelope for this buyer, product and offer revision.
      if p_checkout_session_id is null then return jsonb_build_object('outcome', 'checkout_required'); end if;
      select * into v_checkout from commerce_checkout_sessions where id = p_checkout_session_id for update;
      if not found or v_checkout.product_id <> v_product.id or v_checkout.buyer_address <> v_payer
        or v_checkout.offer_revision <> v_product.offer_revision or v_checkout.consumed_at is not null
        or v_checkout.payment_intent_id is not null
        or v_checkout.expires_at <= now() + interval '2 minutes'
        or not exists (select 1 from order_delivery_envelopes e where e.checkout_session_id = v_checkout.id
          and e.deleted_at is null and e.envelope is not null) then
        return jsonb_build_object('outcome', 'checkout_expired');
      end if;
      -- The product row is locked above, so concurrent quotes for the last
      -- unit serialize here and only one buyer can hold it.
      if coalesce(v_product.inventory, 0) - physical_units_held(v_product.id) <= 0 then
        return jsonb_build_object('outcome', 'sold_out');
      end if;
      v_expires_at := least(v_expires_at, v_checkout.expires_at);
    elsif p_checkout_session_id is not null then
      return jsonb_build_object('outcome', 'bad_checkout');
    end if;
    v_creator := v_product.creator_id; v_recipient := lower(v_product.creator_destination);
    v_units := v_product.price_usdc_units; v_revision := v_product.offer_revision;
    v_product_id := v_product.id; v_moment := 'buy';
  else
    v_creator := lower(p_subject_id);
    if not exists (select 1 from creators where creator_id = v_creator) then return jsonb_build_object('outcome', 'bad_creator'); end if;
    if coalesce(p_tip_amount_usdc_units, 0) < 10000 or p_tip_amount_usdc_units > 10000000000 then
      return jsonb_build_object('outcome', 'bad_amount'); end if;
    if (p_resource_kind is null) <> (p_resource_id is null) then
      return jsonb_build_object('outcome', 'bad_resource');
    end if;
    if p_resource_kind is not null then
      if not exists (
        select 1 from streams where p_resource_kind = 'livestream' and creator_id = v_creator and playback_id = p_resource_id
        union all select 1 from videos where p_resource_kind = 'vod' and creator_id = v_creator and playback_id = p_resource_id
      ) then return jsonb_build_object('outcome', 'bad_resource'); end if;
      v_legacy_kind := case when p_resource_kind='livestream' then 'stream' when p_resource_kind='vod' then 'video' end;
      if v_legacy_kind is null then return jsonb_build_object('outcome', 'bad_resource'); end if;
    end if;
    v_recipient := v_creator; v_units := p_tip_amount_usdc_units; v_revision := 1; v_moment := 'tip';
  end if;
  if v_creator !~ '^0x[0-9a-f]{40}$' or v_recipient !~ '^0x[0-9a-f]{40}$' or coalesce(v_units, 0) <= 0 then
    return jsonb_build_object('outcome', 'invalid_subject'); end if;

  -- A different browser operation may not create a second unresolved charge
  -- for the same non-tip subject. Tips remain intentionally repeatable.
  if p_subject_kind <> 'tip' then
    perform pg_advisory_xact_lock(hashtextextended('payment-subject:' || v_payer || ':' || p_subject_kind || ':' || p_subject_id, 0));
    if exists (
      select 1 from payment_intents existing where existing.payer = v_payer
        and existing.subject_kind = p_subject_kind
        and existing.provisioning_state in ('quoted', 'payment_confirmed', 'grant_pending')
        and (existing.provisioning_state <> 'quoted' or existing.expires_at > now())
        and ((p_subject_kind = 'channel_plan' and existing.subject_plan_id = v_plan_id)
          or (p_subject_kind = 'content_offer' and existing.subject_resource_kind = p_resource_kind
            and existing.subject_resource_id = p_subject_id)
          or (p_subject_kind = 'store_product' and existing.product_id = p_subject_id))
    ) then
      return jsonb_build_object('outcome', 'offer_changed_pending');
    end if;
  end if;

  insert into payment_intents (
    payer, moment, recipient, amount_usdc_units, resource_kind, resource_id, product_id,
    offer_revision, message, sender, client_operation_id, subject_kind, subject_creator_id,
    subject_resource_kind, subject_resource_id, subject_plan_id, accepted_offer_revision,
    accepted_payout_recipient, provisioning_state, checkout_session_id, expires_at
  ) values (
    v_payer, v_moment, v_recipient, v_units, v_legacy_kind,
    case when p_subject_kind = 'content_offer' then p_subject_id
      when p_subject_kind = 'tip' then p_resource_id else null end,
    v_product_id, v_revision, left(p_message, 500), left(p_sender, 80), lower(p_client_operation_id),
    p_subject_kind, v_creator, case when p_subject_kind in ('content_offer', 'tip') then p_resource_kind else null end,
    case when p_subject_kind = 'content_offer' then p_subject_id
      when p_subject_kind = 'tip' then p_resource_id else null end,
    v_plan_id, v_revision, v_recipient, 'quoted',
    case when p_subject_kind = 'store_product' and v_product.fulfillment_kind = 'physical' then v_checkout.id else null end,
    v_expires_at
  ) returning * into v_intent;
  if v_checkout.id is not null then
    update commerce_checkout_sessions set payment_intent_id = v_intent.id where id = v_checkout.id;
  end if;
  return jsonb_build_object('outcome', 'reserved', 'payment_intent_id', v_intent.id,
    'recipient', v_intent.recipient, 'amount_usdc_units', v_intent.amount_usdc_units,
    'offer_revision', v_intent.accepted_offer_revision, 'subject_kind', v_intent.subject_kind,
    'fulfillment_kind', case when p_subject_kind = 'store_product' then v_product.fulfillment_kind::text else 'creator' end);
end;
$$;
revoke all on function reserve_access_payment_intent(text,text,text,text,text,text,bigint,text,text,uuid) from public, anon, authenticated;
grant execute on function reserve_access_payment_intent(text,text,text,text,text,text,bigint,text,text,uuid) to service_role;

create or replace function settle_commerce_payment(
  p_tx_hash text,
  p_payer text,
  p_product_id text,
  p_expected_offer_revision bigint,
  p_expected_creator_destination text,
  p_expected_price_usdc_units bigint,
  p_checkout_session_id uuid default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_product products%rowtype;
  v_existing settled_payments%rowtype;
  v_order_id uuid;
  v_checkout commerce_checkout_sessions%rowtype;
  v_delivery_id uuid;
  v_reserved integer;
  v_claimed boolean;
begin
  -- Fast idempotency path: return precisely the durable prior outcome before
  -- locking a product or touching inventory.
  select * into v_existing from settled_payments where tx_hash = p_tx_hash;
  if found then
    return jsonb_build_object('outcome', v_existing.commerce_outcome, 'order_id', v_existing.order_id);
  end if;

  -- Claim every verified hash before looking up the offer. The default is a
  -- terminal conservative outcome, including when the product no longer
  -- exists, so recreating an ID cannot make this payment settle later.
  insert into settled_payments (
    tx_hash, moment, payer, recipient, amount, resource_id, commerce_outcome,
    offer_revision, price_usdc_units
  ) values (
    p_tx_hash, 'buy', lower(p_payer), lower(p_expected_creator_destination),
    p_expected_price_usdc_units::numeric / 1000000, p_product_id, 'price_or_product_changed',
    p_expected_offer_revision, p_expected_price_usdc_units
  ) on conflict (tx_hash) do nothing returning * into v_existing;
  if not found then
    select * into v_existing from settled_payments where tx_hash = p_tx_hash;
    return jsonb_build_object('outcome', v_existing.commerce_outcome, 'order_id', v_existing.order_id);
  end if;

  select * into v_product from products where id = p_product_id for update;
  if not found then
    return jsonb_build_object('outcome', 'price_or_product_changed', 'order_id', null);
  end if;

  if v_product.status <> 'active'
     or v_product.offer_revision <> p_expected_offer_revision
     or lower(v_product.creator_destination) <> lower(p_expected_creator_destination)
     or v_product.price_usdc_units <> p_expected_price_usdc_units then
    return jsonb_build_object('outcome', 'price_or_product_changed', 'order_id', null);
  end if;

  if v_product.fulfillment_kind = 'physical' then
    if p_checkout_session_id is null then
      update settled_payments set commerce_outcome = 'checkout_expired' where tx_hash = p_tx_hash;
      return jsonb_build_object('outcome', 'checkout_expired', 'order_id', null);
    end if;
    select * into v_checkout from commerce_checkout_sessions
      where id = p_checkout_session_id and product_id = p_product_id
        and buyer_address = lower(p_payer) and offer_revision = v_product.offer_revision
        and consumed_at is null for update;
    -- A session bound at quote time may only settle with the payment confirmed
    -- on that exact intent; its time window was enforced against the block
    -- timestamp by confirm_access_payment, so a late reconcile run is safe.
    if not found
      or (v_checkout.payment_intent_id is null and v_checkout.expires_at <= now())
      or (v_checkout.payment_intent_id is not null and not exists (
        select 1 from payment_intents pi where pi.id = v_checkout.payment_intent_id
          and lower(pi.tx_hash) = lower(p_tx_hash))) then
      update settled_payments set commerce_outcome = 'checkout_expired' where tx_hash = p_tx_hash;
      return jsonb_build_object('outcome', 'checkout_expired', 'order_id', null);
    end if;
    -- Delivery data is encrypted by the trusted server and bound to this
    -- buyer/product checkout session. Never create a physical order without it.
    select e.id into v_delivery_id from order_delivery_envelopes e
      join commerce_checkout_sessions c on c.id = e.checkout_session_id
      where e.checkout_session_id = p_checkout_session_id
        and c.product_id = p_product_id and c.buyer_address = lower(p_payer)
        and e.deleted_at is null and e.envelope is not null for update;
    if not found then
      update settled_payments set commerce_outcome = 'delivery_required' where tx_hash = p_tx_hash;
      return jsonb_build_object('outcome', 'delivery_required', 'order_id', null);
    end if;
  end if;

  if not v_product.allow_repeat_purchase then
    insert into commerce_purchase_claims(product_id, buyer_address)
      values (p_product_id, lower(p_payer)) on conflict do nothing returning true into v_claimed;
    if not coalesce(v_claimed, false) then
      update settled_payments set commerce_outcome = 'duplicate_purchase' where tx_hash = p_tx_hash;
      return jsonb_build_object('outcome', 'duplicate_purchase', 'order_id', null);
    end if;
  end if;

  if v_product.fulfillment_kind = 'physical' then
    update products set inventory = inventory - 1
      where id = p_product_id and inventory is not null and inventory > 0
      returning inventory into v_reserved;
    if not found then
      -- The claim was created in this same transaction; do not let an
      -- oversold attempt block a later purchase after stock is replenished.
      if coalesce(v_claimed, false) then
        delete from commerce_purchase_claims
          where product_id = p_product_id and buyer_address = lower(p_payer)
            and order_id is null;
      end if;
      update settled_payments set commerce_outcome = 'oversold' where tx_hash = p_tx_hash;
      return jsonb_build_object('outcome', 'oversold', 'order_id', null);
    end if;
    update commerce_checkout_sessions set consumed_at = now() where id = p_checkout_session_id;
  end if;

  insert into orders(product_id, buyer_address, seller_address, amount, tx_hash, status, product_snapshot, offer_revision, fulfillment_status)
    values (p_product_id, lower(p_payer), v_product.creator_destination,
      v_product.price_usdc_units::numeric / 1000000, p_tx_hash, 'completed',
      jsonb_build_object('name', v_product.name, 'price_usdc_units', v_product.price_usdc_units), v_product.offer_revision,
      case when v_product.fulfillment_kind = 'physical' then 'pending' else null end)
    returning id into v_order_id;

  if not v_product.allow_repeat_purchase then
    update commerce_purchase_claims set order_id = v_order_id
      where product_id = p_product_id and buyer_address = lower(p_payer);
  end if;
  if v_product.fulfillment_kind = 'physical' then
    update order_delivery_envelopes set order_id = v_order_id where checkout_session_id = p_checkout_session_id;
  end if;
  insert into commerce_entitlements(order_id, product_id, buyer_address, fulfillment_kind, expires_at)
    values (v_order_id, p_product_id, lower(p_payer), v_product.fulfillment_kind,
      case when v_product.fulfillment_kind = 'membership' then now() + interval '30 days' else null end);
  update settled_payments set commerce_outcome = 'settled', order_id = v_order_id,
    recipient = v_product.creator_destination, offer_revision = v_product.offer_revision,
    price_usdc_units = v_product.price_usdc_units where tx_hash = p_tx_hash;
  return jsonb_build_object('outcome', 'settled', 'order_id', v_order_id);
end;
$$;
revoke all on function settle_commerce_payment(text, text, text, bigint, text, bigint, uuid) from public, anon, authenticated;
grant execute on function settle_commerce_payment(text, text, text, bigint, text, bigint, uuid) to service_role;

create or replace function cleanup_unified_commerce_data()
returns void language plpgsql security definer set search_path = public as $$
begin
  -- Unpaid delivery envelopes vanish with their expired checkout sessions,
  -- unless a payment for that session may still settle.
  delete from commerce_checkout_sessions c
    where c.consumed_at is null and c.expires_at <= now()
      and not exists (
        select 1 from payment_intents pi
        where pi.id = c.payment_intent_id and pi.settled_at is null
          and (pi.provisioning_state in ('payment_confirmed', 'grant_pending')
            or (pi.provisioning_state = 'quoted' and pi.expires_at > now() - interval '15 minutes'))
      );
  -- PII is envelope-only and removed 90 days after an explicit fulfilment or cancellation marker.
  delete from order_delivery_envelopes e using orders o
    where e.order_id = o.id
      and coalesce(o.fulfilled_at, o.cancelled_at) <= now() - interval '90 days';
end;
$$;
revoke all on function cleanup_unified_commerce_data() from public, anon, authenticated;
grant execute on function cleanup_unified_commerce_data() to service_role;

create or replace function physical_checkout_integrity_version()
returns integer language sql immutable security definer set search_path = public as $$ select 37 $$;
revoke all on function physical_checkout_integrity_version() from public, anon, authenticated;
grant execute on function physical_checkout_integrity_version() to service_role;
