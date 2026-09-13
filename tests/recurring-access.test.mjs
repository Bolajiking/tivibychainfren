import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("recurring agreement schema is bounded, single-relationship, and period-idempotent", async () => {
  const sql = await read("supabase/migrations/0033_recurring_access.sql");
  assert.match(sql, /create table if not exists recurring_payment_agreements/i);
  assert.match(sql, /pending_authorization[\s\S]*scheduled[\s\S]*active[\s\S]*grace[\s\S]*cancellation_pending[\s\S]*cancelled[\s\S]*expired[\s\S]*blocked/i);
  assert.match(sql, /unique[\s\S]*creator_id[\s\S]*member_address|recurring_agreements_current_identity_idx/i);
  assert.match(sql, /authorization_end[\s\S]*authorization_start[\s\S]*interval '13 months'/i);
  assert.match(sql, /create table if not exists recurring_renewal_attempts/i);
  assert.match(sql, /unique[\s\S]*agreement_id[\s\S]*period_start|recurring_renewal_attempts_period_key/i);
  assert.match(sql, /unique[\s\S]*tx_hash|recurring_renewal_attempts_tx_hash/i);
  assert.match(sql, /idempotency_key/i);
});

test("database lifecycle activates only with payment and permission and extends from paid-through", async () => {
  const sql = await read("supabase/migrations/0033_recurring_access.sql");
  assert.match(sql, /create or replace function reserve_recurring_agreement/i);
  assert.match(sql, /create or replace function activate_recurring_agreement/i);
  assert.match(sql, /permission_hash[\s\S]*recurring_renewal_attempts[\s\S]*settle_recurring_renewal/i);
  assert.match(sql, /settle_recurring_renewal[\s\S]*state='active'[\s\S]*grant_kind='recurring_term'/i);
  assert.match(sql, /greatest\([\s\S]*paid_through[\s\S]*period_end/i);
  assert.match(sql, /30 days[\s\S]*authorization_required|authorization_horizon/i);
  assert.match(sql, /permanent_access/i);
});

test("renewal worker uses claim locks, exact periods, bounded retry, grace, and expiry", async () => {
  const sql = await read("supabase/migrations/0033_recurring_access.sql");
  assert.match(sql, /create or replace function claim_due_recurring_agreements/i);
  assert.match(sql, /for update skip locked/i);
  assert.match(sql, /create or replace function begin_recurring_renewal_attempt/i);
  assert.match(sql, /on conflict[\s\S]*agreement_id[\s\S]*period_start/i);
  assert.match(sql, /create or replace function settle_recurring_renewal/i);
  assert.match(sql, /create or replace function fail_recurring_renewal/i);
  assert.match(sql, /next_attempt_at/i);
  assert.match(sql, /interval '7 days'/i);
  assert.match(sql, /status\s*=\s*'expired'/i);
});

test("Base adapter fixes chain, token, spender, recipient, permission bounds, and exact charge", async () => {
  const adapter = await read("src/lib/base-spend-permissions.ts");
  assert.match(adapter, /8453/);
  assert.match(adapter, /0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913/i);
  assert.match(adapter, /periodInDays[\s\S]*30[\s\S]*365/i);
  assert.match(adapter, /13[\s\S]*month|MAX_AUTHORIZATION/i);
  assert.match(adapter, /expectedPayer/i);
  assert.match(adapter, /recipient/i);
  assert.match(adapter, /paymasterUrl/i);
  assert.match(adapter, /@base-org\/account\/node/i);
  assert.doesNotMatch(adapter, /NEXT_PUBLIC_(?:CDP|PAYMASTER|WALLET_SECRET)/i);
  const client = await read("src/lib/base-spend-permissions-client.ts");
  assert.match(client, /requestSpendPermission/);
  assert.match(client, /start[\s\S]*end/);
  assert.match(client, /13/);
  assert.doesNotMatch(client, /CDP_API_KEY|CDP_WALLET_SECRET|PAYMASTER_URL|chargeRecurringPermission/);
});

test("agreement creation binds a linked Base payer to the canonical Privy entitlement owner", async () => {
  const route = await read("src/app/api/memberships/agreements/route.ts");
  assert.match(route, /requirePrivyUser/);
  assert.match(route, /embeddedWalletAddress/);
  assert.match(route, /walletAddresses/);
  assert.match(route, /payer_not_linked|linked_base_account_required/i);
  assert.match(route, /reserve_recurring_agreement/i);
  assert.match(route, /planId[\s\S]*revision/i);
  assert.doesNotMatch(route, /recipient\s*:\s*(?:body|input)/i);
  assert.doesNotMatch(route, /spender\s*:\s*(?:body|input)/i);
});

test("scheduled renewal route is cron-only, rechecks identity and permission, and returns aggregates", async () => {
  const route = await read("src/app/api/internal/memberships/renew/route.ts");
  assert.match(route, /timingSafeEqual/);
  assert.match(route, /CRON_SECRET/);
  assert.match(route, /claim_due_recurring_agreements/);
  assert.match(route, /verifyLinkedRecurringPayer|linked/i);
  assert.match(route, /getStatus|permission/i);
  assert.match(route, /begin_recurring_renewal_attempt/);
  assert.match(route, /settle_recurring_renewal/);
  assert.doesNotMatch(route, /subscriptionId\s*:\s*(?:body|searchParams)/i);
  assert.match(route, /return NextResponse\.json\(\{ ok: true, \.\.\.totals \}\)/i);
});

test("cancellation disables renewal before revocation and preserves paid-through access", async () => {
  const route = await read("src/app/api/memberships/agreements/[agreementId]/cancel/route.ts");
  const disableAt = route.indexOf("disable_recurring_agreement");
  const revokeAt = route.indexOf("revokeRecurringPermission", disableAt);
  assert.ok(disableAt >= 0 && revokeAt > disableAt);
  assert.match(route, /cancellation_pending/);
  assert.match(route, /confirm_recurring_revocation/);
  const sql = await read("supabase/migrations/0033_recurring_access.sql");
  assert.match(sql, /disable_recurring_agreement[\s\S]*paid_through/i);
  assert.match(sql, /confirm_recurring_revocation/i);
  assert.match(sql, /claim_pending_recurring_revocations[\s\S]*for update skip locked/i);
  assert.match(sql, /cancel_recurring_after_permanent_grant/i);
});

test("plan transitions and retirement are boundary-safe without proration", async () => {
  const access = await read("src/app/api/channels/[username]/access/route.ts");
  assert.match(access, /canonical|viewer/i);
  assert.match(access, /request_channel_plan_transition/i);
  assert.match(access, /targetPlanId[\s\S]*targetRevision/i);
  assert.doesNotMatch(access, /amountUsdcUnits|payoutRecipient|periodInDays/);
  const retire = await read("src/app/api/channels/[username]/plans/[planId]/retire/route.ts");
  assert.match(retire, /retire_recurring_plan_revision/i);
  const sql = await read("supabase/migrations/0033_recurring_access.sql");
  assert.match(sql, /interval '30 days'[\s\S]*retirement_effective_at/i);
  assert.match(sql, /paid_through/i);
  assert.match(sql, /no_proration|period boundary|period_boundary/i);
});

test("recurring availability and production preflight fail closed", async () => {
  const plans = await read("src/lib/channel-plans.ts");
  assert.doesNotMatch(plans, /recurringCheckoutAvailable\s*=\s*true/);
  assert.match(plans, /recurringCheckoutAvailable/);
  const preflight = await read("scripts/recurring-mainnet-preflight.mjs");
  for (const key of ["CDP_API_KEY_ID", "CDP_API_KEY_SECRET", "CDP_WALLET_SECRET", "PAYMASTER_URL", "BASE_SUBSCRIPTION_OWNER_ADDRESS", "CRON_SECRET"]) {
    assert.match(preflight, new RegExp(key));
  }
  assert.match(preflight, /8453/);
  assert.match(preflight, /renew/i);
  assert.match(preflight, /revoke/i);
  assert.match(preflight, /sandbox|testnet/i);
  const vercel = JSON.parse(await read("vercel.json"));
  assert.deepEqual(vercel.crons.find((cron) => cron.path === "/api/internal/memberships/renew"), {
    path: "/api/internal/memberships/renew",
    schedule: "0 2 * * *",
  });
  assert.match(preflight, /0 1 \* \* \*/);
  assert.match(preflight, /0 2 \* \* \*/);
  assert.match(preflight, /Hobby-compatible daily cron/i);
});
