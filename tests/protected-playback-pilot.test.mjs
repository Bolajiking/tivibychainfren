import assert from "node:assert/strict";
import { test } from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

/**
 * Pilot checklist coverage that runs without provider accounts:
 * - a failed or unverifiable payment never reaches settlement or provisioning;
 * - the playback token route issues a Livepeer JWT only to the creator or an
 *   entitled viewer, in both the `compare` and `new_reads` rollout phases.
 * Route seams (Next, Supabase, Privy, Base RPC, Livepeer) are stubbed through
 * globalThis.__pilot so the real route and access code run unchanged.
 */

const creator = "0x1111111111111111111111111111111111111111";
const buyer = "0x2222222222222222222222222222222222222222";
const stranger = "0x3333333333333333333333333333333333333333";
const txHash = `0x${"ab".repeat(32)}`;
const intentId = "11111111-1111-4111-8111-111111111111";

const nextServerStub = `
export const NextResponse = {
  json(body, init = {}) {
    return new Response(JSON.stringify(body), {
      status: init.status ?? 200,
      headers: { "content-type": "application/json", ...(init.headers ?? {}) },
    });
  },
};`;

const configStub = `
export const config = { livepeer: { enabled: true }, supabase: { enabled: true }, payments: { usdcContract: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" } };
export const MOCK_MODE = false;`;

const settleStubs = {
  "next/server": nextServerStub,
  "@/lib/config": configStub,
  "@/lib/auth/owner": `
export async function resolveOwner() {
  const wallet = globalThis.__pilot.wallet;
  if (!wallet) { const error = new Error("missing_token"); error.status = 401; throw error; }
  return { walletAddress: wallet, walletAddresses: [wallet] };
}
export function authError(error) {
  return new Response(JSON.stringify({ ok: false, error: error.message }), { status: error.status ?? 401 });
}`,
  "@/lib/payments/verify": `
export async function verifyUsdcTransfer(input) {
  globalThis.__pilot.calls.push(["verify", input.txHash]);
  return globalThis.__pilot.verification;
}`,
  "@/lib/access-payment-provisioning": `
export async function provisionConfirmedAccessPayment(_db, intent) {
  globalThis.__pilot.calls.push(["provision", intent.id]);
  return { ok: true };
}`,
  "@/lib/commerce-mock": `
export function settleMockCommercePayment() { throw new Error("mock settlement must not run"); }
export function settleMockCreatorPayment() { throw new Error("mock settlement must not run"); }`,
  "@/lib/db/client": `
export function supabaseAdmin() {
  const pilot = globalThis.__pilot;
  return {
    from(table) {
      const chain = {
        select() { return chain; },
        eq() { return chain; },
        async maybeSingle() { return table === "payment_intents" ? { data: pilot.intent, error: null } : { data: null, error: null }; },
      };
      return chain;
    },
    async rpc(name, args) {
      pilot.calls.push(["rpc", name, args]);
      return { data: pilot.rpcResult ?? { outcome: "payment_confirmed" }, error: null };
    },
  };
}`,
};

const settleRoute = await loadTsModule(new URL("../src/app/api/payments/settle/route.ts", import.meta.url), { stubs: settleStubs });

function intentFor(moment, subjectKind) {
  const now = Date.now();
  return {
    id: intentId,
    payer: buyer,
    moment,
    recipient: creator,
    amount_usdc_units: 5_000_000,
    product_id: moment === "buy" ? "product-1" : null,
    checkout_session_id: null,
    offer_revision: 1,
    created_at: new Date(now - 60_000).toISOString(),
    expires_at: new Date(now + 15 * 60_000).toISOString(),
    settled_at: null,
    tx_hash: null,
    subject_kind: subjectKind,
    provisioning_state: "quoted",
    paid_at: null,
  };
}

async function settle({ moment, subjectKind, verification }) {
  globalThis.__pilot = { wallet: buyer, intent: intentFor(moment, subjectKind), verification, calls: [] };
  const response = await settleRoute.POST(new Request("https://tivi.test/api/payments/settle", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ moment, txHash, paymentIntentId: intentId }),
  }));
  return { status: response.status, body: await response.json(), calls: globalThis.__pilot.calls };
}

const writes = (calls) => calls.filter(([kind]) => kind === "rpc" || kind === "provision");

