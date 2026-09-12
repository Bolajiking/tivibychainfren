-- Release-blocker hardening. All new RPCs are additive and safe during a
-- mixed app rollout. Rollback the application to the pre-0035 write paths;
-- these server-only functions and guards can remain installed harmlessly.

-- Persist ownership of a provider charge before making the external call.
-- A worker that disappears in `charging` must be manually reconciled because
-- the provider charge API has no caller-supplied idempotency key.
create or replace function mark_recurring_charge_started(p_attempt_id uuid)
returns boolean language plpgsql security definer set search_path=public as $$
declare v_agreement_id uuid;
begin
  update recurring_renewal_attempts
    set state='charging',updated_at=now()
    where id=p_attempt_id and state='claimed'
    returning agreement_id into v_agreement_id;
  if not found then return false; end if;
  update recurring_payment_agreements set claim_until=null,updated_at=now()
    where id=v_agreement_id;
  return true;
end;
$$;
revoke all on function mark_recurring_charge_started(uuid) from public,anon,authenticated;
grant execute on function mark_recurring_charge_started(uuid) to service_role;

create or replace function begin_recurring_renewal_attempt(p_agreement_id uuid)
returns jsonb language plpgsql security definer set search_path=public as $$
declare v recurring_payment_agreements%rowtype; v_attempt recurring_renewal_attempts%rowtype;
  v_period_start timestamptz; v_period_end timestamptz; v_key text;
begin
  select * into v from recurring_payment_agreements where id=p_agreement_id for update;
  if not found then return jsonb_build_object('outcome','agreement_not_found'); end if;
  if v.state not in ('scheduled','active','grace') or v.disabled_at is not null
    or v.next_renewal_at is null or v.next_renewal_at > now()
    or coalesce(v.next_attempt_at,v.next_renewal_at) > now() then
    return jsonb_build_object('outcome','not_due');
  end if;
  v_period_start := v.next_renewal_at;
  v_period_end := v_period_start + make_interval(days=>v.period_days);
  v_key := 'tivi-renewal:'||v.id::text||':'||extract(epoch from v_period_start)::bigint::text;
  insert into recurring_renewal_attempts(agreement_id,period_start,period_end,
    accepted_amount_usdc_units,accepted_recipient,permission_hash,idempotency_key,state)
  values(v.id,v_period_start,v_period_end,v.accepted_amount_usdc_units,v.accepted_recipient,
    v.permission_hash,v_key,'claimed')
  on conflict (agreement_id,period_start) do update set
    attempt_count=case when recurring_renewal_attempts.state='failed'
      then least(recurring_renewal_attempts.attempt_count+1,12) else recurring_renewal_attempts.attempt_count end,
    state=case when recurring_renewal_attempts.state='failed' then 'claimed' else recurring_renewal_attempts.state end,
    updated_at=now() returning * into v_attempt;
  if v_attempt.state = 'charging' then
    return jsonb_build_object('outcome','manual_reconcile','attempt_id',v_attempt.id,
      'period_start',v_attempt.period_start,'period_end',v_attempt.period_end);
  end if;
  if v_attempt.state = 'submitted' then
    return jsonb_build_object('outcome','reconcile','attempt_id',v_attempt.id,'tx_hash',v_attempt.tx_hash,
      'period_start',v_attempt.period_start,'period_end',v_attempt.period_end);
  end if;
  if v_attempt.state = 'settled' then
    return jsonb_build_object('outcome','already_charged','attempt_id',v_attempt.id);
  end if;
  return jsonb_build_object('outcome','charge','attempt_id',v_attempt.id,'idempotency_key',v_attempt.idempotency_key,
    'period_start',v_attempt.period_start,'period_end',v_attempt.period_end);
end;
$$;

