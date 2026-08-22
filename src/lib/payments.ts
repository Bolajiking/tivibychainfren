import { encodeFunctionData, erc20Abi, isAddress, parseUnits } from "viem";
import { config, MOCK_MODE } from "@/lib/config";
import { getSendTx, getAccessToken } from "@/lib/auth/privy-bridge";
import type { MoneyMoment } from "@/lib/types";
import { settlementRequest, settlementResponse, type SettlementRequestArgs, type SettlementResponse } from "@/lib/payment-settlement";

/**
 * The single ERC-20-transfer primitive. Every money moment funnels through it.
 *
 * In mock mode it simulates the on-chain hop. With a real Privy wallet you pass
 * a `sendTransaction` fn; gas is sponsored by a paymaster so the user never
 * needs ETH ("invisible crypto"). The encoded calldata below is exactly what
 * the production rail signs.
 */
interface SendUsdcArgs {
  payerAddress: string;
  recipientAddress: string;
  amountUsd: number;
  /** Privy's wallet send fn. Omitted in mock mode. */
  sendTransaction?: (tx: {
    to: `0x${string}`;
    data: `0x${string}`;
    chainId: number;
  }, opts: { address: string }) => Promise<string>;
}

function encodeUsdcTransfer(recipient: `0x${string}`, amountUsd: number) {
  return {
    to: config.payments.usdcContract,
    chainId: config.payments.chainId,
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: "transfer",
      // USDC = 6 decimals
      args: [recipient, parseUnits(amountUsd.toFixed(6), 6)],
    }),
  } as const;
}

export async function sendUsdcPayment(args: SendUsdcArgs): Promise<string> {
  const { payerAddress, recipientAddress, amountUsd } = args;
  if (!Number.isFinite(amountUsd) || amountUsd <= 0) throw new Error("bad_amount");
  if (!isAddress(payerAddress)) throw new Error("bad_payer");
  if (!isAddress(recipientAddress)) throw new Error("bad_recipient");

  const tx = encodeUsdcTransfer(recipientAddress, amountUsd);

  // Real rail: Privy signs (gas sponsored by paymaster when configured). The send
  // fn is supplied either explicitly or via the Privy bridge.
  const sendTransaction = args.sendTransaction ?? getSendTx() ?? undefined;
  if (sendTransaction) {
    return sendTransaction(tx, { address: payerAddress });
  }

  if (!MOCK_MODE) throw new Error("wallet_send_unavailable");

  // Mock rail: simulate network latency + return a deterministic-looking hash.
  await delay(900);
  const rand = Math.random().toString(16).slice(2).padEnd(64, "0").slice(0, 64);
  return `0x${rand}`;
}

/** Payload the server settle route needs to grant access / record the order. */
type SettleArgs = SettlementRequestArgs;
export type SettlePaymentResult = SettlementResponse;

export type CommerceQuoteResult =
  | { ok: true; destination: string; amountUsd: number; fulfillmentKind: string; offerRevision: number }
  | { ok: false; error: string };

/** Fetches the narrowly-scoped, authenticated payment destination for a buy. */
export async function getCommerceQuote(productId: string, walletAddress: string, checkoutSessionId?: string): Promise<CommerceQuoteResult> {
  try {
    const token = await getAccessToken();
    const res = await fetch("/api/payments/quote", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(MOCK_MODE ? { "x-tvinbio-wallet": walletAddress.toLowerCase() } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ productId, ...(checkoutSessionId ? { checkoutSessionId } : {}), ...(MOCK_MODE ? { walletAddress } : {}) }),
    });
    const json = await res.json().catch(() => null) as Record<string, unknown> | null;
    if (res.ok && json?.ok === true && typeof json.destination === "string" && typeof json.amountUsd === "number"
      && typeof json.fulfillmentKind === "string" && typeof json.offerRevision === "number") {
      return { ok: true, destination: json.destination, amountUsd: json.amountUsd, fulfillmentKind: json.fulfillmentKind, offerRevision: json.offerRevision };
    }
    return { ok: false, error: typeof json?.error === "string" ? json.error : "quote_failed" };
  } catch { return { ok: false, error: "quote_unreachable" }; }
}

/**
 * Server-side trust gate. POSTs the txHash to /api/payments/settle, which
 * verifies the transfer on-chain (reads the Base receipt) before writing DB
 * state. Buy settlements always use the route, including mock mode, so mock
 * behavior has the same durable outcome contract as production.
 * Returns ok when access/record is confirmed; otherwise preserves the server's
 * reason so the UI can show the right recovery path.
 */
export async function settlePayment(args: SettleArgs): Promise<SettlePaymentResult> {
  // Tip/unlock/subscribe retain their established mock behavior. Commerce buys
  // deliberately do not short-circuit: they exercise the checkout/settle route.
  if (MOCK_MODE && args.moment !== "buy") return { ok: true };
  try {
    const token = await getAccessToken();
    const res = await fetch("/api/payments/settle", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(MOCK_MODE ? { "x-tvinbio-wallet": args.payer.toLowerCase() } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(settlementRequest(args)),
    });
    const json: unknown = await res.json().catch(() => ({ ok: false }));
    return settlementResponse(json);
  } catch {
    return { ok: false, error: "settle_unreachable" };
  }
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
