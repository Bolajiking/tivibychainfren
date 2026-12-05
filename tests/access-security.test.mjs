import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { loadTsModule } from "./helpers/load-ts-module.mjs";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const creator = "0x1111111111111111111111111111111111111111";
const viewer = "0x2222222222222222222222222222222222222222";

test("payer identity, accepted price, recipient, and revision stay server-owned", async () => {
  const [quote, settle, migration] = await Promise.all([
    read("src/app/api/payments/quote/route.ts"),
    read("src/app/api/payments/settle/route.ts"),
    read("supabase/migrations/0032_access_settlement.sql"),
  ]);
  assert.match(quote, /resolveOwner/);
  assert.match(quote, /owner\.walletAddress/);
  assert.match(quote, /reserve_access_payment_intent/);
  assert.doesNotMatch(quote, /p_(?:payer|recipient|accepted_payout_recipient)\s*:\s*input/i);
  assert.doesNotMatch(quote, /p_(?:amount_usdc_units|accepted_offer_revision)\s*:\s*input/i);
  assert.match(settle, /expectedSender:\s*payer/i);
  assert.match(settle, /expectedRecipient:\s*recipient/i);
  assert.match(settle, /expectedAmountUnits:\s*BigInt\(units\)/i);
  assert.match(migration, /accepted_offer_revision/i);
  assert.match(migration, /accepted_payout_recipient/i);
});

test("content purchases and Store purchases cannot cross authorization scope", async () => {
  const access = await loadTsModule(new URL("../src/lib/access-resolver.ts", import.meta.url));
  const base = {
    viewerWallet: viewer,
    resource: { creatorId: creator, resourceKind: "vod", resourceId: "vod-a" },
    policy: { creatorId: creator, resourceKind: "vod", resourceId: "vod-a", policy: "one_time_only", resolutionState: "active" },
    channelGrants: [],
    now: Date.parse("2026-09-01T00:00:00Z"),
  };
  assert.equal(access.resolvePlaybackAccess({ ...base, contentEntitlements: [{ creatorId: creator, buyerAddress: viewer, resourceKind: "vod", resourceId: "vod-b" }] }).allowed, false);
  assert.equal(access.resolvePlaybackAccess({ ...base, contentEntitlements: [], storeEntitlements: [viewer], orders: [{ buyerAddress: viewer }] }).allowed, false);
  assert.equal(access.resolvePlaybackAccess({ ...base, contentEntitlements: [{ creatorId: creator, buyerAddress: viewer, resourceKind: "vod", resourceId: "vod-a" }] }).allowed, true);
});

test("access tables and mutation functions reject direct browser roles", async () => {
  const [domain, settlement, recurring] = await Promise.all([
    read("supabase/migrations/0031_access_domains.sql"),
    read("supabase/migrations/0032_access_settlement.sql"),
    read("supabase/migrations/0033_recurring_access.sql"),
  ]);
  for (const table of ["channel_access_grants", "content_entitlements", "access_migration_quarantine"]) {
    assert.match(domain, new RegExp(`revoke all on ${table} from public, anon, authenticated`, "i"));
  }
  assert.match(recurring, /revoke all on recurring_payment_agreements, recurring_renewal_attempts from public, anon, authenticated/i);
  for (const fn of ["reserve_access_payment_intent", "confirm_access_payment", "settle_channel_access_intent", "settle_content_access_intent"]) {
    assert.match(settlement, new RegExp(`revoke all on function ${fn}\\([^;]+from public, anon, authenticated`, "i"));
  }
});

test("duplicate, expired, and unconfirmed payment evidence fails closed", async () => {
  const migration = await read("supabase/migrations/0032_access_settlement.sql");
  assert.match(migration, /tx_already_settled/);
  assert.match(migration, /intent_already_settled/);
  assert.match(migration, /payment_arrived_after_expiry/);
  assert.match(migration, /payment_not_confirmed/);
  assert.match(migration, /for update/i);
  assert.match(migration, /unique[\s\S]*tx_hash|tx_hash[\s\S]*unique/i);
});

