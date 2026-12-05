import { NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { getPlaybackInfo } from "@/lib/livepeer/playback";
import { createPlaybackToken, playbackTokenExpiresAt } from "@/lib/livepeer/playback-token";
import {
  hasProtectedPlaybackAccess,
  playbackViewerId,
  requiresPlaybackAuthentication,
  type PlaybackSubscription,
} from "@/lib/access";
import {
  choosePlaybackDecision,
  playbackAuthenticationFailureStatus,
  playbackAuthenticationMode,
  resolvePlaybackAccess,
} from "@/lib/access-resolver";
import {
  readAccessFeaturePhase,
  readPlaybackAccessSnapshot,
  recordAccessComparisonDivergence,
} from "@/lib/access-repository";
import { requirePrivyUser, PrivyAuthError } from "@/lib/auth/server";
import { config } from "@/lib/config";
import { supabaseAdmin } from "@/lib/db/client";
import type { Stream, Video } from "@/lib/types";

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

  const resourceKind = mode === "live" ? "livestream" : "vod";
  const featureState = await readAccessFeaturePhase();
  if (!featureState.available) {
    return NextResponse.json(
      { state: "processing", error: "playback_access_unavailable" },
      { status: 503, headers: noStore },
    );
  }
  const phase = featureState.phase;
  let accessSnapshot = await readPlaybackAccessSnapshot({
    creatorId: resource.creatorId,
    resourceKind,
    resourceId: resource.playbackId,
    embeddedWalletAddress: null,
  });
  let viewer: Awaited<ReturnType<typeof requirePrivyUser>> | null = null;
  const newPolicyIsPublic = accessSnapshot.dataAvailable
    && accessSnapshot.policy?.resolutionState === "active"
    && accessSnapshot.policy.policy === "public";
  const authMode = playbackAuthenticationMode({
    phase,
    legacyRequiresAuth: requiresPlaybackAuthentication(resource.viewMode),
    newPolicyIsPublic,
    hasAuthorizationHeader: req.headers.has("authorization"),
  });
  let authErrorStatus: number | null = null;
  if (authMode !== "none") {
    try {
      viewer = await requirePrivyUser(req);
    } catch (error) {
      authErrorStatus = error instanceof PrivyAuthError ? error.status : 401;
      if (authMode === "required") {
        return NextResponse.json(
          { state: "denied", error: "playback_access_denied" },
          { status: authErrorStatus, headers: noStore },
        );
      }
    }
  }

  const embeddedWalletAddress = viewer?.embeddedWalletAddress ?? null;
  if (viewer) {
    accessSnapshot = await readPlaybackAccessSnapshot({
      creatorId: resource.creatorId,
      resourceKind,
      resourceId: resource.playbackId,
      embeddedWalletAddress,
      knownPolicyLookup: accessSnapshot.policyLookup,
    });
  }
  const subscriptions = embeddedWalletAddress
    ? await findSubscriptions(resource.creatorId, embeddedWalletAddress)
    : [];
  const legacyAllowed = hasProtectedPlaybackAccess({
    resource,
    wallets: embeddedWalletAddress ? [embeddedWalletAddress] : [],
    subscriptions,
  });
  const newDecision = resolvePlaybackAccess({
    viewerWallet: embeddedWalletAddress,
    resource: {
      creatorId: resource.creatorId,
      resourceKind,
      resourceId: resource.playbackId,
    },
    policy: accessSnapshot.policy,
    channelGrants: accessSnapshot.channelGrants,
    contentEntitlements: accessSnapshot.contentEntitlements,
    dataAvailable: accessSnapshot.dataAvailable,
  });
  if (phase === "compare" && legacyAllowed !== newDecision.allowed) {
    console.info("[playback-access-compare]", {
      divergenceId: opaqueDivergenceId(resourceKind, resource.playbackId),
      legacyAllowed,
      newAllowed: newDecision.allowed,
    });
    await recordAccessComparisonDivergence({
      route: "playback",
      creatorId: resource.creatorId,
      resourceKind,
      resourceId: resource.playbackId,
      legacyAllowed,
      newAllowed: newDecision.allowed,
      newReason: newDecision.reason,
      viewerAuthenticated: viewer !== null,
    });
  }
  const deferredAuthFailureStatus = viewer
    ? null
    : playbackAuthenticationFailureStatus({ mode: authMode, authErrorStatus });
  if (deferredAuthFailureStatus !== null) {
    return NextResponse.json(
      { state: "denied", error: "playback_access_denied" },
      { status: deferredAuthFailureStatus, headers: noStore },
    );
  }
  if (!choosePlaybackDecision({ phase, legacyAllowed, newDecision })) {
    return NextResponse.json({ state: "denied", error: "playback_access_denied" }, { status: 403, headers: noStore });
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

const noStore = { "cache-control": "no-store" };
type PlaybackResource = Pick<Stream | Video, "playbackId" | "creatorId" | "viewMode" | "paidUsers" | "livepeerPlaybackId">;

async function findPlaybackResource(playbackId: string, mode: "live" | "vod"): Promise<PlaybackResource | null> {
  const db = supabaseAdmin();
  if (!db || !playbackId) return null;
  const table = mode === "live" ? "streams" : "videos";
  let query = db
    .from(table)
    .select("playback_id,creator_id,view_mode,paid_users,livepeer_playback_id")
    .eq("playback_id", playbackId);
  if (mode === "vod") query = query.eq("disabled", false);
  const { data } = await query.maybeSingle();
  if (!data) return null;
  return {
    playbackId: String(data.playback_id),
    creatorId: String(data.creator_id),
    viewMode: data.view_mode as PlaybackResource["viewMode"],
    paidUsers: Array.isArray(data.paid_users) ? data.paid_users.map(String) : [],
    livepeerPlaybackId: typeof data.livepeer_playback_id === "string" ? data.livepeer_playback_id : undefined,
  };
}

async function findSubscriptions(creatorId: string, embeddedWalletAddress: string): Promise<PlaybackSubscription[]> {
  const db = supabaseAdmin();
  if (!db || !embeddedWalletAddress) return [];
  const { data } = await db
    .from("subscriptions")
    .select("subscriber_address,expires_at")
    .eq("creator_id", creatorId.toLowerCase())
    .eq("view_mode", "monthly")
    .eq("subscriber_address", embeddedWalletAddress.toLowerCase());
  return (data ?? []).map((row) => ({
    subscriberAddress: String(row.subscriber_address),
    expiresAt: row.expires_at ? String(row.expires_at) : null,
  }));
}

function opaqueDivergenceId(resourceKind: string, resourceId: string) {
  return createHash("sha256").update(`${resourceKind}:${resourceId}`).digest("hex").slice(0, 16);
}
