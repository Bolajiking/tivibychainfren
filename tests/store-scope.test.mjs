import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const products = await loadTsModule(new URL("../src/lib/creator-products.ts", import.meta.url));
const context = {
  creatorId: "0xfa9d000000000000000000000000000000000001",
  playbackId: "live-adaplays",
};

test("Store accepts only physical and digital products", () => {
  for (const kind of ["membership", "live", "merch", "ad"]) {
    const input = kind === "merch"
      ? { name: "Legacy merch", price: 5, inventory: 1, productType: kind }
      : { name: "Wrong scope", price: 5, inventory: null, fulfillmentKind: kind };
    assert.equal(products.parseCreatorProductInput(input, context).ok, false, kind);
  }
  assert.equal(products.parseCreatorProductInput({ name: "Shirt", price: 5, inventory: 1, productType: "physical" }, context).ok, true);
  assert.equal(products.parseCreatorProductInput({ name: "Guide", price: 5, inventory: null, productType: "digital", digitalDeliveryUrl: "https://downloads.example/guide" }, context).ok, true);
});

test("Store rejects subscriber gating and playback resource references", () => {
  assert.deepEqual(
    products.parseCreatorProductInput({ name: "Members shirt", price: 5, inventory: 1, productType: "physical", subsOnly: true }, context),
    { ok: false, error: "store_access_scope_forbidden" },
  );
  assert.deepEqual(
    products.parseCreatorProductInput({ name: "Replay", price: 5, productType: "digital", resource: { kind: "video", playbackId: "vod-a" } }, context),
    { ok: false, error: "playback_resource_forbidden" },
  );
});

test("physical goods require finite stock and allow intentional repeat purchases", () => {
  const result = products.parseCreatorProductInput({
    name: "Shirt", price: 15, inventory: 10, productType: "physical", allowRepeatPurchase: true,
  }, context);
  assert.equal(result.ok, true);
  assert.equal(result.value.inventory, 10);
  assert.equal(result.value.allowRepeatPurchase, true);
});

test("digital goods are non-repeatable, unlimited, and use only protected HTTPS delivery", () => {
  const result = products.parseCreatorProductInput({
    name: "Guide", price: 15, productType: "digital", inventory: 20,
    allowRepeatPurchase: true, digitalDeliveryUrl: "https://downloads.example/guide.pdf",
  }, context);
  assert.equal(result.ok, true);
  assert.equal(result.value.inventory, null);
  assert.equal(result.value.allowRepeatPurchase, false);
  assert.deepEqual(result.value.digitalResource, { kind: "external", reference: "https://downloads.example/guide.pdf" });
  assert.equal("digitalDeliveryUrl" in products.creatorProductToRow(result.value, "prod-a"), false);
  assert.equal(products.parseCreatorProductInput({ name: "Bad", price: 1, productType: "digital", digitalDeliveryUrl: "http://unsafe" }, context).ok, false);
});

test("Store UI and API have no membership, livestream, VOD, or subscriber access controls", async () => {
  const [manager, createRoute, updateRoute] = await Promise.all([
    read("src/components/dashboard/StoreManager.tsx"),
    read("src/app/api/products/route.ts"),
    read("src/app/api/products/[productId]/route.ts"),
  ]);
  assert.doesNotMatch(manager, /subsOnly|Subscribers only|value="membership"|value="live"|resourcePlaybackId|resourceKind/);
  assert.doesNotMatch(createRoute + updateRoute, /from\("videos"\)|resource\.playbackId|resolveOwnedResource/);
});

test("cleanup archives wrong-scope products without deleting orders and quarantines live links", async () => {
  const sql = await read("supabase/migrations/0034_store_scope_cleanup.sql");
  assert.match(sql, /where p\.fulfillment_kind in \('membership',\s*'live'\)/i);
  assert.match(sql, /update products[\s\S]*set status\s*=\s*'archived'/i);
  assert.match(sql, /delete from featured_products/i);
  assert.match(sql, /store_scope_quarantine/i);
  assert.doesNotMatch(sql, /delete from orders/i);
  assert.match(sql, /product_type in \('physical',\s*'digital'\)/i);
  assert.match(sql, /subs_only\s*=\s*false/i);
});

test("Store purchase paths never consult channel membership", async () => {
  const paths = await Promise.all([
    read("src/components/money/PurchaseSheet.tsx"),
    read("src/app/api/products/route.ts"),
    read("src/app/api/products/[productId]/route.ts"),
    read("src/lib/commerce.ts"),
  ]);
  assert.doesNotMatch(paths.join("\n"), /channel_access_grants|subscriptions|membershipEntitlement|subsOnly|subs_only/);
});

test("digital product writes return the revision after private delivery is attached", async () => {
  const sql = await readFile(new URL("../supabase/migrations/0034_store_scope_cleanup.sql", import.meta.url), "utf8");
  assert.match(sql, /insert into product_private_resources[\s\S]*select \* into v_product from products where id=v_product\.id[\s\S]*return v_product/i);
});