test("protected playback and digital delivery leak no durable private credentials", async () => {
  const [playback, token, purchases, digital] = await Promise.all([
    read("src/app/api/livepeer/playback/[playbackId]/route.ts"),
    read("src/lib/livepeer/playback-token.ts"),
    read("src/app/api/purchases/route.ts"),
    read("src/app/api/orders/[orderId]/digital/route.ts"),
  ]);
  assert.match(playback, /requirePrivyUser/);
  assert.match(playback, /no-store/);
  assert.match(token, /exp/);
  assert.doesNotMatch(purchases, /resource_reference|signedUrl|LIVEPEER_PLAYBACK_PRIVATE_KEY/);
  assert.ok(digital.indexOf("requirePrivyUser") < digital.indexOf("product_private_resources"));
  assert.match(digital, /buyer_address/);
  assert.match(digital, /createSignedUrl[\s\S]*300/);
  assert.match(digital, /cache-control["']:\s*["']no-store/i);
});

test("recurring credentials are server-only and cancellation wins before revocation", async () => {
  const [server, client, cancel, renew] = await Promise.all([
    read("src/lib/base-spend-permissions.ts"),
    read("src/lib/base-spend-permissions-client.ts"),
    read("src/app/api/memberships/agreements/[agreementId]/cancel/route.ts"),
    read("src/app/api/internal/memberships/renew/route.ts"),
  ]);
  assert.match(server, /CDP_API_KEY_SECRET/);
  assert.doesNotMatch(client, /CDP_API_KEY|CDP_WALLET_SECRET|PAYMASTER_URL/);
  assert.ok(cancel.lastIndexOf("disable_recurring_agreement") < cancel.lastIndexOf("revokeRecurringPermission"));
  assert.match(renew, /claim_due_recurring_agreements/);
  assert.match(renew, /begin_recurring_renewal_attempt/);
  assert.match(renew, /timingSafeEqual/);
});

test("migration ambiguity blocks release phases until authorization-impacting rows are resolved", async () => {
  const checker = await read("scripts/access-migration-check.mjs");
  assert.match(checker, /authorization-impacting quarantine/i);
  assert.match(checker, /ambiguous_resource_policy/);
  assert.match(checker, /store_scope_quarantine/);
  assert.match(checker, /new_reads[\s\S]*unresolved|unresolved[\s\S]*new_reads/i);
  assert.match(checker, /legacy_rollback_closed[\s\S]*unresolved|unresolved[\s\S]*legacy_rollback_closed/i);
});

test("release CI requires the executable unified access integration story", async () => {
  const [workflow, e2e, packageJson] = await Promise.all([
    read(".github/workflows/access-integration.yml"),
    read("tests/unified-access-e2e.test.mjs"),
    read("package.json").then(JSON.parse),
  ]);
  assert.equal(packageJson.scripts["test:access-e2e:required"], "REQUIRE_ACCESS_E2E=1 node --test tests/unified-access-e2e.test.mjs");
  assert.match(workflow, /environment:\s*access-integration/i);
  assert.match(workflow, /test:access-e2e:required/);
  assert.match(workflow, /schema-drift-check/);
  assert.match(workflow, /access-migration-check/);
  assert.match(workflow, /REQUIRE_ACCESS_DATABASE_CHECK:\s*["']1["']/);
  assert.match(workflow, /npm run build/);
  for (const marker of ["public guest", "follower", "permanent", "fixed", "monthly", "annual", "members_only", "one_time_only", "members_or_one_time", "physical", "digital", "renewal", "cancellation", "Purchases"]) {
    assert.match(e2e, new RegExp(marker, "i"));
  }
  assert.match(e2e, /REQUIRE_ACCESS_E2E/);
  assert.match(e2e, /after\s*\(/);
  assert.match(e2e, /tivi_access_e2e_/);
  assert.match(e2e, /createHash/);
});

test("live release preflights require every unified access integrity boundary", async () => {
  const [schema, payments, recurring] = await Promise.all([
    read("scripts/schema-drift-check.mjs"),
    read("scripts/payment-mainnet-preflight.mjs"),
    read("scripts/recurring-mainnet-preflight.mjs"),
  ]);
  for (const marker of [
    "channel_access_plans", "channel_access_grants", "content_access_policies", "content_entitlements",
    "recurring_payment_agreements", "recurring_renewal_attempts", "product_private_resources",
    "access_settlement_integrity_version", "recurring_access_integrity_version", "store_scope_integrity_version", "release_blocker_integrity_version",
  ]) assert.match(schema, new RegExp(marker, "i"));
  for (const [marker, version] of [["access_settlement_integrity_version", 32], ["recurring_access_integrity_version", 33], ["store_scope_integrity_version", 34], ["release_blocker_integrity_version", 36], ["physical_checkout_integrity_version", 37]]) {
    assert.match(schema, new RegExp(`${marker}[\\s\\S]*${version}`, "i"));
    assert.match(payments, new RegExp(`${marker}[\\s\\S]*${version}`, "i"));
  }
  assert.match(recurring, /recurring_access_integrity_version[\s\S]*33/i);
  assert.match(recurring, /store_scope_integrity_version[\s\S]*34/i);
  assert.match(recurring, /release_blocker_integrity_version[\s\S]*36/i);
  assert.match(recurring, /access-integration\.yml/);
});