for (const [label, moment, subjectKind] of [
  ["one-time content unlock", "unlock", "content_offer"],
  ["channel plan", "subscribe", "channel_plan"],
  ["Store purchase", "buy", null],
]) {
  test(`failed ${label} payment grants nothing`, async () => {
    const failed = await settle({ moment, subjectKind, verification: { status: "invalid" } });
    assert.equal(failed.status, 402);
    assert.equal(failed.body.ok, false);
    assert.equal(failed.body.error, "tx_unverified");
    assert.deepEqual(writes(failed.calls), [], "a reverted or mismatched transfer must not reach settlement");
  });

  test(`unconfirmed ${label} payment stays retryable and grants nothing`, async () => {
    const pending = await settle({ moment, subjectKind, verification: { status: "unavailable" } });
    assert.equal(pending.status, 503);
    assert.equal(pending.body.error, "tx_verification_unavailable");
    assert.deepEqual(writes(pending.calls), []);
  });
}

test("a confirmed payment does reach settlement (control for the failure cases)", async () => {
  const confirmed = await settle({
    moment: "unlock",
    subjectKind: "content_offer",
    verification: { status: "valid", blockTimestamp: new Date() },
  });
  assert.equal(confirmed.status, 200);
  assert.ok(confirmed.calls.some(([kind, name]) => kind === "rpc" && name === "confirm_access_payment"));
  assert.ok(confirmed.calls.some(([kind]) => kind === "provision"));
});

test("a malformed transaction hash never asks the chain or the database", async () => {
  globalThis.__pilot = { wallet: buyer, intent: intentFor("unlock", "content_offer"), verification: { status: "valid" }, calls: [] };
  const response = await settleRoute.POST(new Request("https://tivi.test/api/payments/settle", {
    method: "POST",
    body: JSON.stringify({ moment: "unlock", txHash: "0xnot-a-hash", paymentIntentId: intentId }),
  }));
  assert.equal(response.status, 400);
  assert.deepEqual(globalThis.__pilot.calls, []);
});

const playbackStubs = {
  "next/server": nextServerStub,
  "@/lib/config": configStub,
  "@/lib/livepeer/playback": `
export async function getPlaybackInfo() {
  return { state: "ready", live: false, sources: [{ type: "hls", src: "https://playback.example/hls/provider-1/index.m3u8" }] };
}`,
  "@/lib/livepeer/playback-token": `
export async function createPlaybackToken(input) {
  globalThis.__pilot.tokens.push(input);
  return "signed-provider-jwt";
}
export function playbackTokenExpiresAt(now = Date.now()) { return now + 300000; }`,
  "@/lib/auth/server": `
export class PrivyAuthError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export async function requirePrivyUser() {
  const wallet = globalThis.__pilot.wallet;
  if (!wallet) throw new PrivyAuthError(401, "missing_token");
  return { userId: "privy:" + wallet, walletAddress: wallet, walletAddresses: [wallet], embeddedWalletAddress: wallet };
}`,
  "@/lib/access-repository": `
export async function readAccessFeaturePhase() {
  return { available: true, phase: globalThis.__pilot.phase };
}
export async function readPlaybackAccessSnapshot({ embeddedWalletAddress }) {
  const pilot = globalThis.__pilot;
  const policy = { creatorId: "${creator}", resourceKind: "vod", resourceId: "tivi-vod-1", policy: pilot.policy, resolutionState: "active" };
  const mine = (address) => Boolean(embeddedWalletAddress) && address === embeddedWalletAddress;
  return {
    policyLookup: { available: true, policy },
    policy,
    channelGrants: pilot.channelGrants.filter((grant) => mine(grant.memberAddress)),
    contentEntitlements: pilot.contentEntitlements.filter((entitlement) => mine(entitlement.buyerAddress)),
    dataAvailable: true,
  };
}
export async function recordAccessComparisonDivergence() {}`,
  "@/lib/db/client": `
export function supabaseAdmin() {
  const pilot = globalThis.__pilot;
  return {
    from(table) {
      const filters = {};
      const chain = {
        select() { return chain; },
        eq(column, value) { filters[column] = value; return chain; },
        async maybeSingle() {
          if (table !== "videos") return { data: null, error: null };
          return { data: {
            playback_id: "tivi-vod-1",
            creator_id: "${creator}",
            view_mode: pilot.legacyViewMode,
            paid_users: pilot.legacyPaidUsers,
            livepeer_playback_id: "provider-1",
          }, error: null };
        },
        then(resolve) {
          const rows = table === "subscriptions"
            ? pilot.legacySubscriptions.filter((row) => row.subscriber_address === filters.subscriber_address)
            : [];
          return Promise.resolve({ data: rows, error: null }).then(resolve);
        },
      };
      return chain;
    },
  };
}`,
};

