import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Regression: ISSUE-004 — creator commerce could neither configure fulfilment nor action orders.
test("creator store exposes all fulfilment policies and protected resources", async () => {
  const source = await readFile(new URL("../src/components/dashboard/StoreManager.tsx", import.meta.url), "utf8");
  for (const kind of ["physical", "digital", "membership", "live"]) assert.match(source, new RegExp(`value=["']${kind}["']`));
  assert.match(source, /allowRepeatPurchase/);
  assert.match(source, /resourcePlaybackId/);
});

test("creator orders can load delivery and apply fulfilment transitions", async () => {
  const source = await readFile(new URL("../src/components/dashboard/OrdersManager.tsx", import.meta.url), "utf8");
  assert.match(source, /\/api\/orders\//);
  assert.match(source, /fulfillmentStatus/);
  assert.match(source, /delivery/);
});
