import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/db/client";
import { verifyUsdcTransfer } from "@/lib/payments/verify";
import { MOCK_MODE } from "@/lib/config";
import { normalizeAddress, isEvmAddress, matchesAny } from "@/lib/access";
import { resolveOwner, authError } from "@/lib/auth/owner";
import { asRecord } from "@/lib/input-normalizers";
import { settleMockCommercePayment, settleMockCreatorPayment } from "@/lib/commerce-mock";
import type { CommerceSettlementOutcome } from "@/lib/commerce";
import { parseMockPaymentIntentId } from "@/lib/payment-settlement";
import { provisionConfirmedAccessPayment } from "@/lib/access-payment-provisioning";

type PayableMoment = "unlock" | "subscribe" | "tip" | "buy";
type PaymentIntentRow = {
  id: string;
  payer: string;
  moment: string;
  recipient: string;
  amount_usdc_units: number;
  product_id: string | null;
  checkout_session_id: string | null;
  offer_revision: number | null;
  created_at: string;
  expires_at: string;
  settled_at: string | null;
  tx_hash: string | null;
  subject_kind: "channel_plan" | "content_offer" | "store_product" | "tip" | null;
  provisioning_state: "quoted" | "payment_confirmed" | "grant_pending" | "granted" | "rejected";
  paid_at: string | null;
};

/** Verifies one exact Base USDC transfer, then atomically settles its server quote. */
export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try { body = asRecord(await req.json()); } catch { return bad("invalid_json"); }
  const moment = payableMoment(body.moment);
  if (body.moment === "fund") return NextResponse.json({ ok: true });
  if (!moment) return bad("unknown_moment");

  const txHash = String(body.txHash ?? "").toLowerCase();
  const paymentIntentId = optionalString(body.paymentIntentId);
  if (!isTxHash(txHash)) return bad("bad_tx_hash");
  if (!paymentIntentId) return bad("missing_payment_intent");

  let owner;
  try { owner = await resolveOwner(req, body); } catch (error) { return authError(error); }
  const payer = normalizeAddress(owner.walletAddress);
  const claimedPayer = optionalString(body.payer);
  if (!isEvmAddress(payer)) return bad("bad_payer");
  if (claimedPayer && !matchesAny(owner.walletAddresses, claimedPayer)) return bad("payer_not_owned", 403);

  if (MOCK_MODE) return settleMockIntent(paymentIntentId, moment, txHash, payer);

  const db = supabaseAdmin();
  if (!db) return NextResponse.json({ ok: false, error: "server_unconfigured" }, { status: 503 });
  const found = await db.from("payment_intents")
    .select("id,payer,moment,recipient,amount_usdc_units,product_id,checkout_session_id,offer_revision,created_at,expires_at,settled_at,tx_hash,subject_kind,provisioning_state,paid_at")
    .eq("id", paymentIntentId).maybeSingle();
  if (found.error || !found.data) return bad("intent_not_found", 404);
  const intent = found.data as PaymentIntentRow;
  if (normalizeAddress(intent.payer) !== payer) return bad("intent_not_owned", 403);
  if (intent.moment !== moment) return bad("intent_mismatch");
  if (intent.settled_at && intent.tx_hash?.toLowerCase() !== txHash) return bad("intent_already_settled", 409);
  const recipient = normalizeAddress(intent.recipient);
  const units = Number(intent.amount_usdc_units);
  if (!isEvmAddress(recipient) || !Number.isSafeInteger(units) || units <= 0) return bad("invalid_payment_intent", 500);

  const verified = await verifyUsdcTransfer({
    txHash, expectedSender: payer, expectedRecipient: recipient, expectedAmountUnits: BigInt(units),
  });
  if (verified.status === "unavailable") {
    return NextResponse.json({ ok: false, error: "tx_verification_unavailable" }, { status: 503 });
  }
  if (verified.status === "invalid") return NextResponse.json({ ok: false, error: "tx_unverified" }, { status: 402 });
  const createdAt = new Date(intent.created_at);
  const expiresAt = new Date(intent.expires_at);
  if (!Number.isFinite(createdAt.getTime()) || !Number.isFinite(expiresAt.getTime())) return bad("invalid_payment_intent", 500);
  if (verified.blockTimestamp < createdAt) return bad("tx_before_intent", 409);
  const paidAt = verified.blockTimestamp.toISOString();

  if (intent.subject_kind) {
    const confirmed = await db.rpc("confirm_access_payment", {
      p_payment_intent_id: paymentIntentId,
      p_tx_hash: txHash,
      p_paid_at: paidAt,
    });
    if (confirmed.error) return NextResponse.json({ ok: false, error: "confirmation_failed" }, { status: 503 });
    const confirmation = asRecord(Array.isArray(confirmed.data) ? confirmed.data[0] : confirmed.data);
    const confirmationOutcome = optionalString(confirmation.outcome);
    if (confirmationOutcome !== "payment_confirmed" && confirmationOutcome !== "grant_pending"
      && confirmationOutcome !== "granted") {
      return NextResponse.json({ ok: false, error: confirmationOutcome ?? "confirmation_failed" }, { status: 409 });
    }
    const provisioned = await provisionConfirmedAccessPayment(db, {
      id: intent.id,
      subject_kind: intent.subject_kind,
      tx_hash: txHash,
      paid_at: paidAt,
    });
    if (!provisioned.ok) {
      return NextResponse.json({ ok: false, error: "grant_pending", outcome: "grant_pending", receiptRef: txHash }, { status: 202 });
    }
    return NextResponse.json({ ok: true, outcome: "settled", receiptRef: txHash,
      ...(provisioned.orderId ? { orderId: provisioned.orderId } : {}) });
  }

  if (moment === "buy") {
    const rpc = await db.rpc("settle_commerce_intent", { p_payment_intent_id: paymentIntentId, p_tx_hash: txHash, p_paid_at: paidAt });
    if (rpc.error) return NextResponse.json({ ok: false, error: "settle_failed" }, { status: 500 });
    return commerceResponse(readRpcResult(rpc.data, txHash));
  }

  const rpc = await db.rpc("settle_creator_payment", { p_payment_intent_id: paymentIntentId, p_tx_hash: txHash, p_paid_at: paidAt });
  if (rpc.error) return NextResponse.json({ ok: false, error: "settle_failed" }, { status: 500 });
  const rpcResult = asRecord(Array.isArray(rpc.data) ? rpc.data[0] : rpc.data);
  const outcome = optionalString(rpcResult.outcome) ?? "settle_failed";
  if (outcome !== "settled") {
    const recoveryReason = optionalString(rpcResult.recovery_reason);
    const recoveryStatus = optionalString(rpcResult.recovery_status);
    return NextResponse.json({ ok: false, error: outcome, outcome, receiptRef: txHash,
      ...(recoveryReason ? { recoveryReason } : {}), ...(recoveryStatus ? { recoveryStatus } : {}) }, { status: 409 });
  }
  return NextResponse.json({ ok: true, outcome: "settled", receiptRef: txHash });
}