process.env.LIVEPEER_PLAYBACK_ISSUER = "https://tivi.test";
process.env.LIVEPEER_PLAYBACK_PRIVATE_KEY = "server-private-key";
process.env.LIVEPEER_PLAYBACK_PUBLIC_KEY = "server-public-key";
const playbackRoute = await loadTsModule(new URL("../src/app/api/livepeer/playback/[playbackId]/route.ts", import.meta.url), { stubs: playbackStubs });

const past = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
const future = new Date(Date.now() + 24 * 60 * 60_000).toISOString();

async function play({ phase, wallet, policy = "members_or_one_time", contentEntitlements = [], channelGrants = [], legacyViewMode = "monthly", legacyPaidUsers = [], legacySubscriptions = [] }) {
  globalThis.__pilot = { phase, wallet, policy, contentEntitlements, channelGrants, legacyViewMode, legacyPaidUsers, legacySubscriptions, tokens: [] };
  const response = await playbackRoute.GET(
    new Request("https://tivi.test/api/livepeer/playback/tivi-vod-1?mode=vod", {
      headers: wallet ? { authorization: "Bearer privy-access-token" } : {},
    }),
    { params: Promise.resolve({ playbackId: "tivi-vod-1" }) },
  );
  const body = await response.json();
  return { status: response.status, body, tokens: globalThis.__pilot.tokens };
}

function assertGranted(result) {
  assert.equal(result.status, 200);
  assert.equal(result.body.state, "ready");
  assert.equal(result.body.token, "signed-provider-jwt");
  assert.equal(result.tokens.length, 1);
  assert.equal(result.tokens[0].playbackId, "provider-1", "the JWT must be bound to the provider id, not TiVi's id");
  assert.ok(result.body.tokenExpiresAt - Date.now() <= 300_000);
}

function assertDenied(result, status) {
  assert.equal(result.status, status);
  assert.equal(result.body.state, "denied");
  assert.equal(result.body.token, undefined);
  assert.equal(result.tokens.length, 0, "a denied viewer must never cause a provider JWT to be minted");
}

const entitlement = { creatorId: creator, buyerAddress: buyer, resourceKind: "vod", resourceId: "tivi-vod-1" };
const activeGrant = { creatorId: creator, memberAddress: buyer, grantKind: "monthly", status: "active", startsAt: past, expiresAt: future };
const expiredGrant = { ...activeGrant, status: "expired", expiresAt: past };

for (const phase of ["new_reads", "legacy_rollback_closed"]) {
  test(`${phase}: creator, one-time buyer and active member receive a token`, async () => {
    assertGranted(await play({ phase, wallet: creator }));
    assertGranted(await play({ phase, wallet: buyer, contentEntitlements: [entitlement] }));
    assertGranted(await play({ phase, wallet: buyer, channelGrants: [activeGrant] }));
  });

  test(`${phase}: anonymous, unrelated, expired and failed-payment viewers are denied without a token`, async () => {
    assertDenied(await play({ phase, wallet: null }), 401);
    assertDenied(await play({ phase, wallet: stranger, contentEntitlements: [entitlement], channelGrants: [activeGrant] }), 403);
    assertDenied(await play({ phase, wallet: buyer, channelGrants: [expiredGrant] }), 403);
    // A failed payment leaves no entitlement row behind, which is this case.
    assertDenied(await play({ phase, wallet: buyer }), 403);
  });

  test(`${phase}: a Store purchase never unlocks members-only playback`, async () => {
    assertDenied(await play({ phase, wallet: buyer, policy: "members_only", contentEntitlements: [] }), 403);
  });
}

test("compare: legacy rules decide, and the same viewers are denied without a token", async () => {
  assertGranted(await play({ phase: "compare", wallet: creator }));
  assertGranted(await play({ phase: "compare", wallet: buyer, legacySubscriptions: [{ subscriber_address: buyer, expires_at: future }] }));
  assertGranted(await play({ phase: "compare", wallet: buyer, legacyViewMode: "one-time", legacyPaidUsers: [buyer] }));
  assertDenied(await play({ phase: "compare", wallet: null }), 401);
  assertDenied(await play({ phase: "compare", wallet: stranger, legacySubscriptions: [{ subscriber_address: buyer, expires_at: future }] }), 403);
  assertDenied(await play({ phase: "compare", wallet: buyer, legacySubscriptions: [{ subscriber_address: buyer, expires_at: past }] }), 403);
  assertDenied(await play({ phase: "compare", wallet: buyer, legacyViewMode: "one-time" }), 403);
});
