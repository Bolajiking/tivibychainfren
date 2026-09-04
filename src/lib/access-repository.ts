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
  policy: PlaybackAccessPolicy | null;
  channelGrants: PlaybackChannelGrant[];
  contentEntitlements: PlaybackContentEntitlement[];
  dataAvailable: boolean;
}

export async function readAccessFeaturePhase(
  db: SupabaseClient | null = supabaseAdmin(),
): Promise<AccessFeaturePhase> {
  if (!db) return "new_reads";
  const { data, error } = await db.from("access_feature_state")
    .select("phase")
    .eq("feature_key", "unified_access")
    .maybeSingle();
  // An unknown phase must never silently re-enable legacy authorization after
  // cutover. The 0031 migration is deployed before this reader and seeds the
  // explicit compare phase; inability to read it therefore fails closed.
  if (error) return "new_reads";
  if (data?.phase === "compare" || data?.phase === "new_reads" || data?.phase === "legacy_rollback_closed") {
    return data.phase;
  }
  return "new_reads";
}

export async function readPlaybackAccessSnapshot(input: {
  creatorId: string;
  resourceKind: ResourceKind;
  resourceId: string;
  /** Must come from the verified Privy user's embedded wallet, never a request parameter. */
  embeddedWalletAddress: string | null;
  db?: SupabaseClient | null;
}): Promise<PlaybackAccessSnapshot> {
  const db = input.db === undefined ? supabaseAdmin() : input.db;
  if (!db) return unavailableSnapshot();

  const creatorId = input.creatorId.trim().toLowerCase();
  const viewer = input.embeddedWalletAddress?.trim().toLowerCase() ?? null;
  const policyResult = await db.from("content_access_policies")
    .select("creator_id,resource_kind,resource_id,policy,resolution_state")
    .eq("creator_id", creatorId)
    .eq("resource_kind", input.resourceKind)
    .eq("resource_id", input.resourceId)
    .eq("is_current", true)
    .maybeSingle();
  if (policyResult.error) return unavailableSnapshot();

  const policy = mapPolicy(policyResult.data);
  if (!viewer) return { policy, channelGrants: [], contentEntitlements: [], dataAvailable: true };

  const [grantResult, exactEntitlementResult] = await Promise.all([
    db.from("channel_access_grants")
      .select("creator_id,member_address,grant_kind,status,starts_at,expires_at,cancelled_at")
      .eq("creator_id", creatorId)
      .eq("member_address", viewer)
      .in("status", ["active", "grace", "scheduled"]),
    db.from("content_entitlements")
      .select("creator_id,buyer_address,resource_kind,resource_id")
      .eq("creator_id", creatorId)
      .eq("buyer_address", viewer)
      .eq("resource_kind", input.resourceKind)
      .eq("resource_id", input.resourceId),
  ]);
  if (grantResult.error || exactEntitlementResult.error) return unavailableSnapshot(policy);

  const exactEntitlements = (exactEntitlementResult.data ?? []).flatMap((row) => {
    const mapped = mapEntitlement(row);
    return mapped ? [mapped] : [];
  });
  const replayEntitlements = input.resourceKind === "vod"
    ? await readReplayEntitlements(db, creatorId, viewer, input.resourceId)
    : { ok: true as const, value: [] };
  if (!replayEntitlements.ok) return unavailableSnapshot(policy);

  return {
    policy,
    channelGrants: (grantResult.data ?? []).flatMap((row) => {
      const mapped = mapGrant(row);
      return mapped ? [mapped] : [];
    }),
    contentEntitlements: [...exactEntitlements, ...replayEntitlements.value],
    dataAvailable: true,
  };
}

async function readReplayEntitlements(
  db: SupabaseClient,
  creatorId: string,
  viewer: string,
  replayId: string,
): Promise<{ ok: true; value: PlaybackContentEntitlement[] } | { ok: false }> {
  const currentEventResult = await db.from("content_access_policies")
    .select("creator_id,resource_id,canonical_replay_id")
    .eq("creator_id", creatorId)
    .eq("resource_kind", "livestream")
    .eq("canonical_replay_id", replayId)
    .eq("is_current", true)
    .eq("resolution_state", "active");
  if (currentEventResult.error) return { ok: false };
  const eventIds = [...new Set((currentEventResult.data ?? []).map((row) => String(row.resource_id)))];
  if (!eventIds.length) return { ok: true, value: [] };

  const entitlementResult = await db.from("content_entitlements")
    .select("creator_id,buyer_address,resource_kind,resource_id,source_offer_revision")
    .eq("creator_id", creatorId)
    .eq("buyer_address", viewer)
    .eq("resource_kind", "livestream")
    .in("resource_id", eventIds);
  if (entitlementResult.error) return { ok: false };
  if (!entitlementResult.data?.length) return { ok: true, value: [] };

  const acceptedPolicyResult = await db.from("content_access_policies")
    .select("creator_id,resource_kind,resource_id,offer_revision,includes_replay")
    .eq("creator_id", creatorId)
    .eq("resource_kind", "livestream")
    .in("resource_id", eventIds);
  if (acceptedPolicyResult.error) return { ok: false };
  const acceptedPolicies = new Map((acceptedPolicyResult.data ?? []).map((row) => [
    `${String(row.resource_id)}:${String(row.offer_revision)}`,
    row.includes_replay === true,
  ]));

  return {
    ok: true,
    value: entitlementResult.data.flatMap((row) => {
      if (!acceptedPolicies.get(`${String(row.resource_id)}:${String(row.source_offer_revision)}`)) return [];
      const mapped = mapEntitlement(row);
      return mapped ? [{ ...mapped, replayIncludedAtPurchase: true, currentCanonicalReplayId: replayId }] : [];
    }),
  };
}

function unavailableSnapshot(policy: PlaybackAccessPolicy | null = null): PlaybackAccessSnapshot {
  return { policy, channelGrants: [], contentEntitlements: [], dataAvailable: false };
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
  };
}
