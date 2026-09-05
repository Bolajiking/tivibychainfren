import { NextResponse } from "next/server";
import { PrivyAuthError, requirePrivyUser } from "@/lib/auth/server";
import { verifyRecurringPermission } from "@/lib/base-spend-permissions";
import { recurringCheckoutAvailable, type ChannelPlanRow } from "@/lib/channel-plans";
import { getCreatorByUsername } from "@/lib/data";
import { supabaseAdmin } from "@/lib/db/client";
import { parseRecurringAgreementInput } from "@/lib/recurring-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  let user;
  try { user = await requirePrivyUser(req); } catch (error) { return authFailure(error); }
  if (!user.embeddedWalletAddress) return bad("embedded_wallet_required", 403);
  const db = supabaseAdmin();
  if (!db) return bad("server_unconfigured", 503);
  const result = await db.from("recurring_payment_agreements")
    .select("id,creator_id,plan_id,plan_revision,state,starts_at,paid_through,next_renewal_at,grace_ends_at,cancellation_requested_at,revoked_at")
    .eq("member_address", user.embeddedWalletAddress).order("created_at", { ascending: false });
  if (result.error) return bad("agreement_read_failed", 500);
  return NextResponse.json({ ok: true, agreements: result.data ?? [] }, { headers: { "cache-control": "no-store" } });
}

export async function POST(req: Request) {
  if (!recurringCheckoutAvailable) return bad("recurring_unavailable", 503);
  let body: unknown;
  try { body = await req.json(); } catch { return bad("invalid_json"); }
  const parsed = parseRecurringAgreementInput(body);
  if (!parsed.ok) return bad(parsed.error);
  let user;
  try { user = await requirePrivyUser(req); } catch (error) { return authFailure(error); }
  if (!user.embeddedWalletAddress) return bad("embedded_wallet_required", 403);
  if (!user.walletAddresses.includes(parsed.value.payerAddress)) return bad("payer_not_linked", 403);
  const creator = await getCreatorByUsername(parsed.value.creatorUsername);
  if (!creator) return bad("channel_not_found", 404);
  const db = supabaseAdmin();
  if (!db) return bad("server_unconfigured", 503);
  const planResult = await db.from("channel_access_plans").select("*")
    .eq("creator_id", creator.creatorId.toLowerCase()).eq("plan_id", parsed.value.planId)
    .eq("revision", parsed.value.revision).eq("status", "active").eq("billing_kind", "recurring").maybeSingle();
  if (planResult.error || !planResult.data) return bad("plan_unavailable", 409);
  const plan = planResult.data as ChannelPlanRow;
  const transition = await db.rpc("request_channel_plan_transition", {
    p_creator_id: plan.creator_id, p_member_address: user.embeddedWalletAddress,
    p_target_plan_id: plan.plan_id, p_target_revision: plan.revision,
  });
  if (transition.error) return bad("transition_read_failed", 503);
  const transitionRow = asRecord(transition.data);
  if (transitionRow.outcome === "permanent_access") return bad("permanent_access", 409);
  const startsAt = new Date(String(transitionRow.starts_at ?? new Date().toISOString()));
  const spender = (process.env.BASE_SUBSCRIPTION_OWNER_ADDRESS ?? "").toLowerCase();
  const permission = await verifyRecurringPermission({
    permissionHash: parsed.value.subscriptionId,
    payer: parsed.value.payerAddress,
    spender,
    recipient: plan.payout_recipient,
    amountUsdcUnits: BigInt(plan.amount_usdc_units),
    interval: plan.recurring_interval as "monthly" | "annual",
    startsAt,
  }).catch(() => null);
  if (!permission?.ok || !permission.active) return bad("permission_not_active", 409);
  const pending = await db.from("recurring_payment_agreements").select("id,state")
    .eq("creator_id", plan.creator_id).eq("member_address", user.embeddedWalletAddress)
    .eq("plan_id", plan.plan_id).eq("plan_revision", plan.revision)
    .eq("state", "pending_authorization").maybeSingle();
  if (pending.error) return bad("agreement_read_failed", 500);
  if (pending.data) {
    const activated = await db.rpc("activate_recurring_agreement", {
      p_agreement_id: pending.data.id,
      p_subscription_id: parsed.value.subscriptionId,
      p_permission_hash: permission.permissionHash,
      p_payer_address: parsed.value.payerAddress,
      p_spender_address: spender,
      p_token_address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      p_allowance_usdc_units: plan.amount_usdc_units,
      p_authorization_start: permission.authorizationStart.toISOString(),
      p_authorization_end: permission.authorizationEnd.toISOString(),
    });
    if (activated.error || asRecord(activated.data).outcome !== "activated") return bad(String(asRecord(activated.data).outcome ?? "authorization_failed"), 409);
    return NextResponse.json({ ok: true, agreementId: pending.data.id, state: "scheduled" });
  }
  const result = await db.rpc("reserve_recurring_agreement", {
    p_creator_id: plan.creator_id,
    p_member_address: user.embeddedWalletAddress,
    p_privy_user_id: user.userId,
    p_payer_address: parsed.value.payerAddress,
    p_plan_id: plan.plan_id,
    p_plan_revision: plan.revision,
    p_subscription_id: parsed.value.subscriptionId,
    p_permission_hash: permission.permissionHash,
    p_spender_address: spender,
    p_token_address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    p_allowance_usdc_units: plan.amount_usdc_units,
    p_authorization_start: permission.authorizationStart.toISOString(),
    p_authorization_end: permission.authorizationEnd.toISOString(),
  });
  if (result.error) return bad("agreement_write_failed", 500);
  const row = asRecord(result.data);
  if (!["reserved", "existing", "transitioned"].includes(String(row.outcome))) return bad(String(row.outcome ?? "agreement_rejected"), 409);
  return NextResponse.json({ ok: true, agreementId: row.agreement_id, state: row.state }, { status: row.outcome === "reserved" ? 201 : 200 });
}

function asRecord(value: unknown) { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function bad(error: string, status = 400) { return NextResponse.json({ ok: false, error }, { status }); }
function authFailure(error: unknown) { return error instanceof PrivyAuthError ? bad(error.message, error.status) : bad("unauthorized", 401); }
