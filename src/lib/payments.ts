import { isAddress } from "viem";
import { MOCK_MODE } from "@/lib/config";
import { getAccessToken, getAuthorizationSigner } from "@/lib/auth/privy-bridge";
import type { MoneyMoment } from "@/lib/types";
import { mockTransferHash, settlementRequest, settlementResponse, type SettlementRequestArgs, type SettlementResponse } from "@/lib/payment-settlement";

/**
 * The single ERC-20-transfer primitive. Every money moment funnels through it.
 *
 * In mock mode it simulates the on-chain hop. In real mode it calls Privy's
 * Transfer API, the only Privy rail that supports user-paid gas in USDC.
 */
interface SendUsdcArgs {
  payerAddress: string;
  recipientAddress: string;
  amountUsd: number;
  /** Server-issued intent binds checkout destination and price. */
  paymentIntentId?: string;
  /** One intentional commerce operation; stable across quote/transfer retries. */
  clientOperationId?: string;
  /** Stable caller-owned identity for a withdrawal retry. */
  requestId?: string;
}

export async function sendUsdcPayment(args: SendUsdcArgs): Promise<string> {
  const { payerAddress, recipientAddress, amountUsd } = args;
  if (!Number.isFinite(amountUsd) || amountUsd <= 0) throw new Error("bad_amount");
  if (!isAddress(payerAddress)) throw new Error("bad_payer");
  if (!isAddress(recipientAddress)) throw new Error("bad_recipient");

  if (MOCK_MODE) {
    await delay(900);
    return mockTransferHash(args.paymentIntentId ?? args.requestId ?? crypto.randomUUID());
  }

  const token = await getAccessToken();
  const signer = getAuthorizationSigner();
  if (!token) throw new Error("unauthorized");
  if (!signer) throw new Error("wallet_authorization_failed");

  const requestId = args.clientOperationId ?? args.paymentIntentId ?? args.requestId ?? crypto.randomUUID();
  const baseTransfer = {
    payerAddress,
    recipientAddress,
    amountUsd,
    requestId,
    ...(args.paymentIntentId ? { paymentIntentId: args.paymentIntentId } : {}),
    ...(args.clientOperationId ? { clientOperationId: args.clientOperationId } : {}),
  };
  const recovered = await transferRequest(token, { ...baseTransfer, phase: "status" }, true);
  if (recovered.ok === true && typeof recovered.txHash === "string") return recovered.txHash;
  let transferAttemptId: string | undefined;
  if (recovered.error === "transfer_failed_terminal") {
    if (typeof recovered.requestId !== "string") throw new Error("transfer_recovery_unavailable");
    const reset = await transferRequest(token, {
      ...baseTransfer, phase: "reset", failedAttemptId: recovered.requestId,
    });
    if (reset.ok !== true || typeof reset.requestId !== "string") {
      throw new Error(reset.error ?? "transfer_recovery_unavailable");
    }
    transferAttemptId = reset.requestId;
  } else if (recovered.error !== "transfer_not_found" && recovered.error !== "transfer_create_recoverable") {
    throw new Error(recovered.error ?? "transfer_unavailable");
  }
  const transfer = { ...baseTransfer, ...(transferAttemptId ? { transferAttemptId } : {}) };
  const prepared = await transferRequest(token, { ...transfer, phase: "prepare" });
  if (typeof prepared.payload !== "string" || typeof prepared.requestExpiry !== "number") {
    throw new Error(prepared.error ?? "wallet_authorization_failed");
  }

  let authorizationSignature: string;
  try {
    const payload = Uint8Array.from(atob(prepared.payload), (character) => character.charCodeAt(0));
    authorizationSignature = await signer(payload);
  } catch {
    throw new Error("wallet_authorization_failed");
  }

  const submitted = await transferRequest(token, {
    ...transfer,
    phase: "submit",
    requestExpiry: prepared.requestExpiry,
    authorizationSignature,
  });
  if (submitted.ok !== true || typeof submitted.txHash !== "string") {
    throw new Error(submitted.error ?? "transfer_unavailable");
  }
  return submitted.txHash;
}

