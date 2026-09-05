import assert from "node:assert/strict";
import { test } from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const p = await loadTsModule(new URL("../src/lib/creator-products.ts", import.meta.url));

test("parseCreatorProductEditInput patches only provided, valid fields", () => {
  const r = p.parseCreatorProductEditInput({ name: "  New  Name ", price: "19.5", inventory: "3" });
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, { name: "New Name", price: 19.5, inventory: 3 });
});

test("parseCreatorProductEditInput maps camel→snake and clears image with empty url", () => {
  const r = p.parseCreatorProductEditInput({ imageUrl: "", productType: "digital", status: "sold_out" });
  assert.deepEqual(r.value, { image_url: null, product_type: "digital", fulfillment_kind: "digital", status: "sold_out" });
});

test("parseCreatorProductEditInput rejects bad values and empty patches", () => {
  assert.deepEqual(p.parseCreatorProductEditInput({ price: "0" }), { ok: false, error: "bad_price" });
  assert.deepEqual(p.parseCreatorProductEditInput({ name: "  " }), { ok: false, error: "missing_product_name" });
  assert.deepEqual(p.parseCreatorProductEditInput({ status: "nope" }), { ok: false, error: "bad_product_status" });
  assert.deepEqual(p.parseCreatorProductEditInput({}), { ok: false, error: "empty_patch" });
});

test("parseCreatorProductEditInput only accepts https image urls", () => {
  assert.equal(p.parseCreatorProductEditInput({ imageUrl: "https://cdn.x/p.png" }).value.image_url, "https://cdn.x/p.png");
  assert.equal(p.parseCreatorProductEditInput({ imageUrl: "http://insecure" }).value.image_url, null);
});

test("legacy product_type backfills the matching fulfillment kind", () => {
  const result = p.parseCreatorProductInput(
    { name: "Archive pass", price: "12.000001", product_type: "digital", inventory: null, digitalDeliveryUrl: "https://downloads.example/archive.zip" },
    { creatorId: "0xfa9d000000000000000000000000000000000001", playbackId: "live-adaplays" },
  );

  assert.deepEqual(result.value, {
    creatorId: "0xfa9d000000000000000000000000000000000001",
    playbackId: "live-adaplays",
    name: "Archive pass",
    price: 12.000001,
    priceUsdcUnits: 12000001,
    currency: "USDC",
    imageColor: "#26323f",
    productType: "digital",
    fulfillmentKind: "digital",
    inventory: null,
    allowRepeatPurchase: false,
    status: "active",
    digitalResource: { kind: "external", reference: "https://downloads.example/archive.zip" },
  });
});

test("physical fulfillment requires finite inventory while digital inventory may be unlimited", () => {
  const context = { creatorId: "0xfa9d000000000000000000000000000000000001", playbackId: "live-adaplays" };
  assert.deepEqual(
    p.parseCreatorProductInput({ name: "Hoodie", price: 10, fulfillmentKind: "physical", inventory: null }, context),
    { ok: false, error: "physical_inventory_required" },
  );
  assert.equal(
    p.parseCreatorProductInput({ name: "Download", price: 10, fulfillmentKind: "digital", inventory: null, digitalDeliveryUrl: "https://downloads.example/file.zip" }, context).value.inventory,
    null,
  );
});

test("playback resources are rejected because livestream and VOD access are not Store products", () => {
  const context = { creatorId: "0xfa9d000000000000000000000000000000000001", playbackId: "live-adaplays" };
  assert.deepEqual(p.parseCreatorProductInput({
    name: "Live pass", price: 5, fulfillmentKind: "digital", inventory: null,
    resource: { kind: "stream", playbackId: "live-adaplays" },
  }, context), { ok: false, error: "playback_resource_forbidden" });
  assert.deepEqual(
    p.parseCreatorProductInput({ name: "Bad", price: 5, resourceReference: "secret://asset" }, context),
    { ok: false, error: "protected_product_field" },
  );
});

test("creator product parser defaults to no repeat purchases and rejects settlement overrides", () => {
  const context = { creatorId: "0xfa9d000000000000000000000000000000000001", playbackId: "live-adaplays" };
  assert.equal(p.parseCreatorProductInput({ name: "Pass", price: 5, inventory: 1, productType: "physical" }, context).value.allowRepeatPurchase, false);
  assert.deepEqual(
    p.parseCreatorProductInput({ name: "Pass", price: 5, inventory: 1, creatorDestination: "0x0000000000000000000000000000000000000001" }, context),
    { ok: false, error: "protected_product_field" },
  );
  assert.deepEqual(
    p.parseCreatorProductInput({ name: "Pass", price: 5, inventory: 1, priceUsdcUnits: 1 }, context),
    { ok: false, error: "protected_product_field" },
  );
  assert.deepEqual(
    p.parseCreatorProductInput({ name: "Pass", price: "1.0000001", inventory: 1 }, context),
    { ok: false, error: "bad_price" },
  );
});

test("product type and fulfillment kind cannot contradict each other", () => {
  const context = { creatorId: "0xfa9d000000000000000000000000000000000001", playbackId: "live-adaplays" };
  assert.deepEqual(
    p.parseCreatorProductInput({ name: "Hoodie", price: 12, inventory: 1, productType: "physical", fulfillmentKind: "digital" }, context),
    { ok: false, error: "fulfillment_kind_mismatch" },
  );
  assert.deepEqual(
    p.parseCreatorProductInput({ name: "Download", price: 12, productType: "digital", fulfillmentKind: "physical", inventory: 1 }, context),
    { ok: false, error: "fulfillment_kind_mismatch" },
  );
});

test("effective product validation prevents PATCH from making physical inventory unlimited", () => {
  assert.deepEqual(
    p.validateEffectiveProductFulfillment({ product_type: "physical", fulfillment_kind: "physical", inventory: null }),
    { ok: false, error: "physical_inventory_required" },
  );
  assert.deepEqual(
    p.validateEffectiveProductFulfillment({ product_type: "digital", fulfillment_kind: "digital", inventory: null }),
    { ok: true, value: undefined },
  );
});
