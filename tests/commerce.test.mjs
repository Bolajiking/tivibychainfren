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

test("physical fulfilment status transitions allow only the defined lifecycle", () => {
  assert.equal(commerce.canTransitionPhysicalFulfilment("pending", "processing"), true);
  assert.equal(commerce.canTransitionPhysicalFulfilment("processing", "shipped"), true);
  assert.equal(commerce.canTransitionPhysicalFulfilment("shipped", "delivered"), true);
  assert.equal(commerce.canTransitionPhysicalFulfilment("pending", "delivered"), false);
  assert.equal(commerce.canTransitionPhysicalFulfilment("delivered", "shipped"), false);
});
