import { NextResponse } from "next/server";
import { resolveOwner, authError } from "@/lib/auth/owner";
import { normalizeAddress, isEvmAddress } from "@/lib/access";
import { MOCK_MODE } from "@/lib/config";
import { supabaseAdmin } from "@/lib/db/client";
import { products } from "@/lib/mock/seed";
import { asRecord } from "@/lib/input-normalizers";
import { buyerSafeCheckoutReceipt, canCreateCheckout, checkoutBinding } from "@/lib/commerce-routes";
import { encryptOrderDelivery, orderDeliveryKeyringFromServerEnvironment } from "@/lib/order-delivery";
import { parseOrderDelivery } from "@/lib/order-delivery-schema";
import { createMockCheckoutSession } from "@/lib/commerce-mock";
import { physicalCheckoutEnabled } from "@/lib/physical-checkout";

export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try { body = asRecord(await req.json()); } catch { return bad("invalid_json"); }
  let owner;
  try { owner = await resolveOwner(req, body); } catch (error) { return authError(error); }
  const buyerAddress = normalizeAddress(owner.walletAddress);
  const productId = string(body.productId);
  const delivery = parseOrderDelivery(body.delivery);
  if (!isEvmAddress(buyerAddress) || !productId || !delivery) return bad("bad_checkout");

  if (MOCK_MODE) {
    const product = products.find((candidate) => candidate.id === productId);
    const physical = product?.productType === "physical";
    if (!product || !canCreateCheckout(buyerAddress, { status: product.status, fulfillmentKind: physical ? "physical" : "digital" })) return bad("bad_product");
    const binding = checkoutBinding(buyerAddress, { id: product.id, status: product.status, fulfillmentKind: "physical", offerRevision: 1 });
    if (!binding) return bad("bad_product");
    const session = createMockCheckoutSession({ productId: product.id, buyerAddress, offerRevision: binding.offerRevision, delivery });
    return NextResponse.json(buyerSafeCheckoutReceipt({ id: session.id, ...binding }));
  }

  // Never collect delivery PII for a checkout that production cannot quote.
  if (!physicalCheckoutEnabled(buyerAddress)) return bad("physical_payments_unavailable");
  const keyring = orderDeliveryKeyringFromServerEnvironment();
  if (!keyring) return NextResponse.json({ ok: false, error: "server_unconfigured" }, { status: 503 });
  const db = supabaseAdmin();
  if (!db) return NextResponse.json({ ok: false, error: "server_unconfigured" }, { status: 503 });
  const offer = await db.from("products").select("id,status,fulfillment_kind,offer_revision")
    .eq("id", productId).maybeSingle();
  const binding = offer.data && checkoutBinding(buyerAddress, {
    id: String(offer.data.id), status: String(offer.data.status), fulfillmentKind: String(offer.data.fulfillment_kind), offerRevision: Number(offer.data.offer_revision),
  });
  if (offer.error || !binding) return bad("bad_product");

  let encrypted;
  try { encrypted = encryptOrderDelivery(delivery, keyring); } catch { return bad("bad_delivery"); }
  const session = await db.from("commerce_checkout_sessions").insert({
    product_id: binding.productId, buyer_address: binding.buyerAddress, offer_revision: binding.offerRevision, expires_at: binding.expiresAt,
  }).select("id,expires_at,product_id,offer_revision").single();
  if (session.error || !session.data) return NextResponse.json({ ok: false, error: "checkout_failed" }, { status: 500 });
  const envelope = await db.from("order_delivery_envelopes").insert({
    checkout_session_id: session.data.id, key_version: encrypted.keyVersion, envelope: encrypted,
  });
  if (envelope.error) {
    await db.from("commerce_checkout_sessions").delete().eq("id", session.data.id).eq("product_id", binding.productId)
      .eq("buyer_address", binding.buyerAddress).is("consumed_at", null);
    return NextResponse.json({ ok: false, error: "checkout_failed" }, { status: 500 });
  }
  return NextResponse.json(buyerSafeCheckoutReceipt({
    id: String(session.data.id), expiresAt: String(session.data.expires_at), productId: String(session.data.product_id), offerRevision: Number(session.data.offer_revision),
  }));
}

function string(value: unknown) { return typeof value === "string" ? value.trim() : ""; }
function bad(error: string) { return NextResponse.json({ ok: false, error }, { status: 400 }); }
