import test from "node:test";
import assert from "node:assert/strict";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

// Regression: ISSUE-003 — checkout accepted arbitrary or nested delivery data.
const delivery = await loadTsModule(new URL("../src/lib/order-delivery-schema.ts", import.meta.url));

test("delivery accepts only the bounded checkout allowlist", () => {
  assert.deepEqual(delivery.parseOrderDelivery({ name: " Ada ", address: "1 Main St", city: "Lagos", country: "Nigeria" }), {
    name: "Ada", address: "1 Main St", city: "Lagos", country: "Nigeria",
  });
  assert.equal(delivery.parseOrderDelivery({ name: "Ada", address: "1", city: "Lagos", country: "NG", secret: "no" }), null);
  assert.equal(delivery.parseOrderDelivery({ name: { nested: true }, address: "1", city: "Lagos", country: "NG" }), null);
  assert.equal(delivery.parseOrderDelivery({ name: "A".repeat(121), address: "1", city: "Lagos", country: "NG" }), null);
  assert.equal(delivery.parseOrderDelivery({ name: "Ada", address: "", city: "Lagos", country: "NG" }), null);
});
