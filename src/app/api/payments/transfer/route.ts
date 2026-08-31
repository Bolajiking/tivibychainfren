import { randomUUID } from "node:crypto";
import { PrivyClient, formatRequestForAuthorizationSignature } from "@privy-io/node";
import { NextResponse } from "next/server";
import { formatUnits, isAddress } from "viem";
import { requirePrivyUser, PrivyAuthError } from "@/lib/auth/server";
import { normalizeAddress } from "@/lib/access";
import { supabaseAdmin } from "@/lib/db/client";
import { asRecord } from "@/lib/input-normalizers";

const PRIVY_API = "https://api.privy.io";
const ACTION_TIMEOUT_MS = 45_000;
const ACTION_POLL_MS = 1_500;

type IntentRow = {
  id: string;
  payer: string;
  recipient: string;
  amount_usdc_units: number;
  expires_at: string;
  settled_at: string | null;
  tx_hash: string | null;
};

/**
 * Executes Base USDC through Privy's Transfer API. Privy's user-paid gas mode
 * is intentionally limited to this API; raw eth_sendTransaction calls still
 * require native ETH. Payment-intent calls ignore browser price/destination.
 */
export async function POST(req: Request) {
  let input: Record<string, unknown>;
  try { input = asRecord(await req.json()); } catch { return bad("invalid_json"); }

  const token = bearerToken(req);
  if (!token) return bad("missing_token", 401);
  const phase = optionalString(input.phase);
  if (phase !== "prepare" && phase !== "submit") return bad("bad_phase");

  let owner;
  try { owner = await requirePrivyUser(req); } catch (error) {
    return error instanceof PrivyAuthError ? bad(error.message, error.status) : bad("unauthorized", 401);
  }

  const payer = normalizeAddress(owner.walletAddress);
  const paymentIntentId = optionalString(input.paymentIntentId);
  let recipient: string;
  let amountUnits: number;
  let idempotencyKey: string;

  if (paymentIntentId) {
    const db = supabaseAdmin();
    if (!db) return bad("server_unconfigured", 503);
    const result = await db.from("payment_intents")
      .select("id,payer,recipient,amount_usdc_units,expires_at,settled_at,tx_hash")
      .eq("id", paymentIntentId).maybeSingle();
    if (result.error || !result.data) return bad("intent_not_found", 404);
    const intent = result.data as IntentRow;
    if (normalizeAddress(intent.payer) !== payer) return bad("intent_not_owned", 403);
    if (intent.settled_at) return bad("intent_already_settled", 409);
    if (new Date(intent.expires_at).getTime() <= Date.now()) return bad("intent_expired", 409);
    recipient = normalizeAddress(intent.recipient);
    amountUnits = Number(intent.amount_usdc_units);
    idempotencyKey = paymentIntentId;
  } else {
    // Wallet withdrawals use the same rail but have no commerce intent.
    recipient = normalizeAddress(String(input.recipientAddress ?? ""));
    amountUnits = usdToUnits(input.amountUsd);
    idempotencyKey = safeRequestId(input.requestId) ?? randomUUID();
  }

  if (!isAddress(payer)) return bad("bad_payer");
  if (!isAddress(recipient)) return bad("bad_recipient");
  if (!Number.isSafeInteger(amountUnits) || amountUnits <= 0) return bad("bad_amount");

  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID ?? "";
  const appSecret = process.env.PRIVY_APP_SECRET ?? "";
  if (!appId || !appSecret) return bad("server_unconfigured", 503);

  let transferStage = "wallet_lookup";
  try {
    const privy = new PrivyClient({
      appId,
      appSecret,
      jwtVerificationKey: process.env.PRIVY_VERIFICATION_KEY || undefined,
    });
    const wallet = await privy.wallets().getWalletByAddress({ address: payer });
    const walletId = typeof wallet.id === "string" ? wallet.id : "";
    if (!walletId) return bad("wallet_not_managed", 403);

    const transferBody = {
      source: { asset: "usdc", amount: formatUnits(BigInt(amountUnits), 6), chain: "base" },
      destination: { address: recipient },
    };
    const transferUrl = `${PRIVY_API}/v1/wallets/${encodeURIComponent(walletId)}/transfer`;
    const requestExpiry = phase === "prepare" ? Date.now() + 60_000 : Number(input.requestExpiry);
    if (!Number.isSafeInteger(requestExpiry) || requestExpiry <= Date.now() || requestExpiry > Date.now() + 120_000) {
      return bad("authorization_expired", 403);
    }
    const signatureInput = {
      version: 1 as const,
      method: "POST" as const,
      url: transferUrl,
      body: transferBody,
      headers: {
        "privy-app-id": appId,
        "privy-idempotency-key": idempotencyKey,
        "privy-request-expiry": String(requestExpiry),
      },
    };
    if (phase === "prepare") {
      const payload = formatRequestForAuthorizationSignature(signatureInput);
      return NextResponse.json({ ok: true, payload: Buffer.from(payload).toString("base64"), requestExpiry });
    }

    const authorizationSignature = optionalString(input.authorizationSignature);
    if (!authorizationSignature || !/^[A-Za-z0-9+/]{40,512}={0,2}$/.test(authorizationSignature)) {
      return bad("wallet_authorization_failed", 403);
    }

    transferStage = "transfer_create";
    const created = await fetch(transferUrl, {
      method: "POST",
      cache: "no-store",
      headers: {
        authorization: basicAuth(appId, appSecret),
        "content-type": "application/json",
        "privy-app-id": appId,
        "privy-authorization-signature": authorizationSignature,
        "privy-idempotency-key": idempotencyKey,
        "privy-request-expiry": String(requestExpiry),
      },
      body: JSON.stringify(transferBody),
    });
    const action = asRecord(await created.json().catch(() => null));
    if (!created.ok) {
      logTransferFailure(transferStage, action, created.status);
      return bad(providerError(action), created.status >= 500 ? 502 : 400);
    }
    const actionId = optionalString(action.id);
    if (!actionId) return bad("transfer_unavailable", 502);

    transferStage = "action_status";
    const txHash = await waitForTransactionHash({ walletId, actionId, appId, appSecret });
    return NextResponse.json({ ok: true, txHash, actionId });
  } catch (error) {
    logTransferFailure(transferStage, error);
    const message = error instanceof Error ? error.message : "";
    if (/insufficient/i.test(message)) return bad("insufficient_balance");
    if (/authorization|signature|jwt/i.test(message)) return bad("wallet_authorization_failed", 403);
    return bad("transfer_unavailable", 502);
  }
}

