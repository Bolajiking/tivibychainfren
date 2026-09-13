#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { base } from "@base-org/account/node";

await loadLocalEnv();

const BASE_MAINNET_CHAIN_ID = 8453;
const BASE_MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const required = [
  "CDP_API_KEY_ID", "CDP_API_KEY_SECRET", "CDP_WALLET_SECRET", "PAYMASTER_URL",
  "BASE_SUBSCRIPTION_OWNER_ADDRESS", "CRON_SECRET", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY",
];
const failures = [];
for (const key of required) if (!process.env[key]) failures.push(`${key} is missing`);
if ((process.env.CRON_SECRET?.length ?? 0) < 32) failures.push("CRON_SECRET must be at least 32 characters");
if (!/^0x[0-9a-fA-F]{40}$/.test(process.env.BASE_SUBSCRIPTION_OWNER_ADDRESS ?? "")) failures.push("BASE_SUBSCRIPTION_OWNER_ADDRESS is invalid");
if (process.env.RECURRING_MAINNET_ENABLED !== "true") failures.push("RECURRING_MAINNET_ENABLED must be true");

const vercel = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8"));
for (const [path, schedule] of [
  ["/api/internal/payments/reconcile", "0 1 * * *"],
  ["/api/internal/memberships/renew", "0 2 * * *"],
]) {
  if (!vercel.crons?.some((entry) => entry.path === path && entry.schedule === schedule)) failures.push(`missing Hobby-compatible daily cron ${path}`);
}
const migration = await readFile(new URL("../supabase/migrations/0033_recurring_access.sql", import.meta.url), "utf8");
for (const marker of ["recurring_payment_agreements", "recurring_renewal_attempts", "claim_due_recurring_agreements", "recurring_access_integrity_version", "interval '13 months'", "for update skip locked"]) {
  if (!migration.toLowerCase().includes(marker.toLowerCase())) failures.push(`migration marker missing: ${marker}`);
}
const blockerMigration = await readFile(new URL("../supabase/migrations/0035_release_blockers.sql", import.meta.url), "utf8");
for (const marker of ["mark_recurring_charge_started", "state='charging'", "manual_reconcile", "release_blocker_integrity_version"]) {
  if (!blockerMigration.toLowerCase().includes(marker.toLowerCase())) failures.push(`migration marker missing: ${marker}`);
}
const followupMigration = await readFile(new URL("../supabase/migrations/0036_release_blocker_followups.sql", import.meta.url), "utf8");
if (!followupMigration.includes("release_blocker_integrity_version")) failures.push("migration marker missing: 0036 release integrity");
const releaseWorkflow = await readFile(new URL("../.github/workflows/access-integration.yml", import.meta.url), "utf8");
if (!releaseWorkflow.includes("test:access-e2e:required")) failures.push("access-integration.yml does not require the unified access E2E story");

if (failures.length) fail(failures);
for (const [procedure, expected] of [
  ["recurring_access_integrity_version", 33],
  ["store_scope_integrity_version", 34],
  ["release_blocker_integrity_version", 36],
]) {
  const actual = await supabaseRpc(procedure);
  if (actual !== expected) fail([`${procedure} is ${String(actual)}, expected ${expected}`]);
}
const owner = await base.subscription.getOrCreateSubscriptionOwnerWallet({ walletName: process.env.BASE_SUBSCRIPTION_OWNER_WALLET_NAME || "tivi-recurring-memberships", testnet: false });
if (owner.address.toLowerCase() !== process.env.BASE_SUBSCRIPTION_OWNER_ADDRESS.toLowerCase()) fail(["CDP wallet does not match BASE_SUBSCRIPTION_OWNER_ADDRESS"]);

// Mainnet readiness is gated by an actual Base Sepolia renewal and revocation,
// never by a mocked response. The fixture is intentionally single-use.
if (!process.argv.includes("--execute-sandbox")) fail(["run with --execute-sandbox using a disposable Base Sepolia subscription fixture"]);
for (const key of ["RECURRING_PREFLIGHT_TESTNET_SUBSCRIPTION_ID", "RECURRING_PREFLIGHT_TESTNET_PAYER", "RECURRING_PREFLIGHT_TESTNET_RECIPIENT", "RECURRING_PREFLIGHT_TESTNET_AMOUNT"]) {
  if (!process.env[key]) failures.push(`${key} is missing`);
}
if (failures.length) fail(failures);
const fixture = {
  id: process.env.RECURRING_PREFLIGHT_TESTNET_SUBSCRIPTION_ID,
  payer: process.env.RECURRING_PREFLIGHT_TESTNET_PAYER,
  recipient: process.env.RECURRING_PREFLIGHT_TESTNET_RECIPIENT,
  amount: process.env.RECURRING_PREFLIGHT_TESTNET_AMOUNT,
};
const status = await base.subscription.getStatus({ id: fixture.id, testnet: true });
if (!status.isSubscribed || Number(status.remainingChargeInPeriod ?? 0) < Number(fixture.amount)) fail(["sandbox permission is inactive or underfunded"]);
const renewal = await base.subscription.charge({
  id: fixture.id, amount: fixture.amount, expectedPayer: fixture.payer,
  recipient: fixture.recipient, paymasterUrl: process.env.PAYMASTER_URL, testnet: true,
  walletName: process.env.BASE_SUBSCRIPTION_OWNER_WALLET_NAME || "tivi-recurring-memberships",
});
if (!renewal.success || !/^0x[0-9a-fA-F]{64}$/.test(renewal.id)) fail(["sandbox renewal did not return a transaction hash"]);
const revocation = await base.subscription.revoke({
  id: fixture.id, expectedPayer: fixture.payer, paymasterUrl: process.env.PAYMASTER_URL,
  testnet: true, walletName: process.env.BASE_SUBSCRIPTION_OWNER_WALLET_NAME || "tivi-recurring-memberships",
});
if (!revocation.success || !/^0x[0-9a-fA-F]{64}$/.test(revocation.id)) fail(["sandbox revocation did not return a transaction hash"]);

console.log(JSON.stringify({
  ok: true,
  chainId: BASE_MAINNET_CHAIN_ID,
  token: BASE_MAINNET_USDC,
  owner: owner.address,
  sandboxRenewal: "passed",
  sandboxRevocation: "passed",
}));

function fail(messages) {
  console.error(messages.map((message) => `- ${message}`).join("\n"));
  process.exit(1);
}

async function supabaseRpc(procedure) {
  const response = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/rpc/${procedure}`, {
    method: "POST",
    headers: {
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
      "content-type": "application/json",
    },
    body: "{}",
  });
  if (!response.ok) fail([`Supabase RPC ${procedure} failed (${response.status})`]);
  return response.json();
}

async function loadLocalEnv() {
  for (const relative of ["../.env.local", "../../.env.local", "../../../.env.local"]) {
    try {
      const raw = await readFile(new URL(relative, import.meta.url), "utf8");
      for (const line of raw.split("\n")) {
        const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
        if (!match || process.env[match[1]]) continue;
        process.env[match[1]] = match[2].replace(/^["']|["']$/g, "");
      }
    } catch { /* try the next repo/worktree location */ }
  }
}
