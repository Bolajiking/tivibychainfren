import { matchesAny } from "@/lib/access";

export type CommercePlaybackEntitlement = {
  buyerAddress: string;
  resourceReference: string;
  expiresAt: string | null;
  revokedAt: string | null;
};

export function hasCommercePlaybackAccess(
  entitlements: CommercePlaybackEntitlement[],
  wallets: string[],
  playbackId: string,
  now = Date.now(),
): boolean {
  return entitlements.some((entitlement) =>
    entitlement.resourceReference === playbackId
    && matchesAny(wallets, entitlement.buyerAddress)
    && !entitlement.revokedAt
    && (!entitlement.expiresAt || new Date(entitlement.expiresAt).getTime() > now),
  );
}
