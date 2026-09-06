-- Store is a commerce domain only. Channel membership, livestream tickets and
-- VOD access are owned by the access-policy tables introduced in 0031.

create table if not exists store_scope_quarantine (
  product_id text primary key,
  original_product_type text not null,
  original_fulfillment_kind text not null,
  original_status text not null,
  resource_kind text,
  resource_reference text,
  reason text not null,
  quarantined_at timestamptz not null default now()
);
alter table store_scope_quarantine enable row level security;
revoke all on store_scope_quarantine from public, anon, authenticated;
grant select on store_scope_quarantine to service_role;

-- Supabase installations get a private bucket. Plain PostgreSQL migration
-- tests have no storage schema, so the guarded dynamic statement is skipped.
do $$ begin
  if to_regclass('storage.buckets') is not null then
    execute $bucket$
      insert into storage.buckets(id,name,public,file_size_limit)
      values('digital-products','digital-products',false,104857600)
      on conflict(id) do update set public=false,file_size_limit=104857600
    $bucket$;
  end if;
end $$;

insert into store_scope_quarantine (
  product_id, original_product_type, original_fulfillment_kind, original_status,
  resource_kind, resource_reference, reason
)
select p.id, p.product_type::text, p.fulfillment_kind::text, p.status::text,
  r.resource_kind, r.resource_reference,
  case
    when p.fulfillment_kind in ('membership', 'live') then 'legacy_access_product'
    when p.product_type = 'ad' then 'legacy_ad_product'
    when r.resource_kind in ('membership', 'live') then 'legacy_access_resource'
    when r.resource_kind = 'download' and (s.playback_id is not null or v.playback_id is not null) then 'legacy_playback_resource'
    when p.fulfillment_kind = 'physical' and r.product_id is not null then 'physical_private_resource'
    when r.resource_kind = 'external' and r.resource_reference !~* '^https://' then 'unsafe_external_resource'
    else 'missing_digital_resource'
  end
from products p
left join product_private_resources r on r.product_id = p.id
left join streams s on r.resource_reference = s.playback_id
left join videos v on r.resource_reference = v.playback_id
where p.fulfillment_kind in ('membership', 'live')
   or p.product_type = 'ad'
   or r.resource_kind in ('membership', 'live')
   or (r.resource_kind = 'download' and (s.playback_id is not null or v.playback_id is not null))
   or (p.fulfillment_kind = 'physical' and r.product_id is not null)
   or (r.resource_kind = 'external' and r.resource_reference !~* '^https://')
   or (p.fulfillment_kind = 'digital' and r.product_id is null)
on conflict (product_id) do nothing;

-- Pins are merchandising state, not transaction history. Orders, payments,
-- entitlements and purchase claims are deliberately left untouched.
delete from featured_products f
using store_scope_quarantine q
where f.product_id = q.product_id;

delete from product_private_resources r
using store_scope_quarantine q
where r.product_id = q.product_id;

update products
set status = 'archived',
    product_type = 'digital',
    fulfillment_kind = 'digital',
    inventory = null,
    allow_repeat_purchase = false,
    subs_only = false
where id in (select product_id from store_scope_quarantine);

-- Existing merch rows are ordinary physical items. Normalize the legacy label
-- without altering their inventory, orders, payments or delivery lifecycle.
update products
set product_type = 'physical', subs_only = false
where product_type = 'merch' and fulfillment_kind = 'physical';

update products set
  inventory = case when fulfillment_kind = 'physical' then inventory else null end,
  allow_repeat_purchase = case when fulfillment_kind = 'physical' then allow_repeat_purchase else false end,
  subs_only = false;

alter table products drop constraint if exists products_store_scope;
alter table products add constraint products_store_scope check (
  product_type in ('physical', 'digital')
  and fulfillment_kind in ('physical', 'digital')
  and product_type::text = fulfillment_kind::text
  and subs_only = false
  and (
    (fulfillment_kind = 'physical' and inventory is not null)
    or
    (fulfillment_kind = 'digital' and inventory is null and allow_repeat_purchase = false)
  )
);

