import { NextResponse } from "next/server";
import { PrivyAuthError, requirePrivyUser } from "@/lib/auth/server";
import { revokeRecurringPermission } from "@/lib/base-spend-permissions";
import { supabaseAdmin } from "@/lib/db/client";

export const runtime = "nodejs";

export async function POST(req: Request, { params }: { params: Promise<{ agreementId: string }> }) {
  let user;
  try { user = await requirePrivyUser(req); } catch (error) { return authFailure(error); }
  if (!user.embeddedWalletAddress) return bad("embedded_wallet_required", 403);
  const { agreementId } = await params;
  const db = supabaseAdmin();
  if (!db) return bad("server_unconfigured", 503);

  // Disable renewal durably before attempting the external onchain revocation.
  const disabled = await db.rpc("disable_recurring_agreement", {
    p_agreement_id: agreementId, p_member_address: user.embeddedWalletAddress,
  });
  if (disabled.error) return bad("cancellation_write_failed", 500);
  const row = asRecord(disabled.data);
  if (row.outcome === "agreement_not_found") return bad("agreement_not_found", 404);
  if (row.outcome === "cancelled" || row.outcome === "expired") {
    return NextResponse.json({ ok: true, state: row.outcome, paidThrough: row.paid_through ?? null });
  }
  if (typeof row.subscription_id !== "string" || typeof row.payer_address !== "string" || typeof row.spender_address !== "string") {
    return NextResponse.json({ ok: true, state: "cancellation_pending", paidThrough: row.paid_through ?? null }, { status: 202 });
  }
  try {
    const revoked = await revokeRecurringPermission({
      subscriptionId: row.subscription_id, payer: row.payer_address, spender: row.spender_address,
    });
    const confirmed = await db.rpc("confirm_recurring_revocation", { p_agreement_id: agreementId, p_tx_hash: revoked.id });
    if (confirmed.error) return NextResponse.json({ ok: true, state: "cancellation_pending", paidThrough: row.paid_through ?? null }, { status: 202 });
    return NextResponse.json({ ok: true, state: "cancelled", paidThrough: row.paid_through ?? null });
  } catch {
    return NextResponse.json({ ok: true, state: "cancellation_pending", paidThrough: row.paid_through ?? null }, { status: 202 });
  }
}

function asRecord(value: unknown) { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function bad(error: string, status = 400) { return NextResponse.json({ ok: false, error }, { status }); }
function authFailure(error: unknown) { return error instanceof PrivyAuthError ? bad(error.message, error.status) : bad("unauthorized", 401); }
