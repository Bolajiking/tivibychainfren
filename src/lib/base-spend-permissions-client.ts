"use client";

import { createBaseAccountSDK } from "@base-org/account";
import { requestSpendPermission } from "@base-org/account/spend-permission/browser";

const BASE_MAINNET_CHAIN_ID = 8453;
const BASE_MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

/**
 * Requests only Tivi's server-resolved bounded recurring terms. This module has
 * no CDP credential, paymaster URL, owner-wallet secret, or arbitrary charge API.
 */
export async function requestBoundedRecurringPermission(input: {
  payerAddress: string;
  spenderAddress: string;
  amountUsdcUnits: bigint;
  interval: "monthly" | "annual";
  startsAt: Date;
}) {
  if (input.startsAt.getTime() > Date.now() + 30 * 86_400_000) throw new Error("authorization_too_early");
  const day = input.startsAt.getUTCDate();
  const end = new Date(input.startsAt);
  end.setUTCDate(1);
  end.setUTCMonth(end.getUTCMonth() + 13);
  const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate();
  end.setUTCDate(Math.min(day, lastDay));
  const sdk = createBaseAccountSDK({
    appName: "Tivi",
    appLogoUrl: typeof location === "undefined" ? "https://tivi.bio/icon-192.png" : `${location.origin}/icon-192.png`,
    appChainIds: [BASE_MAINNET_CHAIN_ID],
  });
  const permission = await requestSpendPermission({
    account: input.payerAddress,
    spender: input.spenderAddress,
    token: BASE_MAINNET_USDC,
    chainId: BASE_MAINNET_CHAIN_ID,
    allowance: input.amountUsdcUnits,
    periodInDays: input.interval === "monthly" ? 30 : 365,
    start: input.startsAt,
    end,
    capabilities: { spendPermission: { requireBalance: true } },
    provider: sdk.getProvider(),
  });
  if (!permission.permissionHash) throw new Error("permission_hash_missing");
  return {
    subscriptionId: permission.permissionHash.toLowerCase(),
    payerAddress: permission.permission.account.toLowerCase(),
  };
}
