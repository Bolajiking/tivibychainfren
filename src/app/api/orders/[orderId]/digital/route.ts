import { NextResponse } from "next/server";
import { PrivyAuthError, requirePrivyUser } from "@/lib/auth/server";
import { supabaseAdmin } from "@/lib/db/client";

export async function GET(req: Request, { params }: { params: Promise<{ orderId: string }> }) {
  let viewer;
  try { viewer = await requirePrivyUser(req); } catch (error) { return authFailure(error); }
  if (!viewer.embeddedWalletAddress) return bad("embedded_wallet_required", 403);
  const db = supabaseAdmin();
  if (!db) return bad("server_unconfigured", 503);
  const order = await db.from("orders").select("id,product_id,buyer_address,status")
    .eq("id", (await params).orderId).eq("buyer_address", viewer.embeddedWalletAddress).maybeSingle();
  if (order.error || !order.data) return bad("purchase_not_found", 404);
  if (order.data.status !== "completed") return bad("purchase_not_ready", 409);
  // Authorize from the immutable purchase-time snapshot. The mutable product
  // catalog must never upgrade an old physical order into digital access.
  const entitlement = await db.from("commerce_entitlements").select("fulfillment_kind,revoked_at")
    .eq("order_id", order.data.id)
    .eq("product_id", order.data.product_id)
    .eq("buyer_address", viewer.embeddedWalletAddress)
    .maybeSingle();
  if (entitlement.error || entitlement.data?.fulfillment_kind !== "digital" || entitlement.data.revoked_at) {
    return bad("digital_resource_unavailable", 404);
  }
  const resource = await db.from("product_private_resources").select("resource_kind,resource_reference")
    .eq("product_id", order.data.product_id).maybeSingle();
  if (resource.error || !resource.data) return bad("digital_resource_unavailable", 404);
  if (resource.data.resource_kind === "external" && /^https:\/\//i.test(resource.data.resource_reference)) {
    return NextResponse.json({ ok: true, url: resource.data.resource_reference, expiresAt: null }, { headers: { "cache-control": "no-store" } });
  }
  if (resource.data.resource_kind !== "download") return bad("digital_resource_unavailable", 404);
  const signed = await db.storage.from("digital-products").createSignedUrl(resource.data.resource_reference, 300, { download: true });
  if (signed.error || !signed.data.signedUrl) return bad("digital_resource_unavailable", 503);
  return NextResponse.json({ ok: true, url: signed.data.signedUrl, expiresAt: new Date(Date.now() + 300_000).toISOString() }, { headers: { "cache-control": "no-store" } });
}

function bad(error: string, status: number) { return NextResponse.json({ ok: false, error }, { status }); }
function authFailure(error: unknown) { return error instanceof PrivyAuthError ? bad(error.message, error.status) : bad("unauthorized", 401); }
