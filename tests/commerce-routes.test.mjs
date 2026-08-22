import assert from "node:assert/strict";
import { test } from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";
import { readFile } from "node:fs/promises";

const policy = await loadTsModule(new URL("../src/lib/commerce-routes.ts", import.meta.url));

const buyer = "0x1111111111111111111111111111111111111111";
const buyerAlt = "0x2222222222222222222222222222222222222222";
const creator = "0x3333333333333333333333333333333333333333";
const stranger = "0x4444444444444444444444444444444444444444";

test("checkout policy rejects an unauthenticated request", () => {
  assert.equal(policy.canCreateCheckout(null, { id: "p", status: "active", fulfillmentKind: "physical" }), false);
});

test("checkout binds its buyer and physical product for exactly thirty minutes", () => {
  const checkout = policy.checkoutBinding(buyer, { id: "p", status: "active", fulfillmentKind: "physical", offerRevision: 7 }, new Date("2026-08-22T12:00:00Z"));
  assert.deepEqual(checkout, {
    productId: "p", buyerAddress: buyer, offerRevision: 7, expiresAt: "2026-08-22T12:30:00.000Z",
  });
  assert.equal(policy.checkoutBinding(buyer, { id: "p", status: "active", fulfillmentKind: "digital", offerRevision: 7 }, new Date()), null);
});

test("buyer-safe checkout receipt never includes delivery PII", () => {
  const receipt = policy.buyerSafeCheckoutReceipt({ id: "session", expiresAt: "2026-08-22T12:30:00Z", productId: "p", offerRevision: 7, delivery: { address: "secret" } });
  assert.deepEqual(receipt, { ok: true, checkoutSessionId: "session", expiresAt: "2026-08-22T12:30:00Z", productId: "p", offerRevision: 7 });
  assert.doesNotMatch(JSON.stringify(receipt), /secret|delivery/i);
});

test("all owner wallets authorize buyer or seller order reads, including creator-as-buyer", () => {
  const order = { buyerAddress: creator, sellerAddress: creator };
  assert.equal(policy.canReadOrder([creator], order), true);
  assert.equal(policy.canReadOrder([buyerAlt, creator], { buyerAddress: buyerAlt, sellerAddress: creator }), true);
  assert.equal(policy.canReadOrder([stranger], { buyerAddress: buyer, sellerAddress: creator }), false);
});

test("only a creator seller can make an allowed fulfillment transition", () => {
  const order = { buyerAddress: buyer, sellerAddress: creator, fulfillmentStatus: "pending" };
  assert.equal(policy.canUpdateFulfillment([creator], order, "processing"), true);
  assert.equal(policy.canUpdateFulfillment([buyer], order, "processing"), false);
  assert.equal(policy.canUpdateFulfillment([creator], order, "delivered"), false);
  assert.equal(policy.canUpdateFulfillment([stranger], order, "processing"), false);
});

test("fulfillment writes compare-and-swap the authorized seller's prior state", async () => {
  const route = await readFile(new URL("../src/app/api/orders/[orderId]/route.ts", import.meta.url), "utf8");
  assert.match(route, /\.eq\("seller_address", order\.data\.seller_address\)/);
  assert.match(route, /\.eq\("fulfillment_status", order\.data\.fulfillment_status\)/);
  assert.match(route, /fulfillment_state_changed/);
});

test("failed verification cleanup is limited to the requesting buyer's matching unconsumed checkout", () => {
  assert.equal(policy.matchesPendingCheckoutForCleanup(
    { id: "session", productId: "p", buyerAddress: buyer, consumedAt: null },
    { id: "session", productId: "p", buyerAddress: buyer },
  ), true);
  for (const candidate of [
    { id: "other", productId: "p", buyerAddress: buyer, consumedAt: null },
    { id: "session", productId: "other", buyerAddress: buyer, consumedAt: null },
    { id: "session", productId: "p", buyerAddress: buyerAlt, consumedAt: null },
    { id: "session", productId: "p", buyerAddress: buyer, consumedAt: "2026-08-22T12:01:00Z" },
  ]) assert.equal(policy.matchesPendingCheckoutForCleanup(candidate, { id: "session", productId: "p", buyerAddress: buyer }), false);
});
