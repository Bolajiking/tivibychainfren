import type { CommerceSettlementOutcome } from "@/lib/commerce";
import { canTransitionPhysicalFulfilment } from "@/lib/commerce";
import type { PhysicalFulfilmentStatus } from "@/lib/types";
import { mockPaymentIntentId } from "@/lib/payment-settlement";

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
  mockOffer?: { sellerAddress: string; name: string; amount: number; fulfillmentKind: string; imageColor: string };
}

export interface MockCommerceSettlementResult {
  outcome: CommerceSettlementOutcome;
  orderId?: string;
  receiptRef?: string;
}

const byTransaction = new Map<string, MockCommerceSettlementResult>();
const purchases = new Set<string>();
const checkoutSessions = new Map<string, { productId: string; buyerAddress: string; offerRevision: number; delivery: Record<string, string> }>();
const orders = new Map<string, MockOrder>();
const creatorIntents = new Map<string, MockCreatorIntent>();
const creatorIntentsByOperation = new Map<string, string>();
const activeUnlockIntents = new Map<string, string>();
const grantedUnlocks = new Set<string>();
const creatorSettlementsByIntent = new Map<string, { txHash: string; result: MockCreatorSettlementResult }>();
const creatorSettlementsByTransaction = new Map<string, { paymentIntentId: string; result: MockCreatorSettlementResult }>();

type MockOrder = {
  id: string; productId: string; buyerAddress: string; sellerAddress: string; amount: number; txHash: string;
  status: "paid"; productSnapshot: { name: string; price: number; imageColor: string }; createdAt: string;
  fulfillmentStatus: PhysicalFulfilmentStatus | null; delivery?: Record<string, string>;
};

type MockCreatorIntent = {
  payer: string;
  moment: "unlock" | "subscribe" | "tip";
  accessKey?: string;
};

type MockCreatorIntentInput = {
  payer: string;
  moment: "unlock" | "subscribe" | "tip";
  creatorId: string;
  amountUsd: number;
  clientOperationId: string;
  resource?: { kind: "stream" | "video"; playbackId: string };
};

type MockCreatorSettlementResult = {
  outcome: "settled" | "duplicate_payment_recovery_required" | "intent_not_found" | "intent_not_owned" | "intent_mismatch" | "intent_already_settled";
  receiptRef?: string;
};

export function createMockCheckoutSession(input: { productId: string; buyerAddress: string; offerRevision: number; delivery: Record<string, string> }) {
  const id = `mock-checkout:${crypto.randomUUID()}`;
  checkoutSessions.set(id, { ...input, buyerAddress: input.buyerAddress.toLowerCase(), delivery: { ...input.delivery } });
  return { id };
}

export function reserveMockCreatorPaymentIntent(input: MockCreatorIntentInput) {
  const payer = input.payer.toLowerCase();
  const operationKey = `${payer}:${input.clientOperationId.toLowerCase()}`;
  const priorOperation = creatorIntentsByOperation.get(operationKey);
  if (priorOperation) return { outcome: "reserved" as const, paymentIntentId: priorOperation };
  const accessKey = input.moment === "unlock" && input.resource
    ? `${payer}:${input.resource.kind}:${input.resource.playbackId}`
    : undefined;
  if (input.moment === "unlock" && !accessKey) return { outcome: "bad_resource" as const };
  if (accessKey && grantedUnlocks.has(accessKey)) return { outcome: "duplicate_purchase" as const };
  const subject = input.moment === "unlock" && input.resource
    ? `${input.resource.kind}:${input.resource.playbackId}`
    : input.creatorId;
  const paymentIntentId = mockPaymentIntentId(input.moment, payer, subject, undefined, input.clientOperationId);
  creatorIntents.set(paymentIntentId, { payer, moment: input.moment, ...(accessKey ? { accessKey } : {}) });
  creatorIntentsByOperation.set(operationKey, paymentIntentId);
  if (accessKey) activeUnlockIntents.set(accessKey, paymentIntentId);
  return { outcome: "reserved" as const, paymentIntentId };
}

export function settleMockCreatorPayment(input: {
  paymentIntentId: string;
  moment: "unlock" | "subscribe" | "tip";
  txHash: string;
  payer: string;
}): MockCreatorSettlementResult {
  const intent = creatorIntents.get(input.paymentIntentId);
  if (!intent) return { outcome: "intent_not_found" };
  if (intent.payer !== input.payer.toLowerCase()) return { outcome: "intent_not_owned" };
  if (intent.moment !== input.moment) return { outcome: "intent_mismatch" };

  const transaction = creatorSettlementsByTransaction.get(input.txHash);
  if (transaction) {
    return transaction.paymentIntentId === input.paymentIntentId ? transaction.result : { outcome: "intent_mismatch" };
  }
  const settledIntent = creatorSettlementsByIntent.get(input.paymentIntentId);
  if (settledIntent) {
    if (settledIntent.txHash === input.txHash) return settledIntent.result;
    const result: MockCreatorSettlementResult = input.moment === "unlock"
      ? { outcome: "duplicate_payment_recovery_required", receiptRef: input.txHash }
      : { outcome: "intent_already_settled", receiptRef: input.txHash };
    creatorSettlementsByTransaction.set(input.txHash, { paymentIntentId: input.paymentIntentId, result });
    return result;
  }
  if (intent.accessKey && grantedUnlocks.has(intent.accessKey)) {
    const result: MockCreatorSettlementResult = { outcome: "duplicate_payment_recovery_required", receiptRef: input.txHash };
    creatorSettlementsByTransaction.set(input.txHash, { paymentIntentId: input.paymentIntentId, result });
    return result;
  }

  const result: MockCreatorSettlementResult = { outcome: "settled", receiptRef: input.txHash };
  creatorSettlementsByIntent.set(input.paymentIntentId, { txHash: input.txHash, result });
  creatorSettlementsByTransaction.set(input.txHash, { paymentIntentId: input.paymentIntentId, result });
  if (intent.accessKey) grantedUnlocks.add(intent.accessKey);
  return result;
}

