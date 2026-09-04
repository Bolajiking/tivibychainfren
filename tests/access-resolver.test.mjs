import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const access = await loadTsModule(new URL("../src/lib/access-resolver.ts", import.meta.url));
const wallets = await loadTsModule(new URL("../src/lib/auth/wallets.ts", import.meta.url));

const creator = "0x1111111111111111111111111111111111111111";
const viewer = "0x2222222222222222222222222222222222222222";
const other = "0x3333333333333333333333333333333333333333";
const now = Date.parse("2026-09-01T12:00:00.000Z");

const policy = (value, overrides = {}) => ({ creatorId: creator, resourceKind: "vod", resourceId: "vod-1", policy: value, resolutionState: "active", ...overrides });
const grant = (overrides = {}) => ({ creatorId: creator, memberAddress: viewer, grantKind: "fixed_term", status: "active", startsAt: "2026-08-01T00:00:00.000Z", expiresAt: "2026-10-01T00:00:00.000Z", cancelledAt: null, ...overrides });
const entitlement = (overrides = {}) => ({ creatorId: creator, buyerAddress: viewer, resourceKind: "vod", resourceId: "vod-1", ...overrides });

function resolve(policyName, overrides = {}) {
  return access.resolvePlaybackAccess({ viewerWallet: viewer, policy: policy(policyName), channelGrants: [], contentEntitlements: [], now, ...overrides });
}

test("owner and public resources are admitted before paid access checks", () => {
  assert.deepEqual(resolve("members_only", { viewerWallet: creator }), { allowed: true, reason: "creator_owner" });
  assert.deepEqual(resolve("members_only", { viewerWallet: creator, dataAvailable: false }), { allowed: true, reason: "creator_owner" });
  assert.deepEqual(resolve("public", { viewerWallet: null }), { allowed: true, reason: "public_resource" });
});

test("visitor, follower, and Store ownership cannot unlock protected playback", () => {
  assert.equal(resolve("members_only", { viewerWallet: null }).allowed, false);
  assert.equal(resolve("members_only", { follows: [viewer] }).allowed, false);
  assert.equal(resolve("members_only", { storeEntitlements: [viewer] }).allowed, false);
});

test("active permanent, fixed, and recurring grants unlock membership policies", () => {
  for (const activeGrant of [grant({ grantKind: "permanent", expiresAt: null }), grant(), grant({ grantKind: "recurring_term" })]) {
    assert.deepEqual(resolve("members_only", { channelGrants: [activeGrant] }), { allowed: true, reason: "active_channel_grant" });
    assert.equal(resolve("members_or_one_time", { channelGrants: [activeGrant] }).allowed, true);
  }
});

test("channel grants never unlock one-time-only content", () => {
  assert.deepEqual(resolve("one_time_only", { channelGrants: [grant()] }), { allowed: false, reason: "access_required" });
});

test("expired, future, cancelled, and malformed grants fail closed", () => {
  const inactive = [
    grant({ expiresAt: "2026-09-01T12:00:00.000Z" }), grant({ startsAt: "2026-09-02T00:00:00.000Z" }),
    grant({ status: "scheduled" }), grant({ status: "expired" }), grant({ status: "cancelled" }), grant({ expiresAt: "not-a-date" }),
  ];
  for (const candidate of inactive) assert.equal(resolve("members_only", { channelGrants: [candidate] }).allowed, false);
});

test("recurring grace and cancelled-at-period-end grants retain paid-through access", () => {
  assert.equal(resolve("members_only", { channelGrants: [grant({ grantKind: "recurring_term", status: "grace" })] }).allowed, true);
  assert.equal(resolve("members_only", { channelGrants: [grant({ grantKind: "recurring_term", cancelledAt: "2026-08-20T00:00:00.000Z" })] }).allowed, true);
  assert.equal(resolve("members_only", { channelGrants: [grant({ grantKind: "fixed_term", status: "grace" })] }).allowed, false);
  assert.equal(resolve("members_only", { channelGrants: [grant({ grantKind: "permanent", status: "grace", expiresAt: null })] }).allowed, false);
});

test("an exact content entitlement unlocks one-time policies but not another resource", () => {
  assert.deepEqual(resolve("one_time_only", { contentEntitlements: [entitlement()] }), { allowed: true, reason: "content_entitlement" });
  assert.equal(resolve("members_or_one_time", { contentEntitlements: [entitlement()] }).allowed, true);
  assert.equal(resolve("one_time_only", { contentEntitlements: [entitlement({ resourceId: "vod-2" })] }).allowed, false);
  assert.equal(resolve("one_time_only", { contentEntitlements: [entitlement({ buyerAddress: other })] }).allowed, false);
});

