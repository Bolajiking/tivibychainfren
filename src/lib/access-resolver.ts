import type { ChannelGrantKind, ContentAccessPolicy, ResourceKind } from "@/lib/types";

export type AccessFeaturePhase = "compare" | "new_reads" | "legacy_rollback_closed";
export type AccessDecisionReason =
  | "creator_owner"
  | "public_resource"
  | "content_entitlement"
  | "active_channel_grant"
  | "access_required"
  | "access_policy_unavailable"
  | "access_policy_mismatch"
  | "access_data_unavailable";

export type AccessDecision = { allowed: boolean; reason: AccessDecisionReason };
export type PlaybackAuthenticationMode = "none" | "optional" | "required" | "required_after_comparison";

export interface PlaybackAccessPolicy {
  creatorId: string;
  resourceKind: ResourceKind;
  resourceId: string;
  policy: ContentAccessPolicy | null;
  resolutionState: "active" | "legacy_only";
}

export interface PlaybackChannelGrant {
  creatorId: string;
  memberAddress: string;
  grantKind: ChannelGrantKind;
  status: "scheduled" | "active" | "grace" | "expired" | "cancelled";
  startsAt: string;
  expiresAt: string | null;
  cancelledAt?: string | null;
}

export interface PlaybackContentEntitlement {
  creatorId: string;
  buyerAddress: string;
  resourceKind: ResourceKind;
  resourceId: string;
  /** Joined from the immutable offer revision accepted by a livestream buyer. */
  replayIncludedAtPurchase?: boolean;
  /** Read from the event's current policy revision, so replaced replays do not remain covered. */
  currentCanonicalReplayId?: string | null;
  /** Immutable event identity copied from the accepted livestream policy revision. */
  livestreamEventId?: string | null;
  /** Immutable event identity joined from the current canonical-replay policy. */
  currentCanonicalReplayEventId?: string | null;
}

export interface PlaybackResourceIdentity {
  creatorId: string;
  resourceKind: ResourceKind;
  resourceId: string;
}

export interface PlaybackAccessInput {
  viewerWallet: string | null;
  /** Authoritative identity loaded from the playback resource table. */
  resource: PlaybackResourceIdentity;
  policy: PlaybackAccessPolicy | null;
  channelGrants: readonly PlaybackChannelGrant[];
  contentEntitlements: readonly PlaybackContentEntitlement[];
  dataAvailable?: boolean;
  now?: number;
}

const normalize = (value: string | null | undefined) => (value ?? "").trim().toLowerCase();
const sameWallet = (left: string | null | undefined, right: string | null | undefined) =>
  /^0x[0-9a-f]{40}$/.test(normalize(left)) && normalize(left) === normalize(right);

export function resolvePlaybackAccess(input: PlaybackAccessInput): AccessDecision {
  const resource = input.resource;
  const viewer = normalize(input.viewerWallet);
  if (sameWallet(viewer, resource.creatorId)) return { allowed: true, reason: "creator_owner" };

  const policy = input.policy;
  if (!policy) return { allowed: false, reason: "access_policy_unavailable" };
  if (!sameResource(policy, resource)) return { allowed: false, reason: "access_policy_mismatch" };
  if (policy.resolutionState === "active" && policy.policy === "public") {
    return { allowed: true, reason: "public_resource" };
  }
  if (input.dataAvailable === false) return { allowed: false, reason: "access_data_unavailable" };

  if (viewer && input.contentEntitlements.some((entitlement) =>
    isExactEntitlement(entitlement, resource, viewer) || isPromisedReplayEntitlement(entitlement, resource, viewer)
  )) {
    return { allowed: true, reason: "content_entitlement" };
  }

  if (
    policy.resolutionState === "active" &&
    (policy.policy === "members_only" || policy.policy === "members_or_one_time") &&
    input.channelGrants.some((grant) => isActiveChannelGrant(grant, resource.creatorId, viewer, input.now ?? Date.now()))
  ) {
    return { allowed: true, reason: "active_channel_grant" };
  }

  return { allowed: false, reason: "access_required" };
}

function isExactEntitlement(
  entitlement: PlaybackContentEntitlement,
  resource: PlaybackResourceIdentity,
  viewer: string,
) {
  return sameWallet(entitlement.buyerAddress, viewer)
    && sameWallet(entitlement.creatorId, resource.creatorId)
    && entitlement.resourceKind === resource.resourceKind
    && entitlement.resourceId === resource.resourceId;
}

function isPromisedReplayEntitlement(
  entitlement: PlaybackContentEntitlement,
  resource: PlaybackResourceIdentity,
  viewer: string,
) {
  return resource.resourceKind === "vod"
    && entitlement.resourceKind === "livestream"
    && entitlement.replayIncludedAtPurchase === true
    && typeof entitlement.livestreamEventId === "string"
    && entitlement.livestreamEventId.length > 0
    && entitlement.livestreamEventId === entitlement.currentCanonicalReplayEventId
    && entitlement.currentCanonicalReplayId === resource.resourceId
    && sameWallet(entitlement.buyerAddress, viewer)
    && sameWallet(entitlement.creatorId, resource.creatorId);
}

function sameResource(policy: PlaybackAccessPolicy, resource: PlaybackResourceIdentity) {
  return sameWallet(policy.creatorId, resource.creatorId)
    && policy.resourceKind === resource.resourceKind
    && policy.resourceId === resource.resourceId;
}

function isActiveChannelGrant(
  grant: PlaybackChannelGrant,
  creatorId: string,
  viewer: string,
  now: number,
) {
  if (!sameWallet(grant.creatorId, creatorId) || !sameWallet(grant.memberAddress, viewer)) return false;
  if (grant.status !== "active" && grant.status !== "grace") return false;
  if (grant.status === "grace" && grant.grantKind !== "recurring_term") return false;
  const startsAt = Date.parse(grant.startsAt);
  if (!Number.isFinite(startsAt) || startsAt > now) return false;
  if (grant.grantKind === "permanent") return grant.expiresAt === null;
  const expiresAt = grant.expiresAt === null ? Number.NaN : Date.parse(grant.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt > now;
}

export function choosePlaybackDecision(input: {
  phase: AccessFeaturePhase;
  legacyAllowed: boolean;
  newDecision: AccessDecision;
}): boolean {
  return input.phase === "compare" ? input.legacyAllowed : input.newDecision.allowed;
}

/** Decide whether auth can be attempted without changing the active resolver's semantics. */
export function playbackAuthenticationMode(input: {
  phase: AccessFeaturePhase;
  legacyRequiresAuth: boolean;
  newPolicyIsPublic: boolean;
  hasAuthorizationHeader: boolean;
}): PlaybackAuthenticationMode {
  if (input.phase === "compare") {
    if (input.legacyRequiresAuth) return "required_after_comparison";
    return input.hasAuthorizationHeader ? "optional" : "none";
  }
  return input.newPolicyIsPublic ? "none" : "required";
}

/** A compare-mode required-auth error is returned only after both decisions exist. */
export function playbackAuthenticationFailureStatus(input: {
  mode: PlaybackAuthenticationMode;
  authErrorStatus: number | null;
}): number | null {
  if (input.mode !== "required" && input.mode !== "required_after_comparison") return null;
  return input.authErrorStatus ?? 401;
}
