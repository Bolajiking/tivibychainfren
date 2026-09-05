import "server-only";

import { PrivyClient } from "@privy-io/node";
import { config } from "@/lib/config";
import { extractEmbeddedEvmWalletAddressFromUnknown, extractEvmWalletAddressesFromUnknown } from "@/lib/auth/wallets";

export interface RecurringAgreementInput {
  creatorUsername: string;
  planId: string;
  revision: number;
  subscriptionId: string;
  payerAddress: string;
}

export function parseRecurringAgreementInput(value: unknown): { ok: true; value: RecurringAgreementInput } | { ok: false; error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "invalid_request" };
  const row = value as Record<string, unknown>;
  const creatorUsername = typeof row.creatorUsername === "string" ? row.creatorUsername.trim().toLowerCase() : "";
  const planId = typeof row.planId === "string" ? row.planId.toLowerCase() : "";
  const revision = Number(row.revision);
  const subscriptionId = typeof row.subscriptionId === "string" ? row.subscriptionId.toLowerCase() : "";
  const payerAddress = typeof row.payerAddress === "string" ? row.payerAddress.toLowerCase() : "";
  if (!creatorUsername || !/^[0-9a-f-]{36}$/.test(planId) || !Number.isSafeInteger(revision) || revision < 1) {
    return { ok: false, error: "invalid_plan" };
  }
  if (!/^0x[0-9a-f]{64}$/.test(subscriptionId) || !/^0x[0-9a-f]{40}$/.test(payerAddress)) {
    return { ok: false, error: "invalid_permission" };
  }
  for (const forbidden of ["recipient", "spender", "amountUsdcUnits", "periodInDays", "memberAddress"]) {
    if (Object.prototype.hasOwnProperty.call(row, forbidden)) return { ok: false, error: "server_owned_terms" };
  }
  return { ok: true, value: { creatorUsername, planId, revision, subscriptionId, payerAddress } };
}

export async function verifyLinkedRecurringPayer(input: { privyUserId: string; memberAddress: string; payerAddress: string }) {
  const appId = config.privy.appId;
  const appSecret = process.env.PRIVY_APP_SECRET ?? "";
  if (!appId || !appSecret) return false;
  const privy = new PrivyClient({ appId, appSecret, jwtVerificationKey: process.env.PRIVY_VERIFICATION_KEY || undefined });
  try {
    const user = await privy.users()._get(input.privyUserId);
    const embedded = extractEmbeddedEvmWalletAddressFromUnknown(user);
    const wallets = extractEvmWalletAddressesFromUnknown(user);
    return embedded === input.memberAddress.toLowerCase() && wallets.includes(input.payerAddress.toLowerCase());
  } catch {
    return false;
  }
}

export function recurringConfigurationAvailable() {
  return process.env.RECURRING_MAINNET_ENABLED === "true"
    && /^0x[0-9a-fA-F]{40}$/.test(process.env.BASE_SUBSCRIPTION_OWNER_ADDRESS ?? "")
    && Boolean(process.env.CDP_API_KEY_ID && process.env.CDP_API_KEY_SECRET && process.env.CDP_WALLET_SECRET && process.env.PAYMASTER_URL)
    && (process.env.CRON_SECRET?.length ?? 0) >= 32;
}
