import type {
  CommerceOutcome,
  FulfilmentKind,
  MembershipEntitlement,
  PhysicalFulfilmentStatus,
  ValidationResult,
} from "@/lib/types";

export type { CommerceOutcome, FulfilmentKind, MembershipEntitlement, PhysicalFulfilmentStatus };

export type FulfilmentInventory = {
  kind: FulfilmentKind;
  inventory: number;
};

export type SettlementClaim = "confirmed" | "duplicate_claim" | "rejected";

/** Durable values returned by settle_commerce_payment. */
export type CommerceSettlementOutcome =
  | "settled"
  | "duplicate_purchase"
  | "oversold"
  | "checkout_expired"
  | "delivery_required"
  | "price_or_product_changed"
  | "duplicate_payment_recovery_required"
  | "payment_recovery_required";

export const PHYSICAL_FULFILMENT_TRANSITIONS: Readonly<
  Record<PhysicalFulfilmentStatus, readonly PhysicalFulfilmentStatus[]>
> = {
  pending: ["processing", "cancelled"],
  processing: ["shipped", "cancelled"],
  shipped: ["delivered", "returned"],
  delivered: ["returned"],
  cancelled: [],
  returned: [],
};

export function canTransitionPhysicalFulfilment(
  from: PhysicalFulfilmentStatus,
  to: PhysicalFulfilmentStatus,
): boolean {
  return PHYSICAL_FULFILMENT_TRANSITIONS[from].includes(to);
}

export function membershipEntitlement(): MembershipEntitlement {
  return { durationDays: 30, renewable: "manual" };
}

export function validateFulfilmentInventory(
  fulfilment: FulfilmentInventory,
): ValidationResult<FulfilmentInventory> {
  if (fulfilment.kind === "physical" && !Number.isFinite(fulfilment.inventory)) {
    return { ok: false, error: "Physical fulfilment requires finite inventory" };
  }

  return { ok: true, value: fulfilment };
}

export function resolveSettlementOutcome(claim: SettlementClaim): CommerceOutcome {
  switch (claim) {
    case "confirmed":
      return { kind: "paid" };
    case "duplicate_claim":
      return { kind: "paid_duplicate" };
    case "rejected":
      return { kind: "payment_failed", reason: "rejected" };
  }
}

/**
 * Translate the database's durable commerce outcome into the client contract.
 * In particular, a transaction retry receives the stored `settled` value and
 * therefore cannot be mistaken for a new inventory reservation.
 */
export function resolveCommerceSettlementOutcome(outcome: CommerceSettlementOutcome): CommerceOutcome {
  switch (outcome) {
    case "settled":
      return { kind: "paid" };
    case "duplicate_purchase":
      return { kind: "duplicate_purchase" };
    case "oversold":
      return { kind: "oversold" };
    case "checkout_expired":
      return { kind: "checkout_expired" };
    case "delivery_required":
      return { kind: "delivery_required" };
    case "price_or_product_changed":
      return { kind: "price_or_product_changed" };
    case "duplicate_payment_recovery_required":
      return { kind: "duplicate_payment_recovery_required" };
    case "payment_recovery_required":
      return { kind: "payment_recovery_required" };
  }
}