function logTransferFailure(stage: string, value: unknown, status?: number) {
  const record = asRecord(value);
  const nested = asRecord(record.error);
  const failure = asRecord(record.failure_reason);
  const message = value instanceof Error
    ? value.message
    : String(failure.message ?? nested.message ?? record.message ?? record.error ?? "");
  const safeMessage = message
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{24,}/g, "[jwt-redacted]")
    .slice(0, 500);
  console.error("[payments.transfer]", {
    stage,
    status: status ?? (typeof record.status === "number" ? record.status : undefined),
    name: value instanceof Error ? value.name : undefined,
    message: safeMessage || "unknown_provider_error",
  });
}

async function waitForTransactionHash(args: { walletId: string; actionId: string; appId: string; appSecret: string }) {
  const deadline = Date.now() + ACTION_TIMEOUT_MS;
  const url = `${PRIVY_API}/v1/wallets/${encodeURIComponent(args.walletId)}/actions/${encodeURIComponent(args.actionId)}?include=steps`;
  while (Date.now() < deadline) {
    const response = await fetch(url, {
      cache: "no-store",
      headers: { authorization: basicAuth(args.appId, args.appSecret), "privy-app-id": args.appId },
    });
    const action = asRecord(await response.json().catch(() => null));
    if (!response.ok) throw new Error("transfer_status_unavailable");
    if (action.status === "succeeded") {
      const hashes = actionHashes(action.steps);
      if (!hashes.length) throw new Error("transfer_hash_missing");
      return hashes.at(-1)!;
    }
    if (action.status === "rejected" || action.status === "failed") {
      throw new Error(providerError(action));
    }
    await delay(ACTION_POLL_MS);
  }
  throw new Error("transfer_timeout");
}

function actionHashes(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const hashes: string[] = [];
  for (const stepValue of value) {
    const step = asRecord(stepValue);
    const candidate = step.type === "evm_user_operation" ? step.bundle_transaction_hash : step.transaction_hash;
    if (typeof candidate === "string" && /^0x[a-fA-F0-9]{64}$/.test(candidate)) hashes.push(candidate.toLowerCase());
  }
  return hashes;
}

function providerError(value: Record<string, unknown>) {
  const failure = asRecord(value.failure_reason);
  const message = String(failure.message ?? value.message ?? value.error ?? "");
  if (/insufficient/i.test(message)) return "insufficient_balance";
  if (/policy/i.test(message)) return "wallet_policy_rejected";
  if (/authorization|signature|jwt/i.test(message)) return "wallet_authorization_failed";
  return "transfer_rejected";
}

function bearerToken(req: Request) {
  return req.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || null;
}
function basicAuth(appId: string, appSecret: string) {
  return `Basic ${Buffer.from(`${appId}:${appSecret}`).toString("base64")}`;
}
function optionalString(value: unknown) { return typeof value === "string" && value.trim() ? value.trim() : undefined; }
function safeRequestId(value: unknown) { return typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value) ? value : undefined; }
function usdToUnits(value: unknown) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0 || amount !== Number(amount.toFixed(6))) return 0;
  return Math.round(amount * 1_000_000);
}
function delay(ms: number) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function bad(error: string, status = 400) { return NextResponse.json({ ok: false, error }, { status }); }
