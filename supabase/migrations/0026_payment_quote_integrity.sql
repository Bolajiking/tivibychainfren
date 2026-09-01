-- Serialize non-repeatable commerce and subscription quotes on their canonical
-- offer rows so concurrent requests converge on one active payment intent.

create or replace function reserve_nonrepeatable_commerce_intent(
  p_payer text,
  p_product_id text
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_product products%rowtype;
  v_intent payment_intents%rowtype;
begin
  select * into v_product from products
    where id = p_product_id for update;
  if not found or v_product.status <> 'active'
    or v_product.price_usdc_units is null or v_product.price_usdc_units <= 0
    or v_product.creator_destination is null then
    return jsonb_build_object('outcome', 'bad_product');
  end if;
  if v_product.fulfillment_kind = 'physical' then
    return jsonb_build_object('outcome', 'physical_payments_unavailable');
  end if;
  if v_product.allow_repeat_purchase then
    return jsonb_build_object('outcome', 'repeat_purchase_requires_new_intent');
  end if;
  if exists (
    select 1 from commerce_purchase_claims
      where product_id = p_product_id and buyer_address = lower(p_payer)
  ) then
    return jsonb_build_object('outcome', 'duplicate_purchase');
  end if;

  select * into v_intent from payment_intents
    where payer = lower(p_payer)
      and moment = 'buy'
      and product_id = p_product_id
      and offer_revision = v_product.offer_revision
      and settled_at is null
      and expires_at > now()
    order by created_at desc limit 1;
  if not found then
    insert into payment_intents (
      payer, moment, recipient, amount_usdc_units, product_id, offer_revision
    ) values (
      lower(p_payer), 'buy', lower(v_product.creator_destination),
      v_product.price_usdc_units, v_product.id, v_product.offer_revision
    ) returning * into v_intent;
  end if;

  return jsonb_build_object(
    'outcome', 'reserved',
    'payment_intent_id', v_intent.id,
    'recipient', v_intent.recipient,
    'amount_usdc_units', v_intent.amount_usdc_units,
    'offer_revision', v_intent.offer_revision,
    'fulfillment_kind', v_product.fulfillment_kind
  );
end;
$$;
revoke all on function reserve_nonrepeatable_commerce_intent(text, text)
  from public, anon, authenticated;
grant execute on function reserve_nonrepeatable_commerce_intent(text, text)
  to service_role;

create or replace function reserve_subscription_intent(
  p_payer text,
  p_creator_id text
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_creator creators%rowtype;
  v_intent payment_intents%rowtype;
begin
  select * into v_creator from creators
    where creator_id = lower(p_creator_id) for update;
  if not found or v_creator.subscription_price_usdc_units is null
    or v_creator.subscription_price_usdc_units <= 0 then
    return jsonb_build_object('outcome', 'bad_creator');
  end if;
  if exists (
    select 1 from subscriptions
      where creator_id = lower(p_creator_id)
        and subscriber_address = lower(p_payer)
        and view_mode = 'monthly'
        and (expires_at is null or expires_at > now())
  ) then
    return jsonb_build_object('outcome', 'duplicate_purchase');
  end if;

  select * into v_intent from payment_intents
    where payer = lower(p_payer)
      and moment = 'subscribe'
      and recipient = lower(p_creator_id)
      and settled_at is null
      and expires_at > now()
    order by created_at desc limit 1;
  if not found then
    insert into payment_intents (
      payer, moment, recipient, amount_usdc_units
    ) values (
      lower(p_payer), 'subscribe', lower(p_creator_id),
      v_creator.subscription_price_usdc_units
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
revoke all on function reserve_subscription_intent(text, text)
  from public, anon, authenticated;
grant execute on function reserve_subscription_intent(text, text)
  to service_role;
