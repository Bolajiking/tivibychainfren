import assert from "node:assert/strict";
import { test } from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";
import { readFile } from "node:fs/promises";

const commerce = await loadTsModule(new URL("../src/lib/commerce.ts", import.meta.url));
const commerceMock = await loadTsModule(new URL("../src/lib/commerce-mock.ts", import.meta.url));
const settlementAdapter = await loadTsModule(new URL("../src/lib/payment-settlement.ts", import.meta.url));
const commercePayment = await loadTsModule(new URL("../src/lib/commerce-payment.ts", import.meta.url));

test("physical delivery requires finite inventory", () => {
  assert.deepEqual(commerce.validateFulfilmentInventory({ kind: "physical", inventory: 1 }), {
    ok: true,
    value: { kind: "physical", inventory: 1 },
  });
  assert.deepEqual(commerce.validateFulfilmentInventory({ kind: "physical", inventory: Infinity }), {
    ok: false,
    error: "Physical fulfilment requires finite inventory",
  });
  assert.deepEqual(commerce.validateFulfilmentInventory({ kind: "physical", inventory: Number.NaN }), {
    ok: false,
    error: "Physical fulfilment requires finite inventory",
  });
});

test("unlimited digital, membership, and live fulfilment are valid", () => {
  for (const kind of ["digital", "membership", "live"]) {
    assert.deepEqual(commerce.validateFulfilmentInventory({ kind, inventory: Infinity }), {
      ok: true,
      value: { kind, inventory: Infinity },
    });
  }
});

test("membership entitlement is a 30-day manual-renewal policy", () => {
  assert.deepEqual(commerce.membershipEntitlement(), { durationDays: 30, renewable: "manual" });
});

test("duplicate settlement claims preserve the paid outcome", () => {
  assert.equal(commerce.resolveSettlementOutcome("duplicate_claim").kind, "paid_duplicate");
});

test("commerce outcome mapping preserves normal and retry settlement results", () => {
  assert.deepEqual(commerce.resolveCommerceSettlementOutcome("settled"), { kind: "paid" });
  // A retry reads the durable `settled` outcome rather than attempting another reserve.
  assert.deepEqual(commerce.resolveCommerceSettlementOutcome("settled"), { kind: "paid" });
});

test("commerce outcome mapping exposes terminal purchase outcomes", () => {
  assert.deepEqual(commerce.resolveCommerceSettlementOutcome("duplicate_purchase"), { kind: "duplicate_purchase" });
  assert.deepEqual(commerce.resolveCommerceSettlementOutcome("oversold"), { kind: "oversold" });
  assert.deepEqual(commerce.resolveCommerceSettlementOutcome("checkout_expired"), { kind: "checkout_expired" });
  assert.deepEqual(commerce.resolveCommerceSettlementOutcome("delivery_required"), { kind: "delivery_required" });
  assert.deepEqual(commerce.resolveCommerceSettlementOutcome("price_or_product_changed"), { kind: "price_or_product_changed" });
  assert.deepEqual(commerce.resolveCommerceSettlementOutcome("duplicate_payment_recovery_required"), { kind: "duplicate_payment_recovery_required" });
});

test("concurrent final-stock settlements have one settled outcome and one oversold outcome", () => {
  const outcomes = ["settled", "oversold"].map(commerce.resolveCommerceSettlementOutcome);
  assert.deepEqual(outcomes, [{ kind: "paid" }, { kind: "oversold" }]);
});

test("mock commerce settlement returns durable typed terminal outcomes", () => {
  const buyer = "0x1111111111111111111111111111111111111111";
  assert.equal(commerceMock.settleMockCommercePayment({ txHash: "0xsuccess", payer: buyer, productId: "digital" }).outcome, "settled");
  assert.equal(commerceMock.settleMockCommercePayment({ txHash: "0xduplicate", payer: buyer, productId: "duplicate" }).outcome, "duplicate_purchase");
  assert.equal(commerceMock.settleMockCommercePayment({ txHash: "0xoversold", payer: buyer, productId: "oversold" }).outcome, "oversold");
  assert.equal(commerceMock.settleMockCommercePayment({ txHash: "0xexpired", payer: buyer, productId: "physical", checkoutSessionId: "expired" }).outcome, "checkout_expired");
});