function settleMockIntent(paymentIntentId: string, moment: PayableMoment, txHash: string, payer: string) {
  const parsed = parseMockPaymentIntentId(paymentIntentId);
  if (!parsed || parsed.moment !== moment) return bad("intent_not_found", 404);
  if (parsed.payer !== payer) return bad("intent_not_owned", 403);
  if (moment !== "buy") {
    const result = settleMockCreatorPayment({ paymentIntentId, moment, txHash, payer });
    if (result.outcome === "intent_not_found") return bad(result.outcome, 404);
    if (result.outcome === "intent_not_owned") return bad(result.outcome, 403);
    if (result.outcome === "intent_mismatch" || result.outcome === "intent_already_settled") return bad(result.outcome, 409);
    if (result.outcome === "duplicate_payment_recovery_required") {
      return commerceResponse({ outcome: result.outcome, receiptRef: result.receiptRef });
    }
    return NextResponse.json({ ok: true, outcome: "settled", receiptRef: result.receiptRef });
  }
  return commerceResponse(settleMockCommercePayment({ txHash, payer, productId: parsed.subject, checkoutSessionId: parsed.checkoutSessionId }));
}

function readRpcResult(value: unknown, receiptRef: string): { outcome: CommerceSettlementOutcome; orderId?: string; receiptRef?: string; recoveryReason?: string; recoveryStatus?: string } {
  const record = asRecord(Array.isArray(value) ? value[0] : value);
  const candidate = record.outcome;
  const outcome = isCommerceOutcome(candidate) ? candidate : "price_or_product_changed";
  const orderId = optionalString(record.order_id);
  const recoveryReason = optionalString(record.recovery_reason);
  const recoveryStatus = optionalString(record.recovery_status);
  return { outcome, ...(orderId ? { orderId } : {}), receiptRef,
    ...(recoveryReason ? { recoveryReason } : {}), ...(recoveryStatus ? { recoveryStatus } : {}) };
}

function commerceResponse(result: { outcome: CommerceSettlementOutcome; orderId?: string; receiptRef?: string; recoveryReason?: string; recoveryStatus?: string }) {
  const ok = result.outcome === "settled";
  return NextResponse.json({
    ok, outcome: result.outcome,
    ...(result.orderId ? { orderId: result.orderId } : {}),
    ...(result.receiptRef ? { receiptRef: result.receiptRef } : {}),
    ...(result.recoveryReason ? { recoveryReason: result.recoveryReason } : {}),
    ...(result.recoveryStatus ? { recoveryStatus: result.recoveryStatus } : {}),
    ...(!ok ? { error: result.outcome } : {}),
  }, { status: ok ? 200 : 409 });
}

function isCommerceOutcome(value: unknown): value is CommerceSettlementOutcome {
  return value === "settled" || value === "duplicate_purchase" || value === "oversold"
    || value === "checkout_expired" || value === "delivery_required" || value === "price_or_product_changed"
    || value === "duplicate_payment_recovery_required" || value === "payment_recovery_required";
}
function payableMoment(value: unknown): PayableMoment | null {
  return value === "unlock" || value === "subscribe" || value === "tip" || value === "buy" ? value : null;
}
function optionalString(value: unknown) { return typeof value === "string" && value.trim() ? value.trim() : undefined; }
function isTxHash(value: string) { return /^0x[a-f0-9]{64}$/.test(value); }
function bad(error: string, status = 400) { return NextResponse.json({ ok: false, error }, { status }); }
