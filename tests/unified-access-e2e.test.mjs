import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { after, test } from "node:test";
import { createClient } from "@supabase/supabase-js";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const supabaseUrl = process.env.ACCESS_E2E_SUPABASE_URL;
const serviceRoleKey = process.env.ACCESS_E2E_SERVICE_ROLE_KEY;
const databaseUrl = process.env.ACCESS_E2E_DATABASE_URL;
const required = process.env.REQUIRE_ACCESS_E2E === "1";
const prefix = `tivi_access_e2e_${Date.now()}_${randomUUID().slice(0, 8)}`;
const uniqueHex = (label, length) => createHash("sha256").update(`${prefix}:${label}`).digest("hex").slice(0, length);
const wallet = (label) => `0x${uniqueHex(`wallet:${label}`, 40)}`;
const txHash = (label) => `0x${uniqueHex(`tx:${label}`, 64)}`;
const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

const ids = {
  freeCreator: wallet("1"),
  paidCreator: wallet("2"),
  publicGuest: wallet("3"),
  follower: wallet("4"),
  permanent: wallet("5"),
  fixed: wallet("6"),
  monthly: wallet("7"),
  annual: wallet("8"),
  ticketBuyer: wallet("9"),
  storeBuyer: wallet("store-buyer"),
  planPermanent: randomUUID(),
  planFixed: randomUUID(),
  planMonthly: randomUUID(),
  planAnnual: randomUUID(),
  publicVod: `${prefix}_public_vod`,
  memberVod: `${prefix}_members_vod`,
  ticketVod: `${prefix}_ticket_vod`,
  comboVod: `${prefix}_combo_vod`,
  digitalProduct: `${prefix}_digital`,
  physicalProduct: `${prefix}_physical`,
};

let db;
const created = {
  agreementIds: [],
  attemptIds: [],
  checkoutIds: [],
  orderIds: [],
  paymentIntentIds: [],
  txHashes: [],
};

const fail = (label, error) => {
  if (error) throw new Error(`${label}: ${error.message}`);
};

async function insert(table, rows) {
  const result = await db.from(table).insert(rows).select();
  fail(`insert ${table}`, result.error);
  return result.data;
}

async function rpc(name, args) {
  const result = await db.rpc(name, args);
  fail(`rpc ${name}`, result.error);
  return result.data;
}

async function settleAccess({ payer, kind, subjectId, resourceKind = null, tx, settlement }) {
  const quote = await rpc("reserve_access_payment_intent", {
    p_payer: payer,
    p_subject_kind: kind,
    p_subject_id: subjectId,
    p_resource_kind: resourceKind,
    p_resource_id: null,
    p_client_operation_id: randomUUID(),
    p_tip_amount_usdc_units: null,
    p_message: "",
    p_sender: "Access integration",
  });
  assert.equal(quote.outcome, "reserved");
  created.paymentIntentIds.push(quote.payment_intent_id);
  created.txHashes.push(tx);
  const confirmed = await rpc("confirm_access_payment", {
    p_payment_intent_id: quote.payment_intent_id,
    p_tx_hash: tx,
    p_paid_at: new Date().toISOString(),
  });
  assert.equal(confirmed.outcome, "payment_confirmed");
  const settled = await rpc(settlement, { p_payment_intent_id: quote.payment_intent_id });
  assert.equal(settled.outcome, "settled");
  return quote;
}

async function settleRecurring({ member, planId, amount, hashDigit }) {
  const permissionHash = txHash(`permission-${hashDigit}`);
  const authorizationStart = new Date();
  const authorizationEnd = new Date(authorizationStart);
  authorizationEnd.setUTCMonth(authorizationEnd.getUTCMonth() + 12);
  const reserved = await rpc("reserve_recurring_agreement", {
    p_creator_id: ids.paidCreator,
    p_member_address: member,
    p_privy_user_id: `${prefix}_${hashDigit}`,
    p_payer_address: member,
    p_plan_id: planId,
    p_plan_revision: 1,
    p_subscription_id: permissionHash,
    p_permission_hash: permissionHash,
    p_spender_address: wallet(`spender-${hashDigit}`),
    p_token_address: usdc,
    p_allowance_usdc_units: amount,
    p_authorization_start: authorizationStart.toISOString(),
    p_authorization_end: authorizationEnd.toISOString(),
  });
  assert.equal(reserved.outcome, "reserved");
  created.agreementIds.push(reserved.agreement_id);
  const begun = await rpc("begin_recurring_renewal_attempt", { p_agreement_id: reserved.agreement_id });
  assert.equal(begun.outcome, "charge");
  created.attemptIds.push(begun.attempt_id);
  const renewalTx = txHash(`renewal-${hashDigit}`);
  created.txHashes.push(renewalTx);
  const submitted = await rpc("mark_recurring_charge_submitted", {
    p_attempt_id: begun.attempt_id,
    p_provider_charge_id: `${prefix}_charge_${hashDigit}`,
    p_tx_hash: renewalTx,
  });
  assert.equal(submitted, true);
  const renewal = await rpc("settle_recurring_renewal", {
    p_attempt_id: begun.attempt_id,
    p_tx_hash: renewalTx,
    p_confirmed_at: new Date().toISOString(),
  });
  assert.equal(renewal.outcome, "settled");
  return reserved.agreement_id;
}

