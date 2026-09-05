-- Exact-scope payment subjects and crash-safe access provisioning.
-- Existing payment rows remain readable during the expansion window; every
-- new quote uses one canonical subject and immutable accepted terms.

alter table payment_intents
  add column if not exists subject_kind text,
  add column if not exists subject_creator_id text,
  add column if not exists subject_resource_kind text,
  add column if not exists subject_resource_id text,
  add column if not exists subject_plan_id uuid,
  add column if not exists accepted_offer_revision bigint,
  add column if not exists accepted_payout_recipient text,
  add column if not exists provisioning_state text not null default 'quoted',
  add column if not exists payment_confirmed_at timestamptz,
  add column if not exists paid_at timestamptz,
  add column if not exists provision_claimed_until timestamptz,
  add column if not exists provision_attempts integer not null default 0,
  add column if not exists last_provision_error text;

alter table payment_intents drop constraint if exists payment_intents_subject_kind_check;
alter table payment_intents add constraint payment_intents_subject_kind_check check (
  subject_kind is null or subject_kind in ('channel_plan', 'content_offer', 'store_product', 'tip')
);
alter table payment_intents drop constraint if exists payment_intents_subject_resource_kind_check;
alter table payment_intents add constraint payment_intents_subject_resource_kind_check check (
  subject_resource_kind is null or subject_resource_kind in ('livestream', 'vod')
);
alter table payment_intents drop constraint if exists payment_intents_provisioning_state_check;
alter table payment_intents add constraint payment_intents_provisioning_state_check check (
  provisioning_state in ('quoted', 'payment_confirmed', 'grant_pending', 'granted', 'rejected')
);
alter table payment_intents drop constraint if exists payment_intents_subject_scope_check;
alter table payment_intents add constraint payment_intents_subject_scope_check check (
  subject_kind is null or (
    subject_creator_id is not null and accepted_offer_revision is not null
    and accepted_payout_recipient is not null
    and subject_creator_id = lower(subject_creator_id)
    and subject_creator_id ~ '^0x[0-9a-f]{40}$'
    and accepted_payout_recipient = lower(accepted_payout_recipient)
    and accepted_payout_recipient ~ '^0x[0-9a-f]{40}$'
    and ((subject_kind = 'channel_plan' and subject_plan_id is not null
      and subject_resource_kind is null and subject_resource_id is null and product_id is null)
    or (subject_kind = 'content_offer' and subject_plan_id is null
      and subject_resource_kind is not null and subject_resource_id is not null and product_id is null)
    or (subject_kind = 'store_product' and subject_plan_id is null
      and subject_resource_kind is null and subject_resource_id is null and product_id is not null)
    or (subject_kind = 'tip' and subject_plan_id is null and product_id is null
      and ((subject_resource_kind is null) = (subject_resource_id is null))))
  )
);
alter table payment_intents drop constraint if exists payment_intents_confirmed_evidence_check;
alter table payment_intents add constraint payment_intents_confirmed_evidence_check check (
  (provisioning_state = 'quoted' and payment_confirmed_at is null and paid_at is null)
  or (provisioning_state in ('payment_confirmed', 'grant_pending', 'granted', 'rejected')
    and payment_confirmed_at is not null and paid_at is not null and tx_hash is not null)
);
create index if not exists payment_intents_pending_access_idx
  on payment_intents(provisioning_state, provision_claimed_until, payment_confirmed_at)
  where subject_kind is not null and provisioning_state in ('payment_confirmed', 'grant_pending');
create unique index if not exists payment_intents_confirmed_tx_idx
  on payment_intents(lower(tx_hash)) where tx_hash is not null;

