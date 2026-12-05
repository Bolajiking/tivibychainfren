import test from "node:test";
import assert from "node:assert/strict";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

// Regression: ISSUE-003 — checkout accepted arbitrary or nested delivery data.
const delivery = await loadTsModule(new URL("../src/lib/order-delivery-schema.ts", import.meta.url));

test("delivery accepts only the bounded checkout allowlist", () => {
  assert.deepEqual(delivery.parseOrderDelivery({ name: " Ada ", address: "1 Main St", city: "Lagos", country: "Nigeria", phone: "+234 801 234 5678" }), {
    name: "Ada", address: "1 Main St", city: "Lagos", country: "Nigeria", phone: "+234 801 234 5678",
  });
  assert.equal(delivery.parseOrderDelivery({ name: "Ada", address: "1", city: "Lagos", country: "NG", secret: "no" }), null);
  assert.equal(delivery.parseOrderDelivery({ name: { nested: true }, address: "1", city: "Lagos", country: "NG" }), null);
  assert.equal(delivery.parseOrderDelivery({ name: "A".repeat(121), address: "1", city: "Lagos", country: "NG" }), null);
  assert.equal(delivery.parseOrderDelivery({ name: "Ada", address: "", city: "Lagos", country: "NG" }), null);
});

test("delivery requires a dialable phone and accepts an optional postal code", () => {
  const base = { name: "Ada", address: "1 Main St", city: "Lagos", country: "Nigeria", phone: "08012345678" };
  assert.deepEqual(delivery.parseOrderDelivery({ ...base, postalCode: " 100001 " }), { ...base, postalCode: "100001" });
  assert.deepEqual(delivery.parseOrderDelivery({ ...base, postalCode: "" }), base);
  assert.equal(delivery.parseOrderDelivery({ name: "Ada", address: "1 Main St", city: "Lagos", country: "Nigeria" }), null);
  assert.equal(delivery.parseOrderDelivery({ ...base, phone: "call me" }), null);
  assert.equal(delivery.parseOrderDelivery({ ...base, phone: "12345" }), null);
  assert.equal(delivery.parseOrderDelivery({ ...base, phone: "+1 (555) 010-0000-0000-0000" }), null);
  assert.equal(delivery.parseOrderDelivery({ ...base, postalCode: "<script>" }), null);
  assert.equal(delivery.parseOrderDelivery({ ...base, postalCode: 100001 }), null);
});