test("content entitlements remain exact to creator and resource kind", () => {
  assert.equal(resolve("one_time_only", { contentEntitlements: [entitlement({ creatorId: other })] }).allowed, false);
  assert.equal(resolve("one_time_only", { contentEntitlements: [entitlement({ resourceKind: "livestream" })] }).allowed, false);
});

test("only replay-included event tickets unlock the current canonical replay", () => {
  const ticket = entitlement({ resourceKind: "livestream", resourceId: "event-1", replayIncludedAtPurchase: true, currentCanonicalReplayId: "vod-1" });
  assert.equal(resolve("one_time_only", { contentEntitlements: [ticket] }).allowed, true);
  assert.equal(resolve("one_time_only", { contentEntitlements: [{ ...ticket, replayIncludedAtPurchase: false }] }).allowed, false);
  assert.equal(resolve("one_time_only", { contentEntitlements: [{ ...ticket, currentCanonicalReplayId: "vod-2" }] }).allowed, false);
});

test("canonical replay replacement revokes ticket access to the former replay only", () => {
  const ticket = entitlement({ resourceKind: "livestream", resourceId: "event-1", replayIncludedAtPurchase: true, currentCanonicalReplayId: "vod-replacement" });
  assert.equal(resolve("one_time_only", { contentEntitlements: [ticket] }).allowed, false);
  assert.equal(resolve("one_time_only", { policy: policy("one_time_only", { resourceId: "vod-replacement" }), contentEntitlements: [ticket] }).allowed, true);
});

test("unresolved policies preserve exact purchases but fail closed for everyone else", () => {
  const unresolved = policy(null, { resolutionState: "legacy_only" });
  assert.equal(resolve("members_only", { policy: unresolved }).allowed, false);
  assert.equal(resolve("members_only", { policy: unresolved, channelGrants: [grant()] }).allowed, false);
  assert.equal(resolve("members_only", { policy: unresolved, contentEntitlements: [entitlement()] }).allowed, true);
});

test("the playback repository and route are server-only, canonical-wallet, Store-free boundaries", async () => {
  const [repository, route, auth] = await Promise.all([
    readFile(new URL("../src/lib/access-repository.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/app/api/livepeer/playback/[playbackId]/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/lib/auth/server.ts", import.meta.url), "utf8"),
  ]);
  assert.match(repository, /import\s+["']server-only["']/);
  assert.doesNotMatch(repository, /commerce_entitlements|product_private_resources|products|orders/);
  assert.doesNotMatch(route, /commerce_entitlements|product_private_resources|findCommerceEntitlements|hasCommercePlaybackAccess/);
  assert.match(route, /embeddedWalletAddress/);
  assert.match(auth, /embeddedWalletAddress/);
  assert.doesNotMatch(repository, /URLSearchParams|searchParams|get\(["']wallet/);
  assert.match(repository, /if\s*\(error\)\s*return\s+["']new_reads["']/);
});

test("comparison mode keeps the patched legacy decision and new-read mode fails closed", () => {
  assert.equal(access.choosePlaybackDecision({ phase: "compare", legacyAllowed: true, newDecision: { allowed: false, reason: "access_required" } }), true);
  assert.equal(access.choosePlaybackDecision({ phase: "compare", legacyAllowed: false, newDecision: { allowed: true, reason: "content_entitlement" } }), false);
  assert.equal(access.choosePlaybackDecision({ phase: "new_reads", legacyAllowed: true, newDecision: { allowed: false, reason: "access_data_unavailable" } }), false);
  assert.equal(access.choosePlaybackDecision({ phase: "legacy_rollback_closed", legacyAllowed: true, newDecision: { allowed: false, reason: "access_required" } }), false);
});

test("canonical playback identity resolves only the Privy embedded wallet", () => {
  assert.equal(wallets.extractEmbeddedEvmWalletAddressFromUnknown({
    linked_accounts: [
      { type: "wallet", address: other, connector_type: "external" },
      { type: "wallet", address: viewer, wallet_client_type: "privy" },
    ],
  }), viewer);
  assert.equal(wallets.extractEmbeddedEvmWalletAddressFromUnknown({
    linked_accounts: [{ type: "wallet", address: other, connector_type: "external" }],
  }), null);
});
