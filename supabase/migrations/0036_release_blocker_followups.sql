-- Follow-up hardening for migration 0035. This migration is intentionally
-- additive because 0035 may already be present in production migration history.

-- Policy fields are derived only from the authoritative policy arguments. A
-- mismatched legacy patch must never transiently fire the monthly-price trigger.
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
    view_mode=(case when p_policy='public' then 'free' when p_policy='members_only' then 'monthly' else 'one-time' end)::view_mode,
    amount=coalesce(p_amount_usdc_units,0)::numeric/1000000,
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
    view_mode=(case when p_policy='public' then 'free' when p_policy='members_only' then 'monthly' else 'one-time' end)::view_mode,
    amount=coalesce(p_amount_usdc_units,0)::numeric/1000000,
    thumbnail_url=case when p_patch?'thumbnail_url' then p_patch->>'thumbnail_url' else v0.thumbnail_url end
  where v0.playback_id=p_playback_id and v0.creator_id=lower(p_creator_id)
  returning v0.* into v;
  if not found then raise exception 'video_not_found' using errcode='P0002'; end if;
  perform publish_content_access_policy(lower(p_creator_id),'vod',p_playback_id,p_policy,
    p_amount_usdc_units,p_includes_replay);
  return to_jsonb(v);
end;
$$;

create or replace function create_video_with_policy(
  p_row jsonb,p_has_policy boolean,p_policy text,p_amount_usdc_units bigint,p_includes_replay boolean
) returns jsonb language plpgsql security definer set search_path=public as $$
declare v videos%rowtype; v_mode view_mode; v_amount numeric;
begin
  if exists (select 1 from jsonb_object_keys(coalesce(p_row,'{}'::jsonb)) k
    where k not in ('playback_id','creator_id','asset_name','title','view_mode','amount','views','duration_sec',
      'thumb_color','thumbnail_url','paid_users','disabled','status'))
  then raise exception 'unsupported video field'; end if;
  v_mode := case when p_has_policy then
    (case when p_policy='public' then 'free' when p_policy='members_only' then 'monthly' else 'one-time' end)::view_mode
    else (p_row->>'view_mode')::view_mode end;
  v_amount := case when p_has_policy then coalesce(p_amount_usdc_units,0)::numeric/1000000
    else (p_row->>'amount')::numeric end;
  insert into videos(playback_id,creator_id,asset_name,title,view_mode,amount,views,duration_sec,
    thumb_color,thumbnail_url,paid_users,disabled,status,one_time_price_usdc_units)
  values(p_row->>'playback_id',lower(p_row->>'creator_id'),p_row->>'asset_name',p_row->>'title',
    v_mode,v_amount,(p_row->>'views')::integer,(p_row->>'duration_sec')::integer,
    p_row->>'thumb_color',p_row->>'thumbnail_url',
    array(select jsonb_array_elements_text(coalesce(p_row->'paid_users','[]'::jsonb))),
    (p_row->>'disabled')::boolean,(p_row->>'status')::asset_status,
    case when v_mode='one-time' then (v_amount*1000000)::bigint else 7000000 end)
  returning * into v;
  if p_has_policy then
    perform publish_content_access_policy(v.creator_id,'vod',v.playback_id,p_policy,
      p_amount_usdc_units,p_includes_replay);
  end if;
  -- AFTER INSERT policy initialization can inherit a paid channel default.
  -- Return the persisted row after that trigger has finished, not its stale
  -- INSERT RETURNING snapshot.
  select persisted.* into strict v from videos persisted
  where persisted.playback_id=v.playback_id and persisted.creator_id=v.creator_id;
  return to_jsonb(v);
end;
$$;

revoke all on function write_stream_with_policy(text,text,jsonb,text,bigint,boolean) from public,anon,authenticated;
revoke all on function write_video_with_policy(text,text,jsonb,text,bigint,boolean) from public,anon,authenticated;
revoke all on function create_video_with_policy(jsonb,boolean,text,bigint,boolean) from public,anon,authenticated;
grant execute on function write_stream_with_policy(text,text,jsonb,text,bigint,boolean) to service_role;
grant execute on function write_video_with_policy(text,text,jsonb,text,bigint,boolean) to service_role;
grant execute on function create_video_with_policy(jsonb,boolean,text,bigint,boolean) to service_role;

-- Preserve replay access from the exact policy revision accepted by each
-- buyer. The current policy establishes only that another event still maps to
-- the former replay.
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
            join content_access_policies accepted
              on accepted.creator_id=ticket.creator_id
              and accepted.resource_kind=ticket.resource_kind
              and accepted.resource_id=ticket.resource_id
              and accepted.livestream_event_id=ticket.livestream_event_id
              and accepted.offer_revision=ticket.source_offer_revision
            where surviving.creator_id=v_creator_id and surviving.resource_kind='livestream'
              and surviving.is_current and surviving.resolution_state='active'
              and surviving.canonical_replay_id=v_current.canonical_replay_id
              and accepted.includes_replay=true and ticket.buyer_address=lower(wallet)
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

-- Archived digital purchases remain deliverable. Fail the release gate for
-- every unresolved row that could represent a digital entitlement.
create or replace function release_blocker_integrity_version()
returns integer language plpgsql security definer set search_path=public stable as $$
begin
  if exists(
    select 1 from commerce_entitlement_quarantine q
    where q.resolved_at is null and (
      q.current_fulfillment_kind='digital'
      or q.current_fulfillment_kind is null
      or exists(select 1 from product_private_resources r where r.product_id=q.product_id)
    )
  ) then
    raise exception 'unresolved commerce entitlement quarantine';
  end if;
  return 36;
end;
$$;
revoke all on function release_blocker_integrity_version() from public,anon,authenticated;
grant execute on function release_blocker_integrity_version() to service_role;
