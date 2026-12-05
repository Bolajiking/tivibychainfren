import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  AccessFeaturePhase,
  PlaybackAccessPolicy,
  PlaybackChannelGrant,
  PlaybackContentEntitlement,
} from "@/lib/access-resolver";
import { supabaseAdmin } from "@/lib/db/client";
import type { ResourceKind } from "@/lib/types";

export interface PlaybackAccessSnapshot {
  policyLookup: PlaybackPolicyLookup;
  policy: PlaybackAccessPolicy | null;
  channelGrants: PlaybackChannelGrant[];
  contentEntitlements: PlaybackContentEntitlement[];
  dataAvailable: boolean;
}

export type AccessFeatureState =
  | { available: true; phase: AccessFeaturePhase }
  | { available: false };

export type PlaybackPolicyLookup =
  | { available: true; policy: PlaybackAccessPolicy | null }
  | { available: false };

export async function readAccessFeaturePhase(
  db: SupabaseClient | null = supabaseAdmin(),
): Promise<AccessFeatureState> {
  if (!db) return { available: false };
  const { data, error } = await db.from("access_feature_state")
    .select("phase")
    .eq("feature_key", "unified_access")
    .maybeSingle();
  if (error) return { available: false };
  if (data?.phase === "compare" || data?.phase === "new_reads" || data?.phase === "legacy_rollback_closed") {
    return { available: true, phase: data.phase };
  }
  return { available: false };
}

export async function readPlaybackAccessSnapshot(input: {
  creatorId: string;
  resourceKind: ResourceKind;
  resourceId: string;
  /** Must come from the verified Privy user's embedded wallet, never a request parameter. */
  embeddedWalletAddress: string | null;
  /** Reuse the anonymous request's policy read when canonical auth is added. */
  knownPolicyLookup?: PlaybackPolicyLookup;
  db?: SupabaseClient | null;
}): Promise<PlaybackAccessSnapshot> {
  const db = input.db === undefined ? supabaseAdmin() : input.db;
  if (!db) return unavailableSnapshot();

  const creatorId = input.creatorId.trim().toLowerCase();
  const viewer = input.embeddedWalletAddress?.trim().toLowerCase() ?? null;
  const policyLookup = input.knownPolicyLookup ?? await readPolicyLookup(
    db, creatorId, input.resourceKind, input.resourceId,
  );
  if (!policyLookup.available) return unavailableSnapshot();
  const policy = policyLookup.policy;
  if (!viewer) return { policyLookup, policy, channelGrants: [], contentEntitlements: [], dataAvailable: true };

  const [grantResult, exactEntitlementResult] = await Promise.all([
    db.from("channel_access_grants")
      .select("creator_id,member_address,grant_kind,status,starts_at,expires_at,cancelled_at")
      .eq("creator_id", creatorId)
      .eq("member_address", viewer)
      .in("status", ["active", "grace", "scheduled"]),
    db.from("content_entitlements")
      .select("creator_id,buyer_address,resource_kind,resource_id,livestream_event_id")
      .eq("creator_id", creatorId)
      .eq("buyer_address", viewer)
      .eq("resource_kind", input.resourceKind)
      .eq("resource_id", input.resourceId),
  ]);
  if (grantResult.error || exactEntitlementResult.error) return unavailableSnapshot(policyLookup);

  const exactEntitlements = (exactEntitlementResult.data ?? []).flatMap((row) => {
    const mapped = mapEntitlement(row);
    return mapped ? [mapped] : [];
  });
  const replayEntitlements = input.resourceKind === "vod"
    ? await readReplayEntitlements(db, creatorId, viewer, input.resourceId)
    : { ok: true as const, value: [] };
  if (!replayEntitlements.ok) return unavailableSnapshot(policyLookup);

  return {
    policyLookup,
    policy,
    channelGrants: (grantResult.data ?? []).flatMap((row) => {
      const mapped = mapGrant(row);
      return mapped ? [mapped] : [];
    }),
    contentEntitlements: [...exactEntitlements, ...replayEntitlements.value],
    dataAvailable: true,
  };
}

async function readPolicyLookup(
  db: SupabaseClient,
  creatorId: string,
  resourceKind: ResourceKind,
  resourceId: string,
): Promise<PlaybackPolicyLookup> {
  const result = await db.from("content_access_policies")
    .select("creator_id,resource_kind,resource_id,policy,resolution_state,livestream_event_id")
    .eq("creator_id", creatorId)
    .eq("resource_kind", resourceKind)
    .eq("resource_id", resourceId)
    .eq("is_current", true)
    .maybeSingle();
  if (result.error) return { available: false };
  return { available: true, policy: mapPolicy(result.data) };
}