alter table product_private_resources drop constraint if exists product_private_resources_resource_kind_check;
alter table product_private_resources drop constraint if exists product_private_resources_store_kind;
alter table product_private_resources add constraint product_private_resources_store_kind check (
  resource_kind in ('download', 'external')
  and (resource_kind <> 'external' or resource_reference ~* '^https://')
);

create or replace function enforce_store_private_resource()
returns trigger language plpgsql security definer set search_path=public as $$
declare v_product_id text; v_product products%rowtype;
begin
  if tg_table_name='products' then
    v_product_id := case when tg_op='DELETE' then old.id else new.id end;
  else
    v_product_id := case when tg_op='DELETE' then old.product_id else new.product_id end;
  end if;
  select * into v_product from products where id=v_product_id;
  if not found then return null; end if;
  if v_product.fulfillment_kind='physical' and exists (
    select 1 from product_private_resources where product_id=v_product_id
  ) then raise exception 'physical Store products cannot have private digital resources'; end if;
  if v_product.status='active' and v_product.fulfillment_kind='digital' and not exists (
    select 1 from product_private_resources where product_id=v_product_id
      and resource_kind in ('download','external')
  ) then raise exception 'active digital Store products require a protected resource'; end if;
  return null;
end;
$$;
drop trigger if exists products_store_private_resource on products;
create constraint trigger products_store_private_resource
after insert or update on products deferrable initially deferred
for each row execute function enforce_store_private_resource();
drop trigger if exists product_private_resources_store_scope on product_private_resources;
create constraint trigger product_private_resources_store_scope
after insert or update or delete on product_private_resources deferrable initially deferred
for each row execute function enforce_store_private_resource();

create or replace function protect_sold_digital_resource()
returns trigger language plpgsql security definer set search_path=public as $$
begin
  if (tg_op='UPDATE' and (new.resource_kind,new.resource_reference) is not distinct from (old.resource_kind,old.resource_reference)) then
    return new;
  end if;
  if exists (
    select 1 from orders o where o.product_id=old.product_id and o.status='completed'
  ) or exists (
    select 1 from commerce_purchase_claims c where c.product_id=old.product_id
  ) then raise exception 'sold digital Store resources are immutable'; end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$$;
drop trigger if exists product_private_resources_immutable_after_sale on product_private_resources;
create trigger product_private_resources_immutable_after_sale
before update or delete on product_private_resources
for each row execute function protect_sold_digital_resource();