-- Validate JSON patches in the database so these privileged RPCs cannot become
-- generic column-write escapes if a caller is compromised.
create or replace function write_stream_with_policy(
  p_creator_id text,p_playback_id text,p_patch jsonb,p_policy text,
  p_amount_usdc_units bigint,p_includes_replay boolean
) returns jsonb language plpgsql security definer set search_path=public as $$
declare v streams%rowtype;
begin
  if exists (select 1 from jsonb_object_keys(coalesce(p_patch,'{}'::jsonb)) k
    where k not in ('title','description','view_mode','amount','is_active','started_at','viewer_count','donation_presets','record'))
  then raise exception 'unsupported stream field'; end if;
  update streams s set
    title=case when p_patch?'title' then p_patch->>'title' else s.title end,
    description=case when p_patch?'description' then p_patch->>'description' else s.description end,
    view_mode=case when p_patch?'view_mode' then (p_patch->>'view_mode')::view_mode else s.view_mode end,
    amount=case when p_patch?'amount' then (p_patch->>'amount')::numeric else s.amount end,
    is_active=case when p_patch?'is_active' then (p_patch->>'is_active')::boolean else s.is_active end,
    started_at=case when p_patch?'started_at' then (p_patch->>'started_at')::timestamptz else s.started_at end,
    viewer_count=case when p_patch?'viewer_count' then (p_patch->>'viewer_count')::integer else s.viewer_count end,
    donation_presets=case when p_patch?'donation_presets' then
      array(select jsonb_array_elements_text(p_patch->'donation_presets')::numeric) else s.donation_presets end,
    record=case when p_patch?'record' then (p_patch->>'record')::boolean else s.record end
  where s.playback_id=p_playback_id and s.creator_id=lower(p_creator_id)
  returning s.* into v;
  if not found then raise exception 'stream_not_found' using errcode='P0002'; end if;
  perform publish_content_access_policy(lower(p_creator_id),'livestream',p_playback_id,p_policy,
    p_amount_usdc_units,p_includes_replay);
  -- The policy is authoritative. Reassert its legacy mirror even when
  -- publication is revision-idempotent and returns the existing policy.
  update streams set
    view_mode=(case when p_policy='public' then 'free' when p_policy='members_only' then 'monthly' else 'one-time' end)::view_mode,
    amount=coalesce(p_amount_usdc_units,0)::numeric/1000000
    where creator_id=lower(p_creator_id) and playback_id=p_playback_id;
  select * into v from streams where playback_id=p_playback_id;
  return to_jsonb(v);
end;
$$;

create or replace function write_video_with_policy(
  p_creator_id text,p_playback_id text,p_patch jsonb,p_policy text,
  p_amount_usdc_units bigint,p_includes_replay boolean
) returns jsonb language plpgsql security definer set search_path=public as $$
declare v videos%rowtype;
begin
  if exists (select 1 from jsonb_object_keys(coalesce(p_patch,'{}'::jsonb)) k
    where k not in ('status','duration_sec','disabled','title','view_mode','amount','thumbnail_url'))
  then raise exception 'unsupported video field'; end if;
  update videos v0 set
    status=case when p_patch?'status' then (p_patch->>'status')::asset_status else v0.status end,
    duration_sec=case when p_patch?'duration_sec' then (p_patch->>'duration_sec')::integer else v0.duration_sec end,
    disabled=case when p_patch?'disabled' then (p_patch->>'disabled')::boolean else v0.disabled end,
    title=case when p_patch?'title' then p_patch->>'title' else v0.title end,
    view_mode=case when p_patch?'view_mode' then (p_patch->>'view_mode')::view_mode else v0.view_mode end,
    amount=case when p_patch?'amount' then (p_patch->>'amount')::numeric else v0.amount end,
    thumbnail_url=case when p_patch?'thumbnail_url' then p_patch->>'thumbnail_url' else v0.thumbnail_url end
  where v0.playback_id=p_playback_id and v0.creator_id=lower(p_creator_id)
  returning v0.* into v;
  if not found then raise exception 'video_not_found' using errcode='P0002'; end if;
  perform publish_content_access_policy(lower(p_creator_id),'vod',p_playback_id,p_policy,
    p_amount_usdc_units,p_includes_replay);
  update videos set
    view_mode=(case when p_policy='public' then 'free' when p_policy='members_only' then 'monthly' else 'one-time' end)::view_mode,
    amount=coalesce(p_amount_usdc_units,0)::numeric/1000000
    where creator_id=lower(p_creator_id) and playback_id=p_playback_id;
  select * into v from videos where playback_id=p_playback_id;
  return to_jsonb(v);
