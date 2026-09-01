import { NextResponse } from "next/server";
import { MOCK_MODE } from "@/lib/config";
import { resolveOwner, authError } from "@/lib/auth/owner";
import { supabaseAdmin } from "@/lib/db/client";
import { products } from "@/lib/mock/seed";
import { isMockCheckoutSessionValid, reserveMockCreatorPaymentIntent } from "@/lib/commerce-mock";
import { normalizeAddress, isEvmAddress } from "@/lib/access";
import { asRecord } from "@/lib/input-normalizers";
import { mockPaymentIntentId } from "@/lib/payment-settlement";

type PayableMoment = "unlock" | "subscribe" | "tip" | "buy";
type Resource = { kind: "stream" | "video"; playbackId: string };

/** Creates the server-authoritative payment intent before the wallet is opened. */
export async function POST(req: Request) {
  let body: unknown;
  try { body = await req.json(); } catch { return bad("invalid_json"); }
  let owner;
  try { owner = await resolveOwner(req, body); } catch (error) { return authError(error); }
  const input = asRecord(body);
  const moment = payableMoment(input.moment);
  if (!moment) return bad("unknown_moment");

  if (MOCK_MODE) return mockQuote(moment, input, owner.walletAddress);

  const db = supabaseAdmin();
  if (!db) return NextResponse.json({ ok: false, error: "server_unconfigured" }, { status: 503 });
  const payer = normalizeAddress(owner.walletAddress);
  if (!isEvmAddress(payer)) return bad("bad_payer");

  if (moment === "buy") {
    const productId = optionalString(input.productId);
    const checkoutSessionId = optionalString(input.checkoutSessionId);
    if (!productId) return bad("bad_product");
    const result = await db.from("products").select("creator_destination,price_usdc_units,fulfillment_kind,offer_revision,status,inventory,allow_repeat_purchase").eq("id", productId).maybeSingle();
    if (result.error || !result.data || result.data.status !== "active") return bad("bad_product");
    const destination = normalizeAddress(String(result.data.creator_destination ?? ""));
    const units = Number(result.data.price_usdc_units);
    const revision = Number(result.data.offer_revision);
    if (!isEvmAddress(destination) || !positiveUnits(units) || !Number.isSafeInteger(revision)) return bad("bad_product");
    const fulfillmentKind = String(result.data.fulfillment_kind);
    // A direct wallet-to-creator transfer cannot be atomically reversed if two
    // buyers race for the final physical unit. Keep mainnet physical checkout
    // closed until inventory reservation or escrow is deployed.
    if (fulfillmentKind === "physical" && process.env.ENABLE_MAINNET_PHYSICAL_COMMERCE !== "true") {
      return bad("physical_payments_unavailable");
    }
    if (fulfillmentKind === "physical" && (!Number.isSafeInteger(result.data.inventory) || Number(result.data.inventory) <= 0)) {
      return bad("product_unavailable");
    }
    if (result.data.allow_repeat_purchase !== true) {
      const prior = await db.from("commerce_purchase_claims").select("product_id")
        .eq("product_id", productId).eq("buyer_address", payer).maybeSingle();
      if (prior.error) return NextResponse.json({ ok: false, error: "quote_failed" }, { status: 500 });
      if (prior.data) return bad("duplicate_purchase");
    }
    if (fulfillmentKind === "physical") {
      if (!checkoutSessionId) return bad("checkout_required");
      const checkout = await db.from("commerce_checkout_sessions").select("id")
        .eq("id", checkoutSessionId).eq("product_id", productId).eq("buyer_address", payer)
        .eq("offer_revision", revision)
        .is("consumed_at", null).gt("expires_at", new Date().toISOString()).maybeSingle();
      if (checkout.error || !checkout.data) return bad("checkout_required");
      const delivery = await db.from("order_delivery_envelopes").select("id")
        .eq("checkout_session_id", checkout.data.id).is("order_id", null).is("deleted_at", null).not("envelope", "is", null).maybeSingle();
      if (delivery.error || !delivery.data) return bad("checkout_required");
    }
    return insertIntent(db, {
      payer, moment, recipient: destination, units, productId, checkoutSessionId, offerRevision: revision,
    }, fulfillmentKind);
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
    const reserved = await db.rpc("reserve_one_time_unlock_intent", {
      p_payer: payer, p_resource_kind: resource.kind, p_resource_id: resource.playbackId,
    });
    if (reserved.error || !reserved.data) return NextResponse.json({ ok: false, error: "quote_failed" }, { status: 500 });
    const intent = asRecord(Array.isArray(reserved.data) ? reserved.data[0] : reserved.data);
    const outcome = optionalString(intent.outcome);
    if (outcome === "duplicate_purchase") return bad(outcome);
    const intentId = optionalString(intent.payment_intent_id);
    if (outcome !== "reserved" || !intentId
      || normalizeAddress(String(intent.recipient ?? "")) !== destination
      || Number(intent.amount_usdc_units) !== units) {
      return NextResponse.json({ ok: false, error: "quote_failed" }, { status: 500 });
    }
    return quote({ paymentIntentId: intentId, destination, amountUsd: units / 1_000_000, fulfillmentKind: "creator", offerRevision: 1 });
  }

  if (moment === "subscribe") {
    const units = Number(creator.data.subscription_price_usdc_units);
    if (!positiveUnits(units)) return bad("bad_creator");
    const existing = await db.from("subscriptions").select("expires_at")
      .eq("creator_id", creatorId).eq("subscriber_address", payer).eq("view_mode", "monthly")
      .order("expires_at", { ascending: false, nullsFirst: true }).limit(1).maybeSingle();
    if (existing.error) return NextResponse.json({ ok: false, error: "quote_failed" }, { status: 500 });
    const expiry = existing.data?.expires_at;
    if (existing.data && (expiry == null || new Date(String(expiry)).getTime() > Date.now())) return bad("duplicate_purchase");
    return insertIntent(db, { payer, moment, recipient: creatorId, units, resource });
  }

  const units = usdToUnits(input.amountUsd);
  if (!positiveUnits(units) || units < 10_000 || units > 10_000_000_000) return bad("bad_amount");
  if (resource) {
    const table = resource.kind === "video" ? "videos" : "streams";
    const row = await db.from(table).select("creator_id").eq("playback_id", resource.playbackId).maybeSingle();
    if (row.error || normalizeAddress(String(row.data?.creator_id ?? "")) !== creatorId) return bad("bad_resource");
  }
  return insertIntent(db, {
    payer, moment, recipient: creatorId, units, resource,
    message: optionalString(input.message)?.slice(0, 500), sender: optionalString(input.sender)?.slice(0, 80),
  });
}

