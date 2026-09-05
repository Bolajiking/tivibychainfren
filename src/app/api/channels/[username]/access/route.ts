import { NextResponse } from "next/server";
import { PrivyAuthError, requirePrivyUser } from "@/lib/auth/server";
import { getCreatorByUsername } from "@/lib/data";
import { supabaseAdmin } from "@/lib/db/client";

export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ username: string }> }) {
  let viewer;
  try { viewer = await requirePrivyUser(req); } catch (error) { return authFailure(error); }
  if (!viewer.embeddedWalletAddress) return bad("embedded_wallet_required", 403);
  const creator = await getCreatorByUsername((await params).username);
  if (!creator) return bad("channel_not_found", 404);
  const db = supabaseAdmin();
  if (!db) return bad("server_unconfigured", 503);
  const result = await db.rpc("get_channel_viewer_access", {
    p_creator_id: creator.creatorId.toLowerCase(), p_member_address: viewer.embeddedWalletAddress,
  });
  if (result.error) return bad("access_read_failed", 500);
  return NextResponse.json({ ok: true, canonicalViewer: viewer.embeddedWalletAddress, relationship: result.data }, { headers: { "cache-control": "no-store" } });
}

export async function POST(req: Request, { params }: { params: Promise<{ username: string }> }) {
  let viewer;
  try { viewer = await requirePrivyUser(req); } catch (error) { return authFailure(error); }
  if (!viewer.embeddedWalletAddress) return bad("embedded_wallet_required", 403);
  let body: unknown;
  try { body = await req.json(); } catch { return bad("invalid_json"); }
  const row = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const targetPlanId = typeof row.targetPlanId === "string" ? row.targetPlanId : "";
  const targetRevision = Number(row.targetRevision);
  if (!/^[0-9a-f-]{36}$/i.test(targetPlanId) || !Number.isSafeInteger(targetRevision) || targetRevision < 1) return bad("invalid_plan");
  const creator = await getCreatorByUsername((await params).username);
  if (!creator) return bad("channel_not_found", 404);
  const db = supabaseAdmin();
  if (!db) return bad("server_unconfigured", 503);
  const result = await db.rpc("request_channel_plan_transition", {
    p_creator_id: creator.creatorId.toLowerCase(), p_member_address: viewer.embeddedWalletAddress,
    p_target_plan_id: targetPlanId, p_target_revision: targetRevision,
  });
  if (result.error) return bad("transition_failed", 500);
  const outcome = asRecord(result.data);
  if (outcome.outcome === "plan_unavailable") return bad("plan_unavailable", 409);
  if (outcome.outcome === "permanent_access") return bad("permanent_access", 409);
  if (outcome.billing_kind === "recurring" && outcome.authorization_deferred === true) {
    const queued = await db.rpc("reserve_recurring_agreement", {
      p_creator_id: creator.creatorId.toLowerCase(), p_member_address: viewer.embeddedWalletAddress,
      p_privy_user_id: viewer.userId, p_payer_address: null, p_plan_id: targetPlanId,
      p_plan_revision: targetRevision, p_subscription_id: null, p_permission_hash: null,
      p_spender_address: null, p_token_address: null, p_allowance_usdc_units: null,
      p_authorization_start: null, p_authorization_end: null,
    });
    const queuedRow = asRecord(queued.data);
    if (queued.error || !["reserved", "existing", "transitioned"].includes(String(queuedRow.outcome))) {
      return bad(String(queuedRow.outcome ?? "transition_failed"), 409);
    }
    return NextResponse.json({ ok: true, transition: { ...outcome, agreementId: queuedRow.agreement_id, state: queuedRow.state } });
  }
  return NextResponse.json({ ok: true, transition: outcome });
}

function asRecord(value: unknown) { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function bad(error: string, status = 400) { return NextResponse.json({ ok: false, error }, { status }); }
function authFailure(error: unknown) { return error instanceof PrivyAuthError ? bad(error.message, error.status) : bad("unauthorized", 401); }
