import type { Product } from "@/lib/types";

/** Display-only checkout routing. The server quote remains the payment authority. */
export function needsDeliveryCheckout(product: Pick<Product, "fulfillmentKind" | "productType">): boolean {
  return resolvedFulfillmentKind(product) === "physical";
}

/** Normalizes legacy merch rows that predate the explicit fulfilment column. */
export function resolvedFulfillmentKind(product: Pick<Product, "fulfillmentKind" | "productType">): "physical" | "digital" {
  if (product.fulfillmentKind) return product.fulfillmentKind === "physical" ? "physical" : "digital";
  return product.productType === "physical" || product.productType === "merch" ? "physical" : "digital";
}

export function purchaseReceiptTitle(kind: Product["fulfillmentKind"]): string {
  return kind === "physical" ? "Order placed" : "Purchase complete";
}

export function purchaseReceiptDetail(kind: Product["fulfillmentKind"]): string {
  return kind === "physical"
    ? "Delivery details were sent securely to the creator."
    : "Your purchase is confirmed.";
}