async function insertIntent(
  db: NonNullable<ReturnType<typeof supabaseAdmin>>,
  value: {
    payer: string; moment: PayableMoment; recipient: string; units: number; resource?: Resource;
    productId?: string; checkoutSessionId?: string; offerRevision?: number; message?: string; sender?: string;
  },
  fulfillmentKind = "creator",
) {
  const result = await db.from("payment_intents").insert({
    payer: value.payer, moment: value.moment, recipient: value.recipient, amount_usdc_units: value.units,
    resource_kind: value.resource?.kind ?? null, resource_id: value.resource?.playbackId ?? null,
    product_id: value.productId ?? null, checkout_session_id: value.checkoutSessionId ?? null,
    offer_revision: value.offerRevision ?? null, message: value.message ?? null, sender: value.sender ?? null,
  }).select("id").single();
  if (result.error || !result.data?.id) return NextResponse.json({ ok: false, error: "quote_failed" }, { status: 500 });
  return quote({
    paymentIntentId: String(result.data.id), destination: value.recipient,
    amountUsd: value.units / 1_000_000, fulfillmentKind, offerRevision: value.offerRevision ?? 1,
  });
}

function mockQuote(moment: PayableMoment, input: Record<string, unknown>, walletAddress: string) {
  if (moment === "buy") {
    const productId = optionalString(input.productId);
    const product = products.find((item) => item.id === productId);
    if (!product) return bad("bad_product");
    const fulfillmentKind = product.productType === "merch" || product.productType === "physical" ? "physical" : "digital";
    const checkoutSessionId = optionalString(input.checkoutSessionId);
    if (fulfillmentKind === "physical" && !isMockCheckoutSessionValid(checkoutSessionId, walletAddress, product.id, 1)) return bad("checkout_required");
    return quote({ paymentIntentId: mockPaymentIntentId("buy", product.id, checkoutSessionId), destination: product.creatorId, amountUsd: product.price, fulfillmentKind, offerRevision: 1 });
  }
  const creatorId = normalizeAddress(String(input.creatorId ?? ""));
  const amount = Number(input.amountUsd);
  if (!isEvmAddress(creatorId) || !Number.isFinite(amount) || amount <= 0) return bad("bad_amount");
  const resource = parseResource(input.resource);
  const reserved = reserveMockCreatorPaymentIntent({
    payer: walletAddress, moment, creatorId, amountUsd: amount, ...(resource ? { resource } : {}),
  });
  if (reserved.outcome !== "reserved") return bad(reserved.outcome);
  return quote({ paymentIntentId: reserved.paymentIntentId, destination: creatorId, amountUsd: amount, fulfillmentKind: "creator", offerRevision: 1 });
}

function quote(value: { paymentIntentId: string; destination: string; amountUsd: number; fulfillmentKind: string; offerRevision: number }) {
  return NextResponse.json({ ok: true, ...value });
}
function bad(error: string) { return NextResponse.json({ ok: false, error }, { status: 400 }); }
function optionalString(value: unknown) { return typeof value === "string" && value.trim() ? value.trim() : undefined; }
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