end;
$$;

create or replace function create_video_with_policy(
  p_row jsonb,p_has_policy boolean,p_policy text,p_amount_usdc_units bigint,p_includes_replay boolean
) returns jsonb language plpgsql security definer set search_path=public as $$
declare v videos%rowtype;
begin
  if exists (select 1 from jsonb_object_keys(coalesce(p_row,'{}'::jsonb)) k
    where k not in ('playback_id','creator_id','asset_name','title','view_mode','amount','views','duration_sec',
      'thumb_color','thumbnail_url','paid_users','disabled','status'))
  then raise exception 'unsupported video field'; end if;
  insert into videos(playback_id,creator_id,asset_name,title,view_mode,amount,views,duration_sec,
    thumb_color,thumbnail_url,paid_users,disabled,status,one_time_price_usdc_units)
  values(p_row->>'playback_id',lower(p_row->>'creator_id'),p_row->>'asset_name',p_row->>'title',
    (p_row->>'view_mode')::view_mode,(p_row->>'amount')::numeric,(p_row->>'views')::integer,
    (p_row->>'duration_sec')::integer,p_row->>'thumb_color',p_row->>'thumbnail_url',
    array(select jsonb_array_elements_text(coalesce(p_row->'paid_users','[]'::jsonb))),
    (p_row->>'disabled')::boolean,(p_row->>'status')::asset_status,
    case when p_row->>'view_mode'='one-time' then ((p_row->>'amount')::numeric*1000000)::bigint else 7000000 end)
  returning * into v;
  if p_has_policy then
    perform publish_content_access_policy(v.creator_id,'vod',v.playback_id,p_policy,
      p_amount_usdc_units,p_includes_replay);
  end if;
  select * into v from videos where playback_id=(p_row->>'playback_id');
  return to_jsonb(v);
end;
$$;

revoke all on function write_stream_with_policy(text,text,jsonb,text,bigint,boolean) from public,anon,authenticated;
revoke all on function write_video_with_policy(text,text,jsonb,text,bigint,boolean) from public,anon,authenticated;
revoke all on function create_video_with_policy(jsonb,boolean,text,bigint,boolean) from public,anon,authenticated;
grant execute on function write_stream_with_policy(text,text,jsonb,text,bigint,boolean) to service_role;
grant execute on function write_video_with_policy(text,text,jsonb,text,bigint,boolean) to service_role;
grant execute on function create_video_with_policy(jsonb,boolean,text,bigint,boolean) to service_role;

-- A purchase permanently fixes its fulfilment category. Catalog edits cannot
-- turn a completed physical purchase into a digital delivery entitlement.
create or replace function protect_sold_product_fulfillment_kind()
returns trigger language plpgsql security definer set search_path=public as $$
begin
  if new.fulfillment_kind is distinct from old.fulfillment_kind and (
    exists(select 1 from orders o where o.product_id=old.id and o.status='completed')
    or exists(select 1 from commerce_purchase_claims c where c.product_id=old.id)
  ) then raise exception 'sold products cannot change fulfillment kind'; end if;
  return new;
end;
$$;
drop trigger if exists products_sold_fulfillment_immutable on products;
create trigger products_sold_fulfillment_immutable before update on products
for each row execute function protect_sold_product_fulfillment_kind();
revoke all on function protect_sold_product_fulfillment_kind() from public,anon,authenticated;

-- Recover only purchase-time fulfillment that is provable. An order whose
-- quoted revision still equals the current product revision has not crossed a
-- fulfillment-changing catalog edit. Ambiguous older history is quarantined
-- and remains fail-closed until an operator resolves it.
create table if not exists commerce_entitlement_quarantine (
  order_id uuid primary key references orders(id) on delete cascade,
  product_id text not null,
  buyer_address text not null,
  current_fulfillment_kind text,
  reason text not null,
  quarantined_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolution_note text
);
alter table commerce_entitlement_quarantine enable row level security;
revoke all on commerce_entitlement_quarantine from public,anon,authenticated;
grant select,update on commerce_entitlement_quarantine to service_role;

