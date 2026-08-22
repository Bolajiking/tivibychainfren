export interface CommerceProductForPayment {
  id: string;
  fulfillmentKind?: string;
  productType?: string;
}

export function requiresCheckoutSession(product?: CommerceProductForPayment): boolean {
  return product?.fulfillmentKind === "physical" || product?.productType === "physical" || product?.productType === "merch";
}

export function validateCommerceCheckout(product?: CommerceProductForPayment, checkoutSessionId?: string): "checkout_required" | null {
  return requiresCheckoutSession(product) && !checkoutSessionId ? "checkout_required" : null;
}