export function settleMockCommercePayment(input: MockCommerceSettlementInput): MockCommerceSettlementResult {
  const known = byTransaction.get(input.txHash);
  if (known) return known;

  const productId = input.productId.trim();
  const buyerProduct = `${input.payer.toLowerCase()}:${productId}`;
  let outcome: CommerceSettlementOutcome;

  if (!productId || productId === "missing") outcome = "price_or_product_changed";
  else if (productId === "oversold") outcome = "oversold";
  else if (input.checkoutSessionId === "expired") outcome = "checkout_expired";
  else if (input.mockOffer?.fulfillmentKind === "physical" && !isMockCheckoutSessionValid(input.checkoutSessionId, input.payer, productId, 1)) outcome = "checkout_expired";
  else if (productId === "duplicate" || purchases.has(buyerProduct)) outcome = "duplicate_purchase";
  else outcome = "settled";

  const result: MockCommerceSettlementResult = outcome === "settled"
    ? { outcome, orderId: `mock-order-${input.txHash.slice(-12)}`, receiptRef: input.txHash }
    : { outcome };
  if (outcome === "settled") {
    purchases.add(buyerProduct);
    if (input.mockOffer) {
      const id = result.orderId!;
      const session = input.checkoutSessionId ? checkoutSessions.get(input.checkoutSessionId) : undefined;
      orders.set(id, {
        id, productId, buyerAddress: input.payer.toLowerCase(), sellerAddress: input.mockOffer.sellerAddress.toLowerCase(), amount: input.mockOffer.amount,
        txHash: input.txHash, status: "paid", productSnapshot: { name: input.mockOffer.name, price: input.mockOffer.amount, imageColor: input.mockOffer.imageColor },
        createdAt: new Date().toISOString(), fulfillmentStatus: input.mockOffer.fulfillmentKind === "physical" ? "pending" : null,
        ...(session ? { delivery: { ...session.delivery } } : {}),
      });
    }
  }
  byTransaction.set(input.txHash, result);
  return result;
}

export function isMockCheckoutSessionValid(sessionId: string | undefined, payer: string, productId: string, offerRevision: number) {
  if (!sessionId) return false;
  const stored = checkoutSessions.get(sessionId);
  return Boolean(stored && stored.productId === productId && stored.buyerAddress === payer.toLowerCase() && stored.offerRevision === offerRevision);
}

export function listMockOrders(walletAddresses: string[]) {
  const owners = new Set(walletAddresses.map((wallet) => wallet.toLowerCase()));
  return [...orders.values()].filter((order) => owners.has(order.buyerAddress) || owners.has(order.sellerAddress)).map(({ delivery: _delivery, ...order }) => ({ ...order }));
}

export function getMockOrder(orderId: string, walletAddresses: string[]) {
  const order = orders.get(orderId);
  if (!order) return null;
  const owners = new Set(walletAddresses.map((wallet) => wallet.toLowerCase()));
  if (!owners.has(order.buyerAddress) && !owners.has(order.sellerAddress)) return null;
  return { ...order, ...(order.delivery ? { delivery: { ...order.delivery } } : {}) };
}

export function updateMockOrder(orderId: string, walletAddresses: string[], next: PhysicalFulfilmentStatus) {
  const order = orders.get(orderId);
  if (!order?.fulfillmentStatus || !walletAddresses.some((wallet) => wallet.toLowerCase() === order.sellerAddress)) return null;
  if (!canTransitionPhysicalFulfilment(order.fulfillmentStatus, next)) return null;
  const updated = { ...order, fulfillmentStatus: next };
  orders.set(orderId, updated);
  return { ...updated };
}

/** Test-only reset; the route never exposes or mutates mock buyer/creator data. */
export function resetMockCommerceForTests() {
  byTransaction.clear();
  purchases.clear();
  checkoutSessions.clear();
  orders.clear();
  creatorIntents.clear();
  creatorIntentsByOperation.clear();
  activeUnlockIntents.clear();
  grantedUnlocks.clear();
  creatorSettlementsByIntent.clear();
  creatorSettlementsByTransaction.clear();
}
