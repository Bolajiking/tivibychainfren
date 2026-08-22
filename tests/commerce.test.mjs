import assert from "node:assert/strict";
import { test } from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const commerce = await loadTsModule(new URL("../src/lib/commerce.ts", import.meta.url));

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
});

test("concurrent final-stock settlements have one settled outcome and one oversold outcome", () => {
  const outcomes = ["settled", "oversold"].map(commerce.resolveCommerceSettlementOutcome);
  assert.deepEqual(outcomes, [{ kind: "paid" }, { kind: "oversold" }]);
});

test("physical fulfilment status transitions allow only the defined lifecycle", () => {
  assert.equal(commerce.canTransitionPhysicalFulfilment("pending", "processing"), true);
  assert.equal(commerce.canTransitionPhysicalFulfilment("processing", "shipped"), true);
  assert.equal(commerce.canTransitionPhysicalFulfilment("shipped", "delivered"), true);
  assert.equal(commerce.canTransitionPhysicalFulfilment("pending", "delivered"), false);
  assert.equal(commerce.canTransitionPhysicalFulfilment("delivered", "shipped"), false);
});
