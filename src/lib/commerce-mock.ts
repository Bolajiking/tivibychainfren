import type { CommerceSettlementOutcome } from "@/lib/commerce";

/**
 * In-memory stand-in for the server-only commerce settlement RPC. It accepts
 * the same identity-bound fields as the route and intentionally has no client
 * product name, price, image, or recipient inputs.
 */
export interface MockCommerceSettlementInput {
  txHash: string;
  payer: string;
  productId: string;
  checkoutSessionId?: string;
}

export interface MockCommerceSettlementResult {
  outcome: CommerceSettlementOutcome;
  orderId?: string;
  receiptRef?: string;
}

const byTransaction = new Map<string, MockCommerceSettlementResult>();
const purchases = new Set<string>();

export function settleMockCommercePayment(input: MockCommerceSettlementInput): MockCommerceSettlementResult {
  const known = byTransaction.get(input.txHash);
  if (known) return known;

  const productId = input.productId.trim();
  const buyerProduct = `${input.payer.toLowerCase()}:${productId}`;
  let outcome: CommerceSettlementOutcome;

  if (!productId || productId === "missing") outcome = "price_or_product_changed";
  else if (productId === "oversold") outcome = "oversold";
  else if (input.checkoutSessionId === "expired") outcome = "checkout_expired";
  else if (productId === "physical" && !isMockCheckoutSessionValid(input.checkoutSessionId, input.payer, productId, 1)) outcome = "checkout_expired";
  else if (productId === "duplicate" || purchases.has(buyerProduct)) outcome = "duplicate_purchase";
  else outcome = "settled";

  const result: MockCommerceSettlementResult = outcome === "settled"
    ? { outcome, orderId: `mock-order-${input.txHash.slice(-12)}`, receiptRef: input.txHash }
    : { outcome };
  if (outcome === "settled") purchases.add(buyerProduct);
  byTransaction.set(input.txHash, result);
  return result;
}

export function isMockCheckoutSessionValid(sessionId: string | undefined, payer: string, productId: string, offerRevision: number) {
  return sessionId === `mock-checkout:${payer.toLowerCase()}:${productId}:${offerRevision}:delivery`;
}

/** Test-only reset; the route never exposes or mutates mock buyer/creator data. */
export function resetMockCommerceForTests() {
  byTransaction.clear();
  purchases.clear();
}
