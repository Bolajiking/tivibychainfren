import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { verifyRecurringPermission } from "@/lib/base-spend-permissions";
import { supabaseAdmin } from "@/lib/db/client";
import { verifyUsdcTransfer } from "@/lib/payments/verify";
import { verifyLinkedRecurringPayer } from "@/lib/recurring-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface DueAgreement {
  id: string;
  creator_id: string;
  member_address: string;
  privy_user_id: string;
  payer_address: string;
  plan_id: string;
  plan_revision: number;
  accepted_amount_usdc_units: number | string;
  accepted_recipient: string;
  base_subscription_id: string;
  permission_hash: string;
  spender_address: string;
  period_days: 30 | 365;
  starts_at: string;
  authorization_end: string;
}

export async function GET(req: Request) {
  if (!cronAuthorized(req)) return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  const db = supabaseAdmin();
  if (!db) return NextResponse.json({ ok: false, error: "server_unconfigured" }, { status: 503 });
  const claimed = await db.rpc("claim_due_recurring_agreements", { p_limit: 25 });
  if (claimed.error) return NextResponse.json({ ok: false, error: "claim_failed" }, { status: 503 });
  const agreements = (Array.isArray(claimed.data) ? claimed.data : []) as DueAgreement[];
  const totals = { claimed: agreements.length, settled: 0, grace: 0, expired: 0, pending: 0, blocked: 0, cancelled: 0 };

  for (const agreement of agreements) {
    try {
      const linked = await verifyLinkedRecurringPayer({
        privyUserId: agreement.privy_user_id,
        memberAddress: agreement.member_address,
        payerAddress: agreement.payer_address,
      });
      if (!linked) {
        await failAgreement(db, agreement.id, "privy_binding_failed", totals);
        continue;
      }
      const permission = await verifyRecurringPermission({
        permissionHash: agreement.permission_hash,
        payer: agreement.payer_address,
        spender: agreement.spender_address,
        recipient: agreement.accepted_recipient,
        amountUsdcUnits: BigInt(agreement.accepted_amount_usdc_units),
        interval: agreement.period_days === 30 ? "monthly" : "annual",
        startsAt: new Date(agreement.starts_at),
        endsAt: new Date(agreement.authorization_end),
      });
      if (!permission.ok || !permission.active || permission.remainingSpend < BigInt(agreement.accepted_amount_usdc_units)) {
        await failAgreement(db, agreement.id, permission.ok && permission.revoked ? "permission_revoked" : "permission_unavailable", totals);
        continue;
      }
      const begun = await db.rpc("begin_recurring_renewal_attempt", { p_agreement_id: agreement.id });
      if (begun.error) { totals.pending += 1; continue; }
      const attempt = asRecord(begun.data);
      if (attempt.outcome === "already_charged" || attempt.outcome === "not_due") continue;
      if (attempt.outcome === "manual_reconcile") { totals.blocked += 1; continue; }
      const attemptId = String(attempt.attempt_id ?? "");
      let txHash = typeof attempt.tx_hash === "string" ? attempt.tx_hash : "";
      if (attempt.outcome === "charge") {
        const started = await db.rpc("mark_recurring_charge_started", { p_attempt_id: attemptId });
        if (started.error || started.data !== true) { totals.pending += 1; continue; }
        // From this point a provider exception is submission-ambiguous. The
        // durable `charging` state prevents a second debit until reconciled.
        const { chargeRecurringPermission } = await import("@/lib/base-spend-permissions");
        const charged = await chargeRecurringPermission({
          subscriptionId: agreement.base_subscription_id,
          payer: agreement.payer_address,
          spender: agreement.spender_address,
          recipient: agreement.accepted_recipient,
          amountUsdcUnits: BigInt(agreement.accepted_amount_usdc_units),
        });
        txHash = charged.id.toLowerCase();
        const submitted = await db.rpc("mark_recurring_charge_submitted", {
          p_attempt_id: attemptId, p_provider_charge_id: charged.id, p_tx_hash: txHash,
        });
        if (submitted.error || submitted.data !== true) { totals.pending += 1; continue; }
      }
      if (!/^0x[0-9a-f]{64}$/.test(txHash)) { totals.pending += 1; continue; }
      const evidence = await verifyUsdcTransfer({
        txHash,
        expectedSender: agreement.payer_address,
        expectedRecipient: agreement.accepted_recipient,
        expectedAmountUnits: BigInt(agreement.accepted_amount_usdc_units),
      });
      if (evidence.status === "unavailable") { totals.pending += 1; continue; }
      if (evidence.status === "invalid") {
        const failed = await db.rpc("fail_recurring_renewal", {
          p_attempt_id: attemptId, p_failure_stage: "evidence_invalid",
        });
        const outcome = asRecord(failed.data).outcome;
        if (outcome === "grace") totals.grace += 1;
        else if (outcome === "expired") totals.expired += 1;
        else totals.blocked += 1;
        continue;
      }
      const settled = await db.rpc("settle_recurring_renewal", {
        p_attempt_id: attemptId, p_tx_hash: txHash, p_confirmed_at: evidence.blockTimestamp.toISOString(),
      });
      if (!settled.error && asRecord(settled.data).outcome === "settled") totals.settled += 1;
      else totals.pending += 1;
    } catch {
      // A provider/network failure after submission is reconciled from the stored
      // attempt on the next cron run. Never initiate a second period charge here.
      totals.pending += 1;
    }
  }
  const revocations = await db.rpc("claim_pending_recurring_revocations", { p_limit: 25 });
  if (!revocations.error) {
    for (const agreement of (Array.isArray(revocations.data) ? revocations.data : []) as DueAgreement[]) {
      try {
        const permission = await verifyRecurringPermission({
          permissionHash: agreement.permission_hash,
          payer: agreement.payer_address,
          spender: agreement.spender_address,
          recipient: agreement.accepted_recipient,
          amountUsdcUnits: BigInt(agreement.accepted_amount_usdc_units),
          interval: agreement.period_days === 30 ? "monthly" : "annual",
          startsAt: new Date(agreement.starts_at),
          endsAt: new Date(agreement.authorization_end),
        });
        let revocationHash: string | null = null;
        if (permission.ok && !permission.revoked) {
          const revoked = await (await import("@/lib/base-spend-permissions")).revokeRecurringPermission({
            subscriptionId: agreement.base_subscription_id,
            payer: agreement.payer_address,
            spender: agreement.spender_address,
          });
          revocationHash = revoked.id;
        }
        if (!permission.ok) { totals.pending += 1; continue; }
        const confirmed = await db.rpc("confirm_recurring_revocation", {
          p_agreement_id: agreement.id, p_tx_hash: revocationHash,
        });
        if (!confirmed.error && asRecord(confirmed.data).outcome === "cancelled") totals.cancelled += 1;
        else totals.pending += 1;
      } catch { totals.pending += 1; }
    }
  }
  return NextResponse.json({ ok: true, ...totals });
}

async function failAgreement(db: NonNullable<ReturnType<typeof supabaseAdmin>>, agreementId: string, stage: string, totals: Record<string, number>) {
  const begun = await db.rpc("begin_recurring_renewal_attempt", { p_agreement_id: agreementId });
  const attempt = asRecord(begun.data);
  if (begun.error || attempt.outcome !== "charge") { totals.pending += 1; return; }
  const failed = await db.rpc("fail_recurring_renewal", { p_attempt_id: attempt.attempt_id, p_failure_stage: stage });
  const outcome = asRecord(failed.data).outcome;
  if (outcome === "grace") totals.grace += 1;
  else if (outcome === "expired") totals.expired += 1;
  else totals.blocked += 1;
}

function cronAuthorized(req: Request) {
  const secret = process.env.CRON_SECRET ?? "";
  const supplied = req.headers.get("authorization") ?? "";
  const expected = `Bearer ${secret}`;
  return secret.length >= 32 && supplied.length === expected.length
    && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
}
function asRecord(value: unknown) { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