async function createProduct({ id, type, price, inventory, resourceAction, resourceKind, resourceReference }) {
  const product = await rpc("write_creator_product_with_resource", {
    p_mode: "create",
    p_creator_id: ids.paidCreator,
    p_product_id: id,
    p_product: {
      id,
      name: `${type} ${prefix}`,
      description: "Unified access integration fixture",
      price,
      currency: "USDC",
      product_type: type,
      fulfillment_kind: type,
      inventory,
      allow_repeat_purchase: false,
      status: "active",
    },
    p_resource_action: resourceAction,
    p_resource_kind: resourceKind,
    p_resource_reference: resourceReference,
  });
  return Array.isArray(product) ? product[0] : product;
}

async function settleStoreProduct(product, tx, checkoutId = null) {
  created.txHashes.push(tx);
  const settled = await rpc("settle_commerce_payment", {
    p_tx_hash: tx,
    p_payer: ids.storeBuyer,
    p_product_id: product.id,
    p_expected_offer_revision: product.offer_revision,
    p_expected_creator_destination: product.creator_destination,
    p_expected_price_usdc_units: product.price_usdc_units,
    p_checkout_session_id: checkoutId,
  });
  assert.equal(settled.outcome, "settled");
  created.orderIds.push(settled.order_id);
  return settled.order_id;
}

const sqlLiteral = (value) => `'${String(value).replaceAll("'", "''")}'`;
const sqlList = (values) => values.length ? values.map(sqlLiteral).join(",") : "NULL";

after(async () => {
  if (!db) return;
  // Published plans and policies are immutable. The dedicated integration DB
  // uses its owner connection to suppress those audit triggers only while
  // deleting this run's exact, internally generated fixture identities.
  const cleanupSql = `
    begin;
    set local session_replication_role = replica;
    delete from recurring_renewal_attempts where id in (${sqlList(created.attemptIds)});
    delete from recurring_payment_agreements where id in (${sqlList(created.agreementIds)});
    delete from payment_recovery_cases where payment_intent_id in (${sqlList(created.paymentIntentIds)});
    delete from settled_payments where tx_hash in (${sqlList(created.txHashes)});
    delete from payment_intents where id in (${sqlList(created.paymentIntentIds)});
    delete from order_delivery_envelopes where order_id in (${sqlList(created.orderIds)}) or checkout_session_id in (${sqlList(created.checkoutIds)});
    delete from commerce_entitlements where order_id in (${sqlList(created.orderIds)});
    delete from commerce_purchase_claims where order_id in (${sqlList(created.orderIds)});
    delete from orders where id in (${sqlList(created.orderIds)});
    delete from commerce_checkout_sessions where id in (${sqlList(created.checkoutIds)});
    delete from product_private_resources where product_id in (${sqlList([ids.digitalProduct, ids.physicalProduct])});
    delete from products where id in (${sqlList([ids.digitalProduct, ids.physicalProduct])});
    delete from content_entitlements where creator_id = ${sqlLiteral(ids.paidCreator)};
    delete from channel_access_grants where creator_id = ${sqlLiteral(ids.paidCreator)};
    delete from channel_follows where creator_id = ${sqlLiteral(ids.paidCreator)};
    delete from subscriptions where creator_id in (${sqlList([ids.freeCreator, ids.paidCreator])});
    delete from content_access_policies where creator_id = ${sqlLiteral(ids.paidCreator)};
    delete from videos where creator_id = ${sqlLiteral(ids.paidCreator)};
    delete from channel_access_plans where creator_id = ${sqlLiteral(ids.paidCreator)};
    delete from creator_payout_settings where creator_id = ${sqlLiteral(ids.paidCreator)};
    delete from creators where creator_id in (${sqlList([ids.freeCreator, ids.paidCreator])});
    commit;
  `;
  const cleanup = spawnSync("psql", [databaseUrl, "-X", "-v", "ON_ERROR_STOP=1"], { input: cleanupSql, encoding: "utf8" });
  assert.equal(cleanup.status, 0, `integration cleanup failed: ${cleanup.stderr || cleanup.stdout}`);
});

