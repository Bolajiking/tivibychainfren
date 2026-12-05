import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { provisionConfirmedAccessPayment, type ConfirmedAccessPayment } from "@/lib/access-payment-provisioning";
import { supabaseAdmin } from "@/lib/db/client";
import { verifyUsdcTransfer } from "@/lib/payments/verify";

export async function GET(req: Request) {
  if (!cronAuthorized(req)) return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  const db = supabaseAdmin();
  if (!db) return NextResponse.json({ ok: false, error: "server_unconfigured" }, { status: 503 });
  const claimed = await db.rpc("claim_pending_access_payments", { p_limit: 25 });
  if (claimed.error) return NextResponse.json({ ok: false, error: "claim_failed" }, { status: 503 });
  const rows = (Array.isArray(claimed.data) ? claimed.data : []) as Array<ConfirmedAccessPayment & {
    payer: string; recipient: string; amount_usdc_units: number; created_at: string;
  }>;
  let granted = 0;
  let pending = 0;
  let invalid = 0;
  for (const row of rows) {
    const evidence = await verifyUsdcTransfer({
      txHash: row.tx_hash,
      expectedSender: row.payer,
      expectedRecipient: row.recipient,
      expectedAmountUnits: BigInt(row.amount_usdc_units),
    });
    if (evidence.status === "unavailable") {
      pending += 1;
      await db.rpc("mark_access_payment_provision_failure", {
        p_payment_intent_id: row.id, p_error: "evidence_recheck_unavailable",
      });
      continue;
    }
    if (evidence.status === "invalid" || evidence.blockTimestamp < new Date(row.created_at)) {
      invalid += 1;
      await db.rpc("reject_access_payment_evidence", { p_payment_intent_id: row.id, p_error: "evidence_recheck_failed" });
      continue;
    }
    const result = await provisionConfirmedAccessPayment(db, row);
    if (result.ok) granted += 1;
    else pending += 1;
  }
  // Delivery PII retention: expired unpaid checkouts and envelopes 90 days
  // after fulfilment or cancellation. Runs on the existing daily schedule.
  const cleanup = await db.rpc("cleanup_unified_commerce_data");
  return NextResponse.json({ ok: true, claimed: rows.length, granted, pending, invalid,
    deliveryCleanup: cleanup.error ? "failed" : "ok" });
}

function cronAuthorized(req: Request) {
  const secret = process.env.CRON_SECRET ?? "";
  const supplied = req.headers.get("authorization") ?? "";
  const expected = `Bearer ${secret}`;
  if (secret.length < 32 || supplied.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
}