async function readReplayEntitlements(
  db: SupabaseClient,
  creatorId: string,
  viewer: string,
  replayId: string,
): Promise<{ ok: true; value: PlaybackContentEntitlement[] } | { ok: false }> {
  const currentEventResult = await db.from("content_access_policies")
    .select("creator_id,resource_id,canonical_replay_id,livestream_event_id")
    .eq("creator_id", creatorId)
    .eq("resource_kind", "livestream")
    .eq("canonical_replay_id", replayId)
    .eq("is_current", true)
    .eq("resolution_state", "active");
  if (currentEventResult.error) return { ok: false };
  const currentEvents = new Map((currentEventResult.data ?? []).flatMap((row) => {
    if (typeof row.livestream_event_id !== "string") return [];
    return [[row.livestream_event_id, String(row.resource_id)] as const];
  }));
  const immutableEventIds = [...currentEvents.keys()];
  if (!immutableEventIds.length) return { ok: true, value: [] };

  const entitlementResult = await db.from("content_entitlements")
    .select("creator_id,buyer_address,resource_kind,resource_id,source_offer_revision,livestream_event_id")
    .eq("creator_id", creatorId)
    .eq("buyer_address", viewer)
    .eq("resource_kind", "livestream")
    .in("livestream_event_id", immutableEventIds);
  if (entitlementResult.error) return { ok: false };
  if (!entitlementResult.data?.length) return { ok: true, value: [] };

  const acceptedPolicyResult = await db.from("content_access_policies")
    .select("creator_id,resource_kind,resource_id,offer_revision,includes_replay,livestream_event_id")
    .eq("creator_id", creatorId)
    .eq("resource_kind", "livestream")
    .in("livestream_event_id", immutableEventIds);
  if (acceptedPolicyResult.error) return { ok: false };
  const acceptedPolicies = new Map((acceptedPolicyResult.data ?? []).flatMap((row) => {
    if (typeof row.livestream_event_id !== "string") return [];
    return [[`${row.livestream_event_id}:${String(row.offer_revision)}`, {
      resourceId: String(row.resource_id),
      includesReplay: row.includes_replay === true,
    }] as const];
  }));

  return {
    ok: true,
    value: entitlementResult.data.flatMap((row) => {
      const eventId = typeof row.livestream_event_id === "string" ? row.livestream_event_id : null;
      if (!eventId || currentEvents.get(eventId) !== String(row.resource_id)) return [];
      const acceptedPolicy = acceptedPolicies.get(`${eventId}:${String(row.source_offer_revision)}`);
      if (!acceptedPolicy?.includesReplay || acceptedPolicy.resourceId !== String(row.resource_id)) return [];
      const mapped = mapEntitlement(row);
      return mapped ? [{ ...mapped, replayIncludedAtPurchase: true, currentCanonicalReplayId: replayId, currentCanonicalReplayEventId: eventId }] : [];
    }),
  };
}

function unavailableSnapshot(policyLookup: PlaybackPolicyLookup = { available: false }): PlaybackAccessSnapshot {
  return {
    policyLookup,
    policy: policyLookup.available ? policyLookup.policy : null,
    channelGrants: [],
    contentEntitlements: [],
    dataAvailable: false,
  };
}

function mapPolicy(row: Record<string, unknown> | null): PlaybackAccessPolicy | null {
  if (!row) return null;
  if (row.resource_kind !== "livestream" && row.resource_kind !== "vod") return null;
  if (row.resolution_state !== "active" && row.resolution_state !== "legacy_only") return null;
  if (row.policy !== null && row.policy !== "public" && row.policy !== "members_only" && row.policy !== "one_time_only" && row.policy !== "members_or_one_time") return null;
  return {
    creatorId: String(row.creator_id),
    resourceKind: row.resource_kind,
    resourceId: String(row.resource_id),
    policy: row.policy,
    resolutionState: row.resolution_state,
  };
}

function mapGrant(row: Record<string, unknown>): PlaybackChannelGrant | null {
  if (row.grant_kind !== "permanent" && row.grant_kind !== "fixed_term" && row.grant_kind !== "recurring_term") return null;
  if (row.status !== "scheduled" && row.status !== "active" && row.status !== "grace" && row.status !== "expired" && row.status !== "cancelled") return null;
  return {
    creatorId: String(row.creator_id),
    memberAddress: String(row.member_address),
    grantKind: row.grant_kind,
    status: row.status,
    startsAt: String(row.starts_at),
    expiresAt: row.expires_at === null ? null : String(row.expires_at),
    cancelledAt: row.cancelled_at === null ? null : String(row.cancelled_at),
  };
}

function mapEntitlement(row: Record<string, unknown>): PlaybackContentEntitlement | null {
  if (row.resource_kind !== "livestream" && row.resource_kind !== "vod") return null;
  return {
    creatorId: String(row.creator_id),
    buyerAddress: String(row.buyer_address),
    resourceKind: row.resource_kind,
    resourceId: String(row.resource_id),
    livestreamEventId: row.livestream_event_id === null || row.livestream_event_id === undefined
      ? null
      : String(row.livestream_event_id),
  };
}

export interface AccessComparisonDivergence {
  route: "playback" | "content_policy";
  creatorId: string;
  resourceKind: ResourceKind;
  resourceId: string;
  legacyAllowed: boolean;
  newAllowed: boolean;
  newReason: string;
  viewerAuthenticated: boolean;
}

/**
 * Best-effort compare-phase telemetry. Never throws and never affects the
 * served decision; a failed write is logged and dropped.
 */
export async function recordAccessComparisonDivergence(
  divergence: AccessComparisonDivergence,
  db: SupabaseClient | null = supabaseAdmin(),
): Promise<void> {
  if (!db || divergence.legacyAllowed === divergence.newAllowed) return;
  try {
    const { error } = await db.rpc("record_access_comparison_divergence", {
      p_route: divergence.route,
      p_creator_id: divergence.creatorId,
      p_resource_kind: divergence.resourceKind,
      p_resource_id: divergence.resourceId,
      p_legacy_allowed: divergence.legacyAllowed,
      p_new_allowed: divergence.newAllowed,
      p_new_reason: divergence.newReason,
      p_viewer_authenticated: divergence.viewerAuthenticated,
    });
    if (error) console.warn("[access-compare] divergence record failed", { code: error.code });
  } catch {
    console.warn("[access-compare] divergence record failed");
  }
}