test("unified access integration: channel, content, Store, renewal, cancellation, and Purchases", async (t) => {
  if (!supabaseUrl || !serviceRoleKey || !databaseUrl) {
    const message = "Set ACCESS_E2E_SUPABASE_URL, ACCESS_E2E_SERVICE_ROLE_KEY, and ACCESS_E2E_DATABASE_URL for the isolated access integration database.";
    if (required) assert.fail(message);
    t.skip(message);
    return;
  }
  db = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { resolvePlaybackAccess } = await loadTsModule(new URL("../src/lib/access-resolver.ts", import.meta.url));

  await insert("creators", [
    { creator_id: ids.freeCreator, username: `${prefix}_free`, display_name: "Free channel" },
    { creator_id: ids.paidCreator, username: `${prefix}_paid`, display_name: "Paid channel" },
  ]);
  await insert("creator_payout_settings", { creator_id: ids.paidCreator, payout_recipient: ids.paidCreator });
  await insert("channel_follows", { creator_id: ids.paidCreator, follower_address: ids.follower });

  const plans = [
    { plan_id: ids.planPermanent, name: "Permanent", billing_kind: "one_time", duration_kind: "permanent", duration_days: null, recurring_interval: null, amount_usdc_units: 1_000_000 },
    { plan_id: ids.planFixed, name: "Fixed", billing_kind: "one_time", duration_kind: "fixed", duration_days: 30, recurring_interval: null, amount_usdc_units: 2_000_000 },
    { plan_id: ids.planMonthly, name: "Monthly", billing_kind: "recurring", duration_kind: null, duration_days: null, recurring_interval: "monthly", amount_usdc_units: 3_000_000 },
    { plan_id: ids.planAnnual, name: "Annual", billing_kind: "recurring", duration_kind: null, duration_days: null, recurring_interval: "annual", amount_usdc_units: 30_000_000 },
  ].map((plan) => ({ ...plan, revision: 1, creator_id: ids.paidCreator, status: "active", payout_recipient: ids.paidCreator, published_at: new Date().toISOString() }));
  await insert("channel_access_plans", plans);
  assert.deepEqual(new Set(plans.map((plan) => plan.name.toLowerCase())), new Set(["permanent", "fixed", "monthly", "annual"]));

  const videos = [ids.publicVod, ids.memberVod, ids.ticketVod, ids.comboVod].map((playback_id) => ({
    playback_id,
    creator_id: ids.paidCreator,
    title: playback_id,
    view_mode: "free",
    amount: 0,
    // NOT NULL since 0022; legacy free rows were backfilled with this default.
    one_time_price_usdc_units: 7_000_000,
    status: "ready",
  }));
  await insert("videos", videos);
  // Inserting a video creates its revision-1 policy (0031 trigger), so publish
  // each offer the same way the app does instead of inserting a duplicate row.
  for (const [resourceId, policy, amount] of [
    [ids.publicVod, "public", null],
    [ids.memberVod, "members_only", null],
    [ids.ticketVod, "one_time_only", 500_000],
    [ids.comboVod, "members_or_one_time", 700_000],
  ]) {
    await rpc("publish_content_access_policy", {
      p_creator_id: ids.paidCreator, p_resource_kind: "vod", p_resource_id: resourceId,
      p_policy: policy, p_amount_usdc_units: amount, p_includes_replay: null,
    });
  }

  await settleAccess({ payer: ids.permanent, kind: "channel_plan", subjectId: ids.planPermanent, tx: txHash("1"), settlement: "settle_channel_access_intent" });
  await settleAccess({ payer: ids.fixed, kind: "channel_plan", subjectId: ids.planFixed, tx: txHash("2"), settlement: "settle_channel_access_intent" });
  const monthlyAgreement = await settleRecurring({ member: ids.monthly, planId: ids.planMonthly, amount: 3_000_000, hashDigit: "b" });
  await settleRecurring({ member: ids.annual, planId: ids.planAnnual, amount: 30_000_000, hashDigit: "e" });
  await settleAccess({ payer: ids.ticketBuyer, kind: "content_offer", subjectId: ids.ticketVod, resourceKind: "vod", tx: txHash("3"), settlement: "settle_content_access_intent" });

  const digital = await createProduct({ id: ids.digitalProduct, type: "digital", price: 1.25, inventory: null, resourceAction: "set", resourceKind: "external", resourceReference: "https://example.com/private-download" });
  const physical = await createProduct({ id: ids.physicalProduct, type: "physical", price: 2.5, inventory: 2, resourceAction: "preserve", resourceKind: null, resourceReference: null });
  const checkout = (await insert("commerce_checkout_sessions", {
    product_id: physical.id,
    buyer_address: ids.storeBuyer,
    offer_revision: physical.offer_revision,
  }))[0];
  created.checkoutIds.push(checkout.id);
  await insert("order_delivery_envelopes", { checkout_session_id: checkout.id, key_version: "test-v1", envelope: { ciphertext: `${prefix}_encrypted` } });
  await settleStoreProduct(digital, txHash("4"));
  await settleStoreProduct(physical, txHash("5"), checkout.id);

  const grantsResult = await db.from("channel_access_grants").select("*").eq("creator_id", ids.paidCreator);
  fail("read grants", grantsResult.error);
  const entitlementsResult = await db.from("content_entitlements").select("*").eq("creator_id", ids.paidCreator);
  fail("read content entitlements", entitlementsResult.error);
  const ordersResult = await db.from("orders").select("*").eq("buyer_address", ids.storeBuyer).in("id", created.orderIds);
  fail("read Purchases", ordersResult.error);
  assert.equal(ordersResult.data.length, 2, "Purchases persists digital and physical orders");
  const purchasedProducts = await db.from("products").select("id, fulfillment_kind").in("id", [ids.digitalProduct, ids.physicalProduct]);
  fail("read purchased products", purchasedProducts.error);
  assert.deepEqual(new Set(purchasedProducts.data.map((product) => product.fulfillment_kind)), new Set(["digital", "physical"]));

  const policiesResult = await db.from("content_access_policies").select("*").eq("creator_id", ids.paidCreator).eq("is_current", true);
  fail("read current policies", policiesResult.error);
  // The resolver takes the camelCase shapes that src/lib/access-repository.ts maps rows into.
  const policies = new Map(policiesResult.data.map((row) => [row.resource_id, {
    creatorId: row.creator_id, resourceKind: row.resource_kind, resourceId: row.resource_id,
    policy: row.policy, resolutionState: row.resolution_state,
  }]));
  const channelGrants = grantsResult.data.map((row) => ({
    creatorId: row.creator_id, memberAddress: row.member_address, grantKind: row.grant_kind, status: row.status,
    startsAt: row.starts_at, expiresAt: row.expires_at, cancelledAt: row.cancelled_at,
  }));
  const contentEntitlements = entitlementsResult.data.map((row) => ({
    creatorId: row.creator_id, buyerAddress: row.buyer_address, resourceKind: row.resource_kind,
    resourceId: row.resource_id, livestreamEventId: row.livestream_event_id ?? null,
  }));
  const decision = (viewerWallet, resourceId) => resolvePlaybackAccess({
    viewerWallet,
    resource: { creatorId: ids.paidCreator, resourceKind: "vod", resourceId },
    policy: policies.get(resourceId) ?? null,
    channelGrants,
    contentEntitlements,
    dataAvailable: true,
    now: Date.now(),
  });
  assert.equal(decision(ids.publicGuest, ids.publicVod).allowed, true, "public guest can watch public content");
  assert.equal(decision(ids.paidCreator, ids.memberVod).allowed, true, "owner can watch protected content");
  assert.equal(decision(ids.publicGuest, ids.memberVod).allowed, false, "public guest cannot watch members-only content");
  assert.equal(decision(ids.follower, ids.memberVod).allowed, false, "follower status does not grant membership");
  for (const member of [ids.permanent, ids.fixed, ids.monthly, ids.annual]) {
    assert.equal(decision(member, ids.memberVod).allowed, true, `${member} has exact channel membership access`);
  }
  assert.equal(decision(ids.ticketBuyer, ids.ticketVod).allowed, true, "one_time_only buyer can watch purchased VOD");
  assert.equal(decision(ids.ticketBuyer, ids.memberVod).allowed, false, "content buyer is not a channel member");
  assert.equal(decision(ids.ticketBuyer, ids.comboVod).allowed, false, "one VOD purchase cannot unlock another VOD");
  assert.equal(decision(ids.storeBuyer, ids.ticketVod).allowed, false, "Store physical or digital Purchases never unlock playback");
  assert.equal(decision(ids.monthly, ids.ticketVod).allowed, false, "channel membership cannot unlock one-time-only content");
  assert.equal(decision(ids.monthly, ids.comboVod).allowed, true, "members_or_one_time accepts an active member");

  const disabled = await rpc("disable_recurring_agreement", { p_agreement_id: monthlyAgreement, p_member_address: ids.monthly });
  assert.equal(disabled.outcome, "cancellation_pending");
  const cancelled = await rpc("confirm_recurring_revocation", { p_agreement_id: monthlyAgreement, p_tx_hash: txHash("6") });
  assert.equal(cancelled.outcome, "cancelled");
  const agreementResult = await db.from("recurring_payment_agreements").select("state, paid_through, revoked_at").eq("id", monthlyAgreement).single();
  fail("read cancelled agreement", agreementResult.error);
  assert.equal(agreementResult.data.state, "cancelled");
  assert.ok(agreementResult.data.paid_through, "cancellation preserves already-paid access");
  assert.ok(agreementResult.data.revoked_at, "cancellation records permission revocation");
  assert.equal(decision(ids.monthly, ids.memberVod).allowed, true, "cancelled renewal retains access through the paid period");
});
