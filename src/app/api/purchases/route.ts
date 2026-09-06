import { NextResponse } from "next/server";
import { PrivyAuthError, requirePrivyUser } from "@/lib/auth/server";
import { supabaseAdmin } from "@/lib/db/client";

export const dynamic = "force-dynamic";

/** Buyer-owned library. Free follows are intentionally absent. */
export async function GET(req: Request) {
  let viewer;
  try { viewer = await requirePrivyUser(req); } catch (error) { return authFailure(error); }
  const buyer = viewer.embeddedWalletAddress;
  if (!buyer) return bad("embedded_wallet_required", 403);
  const db = supabaseAdmin();
  if (!db) return bad("server_unconfigured", 503);

  const [grants, entitlements, orders, pending] = await Promise.all([
    db.from("channel_access_grants").select("id,creator_id,source_plan_id,source_plan_revision,grant_kind,status,starts_at,expires_at,cancelled_at,created_at")
      .eq("member_address", buyer).order("created_at", { ascending: false }).limit(100),
    db.from("content_entitlements").select("id,creator_id,resource_kind,resource_id,source_offer_revision,settled_at")
      .eq("buyer_address", buyer).order("settled_at", { ascending: false }).limit(100),
    db.from("orders").select("id,product_id,amount,status,product_snapshot,offer_revision,fulfillment_status,created_at,fulfilled_at,cancelled_at")
      .eq("buyer_address", buyer).order("created_at", { ascending: false }).limit(100),
    db.from("payment_intents").select("id,subject_kind,subject_creator_id,subject_plan_id,subject_resource_kind,subject_resource_id,product_id,provisioning_state,created_at")
      .eq("payer", buyer).in("provisioning_state", ["payment_confirmed", "grant_pending"]).order("created_at", { ascending: false }).limit(50),
  ]);
  if (grants.error || entitlements.error || orders.error || pending.error) return bad("purchases_unavailable", 503);
  const productIds = [...new Set((orders.data ?? []).map((order) => String(order.product_id)))];
  const creatorIds = [...new Set([
    ...(grants.data ?? []).map((row) => String(row.creator_id)),
    ...(entitlements.data ?? []).map((row) => String(row.creator_id)),
    ...(pending.data ?? []).map((row) => String(row.subject_creator_id ?? "")),
  ].filter(Boolean))];
  const [products, creators] = await Promise.all([
    productIds.length ? db.from("products").select("id,fulfillment_kind,status").in("id", productIds) : Promise.resolve({ data: [], error: null }),
    creatorIds.length ? db.from("creators").select("creator_id,username,display_name").in("creator_id", creatorIds) : Promise.resolve({ data: [], error: null }),
  ]);
  if (products.error || creators.error) return bad("purchases_unavailable", 503);
  const productKinds = new Map((products.data ?? []).map((product) => [String(product.id), String(product.fulfillment_kind)]));
  const creatorNames = new Map((creators.data ?? []).map((creator) => [String(creator.creator_id), { username: String(creator.username), name: String(creator.display_name) }]));
  const creatorFields = (creatorId: unknown) => {
    const creator = creatorNames.get(String(creatorId));
    return creator ? { creatorUsername: creator.username, creatorName: creator.name } : {};
  };

  const items = [
    ...(grants.data ?? []).map((grant) => ({
      id: `channel:${grant.id}`, kind: "channel", state: grant.status, creatorId: grant.creator_id,
      planId: grant.source_plan_id, offerRevision: Number(grant.source_plan_revision),
      grantKind: grant.grant_kind, startsAt: grant.starts_at, expiresAt: grant.expires_at,
      cancellationRequestedAt: grant.cancelled_at, createdAt: grant.created_at,
      ...creatorFields(grant.creator_id),
    })),
    ...(entitlements.data ?? []).map((entitlement) => ({
      id: `content:${entitlement.id}`, kind: "content", state: "active", creatorId: entitlement.creator_id,
      resourceKind: entitlement.resource_kind, resourceId: entitlement.resource_id,
      offerRevision: Number(entitlement.source_offer_revision), createdAt: entitlement.settled_at,
      ...creatorFields(entitlement.creator_id),
    })),
    ...(orders.data ?? []).map((order) => {
      const kind = productKinds.get(String(order.product_id)) === "physical" ? "physical" : "digital";
      const snapshot = order.product_snapshot && typeof order.product_snapshot === "object" ? order.product_snapshot as Record<string, unknown> : {};
      return {
        id: `order:${order.id}`, orderId: order.id, kind,
        state: kind === "physical" ? order.fulfillment_status ?? order.status : order.status === "completed" ? "available" : order.status,
        productId: order.product_id, name: typeof snapshot.name === "string" ? snapshot.name : "Store purchase",
        amountUsd: Number(order.amount), offerRevision: Number(order.offer_revision), createdAt: order.created_at,
        fulfilledAt: order.fulfilled_at, cancelledAt: order.cancelled_at,
      };
    }),
    ...(pending.data ?? []).map((intent) => ({
      id: `pending:${intent.id}`,
      kind: intent.subject_kind === "channel_plan" ? "channel" : intent.subject_kind === "content_offer" ? "content" : "digital",
      state: "access_pending", creatorId: intent.subject_creator_id, planId: intent.subject_plan_id,
      resourceKind: intent.subject_resource_kind, resourceId: intent.subject_resource_id,
      productId: intent.product_id, createdAt: intent.created_at,
      ...creatorFields(intent.subject_creator_id),
    })),
  ];
  return NextResponse.json({ ok: true, items }, { headers: { "cache-control": "no-store" } });
}

function bad(error: string, status: number) { return NextResponse.json({ ok: false, error }, { status }); }
function authFailure(error: unknown) { return error instanceof PrivyAuthError ? bad(error.message, error.status) : bad("unauthorized", 401); }
