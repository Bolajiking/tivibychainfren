import { NextResponse } from "next/server";
import { MOCK_MODE } from "@/lib/config";
import { resolveOwner, authError } from "@/lib/auth/owner";
import { supabaseAdmin } from "@/lib/db/client";
import { products } from "@/lib/mock/seed";
import { isMockCheckoutSessionValid, reserveMockCommercePaymentIntent, reserveMockCreatorPaymentIntent } from "@/lib/commerce-mock";
import { normalizeAddress, isEvmAddress } from "@/lib/access";
import { asRecord } from "@/lib/input-normalizers";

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

  if (moment === "buy") {
    const productId = optionalString(input.productId);
    if (!productId) return bad("bad_product");
    const result = await db.from("products").select("creator_destination,price_usdc_units,fulfillment_kind,offer_revision,status,allow_repeat_purchase").eq("id", productId).maybeSingle();
    if (result.error || !result.data || result.data.status !== "active") return bad("bad_product");
    const destination = normalizeAddress(String(result.data.creator_destination ?? ""));
    const units = Number(result.data.price_usdc_units);
    const revision = Number(result.data.offer_revision);
    if (!isEvmAddress(destination) || !positiveUnits(units) || !Number.isSafeInteger(revision)) return bad("bad_product");
    const fulfillmentKind = String(result.data.fulfillment_kind);
    // A direct wallet-to-creator transfer cannot be atomically reversed if two
    // buyers race for the final physical unit. Keep mainnet physical checkout
    // closed until inventory reservation or escrow is deployed.
    if (fulfillmentKind === "physical") {
      return bad("physical_payments_unavailable");
    }
    // Unified reservation supersedes reserve_nonrepeatable_commerce_intent and
    // also protects repeatable items from a lost-response double charge.
    const reserved = await db.rpc("reserve_commerce_payment_intent", {
      p_payer: payer, p_product_id: productId, p_client_operation_id: clientOperationId,
      p_recipient: destination, p_amount_usdc_units: units, p_offer_revision: revision,
    });
    return reservedQuote(reserved, { destination, units, fulfillmentKind, revision });
  }

  const creatorId = normalizeAddress(String(input.creatorId ?? ""));
  if (!isEvmAddress(creatorId)) return bad("bad_creator");
  const creator = await db.from("creators").select("creator_id,subscription_price_usdc_units").eq("creator_id", creatorId).maybeSingle();
  if (creator.error || !creator.data) return bad("bad_creator");

  const resource = parseResource(input.resource);
  if (moment === "unlock") {
    if (!resource) return bad("bad_resource");
    let videoUnavailable = false;
    let row;
    if (resource.kind === "video") {
      row = await db.from("videos").select("creator_id,one_time_price_usdc_units,paid_users,view_mode,disabled,status").eq("playback_id", resource.playbackId).maybeSingle();
      videoUnavailable = row.data?.disabled === true || row.data?.status !== "ready";
    } else {
      row = await db.from("streams").select("creator_id,one_time_price_usdc_units,paid_users,view_mode").eq("playback_id", resource.playbackId).maybeSingle();
    }
    const destination = normalizeAddress(String(row.data?.creator_id ?? ""));
    const units = Number(row.data?.one_time_price_usdc_units);
    if (row.error || videoUnavailable || row.data?.view_mode !== "one-time" || destination !== creatorId || !positiveUnits(units)) return bad("bad_resource");
    const paidUsers = Array.isArray(row.data?.paid_users) ? row.data.paid_users.map((value) => normalizeAddress(String(value))) : [];
    if (paidUsers.includes(payer)) return bad("duplicate_purchase");
    const reserved = await db.rpc("reserve_creator_payment_intent", {
      p_payer: payer, p_moment: moment, p_recipient: creatorId, p_amount_usdc_units: units,
      p_resource_kind: resource.kind, p_resource_id: resource.playbackId,
      p_message: null, p_sender: null,
      p_client_operation_id: clientOperationId,
    });
    return reservedQuote(reserved, { destination, units, fulfillmentKind: "creator", revision: 1 });
  }

  if (moment === "subscribe") {
    const units = Number(creator.data.subscription_price_usdc_units);
    if (!positiveUnits(units)) return bad("bad_creator");
    // Unified reservation supersedes reserve_subscription_intent and rejects an
    // active quote whose server price no longer matches the current offer.
    const reserved = await db.rpc("reserve_creator_payment_intent", {
      p_payer: payer, p_moment: moment, p_recipient: creatorId, p_amount_usdc_units: units,
      p_resource_kind: null, p_resource_id: null, p_message: null, p_sender: null,
      p_client_operation_id: clientOperationId,
    });
    return reservedQuote(reserved, { destination: creatorId, units, fulfillmentKind: "creator", revision: 1 });
  }

  const units = usdToUnits(input.amountUsd);
  if (!positiveUnits(units) || units < 10_000 || units > 10_000_000_000) return bad("bad_amount");
  if (resource) {
    const table = resource.kind === "video" ? "videos" : "streams";
    const row = await db.from(table).select("creator_id").eq("playback_id", resource.playbackId).maybeSingle();
    if (row.error || normalizeAddress(String(row.data?.creator_id ?? "")) !== creatorId) return bad("bad_resource");
  }
  const reserved = await db.rpc("reserve_creator_payment_intent", {
    p_payer: payer, p_moment: moment, p_recipient: creatorId, p_amount_usdc_units: units,
    p_resource_kind: resource?.kind ?? null, p_resource_id: resource?.playbackId ?? null,
    p_message: optionalString(input.message)?.slice(0, 500) ?? null,
    p_sender: optionalString(input.sender)?.slice(0, 80) ?? null,
    p_client_operation_id: clientOperationId,
  });
  return reservedQuote(reserved, { destination: creatorId, units, fulfillmentKind: "creator", revision: 1 });
}

