import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

const switchSource = (await read("src/lib/physical-checkout.ts")).replace('import "server-only";', "");
const switchModule = await import(`data:text/javascript,${encodeURIComponent(
  (await import("typescript")).default.transpileModule(switchSource, { compilerOptions: { module: 99, target: 9 } }).outputText,
)}`);
const owner = "0x00000000000000000000000000000000000000aa";

test("physical checkout switch is off unless enabled, or canary for the owner wallet only", async () => {
  const { physicalCheckoutEnabled } = switchModule;
  assert.match(await read("src/lib/physical-checkout.ts"), /import "server-only"/);
  assert.equal(physicalCheckoutEnabled(owner, {}), false);
  assert.equal(physicalCheckoutEnabled(owner, { TVINBIO_PHYSICAL_CHECKOUT: "disabled" }), false);
  assert.equal(physicalCheckoutEnabled(owner, { TVINBIO_PHYSICAL_CHECKOUT: "true" }), false);
  assert.equal(physicalCheckoutEnabled(owner, { TVINBIO_PHYSICAL_CHECKOUT: "ENABLED" }), false);
  assert.equal(physicalCheckoutEnabled(owner, { TVINBIO_PHYSICAL_CHECKOUT: "enabled" }), true);
  assert.equal(physicalCheckoutEnabled(owner, { TVINBIO_PHYSICAL_CHECKOUT: "canary" }), false);
  assert.equal(physicalCheckoutEnabled(owner, { TVINBIO_PHYSICAL_CHECKOUT: "canary", PHYSICAL_CHECKOUT_CANARY_BUYER: owner.toUpperCase().replace("0X", "0x") }), true);
  assert.equal(physicalCheckoutEnabled("0x00000000000000000000000000000000000000bb", { TVINBIO_PHYSICAL_CHECKOUT: "canary", PHYSICAL_CHECKOUT_CANARY_BUYER: owner }), false);
  assert.equal(physicalCheckoutEnabled("", { TVINBIO_PHYSICAL_CHECKOUT: "canary", PHYSICAL_CHECKOUT_CANARY_BUYER: "" }), false);
});

test("delivery checkout refuses before storing PII while physical checkout is off", async () => {
  const route = await read("src/app/api/checkout/route.ts");
  const gate = route.indexOf('if (!physicalCheckoutEnabled(buyerAddress)) return bad("physical_payments_unavailable")');
  assert.ok(gate > route.indexOf("if (MOCK_MODE)"), "mock checkout keeps working without the switch");
  assert.ok(gate > 0 && gate < route.indexOf("encryptOrderDelivery(delivery"), "switch must be checked before encrypting PII");
  assert.ok(gate < route.indexOf('from("order_delivery_envelopes")'));
});

test("physical quotes require the switch and a bound checkout session", async () => {
  const quote = await read("src/app/api/payments/quote/route.ts");
  assert.match(quote, /if \(!physicalCheckoutEnabled\(payer\)\) return bad\("physical_payments_unavailable"\)/);
  assert.match(quote, /if \(!checkoutSessionId\) return bad\("checkout_required"\)/);
  assert.match(quote, /p_checkout_session_id: checkoutSessionId/);
  assert.match(quote, /outcome === "sold_out"/);
});

test("migration 0038 binds delivery, holds stock and keeps paid deliveries", async () => {
  const migration = await read("supabase/migrations/0038_physical_checkout.sql");
  assert.match(migration, /add column if not exists payment_intent_id uuid unique references payment_intents/);
  assert.match(migration, /drop function if exists reserve_access_payment_intent\(text,text,text,text,text,text,bigint,text,text\)/);
  assert.match(migration, /p_checkout_session_id uuid default null/);
  assert.doesNotMatch(migration, /v_product\.fulfillment_kind = 'physical' or coalesce/,
    "physical products must no longer be rejected outright by the reservation");
  assert.match(migration, /v_checkout\.buyer_address <> v_payer/);
  assert.match(migration, /v_checkout\.offer_revision <> v_product\.offer_revision/);
  assert.match(migration, /from order_delivery_envelopes e where e\.checkout_session_id = v_checkout\.id/);
  assert.match(migration, /physical_units_held\(v_product\.id\) <= 0 then\s*return jsonb_build_object\('outcome', 'sold_out'\)/);
  assert.match(migration, /v_expires_at := least\(v_expires_at, v_checkout\.expires_at\)/);
  assert.match(migration, /update commerce_checkout_sessions set payment_intent_id = v_intent\.id/);
  assert.match(migration, /lower\(pi\.tx_hash\) = lower\(p_tx_hash\)/);
  const bump = migration.match(/create or replace function bump_product_offer_revision\(\)[\s\S]*?\$\$;/)?.[0] ?? "";
  assert.ok(bump, "offer revision trigger must be redefined");
  assert.doesNotMatch(bump, /inventory/, "stock changes must not invalidate open quotes");
  assert.match(migration, /provisioning_state in \('payment_confirmed', 'grant_pending'\)/);
  assert.match(migration, /revoke all on function physical_units_held\(text\) from public, anon, authenticated/);
  assert.match(migration, /physical_checkout_integrity_version[\s\S]*select 38/);
});

test("daily reconcile run also deletes expired delivery data", async () => {
  const route = await read("src/app/api/internal/payments/reconcile/route.ts");
  assert.match(route, /rpc\("cleanup_unified_commerce_data"\)/);
});

test("payments preflight requires keys and a real canary order before physical checkout opens", async () => {
  const preflight = await read("scripts/payment-mainnet-preflight.mjs");
  assert.match(preflight, /TVINBIO_PHYSICAL_CHECKOUT/);
  assert.match(preflight, /PHYSICAL_CHECKOUT_CANARY_ORDER_ID/);
  assert.match(preflight, /PHYSICAL_CHECKOUT_CANARY_BUYER/);
  assert.match(preflight, /TVINBIO_ORDER_DATA_KEYS/);
  assert.match(preflight, /physical_checkout_integrity_version", 38/);
  assert.match(preflight, /"phone"/);
});
