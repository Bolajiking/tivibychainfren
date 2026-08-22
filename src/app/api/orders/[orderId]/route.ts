import { NextResponse } from "next/server";
import { resolveOwner, authError } from "@/lib/auth/owner";
import { MOCK_MODE } from "@/lib/config";
import { supabaseAdmin } from "@/lib/db/client";
import { normalizeAddress } from "@/lib/access";
import { asRecord } from "@/lib/input-normalizers";
import { canReadOrder, canUpdateFulfillment, isPhysicalFulfilmentStatus } from "@/lib/commerce-routes";
import { decryptOrderDelivery, orderDeliveryKeyringFromServerEnvironment } from "@/lib/order-delivery";
import { getMockOrder, updateMockOrder } from "@/lib/commerce-mock";

type Context = { params: Promise<{ orderId: string }> };
const ORDER_COLUMNS = "id,product_id,buyer_address,seller_address,amount,tx_hash,status,product_snapshot,offer_revision,fulfillment_status,created_at,fulfilled_at,cancelled_at";

export async function GET(req: Request, context: Context) {
  let owner;
  try { owner = await resolveOwner(req); } catch (error) { return authError(error); }
  if (MOCK_MODE) {
    const order = getMockOrder((await context.params).orderId, owner.walletAddresses);
    if (!order) return missing();
    const { delivery, ...receipt } = order;
    return NextResponse.json({ ok: true, order: receipt, ...(delivery ? { delivery } : {}) });
  }
  const db = supabaseAdmin();
  if (!db) return unconfigured();
  const order = await db.from("orders").select(ORDER_COLUMNS).eq("id", (await context.params).orderId).maybeSingle();
  if (order.error || !order.data || !canReadOrder(owner.walletAddresses.map(normalizeAddress), { buyerAddress: String(order.data.buyer_address), sellerAddress: String(order.data.seller_address) })) return missing();
  const response: Record<string, unknown> = { ok: true, order: receipt(order.data) };
  if (order.data.fulfillment_status) {
    const keyring = orderDeliveryKeyringFromServerEnvironment();
    if (!keyring) return unconfigured();
    const delivery = await db.from("order_delivery_envelopes").select("envelope").eq("order_id", order.data.id).is("deleted_at", null).maybeSingle();
    if (delivery.error) return NextResponse.json({ ok: false, error: "orders_failed" }, { status: 500 });
    if (delivery.data?.envelope) {
      const plaintext = decryptOrderDelivery(delivery.data.envelope, keyring);
      if (!plaintext) return NextResponse.json({ ok: false, error: "delivery_unavailable" }, { status: 500 });
      response.delivery = plaintext;
    }
  }
  return NextResponse.json(response);
}

export async function PATCH(req: Request, context: Context) {
  let body: Record<string, unknown>;
  try { body = asRecord(await req.json()); } catch { return bad("invalid_json"); }
  let owner;
  try { owner = await resolveOwner(req, body); } catch (error) { return authError(error); }
  const next = body.fulfillmentStatus;
  if (!isPhysicalFulfilmentStatus(next)) return bad("bad_fulfillment_status");
  if (MOCK_MODE) {
    const order = updateMockOrder((await context.params).orderId, owner.walletAddresses, next);
    return order ? NextResponse.json({ ok: true, order }) : missing();
  }
  const db = supabaseAdmin();
  if (!db) return unconfigured();
  const order = await db.from("orders").select(ORDER_COLUMNS).eq("id", (await context.params).orderId).maybeSingle();
  if (order.error || !order.data || !canUpdateFulfillment(owner.walletAddresses.map(normalizeAddress), {
    buyerAddress: String(order.data.buyer_address), sellerAddress: String(order.data.seller_address), fulfillmentStatus: order.data.fulfillment_status,
  }, next)) return missing();
  // Compare-and-swap the transition source as well as the authorized seller.
  // A competing cancellation can therefore never be overwritten by a stale
  // pending → processing request.
  const updated = await db.from("orders").update({ fulfillment_status: next }).eq("id", order.data.id).eq("seller_address", order.data.seller_address)
    .eq("fulfillment_status", order.data.fulfillment_status)
    .select(ORDER_COLUMNS).maybeSingle();
  if (updated.error) return NextResponse.json({ ok: false, error: "orders_failed" }, { status: 500 });
  if (!updated.data) return NextResponse.json({ ok: false, error: "fulfillment_state_changed" }, { status: 409 });
  return NextResponse.json({ ok: true, order: receipt(updated.data) });
}

function receipt(row: Record<string, unknown>) {
  return { id: row.id, productId: row.product_id, buyerAddress: row.buyer_address, sellerAddress: row.seller_address, amount: row.amount, txHash: row.tx_hash,
    status: row.status, productSnapshot: row.product_snapshot, offerRevision: row.offer_revision, fulfillmentStatus: row.fulfillment_status,
    createdAt: row.created_at, fulfilledAt: row.fulfilled_at, cancelledAt: row.cancelled_at };
}
function missing() { return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 }); }
function unconfigured() { return NextResponse.json({ ok: false, error: "server_unconfigured" }, { status: 503 }); }
function bad(error: string) { return NextResponse.json({ ok: false, error }, { status: 400 }); }
