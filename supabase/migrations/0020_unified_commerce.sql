-- Transactional unified-commerce foundation.
--
-- Product rows remain publicly readable. Delivery destinations and protected
-- fulfilment references deliberately live in RLS-protected companion tables.
-- This migration does not schedule cleanup automatically: run
--   select cleanup_unified_commerce_data();
-- daily through Supabase Cron/pg_cron (or a trusted server scheduler).

do $$ begin
  create type fulfillment_kind as enum ('physical', 'digital', 'membership', 'live');
exception when duplicate_object then null; end $$;

alter table products
  add column if not exists fulfillment_kind fulfillment_kind,
  add column if not exists allow_repeat_purchase boolean not null default false,
  add column if not exists offer_revision bigint not null default 1,
  add column if not exists price_usdc_units bigint,
  add column if not exists creator_destination text;

-- A USDC base-unit value cannot safely represent fractional base units. Fail
-- closed instead of rounding an existing offer during a money migration.
do $$ begin
  if exists (
    select 1 from products
    where price < 0 or price <> trunc(price, 6)
  ) then
    raise exception 'products.price must be non-negative with no more than 6 decimal places before unified commerce migration';
  end if;
end $$;

update products
set fulfillment_kind = case
      when product_type in ('physical', 'merch') then 'physical'::fulfillment_kind
      else 'digital'::fulfillment_kind
    end,
    creator_destination = creator_id,
    price_usdc_units = (price * 1000000)::bigint
where fulfillment_kind is null
   or creator_destination is null
   or price_usdc_units is null;

alter table products
  alter column fulfillment_kind set not null,
  alter column creator_destination set not null,
  alter column price_usdc_units set not null,
  alter column price_usdc_units drop default,
  alter column inventory drop not null;

alter table products drop constraint if exists products_inventory_nonnegative;
alter table products add constraint products_inventory_nonnegative
  check (inventory is null or inventory >= 0);
alter table products drop constraint if exists products_price_usdc_units_nonnegative;
alter table products add constraint products_price_usdc_units_nonnegative
  check (price_usdc_units >= 0);

create table if not exists product_private_resources (
  product_id text primary key references products(id) on delete cascade,
  resource_kind text not null check (resource_kind in ('download', 'membership', 'live', 'external')),
  resource_reference text not null,
  updated_at timestamptz not null default now()
);
alter table product_private_resources enable row level security;
revoke all on product_private_resources from public, anon, authenticated;

-- Public offer changes are versioned atomically. `product_private_resources`
-- has a companion trigger below so protected-resource changes also invalidate
-- a checkout quote without exposing the reference on products.
create or replace function populate_product_commerce_fields()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.fulfillment_kind is null then
    new.fulfillment_kind := case when new.product_type in ('physical', 'merch')
      then 'physical'::fulfillment_kind else 'digital'::fulfillment_kind end;
  end if;
  if new.creator_destination is null then new.creator_destination := new.creator_id; end if;
  if new.price < 0 or new.price <> trunc(new.price, 6) then
    raise exception 'products.price must be non-negative with no more than 6 decimal places';
  end if;
  new.price_usdc_units := (new.price * 1000000)::bigint;
  return new;
end;
$$;
drop trigger if exists products_commerce_defaults on products;
create trigger products_commerce_defaults before insert on products
for each row execute function populate_product_commerce_fields();

create or replace function bump_product_offer_revision()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  -- product_type remains a legacy API field. Any legacy edit deterministically
  -- updates the authoritative fulfillment kind before quote validation.
  if new.product_type is distinct from old.product_type then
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
     or new.inventory is distinct from old.inventory
     or new.status is distinct from old.status then
    new.offer_revision := old.offer_revision + 1;
  end if;
  return new;
end;
$$;
drop trigger if exists products_offer_revision on products;
create trigger products_offer_revision before update on products
for each row execute function bump_product_offer_revision();

create or replace function bump_product_offer_revision_for_private_resource()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_product_id text;
begin
  if tg_op = 'DELETE' then v_product_id := old.product_id;
  else v_product_id := new.product_id;
  end if;
  update products set offer_revision = offer_revision + 1 where id = v_product_id;
  return null;
end;
$$;
drop trigger if exists product_private_resource_offer_revision on product_private_resources;
create trigger product_private_resource_offer_revision after insert or update or delete on product_private_resources
for each row execute function bump_product_offer_revision_for_private_resource();

alter table settled_payments
  add column if not exists commerce_outcome text,
  add column if not exists order_id uuid references orders(id),
  add column if not exists offer_revision bigint,
  add column if not exists price_usdc_units bigint;
alter table settled_payments drop constraint if exists settled_payments_commerce_outcome_check;
alter table settled_payments add constraint settled_payments_commerce_outcome_check check (
  commerce_outcome is null or commerce_outcome in
    ('settled', 'duplicate_purchase', 'oversold', 'checkout_expired', 'delivery_required', 'price_or_product_changed')
);

