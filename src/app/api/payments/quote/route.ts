import { NextResponse } from "next/server";
import { MOCK_MODE } from "@/lib/config";
import { resolveOwner, authError } from "@/lib/auth/owner";
import { supabaseAdmin } from "@/lib/db/client";
import { products } from "@/lib/mock/seed";
import { isMockCheckoutSessionValid, reserveMockCommercePaymentIntent, reserveMockCreatorPaymentIntent } from "@/lib/commerce-mock";
import { normalizeAddress, isEvmAddress } from "@/lib/access";
import { asRecord } from "@/lib/input-normalizers";
import { paymentSubjectFromMoment, type PaymentSubject } from "@/lib/payment-settlement";
import { physicalCheckoutEnabled } from "@/lib/physical-checkout";

type PayableMoment = "unlock" | "subscribe" | "tip" | "buy";
type Resource = { kind: "stream" | "video"; playbackId: string };

/**
 * Creates the server-authoritative payment_intents row before the wallet opens.
 * The unified creator reservation supersedes reserve_one_time_unlock_intent.
 */
export async function POST(req: Request) {
  let body: unknown;
  try { body = await req.json(); } catch { return bad("invalid_json"); }
  let owner;
  try { owner = await resolveOwner(req, body); } catch (error) { return authError(error); }
  const input = asRecord(body);
  const moment = payableMoment(input.moment);
  if (!moment) return bad("unknown_moment");
  const clientOperationId = safeOperationId(input.clientOperationId);
  if (!clientOperationId) return bad("bad_operation_id");

  if (MOCK_MODE) return mockQuote(moment, input, owner.walletAddress, clientOperationId);

  const db = supabaseAdmin();
  if (!db) return NextResponse.json({ ok: false, error: "server_unconfigured" }, { status: 503 });
  const payer = normalizeAddress(owner.walletAddress);
  if (!isEvmAddress(payer)) return bad("bad_payer");

  let subject = paymentSubjectFromMoment(input);
  if (moment === "subscribe" && !subject) {
    const creatorId = normalizeAddress(String(input.creatorId ?? ""));
    if (!isEvmAddress(creatorId)) return bad("bad_creator");
    const plans = await db.from("channel_access_plans").select("plan_id,revision")
      .eq("creator_id", creatorId).eq("status", "active").eq("billing_kind", "one_time")
      .not("published_at", "is", null).order("revision", { ascending: false }).limit(2);
    const distinctPlanIds = [...new Set((plans.data ?? []).map((plan) => optionalString(plan.plan_id)).filter(Boolean))];
    if (distinctPlanIds.length > 1) return bad("plan_selection_required", 409);
    const planId = optionalString(plans.data?.[0]?.plan_id);
    if (plans.error || !planId) return bad("bad_plan");
    subject = { kind: "channel_plan", planId };
  }
  if (!subject) return bad(moment === "unlock" ? "bad_resource" : moment === "buy" ? "bad_product" : "bad_creator");

  // Physical quotes bind the buyer's encrypted delivery checkout and hold one
  // unit of stock in reserve_access_payment_intent. They stay closed until the
  // server switch is enabled through a separate reviewed release.
  let checkoutSessionId: string | null = null;
  if (subject.kind === "store_product") {
    const product = await db.from("products").select("fulfillment_kind").eq("id", subject.productId).maybeSingle();
    if (product.data?.fulfillment_kind === "physical") {
      if (!physicalCheckoutEnabled(payer)) return bad("physical_payments_unavailable");
      checkoutSessionId = safeUuid(input.checkoutSessionId) ?? null;
      if (!checkoutSessionId) return bad("checkout_required");
    }
  }
  const resourceId = subject.kind === "tip" ? subject.resourceId ?? null : null;
  const reserved = await db.rpc("reserve_access_payment_intent", {
    p_payer: payer,
    p_subject_kind: subject.kind,
    p_subject_id: subjectId(subject),
    p_resource_kind: subject.kind === "content_offer" || subject.kind === "tip" ? subject.resourceKind ?? null : null,
    p_resource_id: resourceId,
    p_client_operation_id: clientOperationId,
    p_tip_amount_usdc_units: subject.kind === "tip" ? usdToUnits(input.amountUsd) : null,
    p_message: subject.kind === "tip" ? optionalString(input.message)?.slice(0, 500) ?? null : null,
    p_sender: subject.kind === "tip" ? optionalString(input.sender)?.slice(0, 80) ?? null : null,
    p_checkout_session_id: checkoutSessionId,
  });
  return canonicalReservedQuote(reserved);
}

