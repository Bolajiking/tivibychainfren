import test from "node:test";
import assert from "node:assert/strict";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

// Regression: ISSUE-005 — mock settlements succeeded but /api/orders stayed empty.
const mock = await loadTsModule(new URL("../src/lib/commerce-mock.ts", import.meta.url));

test("a mock physical checkout settles into an actionable seller order", () => {
  mock.resetMockCommerceForTests();
  const buyer = "0xfa9d000000000000000000000000000000000001";
  const seller = "0xadaadaadaadaadaadaadaadaadaadaadaadaadaa";
  const session = mock.createMockCheckoutSession({ productId: "physical-product", buyerAddress: buyer, offerRevision: 1, delivery: { name: "Ada", address: "1 Main", city: "Lagos", country: "Nigeria" } });
  const result = mock.settleMockCommercePayment({ txHash: "0xtx", payer: buyer, productId: "physical-product", checkoutSessionId: session.id, mockOffer: { sellerAddress: seller, name: "Hoodie", amount: 40, fulfillmentKind: "physical", imageColor: "#222222" } });
  assert.equal(result.outcome, "settled");
  const order = mock.listMockOrders([seller])[0];
  assert.equal(order.fulfillmentStatus, "pending");
  assert.equal(mock.getMockOrder(order.id, [seller]).delivery.name, "Ada");
  assert.equal(mock.updateMockOrder(order.id, [seller], "processing").fulfillmentStatus, "processing");
  assert.equal(mock.updateMockOrder(order.id, [seller], "delivered"), null, "invalid transition is rejected");
});
