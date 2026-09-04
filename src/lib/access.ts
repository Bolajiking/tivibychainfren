import type { Stream, Video } from "@/lib/types";

export {
  choosePlaybackDecision,
  playbackAuthenticationFailureStatus,
  playbackAuthenticationMode,
  resolvePlaybackAccess,
} from "@/lib/access-resolver";
export type {
  AccessDecision,
  AccessDecisionReason,
  AccessFeaturePhase,
  PlaybackAuthenticationMode,
} from "@/lib/access-resolver";

/** Normalize an EVM address to the canonical lowercase ownership key. */
export const normalizeAddress = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();
export const isEvmAddress = (v: string) => /^0x[a-fA-F0-9]{40}$/.test(v.trim());
const sameAddress = (a?: string, b?: string) =>
  !!a && !!b && normalizeAddress(a) === normalizeAddress(b);
export const matchesAny = (list: string[], candidate?: string) =>
  !!candidate && list.some((a) => sameAddress(a, candidate));

/** Free media may receive a short guest JWT; paid media requires Privy. */
export const requiresPlaybackAuthentication = (viewMode: Stream["viewMode"] | Video["viewMode"]) =>
  viewMode !== "free";

/** Avoid collecting a synthetic identity for frictionless public playback. */
export const playbackViewerId = (authenticatedViewerId?: string) => authenticatedViewerId || "guest";

// ── The access decision ────────────────────────────────────────────
// Access if ANY: is creator ∨ in paidUsers[] ∨ valid subscription.
export function hasAccess(opts: {
  resource: Pick<Stream | Video, "creatorId" | "viewMode" | "paidUsers" | "playbackId">;
  wallets: string[];
}): boolean {
  const { resource, wallets } = opts;
  if (resource.viewMode === "free") return true;
  if (matchesAny([resource.creatorId], wallets[0]) || matchesAny(wallets, resource.creatorId)) return true;
  if (resource.paidUsers.some((p) => matchesAny(wallets, p))) return true;
  return false;
}

/** A server-side subscription record used for protected playback decisions. */
export type PlaybackSubscription = {
  subscriberAddress: string;
  /** null is a permanent one-time entitlement. */
  expiresAt: string | null;
};

/**
 * Authoritative playback decision. Client-side lock state is deliberately not
 * an input: only the Privy-verified wallet list and server-read entitlements
 * can mint a provider token.
 */
export function hasProtectedPlaybackAccess(opts: {
  resource: Pick<Stream | Video, "creatorId" | "viewMode" | "paidUsers" | "playbackId">;
  wallets: string[];
  subscriptions: PlaybackSubscription[];
  now?: number;
}): boolean {
  const { resource, wallets, subscriptions, now = Date.now() } = opts;
  if (matchesAny(wallets, resource.creatorId)) return true;
  if (resource.viewMode === "free") return true;
  // `paid_users` is a denormalised one-time-unlock list. Never let it bypass
  // an expired monthly entitlement while the nightly pruning job is delayed.
  if (resource.viewMode === "one-time" && resource.paidUsers.some((address) => matchesAny(wallets, address))) return true;
  return subscriptions.some((subscription) =>
    matchesAny(wallets, subscription.subscriberAddress) &&
    (!subscription.expiresAt || new Date(subscription.expiresAt).getTime() > now),
  );
}