function subjectId(subject: PaymentSubject) {
  if (subject.kind === "channel_plan") return subject.planId;
  if (subject.kind === "content_offer") return subject.resourceId;
  if (subject.kind === "store_product") return subject.productId;
  return subject.creatorId;
}

function canonicalReservedQuote(reserved: { data: unknown; error: unknown }) {
  if (reserved.error || !reserved.data) return NextResponse.json({ ok: false, error: "quote_failed" }, { status: 500 });
  const intent = asRecord(Array.isArray(reserved.data) ? reserved.data[0] : reserved.data);
  const outcome = optionalString(intent.outcome);
  if (outcome !== "reserved") return bad(outcome ?? "quote_failed",
    outcome === "operation_conflict" || outcome === "offer_changed_pending"
      || outcome === "sold_out" || outcome === "checkout_expired" ? 409 : 400);
  const paymentIntentId = optionalString(intent.payment_intent_id);
  const destination = normalizeAddress(String(intent.recipient ?? ""));
  const units = Number(intent.amount_usdc_units);
  const revision = Number(intent.offer_revision);
  if (!paymentIntentId || !isEvmAddress(destination) || !positiveUnits(units) || !Number.isSafeInteger(revision)) {
    return NextResponse.json({ ok: false, error: "quote_failed" }, { status: 500 });
  }
  return quote({ paymentIntentId, destination, amountUsd: units / 1_000_000,
    fulfillmentKind: String(intent.fulfillment_kind ?? "creator"), offerRevision: revision });
}

function mockQuote(moment: PayableMoment, input: Record<string, unknown>, walletAddress: string, clientOperationId: string) {
  if (moment === "buy") {
    const productId = optionalString(input.productId);
    const product = products.find((item) => item.id === productId);
    if (!product) return bad("bad_product");
    const fulfillmentKind = product.productType === "physical" ? "physical" : "digital";
    const checkoutSessionId = optionalString(input.checkoutSessionId);
    if (fulfillmentKind === "physical" && !isMockCheckoutSessionValid(checkoutSessionId, walletAddress, product.id, 1)) return bad("checkout_required");
    const reserved = reserveMockCommercePaymentIntent({
      payer: walletAddress, productId: product.id, clientOperationId, recipient: product.creatorId,
      amountUsd: product.price, offerRevision: 1, ...(checkoutSessionId ? { checkoutSessionId } : {}),
    });
    if (reserved.outcome !== "reserved") return bad(reserved.outcome, 409);
    return quote({ paymentIntentId: reserved.paymentIntentId, destination: product.creatorId, amountUsd: product.price, fulfillmentKind, offerRevision: 1 });
  }
  const creatorId = normalizeAddress(String(input.creatorId ?? ""));
  const amount = Number(input.amountUsd);
  if (!isEvmAddress(creatorId) || !Number.isFinite(amount) || amount <= 0) return bad("bad_amount");
  const resource = parseResource(input.resource);
  const reserved = reserveMockCreatorPaymentIntent({
    payer: walletAddress, moment, creatorId, amountUsd: amount, clientOperationId, ...(resource ? { resource } : {}),
  });
  if (reserved.outcome !== "reserved") return bad(reserved.outcome);
  return quote({ paymentIntentId: reserved.paymentIntentId, destination: creatorId, amountUsd: amount, fulfillmentKind: "creator", offerRevision: 1 });
}

function quote(value: { paymentIntentId: string; destination: string; amountUsd: number; fulfillmentKind: string; offerRevision: number }) {
  return NextResponse.json({ ok: true, ...value });
}
function bad(error: string, status = 400) { return NextResponse.json({ ok: false, error }, { status }); }
function optionalString(value: unknown) { return typeof value === "string" && value.trim() ? value.trim() : undefined; }
function safeOperationId(value: unknown) {
  const operationId = optionalString(value);
  return operationId && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId)
    ? operationId.toLowerCase() : undefined;
}
function safeUuid(value: unknown) {
  const id = optionalString(value);
  return id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id.toLowerCase() : undefined;
}
function positiveUnits(value: number) { return Number.isSafeInteger(value) && value > 0; }
function usdToUnits(value: unknown) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0 || amount !== Number(amount.toFixed(6))) return 0;
  return Math.round(amount * 1_000_000);
}
function payableMoment(value: unknown): PayableMoment | null {
  return value === "unlock" || value === "subscribe" || value === "tip" || value === "buy" ? value : null;
}
function parseResource(value: unknown): Resource | undefined {
  const row = asRecord(value);
  const kind = row.kind;
  const playbackId = optionalString(row.playbackId);
  return (kind === "stream" || kind === "video") && playbackId ? { kind, playbackId } : undefined;
}
