import { canTransitionPhysicalFulfilment } from "@/lib/commerce";
import type { PhysicalFulfilmentStatus } from "@/lib/types";

export type CheckoutOffer = {
  id: string;
  status: string;
  fulfillmentKind: string;
  offerRevision: number;
};

export type OrderOwner = {
  buyerAddress: string;
  sellerAddress: string;
  fulfillmentStatus?: string | null;
};

export function canCreateCheckout(walletAddress: string | null, offer: Pick<CheckoutOffer, "status" | "fulfillmentKind">): boolean {
  return Boolean(walletAddress) && offer.status === "active" && offer.fulfillmentKind === "physical";
}

export function checkoutBinding(walletAddress: string, offer: CheckoutOffer, now = new Date()) {
  if (!canCreateCheckout(walletAddress, offer) || !Number.isSafeInteger(offer.offerRevision)) return null;
  return {
    productId: offer.id,
    buyerAddress: walletAddress.toLowerCase(),
    offerRevision: offer.offerRevision,
    expiresAt: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
  };
}

export function buyerSafeCheckoutReceipt(value: { id: string; expiresAt: string; productId: string; offerRevision: number }) {
  return { ok: true, checkoutSessionId: value.id, expiresAt: value.expiresAt, productId: value.productId, offerRevision: value.offerRevision };
}

export function canReadOrder(walletAddresses: readonly string[], order: Pick<OrderOwner, "buyerAddress" | "sellerAddress">): boolean {
  const owners = new Set(walletAddresses.map((address) => address.toLowerCase()));
  return owners.has(order.buyerAddress.toLowerCase()) || owners.has(order.sellerAddress.toLowerCase());
}

export function canUpdateFulfillment(
  walletAddresses: readonly string[],
  order: OrderOwner,
  next: PhysicalFulfilmentStatus,
): boolean {
  const isSeller = walletAddresses.some((address) => address.toLowerCase() === order.sellerAddress.toLowerCase());
  return isSeller
    && isPhysicalFulfilmentStatus(order.fulfillmentStatus)
    && canTransitionPhysicalFulfilment(order.fulfillmentStatus, next);
}

export function matchesPendingCheckoutForCleanup(
  candidate: { id: string; productId: string; buyerAddress: string; consumedAt: string | null },
  request: { id: string; productId: string; buyerAddress: string },
): boolean {
  return candidate.id === request.id
    && candidate.productId === request.productId
    && candidate.buyerAddress.toLowerCase() === request.buyerAddress.toLowerCase()
    && candidate.consumedAt === null;
}

export function isPhysicalFulfilmentStatus(value: unknown): value is PhysicalFulfilmentStatus {
  return value === "pending" || value === "processing" || value === "shipped" || value === "delivered" || value === "cancelled" || value === "returned";
}
