import { NextResponse } from "next/server";
import { resolveOwner, authError } from "@/lib/auth/owner";
import { MOCK_MODE } from "@/lib/config";
import { supabaseAdmin } from "@/lib/db/client";
import { normalizeAddress } from "@/lib/access";
import { canReadOrder } from "@/lib/commerce-routes";
import { listMockOrders } from "@/lib/commerce-mock";

/** Collection responses are deliberately receipt-only: delivery PII is never listed. */
export async function GET(req: Request) {
  let owner;
  try { owner = await resolveOwner(req); } catch (error) { return authError(error); }
  if (MOCK_MODE) return NextResponse.json({ ok: true, orders: listMockOrders(owner.walletAddresses) });
  const db = supabaseAdmin();
  if (!db) return NextResponse.json({ ok: false, error: "server_unconfigured" }, { status: 503 });
  const wallets = [...new Set(owner.walletAddresses.map(normalizeAddress).filter(Boolean))];
  if (!wallets.length) return NextResponse.json({ ok: true, orders: [] });
  const rows = await db.from("orders").select("id,product_id,buyer_address,seller_address,amount,tx_hash,status,product_snapshot,offer_revision,fulfillment_status,created_at,fulfilled_at,cancelled_at")
    .or(wallets.map((wallet) => `buyer_address.eq.${wallet},seller_address.eq.${wallet}`).join(","))
    .order("created_at", { ascending: false }).limit(100);
  if (rows.error) return NextResponse.json({ ok: false, error: "orders_failed" }, { status: 500 });
  const orders = (rows.data ?? []).filter((row) => canReadOrder(wallets, { buyerAddress: String(row.buyer_address), sellerAddress: String(row.seller_address) }))
    .map(receipt);
  return NextResponse.json({ ok: true, orders });
}

function receipt(row: Record<string, unknown>) {
  return { id: row.id, productId: row.product_id, buyerAddress: row.buyer_address, sellerAddress: row.seller_address, amount: row.amount, txHash: row.tx_hash,
    status: row.status, productSnapshot: row.product_snapshot, offerRevision: row.offer_revision, fulfillmentStatus: row.fulfillment_status,
    createdAt: row.created_at, fulfilledAt: row.fulfilled_at, cancelledAt: row.cancelled_at };
}