insert into commerce_entitlements(order_id,product_id,buyer_address,fulfillment_kind)
select o.id,o.product_id,lower(o.buyer_address),p.fulfillment_kind
from orders o join products p on p.id=o.product_id
where o.status='completed' and o.offer_revision is not null
  and o.offer_revision=p.offer_revision
  and not exists(select 1 from commerce_entitlements e where e.order_id=o.id)
on conflict(order_id) do nothing;

insert into commerce_entitlement_quarantine(order_id,product_id,buyer_address,current_fulfillment_kind,reason)
select o.id,o.product_id,lower(o.buyer_address),p.fulfillment_kind::text,'missing_immutable_purchase_snapshot'
from orders o left join products p on p.id=o.product_id
where o.status='completed'
  and not exists(select 1 from commerce_entitlements e where e.order_id=o.id)
on conflict(order_id) do update set
  current_fulfillment_kind=excluded.current_fulfillment_kind,
  reason=excluded.reason
where commerce_entitlement_quarantine.resolved_at is null;

create or replace function protect_commerce_entitlement_identity()
returns trigger language plpgsql security definer set search_path=public as $$
begin
  if tg_op='DELETE' then raise exception 'commerce entitlement identity is immutable'; end if;
  if (new.order_id,new.product_id,new.buyer_address,new.fulfillment_kind,new.granted_at)
      is distinct from
     (old.order_id,old.product_id,old.buyer_address,old.fulfillment_kind,old.granted_at)
  then raise exception 'commerce entitlement identity is immutable'; end if;
  return new;
end;
$$;
drop trigger if exists commerce_entitlement_identity_immutable on commerce_entitlements;
create trigger commerce_entitlement_identity_immutable
before update or delete on commerce_entitlements
for each row execute function protect_commerce_entitlement_identity();
revoke all on function protect_commerce_entitlement_identity() from public,anon,authenticated;

-- Replacing a livestream's canonical replay revokes only event-inherited
-- replay access. The old VOD remains playable for its own direct purchasers.
create or replace function replace_content_canonical_replay(
  p_creator_id text,p_livestream_resource_id text,p_new_replay_id text
) returns jsonb language plpgsql security definer set search_path=public as $$
declare v_creator_id text:=lower(trim(p_creator_id)); v_current content_access_policies%rowtype;
  v_row content_access_policies%rowtype; v_revision bigint; v_phase text; v_buyers text[]:='{}'::text[];
