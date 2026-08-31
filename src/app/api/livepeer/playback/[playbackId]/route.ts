import { NextResponse } from "next/server";
import { getPlaybackInfo } from "@/lib/livepeer/playback";
import { createPlaybackToken, playbackTokenExpiresAt } from "@/lib/livepeer/playback-token";
import {
  hasProtectedPlaybackAccess,
  playbackViewerId,
  requiresPlaybackAuthentication,
  type PlaybackSubscription,
} from "@/lib/access";
import { requirePrivyUser, PrivyAuthError } from "@/lib/auth/server";
import { config } from "@/lib/config";
import { supabaseAdmin } from "@/lib/db/client";
import type { Stream, Video } from "@/lib/types";
import { hasCommercePlaybackAccess, type CommercePlaybackEntitlement } from "@/lib/commerce-playback-access";

/**
 * Protected playback resolver. The URL parameter is TiVi's resource id, not a
 * Livepeer id. We map it server-side, verify Privy + entitlement, then issue a
 * short provider JWT. A copied manifest URL has no JWT and is rejected by
 * Livepeer's JWT playback policy.
 */
export async function GET(req: Request, ctx: { params: Promise<{ playbackId: string }> }) {
  // Keep the local prototype working without auth/provider configuration.
  if (!config.livepeer.enabled) return NextResponse.json({ state: "mock" }, { headers: noStore });

  const { playbackId } = await ctx.params;
  const modeParam = new URL(req.url).searchParams.get("mode");
  const mode = modeParam === "live" ? "live" : "vod";
  const resource = await findPlaybackResource(String(playbackId ?? ""), mode);
  if (!resource) return NextResponse.json({ state: "not_found" }, { headers: noStore });

  let viewer: Awaited<ReturnType<typeof requirePrivyUser>> | null = null;
  if (requiresPlaybackAuthentication(resource.viewMode)) {
    try {
      viewer = await requirePrivyUser(req);
    } catch (error) {
      const status = error instanceof PrivyAuthError ? error.status : 401;
      return NextResponse.json({ state: "denied", error: "playback_access_denied" }, { status, headers: noStore });
    }

    const subscriptions = await findSubscriptions(resource.creatorId, viewer.walletAddresses);
    const commerceEntitlements = await findCommerceEntitlements(viewer.walletAddresses, resource.playbackId);
    if (!hasProtectedPlaybackAccess({ resource, wallets: viewer.walletAddresses, subscriptions })
      && !hasCommercePlaybackAccess(commerceEntitlements, viewer.walletAddresses, resource.playbackId)) {
      return NextResponse.json({ state: "denied", error: "playback_access_denied" }, { status: 403, headers: noStore });
    }
  }

  const providerPlaybackId = resource.livepeerPlaybackId;
  const issuer = process.env.LIVEPEER_PLAYBACK_ISSUER ?? "";
  const privateKey = process.env.LIVEPEER_PLAYBACK_PRIVATE_KEY ?? "";
  const publicKey = process.env.LIVEPEER_PLAYBACK_PUBLIC_KEY ?? "";
  if (!providerPlaybackId || !issuer || !privateKey || !publicKey) {
    return NextResponse.json({ state: "processing" }, { status: 503, headers: noStore });
  }

  const info = await getPlaybackInfo(providerPlaybackId, { mode });
  if (info.state !== "ready") return NextResponse.json(info, { headers: noStore });
  return NextResponse.json({ ...info, token: await createPlaybackToken({ playbackId: providerPlaybackId, viewerId: playbackViewerId(viewer?.userId), issuer, privateKey, publicKey }), tokenExpiresAt: playbackTokenExpiresAt() }, { headers: noStore });
}

async function findCommerceEntitlements(walletAddresses: string[], playbackId: string): Promise<CommercePlaybackEntitlement[]> {
  const db = supabaseAdmin();
  if (!db || !walletAddresses.length || !playbackId) return [];
  const wallets = walletAddresses.map((address) => address.toLowerCase());
  const { data: entitlements, error } = await db.from("commerce_entitlements")
    .select("product_id,buyer_address,expires_at,revoked_at")
    .in("buyer_address", wallets)
    .is("revoked_at", null);
  if (error || !entitlements?.length) return [];
  const productIds = [...new Set(entitlements.map((row) => String(row.product_id)))];
  const { data: resources, error: resourceError } = await db.from("product_private_resources")
    .select("product_id,resource_reference")
    .in("product_id", productIds)
    .eq("resource_reference", playbackId);
  if (resourceError || !resources?.length) return [];
  const references = new Map(resources.map((row) => [String(row.product_id), String(row.resource_reference)]));
  return entitlements.flatMap((row) => {
    const resourceReference = references.get(String(row.product_id));
    return resourceReference ? [{
      buyerAddress: String(row.buyer_address),
      resourceReference,
      expiresAt: row.expires_at ? String(row.expires_at) : null,
      revokedAt: row.revoked_at ? String(row.revoked_at) : null,
    }] : [];
  });
}

const noStore = { "cache-control": "no-store" };
type PlaybackResource = Pick<Stream | Video, "playbackId" | "creatorId" | "viewMode" | "paidUsers" | "livepeerPlaybackId">;

async function findPlaybackResource(playbackId: string, mode: "live" | "vod"): Promise<PlaybackResource | null> {
  const db = supabaseAdmin();
  if (!db || !playbackId) return null;
  const table = mode === "live" ? "streams" : "videos";
  const { data } = await db
    .from(table)
    .select("playback_id,creator_id,view_mode,paid_users,livepeer_playback_id")
    .eq("playback_id", playbackId)
    .maybeSingle();
  if (!data) return null;
  return {
    playbackId: String(data.playback_id),
    creatorId: String(data.creator_id),
    viewMode: data.view_mode as PlaybackResource["viewMode"],
    paidUsers: Array.isArray(data.paid_users) ? data.paid_users.map(String) : [],
    livepeerPlaybackId: typeof data.livepeer_playback_id === "string" ? data.livepeer_playback_id : undefined,
  };
}

async function findSubscriptions(creatorId: string, walletAddresses: string[]): Promise<PlaybackSubscription[]> {
  const db = supabaseAdmin();
  if (!db || !walletAddresses.length) return [];
  const { data } = await db
    .from("subscriptions")
    .select("subscriber_address,expires_at")
    .eq("creator_id", creatorId.toLowerCase())
    .eq("view_mode", "monthly")
    .in("subscriber_address", walletAddresses.map((address) => address.toLowerCase()));
  return (data ?? []).map((row) => ({
    subscriberAddress: String(row.subscriber_address),
    expiresAt: row.expires_at ? String(row.expires_at) : null,
  }));
}
