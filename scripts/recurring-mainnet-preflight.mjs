#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { base } from "@base-org/account/node";

const BASE_MAINNET_CHAIN_ID = 8453;
const BASE_MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const required = [
  "CDP_API_KEY_ID", "CDP_API_KEY_SECRET", "CDP_WALLET_SECRET", "PAYMASTER_URL",
  "BASE_SUBSCRIPTION_OWNER_ADDRESS", "CRON_SECRET",
];
const failures = [];
for (const key of required) if (!process.env[key]) failures.push(`${key} is missing`);
if ((process.env.CRON_SECRET?.length ?? 0) < 32) failures.push("CRON_SECRET must be at least 32 characters");
if (!/^0x[0-9a-fA-F]{40}$/.test(process.env.BASE_SUBSCRIPTION_OWNER_ADDRESS ?? "")) failures.push("BASE_SUBSCRIPTION_OWNER_ADDRESS is invalid");
if (process.env.RECURRING_MAINNET_ENABLED !== "true") failures.push("RECURRING_MAINNET_ENABLED must be true");

const vercel = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8"));
for (const path of ["/api/internal/payments/reconcile", "/api/internal/memberships/renew"]) {
  if (!vercel.crons?.some((entry) => entry.path === path && entry.schedule === "*/5 * * * *")) failures.push(`missing five-minute cron ${path}`);
}
const migration = await readFile(new URL("../supabase/migrations/0033_recurring_access.sql", import.meta.url), "utf8");
for (const marker of ["recurring_payment_agreements", "recurring_renewal_attempts", "claim_due_recurring_agreements", "recurring_access_integrity_version", "interval '13 months'", "for update skip locked"]) {
  if (!migration.toLowerCase().includes(marker.toLowerCase())) failures.push(`migration marker missing: ${marker}`);
}

if (failures.length) fail(failures);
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
