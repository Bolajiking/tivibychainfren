-- Creator product writes and private-resource changes must commit together.
-- Only the server service role may execute this function; callers first prove
-- ownership of any stream/video reference in application code.
create or replace function write_creator_product_with_resource(
  p_mode text,
  p_creator_id text,
  p_product_id text,
  p_product jsonb,
  p_resource_action text default 'preserve',
  p_resource_kind text default null,
  p_resource_reference text default null
) returns products
language plpgsql security definer set search_path = public as $$
declare v_product products%rowtype;
begin
  if p_mode not in ('create', 'update') then raise exception 'invalid product write mode'; end if;
  if p_resource_action not in ('preserve', 'set', 'clear') then raise exception 'invalid resource action'; end if;

  if p_mode = 'create' then
    insert into products (
      id, playback_id, creator_id, name, description, price, currency,
      image_color, image_url, product_type, fulfillment_kind, inventory,
      subs_only, allow_repeat_purchase, status
    ) values (
      p_product->>'id', p_product->>'playback_id', lower(p_creator_id), p_product->>'name',
      p_product->>'description', (p_product->>'price')::numeric, coalesce(p_product->>'currency', 'USDC'),
      p_product->>'image_color', p_product->>'image_url', (p_product->>'product_type')::product_type,
      (p_product->>'fulfillment_kind')::fulfillment_kind, (p_product->>'inventory')::integer,
      coalesce((p_product->>'subs_only')::boolean, false), coalesce((p_product->>'allow_repeat_purchase')::boolean, false),
      coalesce((p_product->>'status')::product_status, 'active')
    ) returning * into v_product;
  else
    update products p set
      name = case when p_product ? 'name' then p_product->>'name' else p.name end,
      description = case when p_product ? 'description' then p_product->>'description' else p.description end,
      price = case when p_product ? 'price' then (p_product->>'price')::numeric else p.price end,
      image_color = case when p_product ? 'image_color' then p_product->>'image_color' else p.image_color end,
      image_url = case when p_product ? 'image_url' then p_product->>'image_url' else p.image_url end,
      product_type = case when p_product ? 'product_type' then (p_product->>'product_type')::product_type else p.product_type end,
      fulfillment_kind = case when p_product ? 'fulfillment_kind' then (p_product->>'fulfillment_kind')::fulfillment_kind else p.fulfillment_kind end,
      inventory = case when p_product ? 'inventory' then (p_product->>'inventory')::integer else p.inventory end,
      subs_only = case when p_product ? 'subs_only' then (p_product->>'subs_only')::boolean else p.subs_only end,
      allow_repeat_purchase = case when p_product ? 'allow_repeat_purchase' then (p_product->>'allow_repeat_purchase')::boolean else p.allow_repeat_purchase end,
      status = case when p_product ? 'status' then (p_product->>'status')::product_status else p.status end
    where p.id = p_product_id and p.creator_id = lower(p_creator_id)
    returning * into v_product;
    if not found then raise exception 'product_not_found' using errcode = 'P0002'; end if;
  end if;

  if p_resource_action = 'set' then
    if p_resource_kind is null or p_resource_reference is null then raise exception 'resource details required'; end if;
    insert into product_private_resources (product_id, resource_kind, resource_reference)
      values (v_product.id, p_resource_kind, p_resource_reference)
      on conflict (product_id) do update set resource_kind = excluded.resource_kind,
        resource_reference = excluded.resource_reference, updated_at = now();
  elsif p_resource_action = 'clear' then
    delete from product_private_resources where product_id = v_product.id;
  end if;

  return v_product;
end;
$$;

revoke all on function write_creator_product_with_resource(text, text, text, jsonb, text, text, text) from public, anon, authenticated;
grant execute on function write_creator_product_with_resource(text, text, text, jsonb, text, text, text) to service_role;