create or replace function write_creator_product_with_resource(
  p_mode text,
  p_creator_id text,
  p_product_id text,
  p_product jsonb,
  p_resource_action text default 'preserve',
  p_resource_kind text default null,
  p_resource_reference text default null
) returns products
language plpgsql security definer set search_path=public as $$
declare v_product products%rowtype;
begin
  if p_mode not in ('create','update') then raise exception 'invalid product write mode'; end if;
  if p_resource_action not in ('preserve','set','clear') then raise exception 'invalid resource action'; end if;
  if p_product ? 'subs_only' and coalesce((p_product->>'subs_only')::boolean,false) then
    raise exception 'Store subscriber gating is not supported';
  end if;

  if p_mode='create' then
    insert into products (
      id,playback_id,creator_id,name,description,price,currency,image_color,image_url,
      product_type,fulfillment_kind,inventory,subs_only,allow_repeat_purchase,status
    ) values (
      p_product->>'id',p_product->>'playback_id',lower(p_creator_id),p_product->>'name',p_product->>'description',
      (p_product->>'price')::numeric,coalesce(p_product->>'currency','USDC'),p_product->>'image_color',p_product->>'image_url',
      (p_product->>'product_type')::product_type,(p_product->>'fulfillment_kind')::fulfillment_kind,
      (p_product->>'inventory')::integer,false,coalesce((p_product->>'allow_repeat_purchase')::boolean,false),
      coalesce((p_product->>'status')::product_status,'active')
    ) returning * into v_product;
  else
    update products p set
      name=case when p_product?'name' then p_product->>'name' else p.name end,
      description=case when p_product?'description' then p_product->>'description' else p.description end,
      price=case when p_product?'price' then (p_product->>'price')::numeric else p.price end,
      image_color=case when p_product?'image_color' then p_product->>'image_color' else p.image_color end,
      image_url=case when p_product?'image_url' then p_product->>'image_url' else p.image_url end,
      product_type=case when p_product?'product_type' then (p_product->>'product_type')::product_type else p.product_type end,
      fulfillment_kind=case when p_product?'fulfillment_kind' then (p_product->>'fulfillment_kind')::fulfillment_kind else p.fulfillment_kind end,
      inventory=case when p_product?'inventory' then (p_product->>'inventory')::integer else p.inventory end,
      subs_only=false,
      allow_repeat_purchase=case when p_product?'allow_repeat_purchase' then (p_product->>'allow_repeat_purchase')::boolean else p.allow_repeat_purchase end,
      status=case when p_product?'status' then (p_product->>'status')::product_status else p.status end
    where p.id=p_product_id and p.creator_id=lower(p_creator_id)
    returning * into v_product;
    if not found then raise exception 'product_not_found' using errcode='P0002'; end if;
  end if;

  if v_product.product_type::text not in ('physical','digital')
    or v_product.product_type::text <> v_product.fulfillment_kind::text then
    raise exception 'Store supports physical and digital goods only';
  end if;
  if v_product.fulfillment_kind='physical' and v_product.inventory is null then
    raise exception 'physical inventory must be finite';
  end if;
  if v_product.fulfillment_kind='digital' then
    update products set inventory=null,allow_repeat_purchase=false where id=v_product.id returning * into v_product;
  end if;

  if p_resource_action='set' then
    if v_product.fulfillment_kind <> 'digital' then raise exception 'digital resource on physical product'; end if;
    if p_resource_kind not in ('download','external') or nullif(trim(p_resource_reference),'') is null then
      raise exception 'valid digital resource required';
    end if;
    if p_resource_kind='external' and p_resource_reference !~* '^https://' then raise exception 'HTTPS resource required'; end if;
    insert into product_private_resources(product_id,resource_kind,resource_reference)
      values(v_product.id,p_resource_kind,p_resource_reference)
      on conflict(product_id) do update set resource_kind=excluded.resource_kind,
        resource_reference=excluded.resource_reference,updated_at=now();
  elsif p_resource_action='clear' then
    delete from product_private_resources where product_id=v_product.id;
  end if;
  -- Resource changes bump the offer revision through the private-resource
  -- trigger. Return that authoritative post-trigger row so an immediate quote
  -- is not rejected as stale.
  select * into v_product from products where id=v_product.id;
  return v_product;
end;
$$;

revoke all on function enforce_store_private_resource() from public,anon,authenticated;
revoke all on function protect_sold_digital_resource() from public,anon,authenticated;
revoke all on function write_creator_product_with_resource(text,text,text,jsonb,text,text,text) from public,anon,authenticated;
grant execute on function write_creator_product_with_resource(text,text,text,jsonb,text,text,text) to service_role;

create or replace function store_scope_integrity_version()
returns integer language sql security definer set search_path=public immutable as $$ select 34 $$;
revoke all on function store_scope_integrity_version() from public,anon,authenticated;
grant execute on function store_scope_integrity_version() to service_role;

-- Flush deferred scope checks before an idempotent rerun attempts to replace
-- their constraint triggers in the same deployment transaction.
set constraints products_store_private_resource, product_private_resources_store_scope immediate;
