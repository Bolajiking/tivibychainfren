import type { Product } from "@/lib/types";

/** Display-only checkout routing. The server quote remains the payment authority. */
export function needsDeliveryCheckout(product: Pick<Product, "fulfillmentKind" | "productType">): boolean {
  return product.fulfillmentKind === "physical" || product.productType === "physical" || product.productType === "merch";
}

export function purchaseReceiptTitle(kind: Product["fulfillmentKind"]): string {
  return kind === "physical" ? "Order placed" : "Purchase complete";
}

export function purchaseReceiptDetail(kind: Product["fulfillmentKind"]): string {
  return kind === "physical"
    ? "Delivery details were sent securely to the creator."
    : "Your purchase is confirmed.";
}