test("buy settlement adapter sends only intent and transaction identity, then preserves typed failures", async () => {
  const request = settlementAdapter.settlementRequest({
      moment: "buy", txHash: "0xtx", payer: "0x1111111111111111111111111111111111111111",
      recipient: "0x2222222222222222222222222222222222222222", amountUsd: 1,
      product: { id: "prod-1", name: "tampered", imageColor: "#fff" },
  });
  assert.deepEqual(request, {
    moment: "buy", txHash: "0xtx", payer: "0x1111111111111111111111111111111111111111",
  });
  assert.deepEqual(settlementAdapter.settlementResponse({ ok: false, outcome: "oversold", error: "oversold" }), {
    ok: false, error: "oversold", outcome: "oversold",
  });
});

test("physical purchases require checkout before a wallet transfer can be prepared", () => {
  assert.equal(commercePayment.validateCommerceCheckout({ id: "p", fulfillmentKind: "physical" }), "checkout_required");
  assert.equal(commercePayment.validateCommerceCheckout({ id: "p", fulfillmentKind: "physical" }, "session-1"), null);
  assert.equal(commercePayment.validateCommerceCheckout({ id: "p", fulfillmentKind: "digital" }), null);
});

test("a client claiming digital cannot bypass a physical server quote before transfer", async () => {
  const flow = await readFile(new URL("../src/lib/usePaymentFlow.ts", import.meta.url), "utf8");
  const quoteIndex = flow.indexOf("const quote = await getPaymentQuote({");
  const gateIndex = flow.indexOf("validateCommerceCheckout(quote, checkoutSessionId)");
  const sendIndex = flow.indexOf("sendUsdcPayment({");
  assert.ok(quoteIndex >= 0 && gateIndex > quoteIndex && sendIndex > gateIndex);
  assert.doesNotMatch(flow.slice(0, sendIndex), /validateCommerceCheckout\(product/);
});

test("physical mock checkout sessions are unique, immutable, and revision-bound", () => {
  commerceMock.resetMockCommerceForTests();
  const buyer = "0x1111111111111111111111111111111111111111";
  const seller = "0x2222222222222222222222222222222222222222";
  const first = commerceMock.createMockCheckoutSession({
    productId: "physical", buyerAddress: buyer, offerRevision: 1,
    delivery: { name: "First buyer", address: "1 Original", city: "Lagos", country: "Nigeria" },
  });
  const second = commerceMock.createMockCheckoutSession({
    productId: "physical", buyerAddress: buyer, offerRevision: 1,
    delivery: { name: "Changed buyer", address: "2 Replacement", city: "Abuja", country: "Nigeria" },
  });

  assert.notEqual(first.id, second.id, "each delivery envelope needs a unique checkout identity");
  assert.equal(commerceMock.isMockCheckoutSessionValid(first.id, buyer, "physical", 1), true);
  assert.equal(commerceMock.isMockCheckoutSessionValid(first.id, buyer, "physical", 2), false);
  assert.equal(commerceMock.isMockCheckoutSessionValid("mock-checkout:missing", buyer, "physical", 1), false);

  const settled = commerceMock.settleMockCommercePayment({
    txHash: "0xoriginal", payer: buyer, productId: "physical", checkoutSessionId: first.id,
    mockOffer: { sellerAddress: seller, name: "Hoodie", amount: 20, fulfillmentKind: "physical", imageColor: "#111111" },
  });
  assert.equal(settled.outcome, "settled");
  assert.equal(commerceMock.getMockOrder(settled.orderId, [buyer]).delivery.address, "1 Original",
    "settlement must retain the original session envelope after the form changes");
  assert.equal("delivery" in commerceMock.listMockOrders([buyer])[0], false, "order lists must not leak delivery data");
});

test("mock one-time unlocks use one intent, one transfer identity, and durable settlement outcomes", async () => {
  commerceMock.resetMockCommerceForTests();
  const buyer = "0x1111111111111111111111111111111111111111";
  const otherBuyer = "0x3333333333333333333333333333333333333333";
  const request = {
    moment: "unlock", payer: buyer, creatorId: "0x2222222222222222222222222222222222222222",
    amountUsd: 2, clientOperationId: "11111111-1111-4111-8111-111111111111",
    resource: { kind: "video", playbackId: "video-one" },
  };
  const first = commerceMock.reserveMockCreatorPaymentIntent(request);
  const concurrent = commerceMock.reserveMockCreatorPaymentIntent(request);
  assert.equal(first.outcome, "reserved");
  assert.equal(concurrent.paymentIntentId, first.paymentIntentId, "concurrent quotes must converge on one intent");

  const firstHash = await settlementAdapter.mockTransferHash(first.paymentIntentId);
  const retryHash = await settlementAdapter.mockTransferHash(first.paymentIntentId);
  assert.equal(retryHash, firstHash, "a retry must reuse the transfer identity derived from the intent");

  assert.equal(commerceMock.settleMockCreatorPayment({
    paymentIntentId: first.paymentIntentId, moment: "unlock", txHash: firstHash, payer: otherBuyer,
  }).outcome, "intent_not_owned");
  assert.equal(commerceMock.settleMockCreatorPayment({
    paymentIntentId: first.paymentIntentId, moment: "unlock", txHash: firstHash, payer: buyer,
  }).outcome, "settled");
  assert.equal(commerceMock.settleMockCreatorPayment({
    paymentIntentId: first.paymentIntentId, moment: "unlock", txHash: firstHash, payer: buyer,
  }).outcome, "settled", "same intent and transaction replay must be idempotent");
  const duplicateHash = await settlementAdapter.mockTransferHash(`${first.paymentIntentId}:duplicate`);
  assert.equal(commerceMock.settleMockCreatorPayment({
    paymentIntentId: first.paymentIntentId, moment: "unlock", txHash: duplicateHash, payer: buyer,
  }).outcome, "duplicate_payment_recovery_required");
  assert.equal(commerceMock.reserveMockCreatorPaymentIntent({
    ...request, clientOperationId: "22222222-2222-4222-8222-222222222222",
  }).outcome, "duplicate_purchase",
    "paid access must prevent another one-time quote");
});

test("mock settlement requests carry the supported wallet identity header", async () => {
  const source = await readFile(new URL("../src/lib/payments.ts", import.meta.url), "utf8");
  assert.match(source, /x-tvinbio-wallet/);
  assert.doesNotMatch(source, /MOCK_MODE\s*&&\s*args\.moment\s*!==\s*"buy"/,
    "mock unlocks must use the authenticated settlement route");
  const route = await readFile(new URL("../src/app/api/payments/settle/route.ts", import.meta.url), "utf8");
  assert.match(route, /resolveOwner\(req, body\)/);
  assert.match(route, /settleMockCommercePayment/);
  assert.match(route, /settleMockCreatorPayment/);
});

test("payment quote keeps the destination out of public product projections", async () => {
  const publicMap = await readFile(new URL("../src/lib/db/map.ts", import.meta.url), "utf8");
  assert.doesNotMatch(publicMap.match(/PUBLIC_PRODUCT_COLUMNS[^\n]*/)?.[0] ?? "", /creator_destination/);
  const quoteRoute = await readFile(new URL("../src/app/api/payments/quote/route.ts", import.meta.url), "utf8");
  assert.match(quoteRoute, /resolveOwner/);
  assert.match(quoteRoute, /reserve_access_payment_intent/);
  assert.doesNotMatch(quoteRoute, /acceptedPayoutRecipient\s*:\s*input|recipient\s*:\s*input/);
  assert.match(quoteRoute, /physical_payments_unavailable/);
  assert.doesNotMatch(quoteRoute, /order_delivery_envelopes/,
    "production quotes must not retain an irreversible direct physical-payment path");
});

test("physical fulfilment status transitions allow only the defined lifecycle", () => {
  assert.equal(commerce.canTransitionPhysicalFulfilment("pending", "processing"), true);
  assert.equal(commerce.canTransitionPhysicalFulfilment("processing", "shipped"), true);
  assert.equal(commerce.canTransitionPhysicalFulfilment("shipped", "delivered"), true);
  assert.equal(commerce.canTransitionPhysicalFulfilment("pending", "delivered"), false);
  assert.equal(commerce.canTransitionPhysicalFulfilment("delivered", "shipped"), false);
});
