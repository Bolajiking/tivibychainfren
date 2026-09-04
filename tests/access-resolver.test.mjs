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
const resource = (overrides = {}) => ({ creatorId: creator, resourceKind: "vod", resourceId: "vod-1", ...overrides });
const grant = (overrides = {}) => ({ creatorId: creator, memberAddress: viewer, grantKind: "fixed_term", status: "active", startsAt: "2026-08-01T00:00:00.000Z", expiresAt: "2026-10-01T00:00:00.000Z", cancelledAt: null, ...overrides });
const entitlement = (overrides = {}) => ({ creatorId: creator, buyerAddress: viewer, resourceKind: "vod", resourceId: "vod-1", ...overrides });

function resolve(policyName, overrides = {}) {
  return access.resolvePlaybackAccess({ viewerWallet: viewer, resource: resource(), policy: policy(policyName), channelGrants: [], contentEntitlements: [], now, ...overrides });
}

test("owner and public resources are admitted before paid access checks", () => {
  assert.deepEqual(resolve("members_only", { viewerWallet: creator }), { allowed: true, reason: "creator_owner" });
  assert.deepEqual(resolve("members_only", { viewerWallet: creator, dataAvailable: false }), { allowed: true, reason: "creator_owner" });
  assert.deepEqual(resolve("members_only", { viewerWallet: creator, policy: null }), { allowed: true, reason: "creator_owner" });
  assert.deepEqual(resolve("members_only", { viewerWallet: creator, policy: policy(null, { resolutionState: "legacy_only" }) }), { allowed: true, reason: "creator_owner" });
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

test("a policy whose identity differs from the authoritative resource fails closed", () => {
  for (const mismatchedPolicy of [
    policy("public", { creatorId: other }),
    policy("public", { resourceKind: "livestream" }),
    policy("public", { resourceId: "vod-2" }),
  ]) {
    assert.deepEqual(resolve("public", { policy: mismatchedPolicy }), { allowed: false, reason: "access_policy_mismatch" });
  }
});

test("only replay-included event tickets unlock the current canonical replay", () => {
  const ticket = entitlement({ resourceKind: "livestream", resourceId: "event-1", livestreamEventId: "11111111-1111-4111-8111-111111111111", currentCanonicalReplayEventId: "11111111-1111-4111-8111-111111111111", replayIncludedAtPurchase: true, currentCanonicalReplayId: "vod-1" });
  assert.equal(resolve("one_time_only", { contentEntitlements: [ticket] }).allowed, true);
  assert.equal(resolve("one_time_only", { contentEntitlements: [{ ...ticket, replayIncludedAtPurchase: false }] }).allowed, false);
  assert.equal(resolve("one_time_only", { contentEntitlements: [{ ...ticket, currentCanonicalReplayId: "vod-2" }] }).allowed, false);
  assert.equal(resolve("one_time_only", { contentEntitlements: [{ ...ticket, currentCanonicalReplayEventId: "22222222-2222-4222-8222-222222222222" }] }).allowed, false);
});

test("canonical replay replacement revokes ticket access to the former replay only", () => {
  const ticket = entitlement({ resourceKind: "livestream", resourceId: "event-1", livestreamEventId: "11111111-1111-4111-8111-111111111111", currentCanonicalReplayEventId: "11111111-1111-4111-8111-111111111111", replayIncludedAtPurchase: true, currentCanonicalReplayId: "vod-replacement" });
  assert.equal(resolve("one_time_only", { contentEntitlements: [ticket] }).allowed, false);
  assert.equal(resolve("one_time_only", {
    resource: resource({ resourceId: "vod-replacement" }),
    policy: policy("one_time_only", { resourceId: "vod-replacement" }),
    contentEntitlements: [ticket],
  }).allowed, true);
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
  assert.doesNotMatch(repository, /if\s*\(error\)\s*return\s+["']new_reads["']/);
  assert.match(repository, /available:\s*false/);
  assert.match(repository, /knownPolicyLookup/);
  assert.match(route, /featureState\.available/);
  assert.match(route, /status:\s*503/);
  assert.match(route, /playbackAuthenticationMode/);
  assert.match(route, /authErrorStatus/);
});

test("comparison mode keeps the patched legacy decision and new-read mode fails closed", () => {
  assert.equal(access.choosePlaybackDecision({ phase: "compare", legacyAllowed: true, newDecision: { allowed: false, reason: "access_required" } }), true);
  assert.equal(access.choosePlaybackDecision({ phase: "compare", legacyAllowed: false, newDecision: { allowed: true, reason: "content_entitlement" } }), false);
  assert.equal(access.choosePlaybackDecision({ phase: "new_reads", legacyAllowed: true, newDecision: { allowed: false, reason: "access_data_unavailable" } }), false);
  assert.equal(access.choosePlaybackDecision({ phase: "legacy_rollback_closed", legacyAllowed: true, newDecision: { allowed: false, reason: "access_required" } }), false);
});

test("comparison authentication is optional on legacy-public playback and deferred on legacy-protected playback", () => {
  assert.equal(access.playbackAuthenticationMode({ phase: "compare", legacyRequiresAuth: false, newPolicyIsPublic: false, hasAuthorizationHeader: false }), "none");
  assert.equal(access.playbackAuthenticationMode({ phase: "compare", legacyRequiresAuth: false, newPolicyIsPublic: false, hasAuthorizationHeader: true }), "optional");
  assert.equal(access.playbackAuthenticationMode({ phase: "compare", legacyRequiresAuth: true, newPolicyIsPublic: true, hasAuthorizationHeader: false }), "required_after_comparison");
  assert.equal(access.playbackAuthenticationMode({ phase: "new_reads", legacyRequiresAuth: false, newPolicyIsPublic: true, hasAuthorizationHeader: true }), "none");
  assert.equal(access.playbackAuthenticationMode({ phase: "new_reads", legacyRequiresAuth: false, newPolicyIsPublic: false, hasAuthorizationHeader: false }), "required");
  assert.equal(access.playbackAuthenticationFailureStatus({ mode: "required_after_comparison", authErrorStatus: null }), 401);
  assert.equal(access.playbackAuthenticationFailureStatus({ mode: "required_after_comparison", authErrorStatus: 503 }), 503);
  assert.equal(access.playbackAuthenticationFailureStatus({ mode: "optional", authErrorStatus: 401 }), null);
});

test("the full role by policy matrix keeps every entitlement in its intended scope", () => {
  const policies = ["public", "members_only", "one_time_only", "members_or_one_time"];
  const protectedExpected = (member, buyer) => ({ public: true, members_only: member || buyer, one_time_only: buyer, members_or_one_time: member || buyer });
  const roles = [
    { name: "owner", viewerWallet: creator, expected: { public: true, members_only: true, one_time_only: true, members_or_one_time: true } },
    { name: "visitor", viewerWallet: null, expected: protectedExpected(false, false) },
    { name: "follower", follows: [viewer], expected: protectedExpected(false, false) },
    { name: "permanent member", channelGrants: [grant({ grantKind: "permanent", expiresAt: null })], expected: protectedExpected(true, false) },
    { name: "fixed member", channelGrants: [grant()], expected: protectedExpected(true, false) },
    { name: "recurring member", channelGrants: [grant({ grantKind: "recurring_term" })], expected: protectedExpected(true, false) },
    { name: "recurring grace", channelGrants: [grant({ grantKind: "recurring_term", status: "grace" })], expected: protectedExpected(true, false) },
    { name: "cancelled at period end", channelGrants: [grant({ grantKind: "recurring_term", cancelledAt: "2026-08-20T00:00:00.000Z" })], expected: protectedExpected(true, false) },
    { name: "expired fixed", channelGrants: [grant({ expiresAt: "2026-08-20T00:00:00.000Z" })], expected: protectedExpected(false, false) },
    { name: "expired recurring", channelGrants: [grant({ grantKind: "recurring_term", status: "expired" })], expected: protectedExpected(false, false) },
    { name: "scheduled member", channelGrants: [grant({ status: "scheduled" })], expected: protectedExpected(false, false) },
    { name: "cancelled member", channelGrants: [grant({ status: "cancelled" })], expected: protectedExpected(false, false) },
    { name: "exact content buyer", contentEntitlements: [entitlement()], expected: protectedExpected(false, true) },
    { name: "other-content buyer", contentEntitlements: [entitlement({ resourceId: "vod-2" })], expected: protectedExpected(false, false) },
    { name: "Store buyer", storeEntitlements: [viewer], expected: protectedExpected(false, false) },
  ];

  for (const role of roles) {
    for (const policyName of policies) {
      assert.equal(resolve(policyName, role).allowed, role.expected[policyName], `${role.name} against ${policyName}`);
    }
  }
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
