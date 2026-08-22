import assert from "node:assert/strict";
import { test } from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const ui = await loadTsModule(new URL("../src/lib/commerce-ui.ts", import.meta.url));

test("physical products require a delivery checkout while digital products pay directly", () => {
  assert.equal(ui.needsDeliveryCheckout({ fulfillmentKind: "physical" }), true);
  assert.equal(ui.needsDeliveryCheckout({ productType: "merch" }), true);
  assert.equal(ui.needsDeliveryCheckout({ fulfillmentKind: "digital" }), false);
});

test("purchase receipts identify the outcome without exposing delivery details", () => {
  assert.equal(ui.purchaseReceiptTitle("physical"), "Order placed");
  assert.equal(ui.purchaseReceiptTitle("digital"), "Purchase complete");
  assert.equal(ui.purchaseReceiptDetail("physical"), "Delivery details were sent securely to the creator.");
  assert.equal(ui.purchaseReceiptDetail("digital"), "Your purchase is confirmed.");
});

test("legacy merch resolves to physical everywhere checkout copy is chosen", () => {
  assert.equal(ui.resolvedFulfillmentKind({ productType: "merch" }), "physical");
  assert.equal(ui.purchaseReceiptTitle(ui.resolvedFulfillmentKind({ productType: "merch" })), "Order placed");
  assert.equal(ui.resolvedFulfillmentKind({ fulfillmentKind: "digital", productType: "merch" }), "digital");
});