begin
  perform pg_advisory_xact_lock(hashtextextended('content-policy:livestream:'||p_livestream_resource_id,0));
  select * into strict v_current from content_access_policies
    where creator_id=v_creator_id and resource_kind='livestream' and resource_id=p_livestream_resource_id
      and is_current and resolution_state='active' for update;
  if not exists(select 1 from videos where creator_id=v_creator_id and playback_id=p_new_replay_id)
    then raise exception 'canonical replay not found'; end if;
  if v_current.canonical_replay_id=p_new_replay_id then
    return to_jsonb(v_current)||jsonb_build_object('amount_usdc_units',v_current.amount_usdc_units::text);
  end if;
  select coalesce(max(offer_revision),0)+1 into v_revision from content_access_policies
    where creator_id=v_creator_id and resource_kind='livestream' and resource_id=p_livestream_resource_id;
  update videos set disabled=false where creator_id=v_creator_id and playback_id=p_new_replay_id;
  update content_access_policies set is_current=false,updated_at=now() where id=v_current.id;
  insert into content_access_policies(creator_id,resource_kind,resource_id,policy,amount_usdc_units,
    includes_replay,canonical_replay_id,livestream_event_id,offer_revision,is_current,resolution_state)
  values(v_creator_id,'livestream',p_livestream_resource_id,v_current.policy,v_current.amount_usdc_units,
    v_current.includes_replay,p_new_replay_id,v_current.livestream_event_id,v_revision,true,'active')
  returning * into v_row;
  select phase into strict v_phase from access_feature_state where feature_key='unified_access' for share;
  if v_phase<>'legacy_rollback_closed' then
    select coalesce(array_agg(distinct e.buyer_address),'{}'::text[]) into v_buyers
    from content_entitlements e join content_access_policies accepted
      on accepted.creator_id=e.creator_id and accepted.resource_kind=e.resource_kind
      and accepted.resource_id=e.resource_id and accepted.offer_revision=e.source_offer_revision
      and accepted.livestream_event_id=e.livestream_event_id
    where e.creator_id=v_creator_id and e.resource_kind='livestream'
      and e.resource_id=p_livestream_resource_id and e.livestream_event_id=v_current.livestream_event_id
      and accepted.includes_replay=true;
    -- Remove only livestream-inherited legacy mirrors from the former replay.
    -- A buyer with an exact VOD entitlement keeps access to that VOD.
    if v_current.canonical_replay_id is not null then
      update videos v set paid_users=(
        select coalesce(array_agg(distinct lower(wallet)),'{}'::text[])
        from unnest(coalesce(v.paid_users,'{}'::text[])) buyer(wallet)
        where lower(wallet)~'^0x[0-9a-f]{40}$' and (
          not (lower(wallet)=any(v_buyers)) or exists(
            select 1 from content_entitlements direct
            where direct.creator_id=v_creator_id and direct.buyer_address=lower(wallet)
              and direct.resource_kind='vod' and direct.resource_id=v_current.canonical_replay_id
          ) or exists(
            select 1 from content_access_policies surviving
            join content_entitlements ticket
              on ticket.creator_id=surviving.creator_id
              and ticket.resource_kind='livestream'
              and ticket.resource_id=surviving.resource_id
              and ticket.livestream_event_id=surviving.livestream_event_id
              and ticket.source_offer_revision=surviving.offer_revision
            where surviving.creator_id=v_creator_id and surviving.resource_kind='livestream'
              and surviving.is_current and surviving.resolution_state='active'
              and surviving.canonical_replay_id=v_current.canonical_replay_id
              and surviving.includes_replay=true and ticket.buyer_address=lower(wallet)
          )
        )
      ) where v.creator_id=v_creator_id and v.playback_id=v_current.canonical_replay_id;
    end if;
    update videos v set paid_users=(select coalesce(array_agg(distinct lower(wallet)),'{}'::text[])
      from unnest(coalesce(v.paid_users,'{}'::text[])||v_buyers) buyer(wallet)
      where lower(wallet)~'^0x[0-9a-f]{40}$')
    where v.creator_id=v_creator_id and v.playback_id=p_new_replay_id;
  end if;
  insert into content_replay_replacement_audit(creator_id,livestream_event_id,livestream_resource_id,
    previous_replay_id,new_replay_id,policy_offer_revision)
  values(v_creator_id,v_current.livestream_event_id,p_livestream_resource_id,
    v_current.canonical_replay_id,p_new_replay_id,v_revision);
  return to_jsonb(v_row)||jsonb_build_object('amount_usdc_units',v_row.amount_usdc_units::text);
end;
$$;
revoke all on function replace_content_canonical_replay(text,text,text) from public,anon,authenticated;
grant execute on function replace_content_canonical_replay(text,text,text) to service_role;

create or replace function release_blocker_integrity_version()
returns integer language plpgsql security definer set search_path=public stable as $$
begin
  if exists(
    select 1 from commerce_entitlement_quarantine q
    join products p on p.id=q.product_id
    where q.resolved_at is null and p.status='active' and p.fulfillment_kind='digital'
  ) then
    raise exception 'unresolved commerce entitlement quarantine';
  end if;
  return 35;
end;
$$;
revoke all on function release_blocker_integrity_version() from public,anon,authenticated;
grant execute on function release_blocker_integrity_version() to service_role;