function reservedQuote(
  reserved: { data: unknown; error: unknown },
  expected: { destination: string; units: number; fulfillmentKind: string; revision: number },
) {
  if (reserved.error || !reserved.data) return NextResponse.json({ ok: false, error: "quote_failed" }, { status: 500 });
  const intent = asRecord(Array.isArray(reserved.data) ? reserved.data[0] : reserved.data);
  const outcome = optionalString(intent.outcome);
  if (outcome === "duplicate_purchase" || outcome === "offer_changed_pending" || outcome === "operation_conflict"
    || outcome === "price_or_product_changed" || outcome === "physical_payments_unavailable") {
    return bad(outcome, outcome === "offer_changed_pending" || outcome === "operation_conflict" ? 409 : 400);
  }
  const intentId = optionalString(intent.payment_intent_id);
  if (outcome !== "reserved" || !intentId
    || normalizeAddress(String(intent.recipient ?? "")) !== expected.destination
    || Number(intent.amount_usdc_units) !== expected.units
    || Number(intent.offer_revision ?? expected.revision) !== expected.revision
    || String(intent.fulfillment_kind ?? expected.fulfillmentKind) !== expected.fulfillmentKind) {
    return NextResponse.json({ ok: false, error: "quote_failed" }, { status: 500 });
  }
  return quote({ paymentIntentId: intentId, destination: expected.destination,
    amountUsd: expected.units / 1_000_000, fulfillmentKind: expected.fulfillmentKind, offerRevision: expected.revision });
}

function mockQuote(moment: PayableMoment, input: Record<string, unknown>, walletAddress: string, clientOperationId: string) {
  if (moment === "buy") {
    const productId = optionalString(input.productId);
    const product = products.find((item) => item.id === productId);
    if (!product) return bad("bad_product");
    const fulfillmentKind = product.productType === "merch" || product.productType === "physical" ? "physical" : "digital";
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
