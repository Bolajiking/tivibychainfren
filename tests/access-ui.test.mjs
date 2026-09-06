import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const ui = await loadTsModule(new URL("../src/lib/access-ui.ts", import.meta.url));

test("unlock choices are derived only from current server offers", () => {
  const choices = ui.configuredAccessChoices({
    content: { policy: "members_or_one_time", amountUsdcUnits: "2500000", offerRevision: 4, includesReplay: true },
    plans: [
      { planId: "fixed", revision: 2, name: "90-day pass", billingKind: "one_time", durationKind: "fixed", durationDays: 90, interval: null, amountUsdcUnits: "12000000", recurringCheckoutAvailable: true },
      { planId: "annual", revision: 1, name: "Annual", billingKind: "recurring", durationKind: null, durationDays: null, interval: "annual", amountUsdcUnits: "80000000", recurringCheckoutAvailable: false },
    ],
  });
  assert.deepEqual(choices.map((choice) => choice.key), ["content:4", "plan:fixed:2"]);
  assert.equal(choices[0].label, "Buy this stream + replay");
  assert.equal(choices[0].renewalLabel, "One payment · permanent access");
  assert.equal(choices[1].renewalLabel, "One payment · 90 days · does not renew automatically");
  assert.equal(choices.some((choice) => choice.key.includes("annual")), false);
});

test("channel plan labels distinguish permanent, fixed, monthly, and annual terms", () => {
  assert.equal(ui.channelPlanTerm({ billingKind: "one_time", durationKind: "permanent", durationDays: null, interval: null }), "One payment · permanent access");
  assert.equal(ui.channelPlanTerm({ billingKind: "one_time", durationKind: "fixed", durationDays: 30, interval: null }), "One payment · 30 days · does not renew automatically");
  assert.equal(ui.channelPlanTerm({ billingKind: "recurring", durationKind: null, durationDays: null, interval: "monthly" }), "Renews monthly · cancel anytime");
  assert.equal(ui.channelPlanTerm({ billingKind: "recurring", durationKind: null, durationDays: null, interval: "annual" }), "Renews annually · cancel anytime");
});

test("server access summaries own watch decisions and explain lifecycle states", () => {
  assert.equal(ui.watchAccessState({ allowed: true, reason: "content_entitlement" }).action, "watch");
  assert.equal(ui.watchAccessState({ allowed: false, reason: "payment_confirmed" }).action, "recover");
  assert.match(ui.watchAccessState({ allowed: true, reason: "channel_grant", grantStatus: "grace", expiresAt: "2030-01-01T00:00:00.000Z" }).detail, /grace/i);
  assert.match(ui.watchAccessState({ allowed: false, reason: "expired", expiresAt: "2025-01-01T00:00:00.000Z" }).detail, /expired/i);
  assert.match(ui.watchAccessState({ allowed: false, reason: "resource_unavailable" }).detail, /unavailable/i);
});

test("channel relationship summaries keep grace and cancellation honest", () => {
  const grace = ui.channelRelationshipSummary({ grant: { status: "grace", expires_at: "2030-01-01T00:00:00.000Z" } }, Date.parse("2029-01-01T00:00:00.000Z"));
  assert.equal(grace.allowed, true);
  assert.equal(grace.grantStatus, "grace");
  const cancelled = ui.channelRelationshipSummary({ grant: { status: "cancelled", expires_at: "2028-01-01T00:00:00.000Z" }, agreement: { state: "cancelled" } });
  assert.equal(cancelled.reason, "cancelled");
});

test("Purchases groups paid access and Store fulfilment without treating follows as purchases", () => {
  const groups = ui.groupPurchases([
    { id: "c", kind: "channel", state: "active" },
    { id: "v", kind: "content", state: "active" },
    { id: "d", kind: "digital", state: "available" },
    { id: "p", kind: "physical", state: "shipped" },
  ]);
  assert.deepEqual(Object.keys(groups), ["channel", "content", "digital", "physical"]);
  assert.equal(groups.physical[0].state, "shipped");
});

test("watch, channel, wallet, and purchase surfaces use canonical contracts", async () => {
  const [gate, live, vod, channel, wallet, purchase] = await Promise.all([
    read("src/components/money/UnlockGate.tsx"),
    read("src/components/watch/LiveWatch.tsx"),
    read("src/components/watch/VodWatch.tsx"),
    read("src/components/channel/ChannelLanding.tsx"),
    read("src/components/wallet/WalletSheet.tsx"),
    read("src/components/money/PurchaseSheet.tsx"),
  ]);
  assert.doesNotMatch(live + vod, /isUnlocked\(|hasAccess\(/);
  assert.match(gate, /offerRevision/);
  assert.match(channel, /Follow/);
  assert.match(channel, /Channel access/);
  assert.match(wallet, /Embedded wallet/);
  assert.match(wallet, /Base Account/);
  assert.match(wallet, /Purchases/);
  assert.match(purchase, /Access this purchase/);
});

test("purchase library and digital delivery are canonical-buyer-only", async () => {
  const [library, delivery, policy] = await Promise.all([
    read("src/app/api/purchases/route.ts"),
    read("src/app/api/orders/[orderId]/digital/route.ts"),
    read("src/app/api/content/[kind]/[resourceId]/policy/route.ts"),
  ]);
  assert.match(library, /requirePrivyUser/);
  assert.match(library, /embeddedWalletAddress/);
  assert.doesNotMatch(library, /channel_follows|followingIds/);
  assert.match(delivery, /buyer_address[\s\S]*embeddedWalletAddress/);
  assert.match(delivery, /createSignedUrl/);
  assert.doesNotMatch(delivery, /getPublicUrl/);
  assert.match(policy, /readPlaybackAccessSnapshot/);
  assert.match(policy, /resolvePlaybackAccess/);
});
