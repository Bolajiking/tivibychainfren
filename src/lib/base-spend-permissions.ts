import "server-only";

import { base } from "@base-org/account/node";
import { fetchPermission, getPermissionStatus } from "@base-org/account/spend-permission/node";
import type { Address } from "viem";

export const BASE_MAINNET_CHAIN_ID = 8453;
export const BASE_MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
export const MAX_AUTHORIZATION_MONTHS = 13;
export const AUTHORIZATION_HORIZON_DAYS = 30;

export type RecurringInterval = "monthly" | "annual";

export interface ExpectedRecurringPermission {
  permissionHash: string;
  payer: string;
  spender: string;
  recipient: string;
  amountUsdcUnits: bigint;
  interval: RecurringInterval;
  startsAt: Date;
  endsAt?: Date;
}

export function periodInDays(interval: RecurringInterval) {
  return interval === "monthly" ? 30 : 365;
}

export function maximumAuthorizationEnd(startsAt: Date) {
  const day = startsAt.getUTCDate();
  const end = new Date(startsAt);
  end.setUTCDate(1);
  end.setUTCMonth(end.getUTCMonth() + MAX_AUTHORIZATION_MONTHS);
  const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate();
  end.setUTCDate(Math.min(day, lastDay));
  return end;
}

export function buildBoundedPermissionFields(input: Omit<ExpectedRecurringPermission, "permissionHash" | "recipient" | "endsAt">) {
  const now = Date.now();
  if (input.startsAt.getTime() > now + AUTHORIZATION_HORIZON_DAYS * 86_400_000) {
    throw new Error("authorization_too_early");
  }
  return {
    account: normalizeAddress(input.payer),
    spender: normalizeAddress(input.spender),
    token: BASE_MAINNET_USDC,
    chainId: BASE_MAINNET_CHAIN_ID,
    allowance: input.amountUsdcUnits,
    periodInDays: periodInDays(input.interval),
    start: input.startsAt,
    end: maximumAuthorizationEnd(input.startsAt),
  };
}

export async function verifyRecurringPermission(expected: ExpectedRecurringPermission) {
  const permission = await fetchPermission({ permissionHash: expected.permissionHash });
  if (!permission || permission.chainId !== BASE_MAINNET_CHAIN_ID) return { ok: false as const, error: "wrong_chain" };
  const fields = permission.permission;
  const expectedEnd = expected.endsAt ?? maximumAuthorizationEnd(expected.startsAt);
  if (
    normalizeAddress(fields.account) !== normalizeAddress(expected.payer)
    || normalizeAddress(fields.spender) !== normalizeAddress(expected.spender)
    || normalizeAddress(fields.token) !== BASE_MAINNET_USDC.toLowerCase()
    || BigInt(fields.allowance) !== expected.amountUsdcUnits
    || Number(fields.period) !== periodInDays(expected.interval) * 86_400
    || Math.abs(Number(fields.start) * 1000 - expected.startsAt.getTime()) > 300_000
    || Number(fields.end) * 1000 > expectedEnd.getTime()
    || Number(fields.end) * 1000 <= Number(fields.start) * 1000
  ) return { ok: false as const, error: "permission_mismatch" };
  const status = await getPermissionStatus(permission, { rpcUrl: process.env.BASE_RPC_URL });
  return {
    ok: true as const,
    active: status.isActive,
    revoked: status.isRevoked,
    remainingSpend: status.remainingSpend,
    permissionHash: expected.permissionHash.toLowerCase(),
    authorizationStart: new Date(Number(fields.start) * 1000),
    authorizationEnd: new Date(Number(fields.end) * 1000),
  };
}

export async function chargeRecurringPermission(input: {
  subscriptionId: string;
  payer: string;
  spender: string;
  recipient: string;
  amountUsdcUnits: bigint;
}) {
  assertServerConfiguration(input.spender);
  return base.subscription.charge({
    id: input.subscriptionId,
    amount: formatUsdc(input.amountUsdcUnits),
    expectedPayer: normalizeAddress(input.payer) as Address,
    recipient: normalizeAddress(input.recipient) as Address,
    paymasterUrl: process.env.PAYMASTER_URL,
    testnet: false,
    walletName: process.env.BASE_SUBSCRIPTION_OWNER_WALLET_NAME || "tivi-recurring-memberships",
  });
}

export async function revokeRecurringPermission(input: { subscriptionId: string; payer: string; spender: string }) {
  assertServerConfiguration(input.spender);
  return base.subscription.revoke({
    id: input.subscriptionId,
    expectedPayer: normalizeAddress(input.payer) as Address,
    paymasterUrl: process.env.PAYMASTER_URL,
    testnet: false,
    walletName: process.env.BASE_SUBSCRIPTION_OWNER_WALLET_NAME || "tivi-recurring-memberships",
  });
}

export async function getSubscriptionOwnerAddress() {
  const wallet = await base.subscription.getOrCreateSubscriptionOwnerWallet({
    walletName: process.env.BASE_SUBSCRIPTION_OWNER_WALLET_NAME || "tivi-recurring-memberships",
    testnet: false,
  });
  const configured = normalizeAddress(process.env.BASE_SUBSCRIPTION_OWNER_ADDRESS);
  if (configured && normalizeAddress(wallet.address) !== configured) throw new Error("subscription_owner_mismatch");
  return normalizeAddress(wallet.address);
}

function assertServerConfiguration(spender: string) {
  for (const key of ["CDP_API_KEY_ID", "CDP_API_KEY_SECRET", "CDP_WALLET_SECRET", "PAYMASTER_URL"]) {
    if (!process.env[key]) throw new Error("recurring_provider_unconfigured");
  }
  const configured = normalizeAddress(process.env.BASE_SUBSCRIPTION_OWNER_ADDRESS);
  if (!configured || configured !== normalizeAddress(spender)) throw new Error("subscription_owner_mismatch");
}

export function formatUsdc(units: bigint) {
  if (units <= 0n) throw new Error("invalid_recurring_amount");
  const whole = units / 1_000_000n;
  const fraction = (units % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function normalizeAddress(value: unknown) {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value) ? value.toLowerCase() : "";
}
