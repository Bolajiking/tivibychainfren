export interface CommerceOfferForPayment {
  fulfillmentKind?: string;
}

export function requiresCheckoutSession(offer?: CommerceOfferForPayment): boolean {
  return offer?.fulfillmentKind === "physical";
}

export function validateCommerceCheckout(offer?: CommerceOfferForPayment, checkoutSessionId?: string): "checkout_required" | null {
  return requiresCheckoutSession(offer) && !checkoutSessionId ? "checkout_required" : null;
}
