-- Retire reservation overloads that predate durable client-operation identity.
-- They remain callable by the service role for compatibility, but cannot issue
-- a payment intent and always direct callers to the identity-bearing RPCs.

create or replace function reserve_commerce_payment_intent(
  p_payer text,
  p_product_id text
)
returns jsonb language sql immutable security definer set search_path = public as $$
  select jsonb_build_object('outcome', 'operation_identity_required')
$$;
revoke all on function reserve_commerce_payment_intent(text, text)
  from public, anon, authenticated;
grant execute on function reserve_commerce_payment_intent(text, text) to service_role;

create or replace function reserve_commerce_payment_intent(
  p_payer text,
  p_product_id text,
  p_client_operation_id text
)
returns jsonb language sql immutable security definer set search_path = public as $$
  select jsonb_build_object('outcome', 'operation_identity_required')
$$;
revoke all on function reserve_commerce_payment_intent(text, text, text)
  from public, anon, authenticated;
grant execute on function reserve_commerce_payment_intent(text, text, text) to service_role;

create or replace function reserve_creator_payment_intent(
  p_payer text,
  p_moment text,
  p_recipient text,
  p_amount_usdc_units bigint,
  p_resource_kind text,
  p_resource_id text,
  p_message text,
  p_sender text
)
returns jsonb language sql immutable security definer set search_path = public as $$
  select jsonb_build_object('outcome', 'operation_identity_required')
$$;
revoke all on function reserve_creator_payment_intent(text, text, text, bigint, text, text, text, text)
  from public, anon, authenticated;
grant execute on function reserve_creator_payment_intent(text, text, text, bigint, text, text, text, text)
  to service_role;

create or replace function payment_reservation_integrity_version()
returns integer language sql immutable security definer set search_path = public as $$ select 30 $$;
revoke all on function payment_reservation_integrity_version() from public, anon, authenticated;
grant execute on function payment_reservation_integrity_version() to service_role;
