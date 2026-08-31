"use client";

import { useEffect } from "react";
import { useAuthorizationSignature, usePrivy, useSendTransaction, useFundWallet } from "@privy-io/react-auth";
import { base } from "viem/chains";
import { registerSendTx, registerGetToken, registerAuthorizationSigner, registerFundWallet } from "@/lib/auth/privy-bridge";

/**
 * Registers Privy's wallet send fn + access-token getter + funding flow into the
 * module bridge, so non-Privy code (payments, wallet) can reach them without
 * importing Privy hooks (which would crash in mock mode). Mounted inside
 * PrivyProvider. Renders nothing.
 */
export function PrivyBridge() {
  const { getAccessToken } = usePrivy();
  const { generateAuthorizationSignature } = useAuthorizationSignature();
  const { sendTransaction } = useSendTransaction();
  const { fundWallet } = useFundWallet();

  useEffect(() => {
    registerGetToken(getAccessToken);
    registerAuthorizationSigner(async (payload) => {
      const result = await generateAuthorizationSignature(payload);
      return result.signature;
    });
    registerSendTx(async (tx, opts) => {
      // Use the Privy dashboard's user-paid gas mode. On Base, the configured
      // custom gas asset lets the viewer pay the network fee in USDC.
      const { hash } = await sendTransaction(
        { to: tx.to, data: tx.data, chainId: tx.chainId },
        { address: opts.address },
      );
      return hash;
    });
    // Privy's managed onramp (Coinbase/MoonPay card · Apple Pay · external transfer),
    // funding the embedded wallet in USDC on Base. Returns the funding result.
    registerFundWallet(async ({ address, amountUsd }) => {
      const res = await fundWallet({ address, options: { chain: base, amount: String(amountUsd) } });
      return { status: res.status, txHash: res.transactionHash, amount: res.amount };
    });
    return () => {
      registerGetToken(null);
      registerAuthorizationSigner(null);
      registerSendTx(null);
      registerFundWallet(null);
    };
  }, [getAccessToken, generateAuthorizationSignature, sendTransaction, fundWallet]);

  return null;
}