create or replace function reserve_access_payment_intent(
  p_payer text,
  p_subject_kind text,
  p_subject_id text,
  p_resource_kind text,
  p_resource_id text,
  p_client_operation_id text,
  p_tip_amount_usdc_units bigint,
  p_message text,
  p_sender text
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
      or (p_subject_kind = 'store_product' and v_intent.product_id is distinct from p_subject_id)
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
      'offer_revision', v_intent.accepted_offer_revision, 'subject_kind', v_intent.subject_kind);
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
    if not found or v_product.fulfillment_kind = 'physical' or coalesce(v_product.price_usdc_units, 0) <= 0
      or v_product.creator_destination is null then return jsonb_build_object('outcome', 'bad_product'); end if;
    if not v_product.allow_repeat_purchase and exists (select 1 from commerce_purchase_claims
      where buyer_address = v_payer and product_id = v_product.id) then return jsonb_build_object('outcome', 'duplicate_purchase'); end if;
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
    accepted_payout_recipient, provisioning_state
  ) values (
    v_payer, v_moment, v_recipient, v_units, v_legacy_kind,
    case when p_subject_kind = 'content_offer' then p_subject_id
      when p_subject_kind = 'tip' then p_resource_id else null end,
    v_product_id, v_revision, left(p_message, 500), left(p_sender, 80), lower(p_client_operation_id),
    p_subject_kind, v_creator, case when p_subject_kind in ('content_offer', 'tip') then p_resource_kind else null end,
    case when p_subject_kind = 'content_offer' then p_subject_id
      when p_subject_kind = 'tip' then p_resource_id else null end,
    v_plan_id, v_revision, v_recipient, 'quoted'
  ) returning * into v_intent;
  return jsonb_build_object('outcome', 'reserved', 'payment_intent_id', v_intent.id,
    'recipient', v_intent.recipient, 'amount_usdc_units', v_intent.amount_usdc_units,
    'offer_revision', v_intent.accepted_offer_revision, 'subject_kind', v_intent.subject_kind,
    'fulfillment_kind', case when p_subject_kind = 'store_product' then v_product.fulfillment_kind::text else 'creator' end);
end;
$$;
revoke all on function reserve_access_payment_intent(text,text,text,text,text,text,bigint,text,text) from public, anon, authenticated;
grant execute on function reserve_access_payment_intent(text,text,text,text,text,text,bigint,text,text) to service_role;

create or replace function confirm_access_payment(p_payment_intent_id uuid, p_tx_hash text, p_paid_at timestamptz)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v payment_intents%rowtype; v_other uuid;
begin
  select * into v from payment_intents where id = p_payment_intent_id for update;
  if not found or v.subject_kind is null then return jsonb_build_object('outcome', 'intent_not_found'); end if;
  if p_tx_hash !~* '^0x[0-9a-f]{64}$' then return jsonb_build_object('outcome', 'bad_tx_hash'); end if;
  if v.provisioning_state in ('payment_confirmed','grant_pending','granted') then
    if lower(v.tx_hash) = lower(p_tx_hash) then return jsonb_build_object('outcome', v.provisioning_state); end if;
    return jsonb_build_object('outcome', 'intent_already_settled');
  end if;
  if v.provisioning_state = 'rejected' then return jsonb_build_object('outcome', 'rejected'); end if;
  if p_paid_at is null or p_paid_at < v.created_at then return jsonb_build_object('outcome', 'tx_before_intent'); end if;
  select id into v_other from payment_intents where lower(tx_hash) = lower(p_tx_hash) and id <> v.id limit 1;
  if found then return jsonb_build_object('outcome', 'tx_already_settled'); end if;
  if exists (
    select 1 from settled_payments
    where lower(tx_hash) = lower(p_tx_hash)
      and payment_intent_id is distinct from v.id
  ) then
    return jsonb_build_object('outcome', 'tx_already_settled');
  end if;
  if p_paid_at > v.expires_at then
    begin
      insert into settled_payments (
        tx_hash, moment, payer, recipient, amount, resource_id, commerce_outcome, payment_intent_id
      ) values (
        lower(p_tx_hash), v.moment, v.payer, v.recipient,
        v.amount_usdc_units::numeric / 1000000,
        coalesce(v.subject_resource_id, v.subject_plan_id::text, v.product_id),
        'payment_recovery_required', v.id
      );
      insert into payment_recovery_cases (payment_intent_id, tx_hash, reason, status)
        values (v.id, lower(p_tx_hash), 'payment_arrived_after_expiry', 'pending_manual');
      update payment_intents set tx_hash = lower(p_tx_hash), paid_at = p_paid_at,
        payment_confirmed_at = now(), provisioning_state = 'rejected', settled_at = now(),
        settlement_outcome = 'payment_arrived_after_expiry', last_provision_error = 'payment_arrived_after_expiry'
        where id = v.id;
    exception when unique_violation then
      return jsonb_build_object('outcome', 'tx_already_settled');
    end;
    return jsonb_build_object('outcome', 'payment_arrived_after_expiry');
  end if;
  begin
    update payment_intents set tx_hash = lower(p_tx_hash), paid_at = p_paid_at,
      payment_confirmed_at = now(), provisioning_state = 'payment_confirmed', last_provision_error = null
      where id = v.id;
  exception when unique_violation then
    return jsonb_build_object('outcome', 'tx_already_settled');
  end;
  return jsonb_build_object('outcome', 'payment_confirmed');