type TransferResponse = { ok?: boolean; txHash?: string; actionId?: string; requestId?: string; status?: string; payload?: string; requestExpiry?: number; error?: string };
async function transferRequest(token: string, body: Record<string, unknown>, acceptError = false): Promise<TransferResponse> {
  const response = await fetch("/api/payments/transfer", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const value = await response.json().catch(() => null) as TransferResponse | null;
  if (!value) throw new Error("transfer_unavailable");
  if (!response.ok && !acceptError) throw new Error(value.error ?? "transfer_unavailable");
  return value;
}

/** Payload the server settle route needs to grant access / record the order. */
type SettleArgs = SettlementRequestArgs;
export type SettlePaymentResult = SettlementResponse;

export type CommerceQuoteResult =
  | { ok: true; paymentIntentId: string; destination: string; amountUsd: number; fulfillmentKind: string; offerRevision: number }
  | { ok: false; error: string };

export type PaymentQuoteArgs = {
  clientOperationId: string;
  moment: Exclude<MoneyMoment, "fund">;
  walletAddress: string;
  amountUsd?: number;
  creatorId?: string;
  planId?: string;
  resource?: { kind: "stream" | "video"; playbackId: string };
  productId?: string;
  checkoutSessionId?: string;
  message?: string;
  sender?: string;
};

/** Creates a short-lived, payer-bound server quote before any wallet transfer. */
export async function getPaymentQuote(args: PaymentQuoteArgs): Promise<CommerceQuoteResult> {
  try {
    const token = await getAccessToken();
    const res = await fetch("/api/payments/quote", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(MOCK_MODE ? { "x-tvinbio-wallet": args.walletAddress.toLowerCase() } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        moment: args.moment,
        clientOperationId: args.clientOperationId,
        ...(args.amountUsd !== undefined ? { amountUsd: args.amountUsd } : {}),
        ...(args.creatorId ? { creatorId: args.creatorId } : {}),
        ...(args.planId ? { planId: args.planId } : {}),
        ...(args.resource ? { resource: args.resource } : {}),
        ...(args.productId ? { productId: args.productId } : {}),
        ...(args.checkoutSessionId ? { checkoutSessionId: args.checkoutSessionId } : {}),
        ...(args.message ? { message: args.message } : {}),
        ...(args.sender ? { sender: args.sender } : {}),
        ...(MOCK_MODE ? { walletAddress: args.walletAddress } : {}),
      }),
    });
    const json = await res.json().catch(() => null) as Record<string, unknown> | null;
    if (res.ok && json?.ok === true && typeof json.destination === "string" && typeof json.amountUsd === "number"
      && typeof json.fulfillmentKind === "string" && typeof json.offerRevision === "number") {
      if (typeof json.paymentIntentId !== "string" || !json.paymentIntentId) return { ok: false, error: "quote_failed" };
      return { ok: true, paymentIntentId: json.paymentIntentId, destination: json.destination, amountUsd: json.amountUsd, fulfillmentKind: json.fulfillmentKind, offerRevision: json.offerRevision };
    }
    return { ok: false, error: typeof json?.error === "string" ? json.error : "quote_failed" };
  } catch { return { ok: false, error: "quote_unreachable" }; }
}

/** Backward-compatible commerce wrapper used by checkout callers. */
export function getCommerceQuote(productId: string, walletAddress: string, checkoutSessionId?: string, clientOperationId = crypto.randomUUID()) {
  return getPaymentQuote({ moment: "buy", productId, walletAddress, checkoutSessionId, clientOperationId });
}

/**
 * Server-side trust gate. POSTs the txHash to /api/payments/settle, which
 * verifies the transfer on-chain (reads the Base receipt) before writing DB
 * state. Mock payments also use the route so they exercise the same durable
 * outcome contract as production.
 * Returns ok when access/record is confirmed; otherwise preserves the server's
 * reason so the UI can show the right recovery path.
 */
export async function settlePayment(args: SettleArgs): Promise<SettlePaymentResult> {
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
