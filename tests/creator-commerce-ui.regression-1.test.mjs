import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Regression: ISSUE-004 — creator commerce configures only Store-owned fulfilment.
test("creator store exposes physical and protected digital goods only", async () => {
  const source = await readFile(new URL("../src/components/dashboard/StoreManager.tsx", import.meta.url), "utf8");
  for (const kind of ["physical", "digital"]) assert.match(source, new RegExp(`value=["']${kind}["']`));
  assert.doesNotMatch(source, /value=["'](?:membership|live)["']/);
  assert.match(source, /allowRepeatPurchase/);
  assert.match(source, /uploadDigitalProductFile/);
  assert.match(source, /digitalDeliveryUrl/);
});

test("creator orders can load delivery and apply fulfilment transitions", async () => {
  const source = await readFile(new URL("../src/components/dashboard/OrdersManager.tsx", import.meta.url), "utf8");
  assert.match(source, /\/api\/orders\//);
  assert.match(source, /fulfillmentStatus/);
  assert.match(source, /delivery/);
});