create table if not exists commerce_checkout_sessions (
  id uuid primary key default gen_random_uuid(),
  product_id text not null references products(id) on delete cascade,
  buyer_address text not null,
  offer_revision bigint not null,
  expires_at timestamptz not null default now() + interval '30 minutes',
  consumed_at timestamptz,
  created_at timestamptz not null default now(),
  check (expires_at <= created_at + interval '30 minutes')
);
create index if not exists commerce_checkout_sessions_expiry_idx on commerce_checkout_sessions(expires_at)
  where consumed_at is null;
alter table commerce_checkout_sessions enable row level security;
revoke all on commerce_checkout_sessions from public, anon, authenticated;

create table if not exists order_delivery_envelopes (
  id uuid primary key default gen_random_uuid(),
  checkout_session_id uuid unique references commerce_checkout_sessions(id) on delete cascade,
  order_id uuid unique references orders(id) on delete cascade,
  key_version text not null,
  envelope jsonb not null,
  created_at timestamptz not null default now(),
  deleted_at timestamptz,
  check (checkout_session_id is not null or order_id is not null)
);
alter table order_delivery_envelopes enable row level security;
revoke all on order_delivery_envelopes from public, anon, authenticated;

create table if not exists commerce_purchase_claims (
  product_id text not null references products(id) on delete cascade,
  buyer_address text not null,
  order_id uuid references orders(id),
  created_at timestamptz not null default now(),
  primary key (product_id, buyer_address)
);
alter table commerce_purchase_claims enable row level security;
revoke all on commerce_purchase_claims from public, anon, authenticated;

create table if not exists commerce_entitlements (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null unique references orders(id) on delete cascade,
  product_id text not null references products(id) on delete cascade,
  buyer_address text not null,
  fulfillment_kind fulfillment_kind not null,
  granted_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz
);
create index if not exists commerce_entitlements_buyer_idx on commerce_entitlements(buyer_address, product_id);
alter table commerce_entitlements enable row level security;
revoke all on commerce_entitlements from public, anon, authenticated;

alter table orders
  add column if not exists offer_revision bigint,
  add column if not exists fulfillment_status text,
  add column if not exists fulfilled_at timestamptz,
  add column if not exists cancelled_at timestamptz;
alter table orders drop constraint if exists orders_fulfillment_status_check;
alter table orders add constraint orders_fulfillment_status_check check (
  fulfillment_status is null or fulfillment_status in ('pending', 'processing', 'shipped', 'delivered', 'cancelled', 'returned')
);

-- `orders.status` is payment/order lifecycle history; never infer shipping
-- completion from it. Existing physical orders enter explicit creator tracking
-- at pending, while non-physical legacy orders remain null.
update orders o set fulfillment_status = 'pending'
where o.fulfillment_status is null and exists (
  select 1 from products p where p.id = o.product_id and p.fulfillment_kind = 'physical'
);

create or replace function maintain_order_fulfillment_timestamps()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.fulfillment_status = 'delivered'
     and new.fulfillment_status is distinct from old.fulfillment_status then
    new.fulfilled_at := coalesce(new.fulfilled_at, now());
  elsif new.fulfillment_status = 'cancelled'
     and new.fulfillment_status is distinct from old.fulfillment_status then
    new.cancelled_at := coalesce(new.cancelled_at, now());
  end if;
  return new;
end;
$$;
drop trigger if exists orders_fulfillment_timestamps on orders;
create trigger orders_fulfillment_timestamps before update of fulfillment_status on orders
for each row execute function maintain_order_fulfillment_timestamps();

-- This RPC is server-only. The server has already verified the Base transfer;
-- supplied expected values are route-derived quote bindings, never client-side
-- product names, prices, or destinations.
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
    if not found or v_checkout.expires_at <= now() then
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

revoke all on orders from anon, authenticated;
revoke all on order_delivery_envelopes from anon, authenticated;
revoke all on commerce_checkout_sessions from anon, authenticated;
revoke all on commerce_purchase_claims from anon, authenticated;
revoke all on commerce_entitlements from anon, authenticated;
revoke all on function settle_commerce_payment(text, text, text, bigint, text, bigint, uuid) from public, anon, authenticated;
grant execute on function settle_commerce_payment(text, text, text, bigint, text, bigint, uuid) to service_role;

create or replace function cleanup_unified_commerce_data()
returns void language plpgsql security definer set search_path = public as $$
begin
  -- Unpaid delivery envelopes vanish with their expired checkout sessions.
  delete from commerce_checkout_sessions where consumed_at is null and expires_at <= now();
  -- PII is envelope-only and removed 90 days after an explicit fulfilment or cancellation marker.
  delete from order_delivery_envelopes e using orders o
    where e.order_id = o.id
      and coalesce(o.fulfilled_at, o.cancelled_at) <= now() - interval '90 days';
end;
$$;
revoke all on function cleanup_unified_commerce_data() from public, anon, authenticated;
grant execute on function cleanup_unified_commerce_data() to service_role;