end;
$$;
revoke all on function confirm_access_payment(uuid,text,timestamptz) from public, anon, authenticated;
grant execute on function confirm_access_payment(uuid,text,timestamptz) to service_role;

create or replace function settle_channel_access_intent(p_payment_intent_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v payment_intents%rowtype; p channel_access_plans%rowtype; g channel_access_grants%rowtype;
  v_start timestamptz; v_end timestamptz; v_kind text; v_has_grant boolean; v_subscription_id uuid;
begin
  select * into v from payment_intents where id = p_payment_intent_id for update;
  if not found or v.subject_kind <> 'channel_plan' then return jsonb_build_object('outcome','wrong_settlement_path'); end if;
  if v.provisioning_state = 'granted' then return jsonb_build_object('outcome','settled'); end if;
  if v.provisioning_state not in ('payment_confirmed','grant_pending') then return jsonb_build_object('outcome','payment_not_confirmed'); end if;
  select * into p from channel_access_plans where creator_id = v.subject_creator_id
    and plan_id = v.subject_plan_id and revision = v.accepted_offer_revision;
  if not found or p.amount_usdc_units <> v.amount_usdc_units or p.payout_recipient <> v.accepted_payout_recipient
    or p.billing_kind <> 'one_time' then return jsonb_build_object('outcome','accepted_offer_invalid'); end if;
  perform pg_advisory_xact_lock(hashtextextended('channel-grant:' || v.subject_creator_id || ':' || v.payer, 0));
  select * into g from channel_access_grants where creator_id = v.subject_creator_id and member_address = v.payer
    and status in ('scheduled','active','grace') order by created_at desc limit 1 for update;
  v_has_grant := found;
  v_start := now();
  v_kind := case when v_has_grant and g.grant_kind='permanent' then 'permanent'
    when p.duration_kind = 'permanent' then 'permanent' else 'fixed_term' end;
  v_end := case when v_kind = 'permanent' then null else greatest(now(), coalesce(g.expires_at, now())) + make_interval(days => p.duration_days) end;
  if v_has_grant then
    update channel_access_grants set source_plan_id = p.plan_id, source_plan_revision = p.revision,
      source_payment_id = v.id::text, legacy_tx_hash = v.tx_hash, grant_kind = v_kind,
      starts_at = least(g.starts_at, v_start), paid_through = v_end, expires_at = v_end,
      status = 'active', cancelled_at = null, updated_at = now() where id = g.id;
  else
    insert into channel_access_grants (creator_id, member_address, source_plan_id, source_plan_revision,
      source_payment_id, legacy_tx_hash, grant_kind, starts_at, paid_through, expires_at, status)
    values (v.subject_creator_id, v.payer, p.plan_id, p.revision, v.id::text, v.tx_hash,
      v_kind, v_start, v_end, v_end, 'active');
  end if;
  select id into v_subscription_id from subscriptions where lower(creator_id)=v.subject_creator_id
    and lower(subscriber_address)=v.payer and view_mode='monthly'
    order by expires_at desc nulls last, subscribed_at desc, id desc limit 1 for update;
  if v_subscription_id is null then
    insert into subscriptions (creator_id, subscriber_address, view_mode, amount, tx_hash, expires_at)
      values (v.subject_creator_id, v.payer, 'monthly', v.amount_usdc_units::numeric / 1000000, v.tx_hash, v_end);
  else
    update subscriptions set amount=v.amount_usdc_units::numeric / 1000000, tx_hash=v.tx_hash,
      expires_at=v_end, subscribed_at=now() where id=v_subscription_id;
  end if;
  insert into settled_payments (tx_hash,moment,payer,recipient,amount,resource_id,commerce_outcome,payment_intent_id)
    values (v.tx_hash,v.moment,v.payer,v.recipient,v.amount_usdc_units::numeric/1000000,v.subject_plan_id::text,'settled',v.id)
    on conflict (tx_hash) do nothing;
  update payment_intents set provisioning_state='granted', settled_at=now(), settlement_outcome='settled',
    provision_claimed_until=null, last_provision_error=null where id=v.id;
  return jsonb_build_object('outcome','settled');
end;
$$;
revoke all on function settle_channel_access_intent(uuid) from public, anon, authenticated;
grant execute on function settle_channel_access_intent(uuid) to service_role;

create or replace function settle_content_access_intent(p_payment_intent_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v payment_intents%rowtype; p content_access_policies%rowtype; v_legacy_kind text;
begin
  select * into v from payment_intents where id=p_payment_intent_id for update;
  if not found or v.subject_kind <> 'content_offer' then return jsonb_build_object('outcome','wrong_settlement_path'); end if;
  if v.provisioning_state='granted' then return jsonb_build_object('outcome','settled'); end if;
  if v.provisioning_state not in ('payment_confirmed','grant_pending') then return jsonb_build_object('outcome','payment_not_confirmed'); end if;
  select * into p from content_access_policies where creator_id=v.subject_creator_id
    and resource_kind=v.subject_resource_kind and resource_id=v.subject_resource_id
    and offer_revision=v.accepted_offer_revision;
  if not found or p.policy not in ('one_time_only','members_or_one_time')
    or p.amount_usdc_units <> v.amount_usdc_units then return jsonb_build_object('outcome','accepted_offer_invalid'); end if;
  insert into content_entitlements (buyer_address,creator_id,resource_kind,resource_id,
    source_offer_revision,source_payment_id,livestream_event_id,settled_at)
  values (v.payer,v.subject_creator_id,v.subject_resource_kind,v.subject_resource_id,
    v.accepted_offer_revision,v.id::text,p.livestream_event_id,coalesce(v.paid_at,now()))
  on conflict (buyer_address,resource_kind,resource_id) do nothing;
  if not exists (select 1 from content_entitlements where buyer_address=v.payer
    and resource_kind=v.subject_resource_kind and resource_id=v.subject_resource_id and source_payment_id=v.id::text) then
    update payment_intents set provisioning_state='rejected', settled_at=now(), settlement_outcome='duplicate_purchase',
      provision_claimed_until=null, last_provision_error='duplicate_purchase' where id=v.id;
    return jsonb_build_object('outcome','duplicate_purchase');
  end if;
  if v.subject_resource_kind='livestream' then
    update streams set paid_users=(select array(select distinct lower(x) from unnest(coalesce(paid_users,'{}'::text[])||array[v.payer]) x))
      where creator_id=v.subject_creator_id and playback_id=v.subject_resource_id; v_legacy_kind := 'stream';
  else
    update videos set paid_users=(select array(select distinct lower(x) from unnest(coalesce(paid_users,'{}'::text[])||array[v.payer]) x))
      where creator_id=v.subject_creator_id and playback_id=v.subject_resource_id; v_legacy_kind := 'video';
  end if;
  insert into subscriptions (creator_id,subscriber_address,view_mode,amount,tx_hash,expires_at)
    values (v.subject_creator_id,v.payer,'one-time',v.amount_usdc_units::numeric/1000000,v.tx_hash,null)
    on conflict do nothing;
  insert into settled_payments (tx_hash,moment,payer,recipient,amount,resource_id,commerce_outcome,payment_intent_id)
    values (v.tx_hash,v.moment,v.payer,v.recipient,v.amount_usdc_units::numeric/1000000,v.subject_resource_id,'settled',v.id)
    on conflict (tx_hash) do nothing;
  update payment_intents set provisioning_state='granted', settled_at=now(), settlement_outcome='settled',
    provision_claimed_until=null,last_provision_error=null where id=v.id;
  return jsonb_build_object('outcome','settled');
end;
$$;
revoke all on function settle_content_access_intent(uuid) from public, anon, authenticated;
grant execute on function settle_content_access_intent(uuid) to service_role;

create or replace function mark_access_payment_provisioned(p_payment_intent_id uuid, p_outcome text)
returns void language plpgsql security definer set search_path=public as $$
begin update payment_intents set provisioning_state=case when p_outcome='settled' then 'granted' else 'rejected' end,
  settled_at=coalesce(settled_at,now()), settlement_outcome=p_outcome, provision_claimed_until=null,
  last_provision_error=case when p_outcome='settled' then null else p_outcome end where id=p_payment_intent_id; end;
$$;
revoke all on function mark_access_payment_provisioned(uuid,text) from public,anon,authenticated;
grant execute on function mark_access_payment_provisioned(uuid,text) to service_role;

create or replace function mark_access_payment_provision_failure(p_payment_intent_id uuid, p_error text)
returns void language plpgsql security definer set search_path=public as $$
begin update payment_intents set provisioning_state='grant_pending', provision_claimed_until=null,
  last_provision_error=left(coalesce(p_error,'provision_failed'),120) where id=p_payment_intent_id
  and provisioning_state in ('payment_confirmed','grant_pending'); end;
$$;
revoke all on function mark_access_payment_provision_failure(uuid,text) from public,anon,authenticated;
grant execute on function mark_access_payment_provision_failure(uuid,text) to service_role;

create or replace function reject_access_payment_evidence(p_payment_intent_id uuid, p_error text)
returns void language plpgsql security definer set search_path=public as $$
begin
  update payment_intents set provisioning_state='rejected', settled_at=coalesce(settled_at,now()),
    settlement_outcome='evidence_invalidated', provision_claimed_until=null,
    last_provision_error=left(coalesce(p_error,'evidence_invalidated'),120)
    where id=p_payment_intent_id and provisioning_state in ('payment_confirmed','grant_pending');
end;
$$;
revoke all on function reject_access_payment_evidence(uuid,text) from public,anon,authenticated;
grant execute on function reject_access_payment_evidence(uuid,text) to service_role;

create or replace function claim_pending_access_payments(p_limit integer default 20)
returns setof payment_intents language plpgsql security definer set search_path=public as $$
begin
  return query with claimed as (
    select id from payment_intents where subject_kind is not null
      and provisioning_state in ('payment_confirmed','grant_pending') and tx_hash is not null
      and (provision_claimed_until is null or provision_claimed_until < now())
      order by payment_confirmed_at for update skip locked limit greatest(1,least(coalesce(p_limit,20),100))
  ) update payment_intents p set provisioning_state='grant_pending', provision_claimed_until=now()+interval '5 minutes',
      provision_attempts=p.provision_attempts+1 from claimed where p.id=claimed.id returning p.*;
end;
$$;
revoke all on function claim_pending_access_payments(integer) from public,anon,authenticated;
grant execute on function claim_pending_access_payments(integer) to service_role;

create or replace function access_settlement_integrity_version()
returns integer language sql immutable security definer set search_path=public as $$ select 32 $$;
revoke all on function access_settlement_integrity_version() from public,anon,authenticated;
grant execute on function access_settlement_integrity_version() to service_role;
