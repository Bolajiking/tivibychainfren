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
// Leave enough time for authorization, provider submission, Base inclusion,
// and the configured receipt confirmation window before the quote expires.
const PAYMENT_INTENT_SEND_SAFETY_MS = 2 * 60_000;

type IntentRow = {
  id: string;
  payer: string;
  recipient: string;
  amount_usdc_units: number;
  expires_at: string;
  settled_at: string | null;
  tx_hash: string | null;
  client_operation_id: string | null;
  superseded_at: string | null;
};

type TransferActionRow = {
  payer: string;
  transfer_key: string;
  request_id: string;
  payment_intent_id: string | null;
  recipient: string;
  amount_usdc_units: number;
  wallet_id: string;
  action_id: string | null;
  provider_status: string;
  tx_hash: string | null;
  create_lease_until: string | null;
  generation?: number;
  owns_create?: boolean;
};

type ActionPollResult =
  | { status: "succeeded"; txHash: string }
  | { status: "failed"; error: string }
  | { status: "pending" };

type AdminDb = NonNullable<ReturnType<typeof supabaseAdmin>>;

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
  if (phase !== "prepare" && phase !== "submit" && phase !== "status" && phase !== "reset") return bad("bad_phase");

  let owner;
  try { owner = await requirePrivyUser(req); } catch (error) {
    return error instanceof PrivyAuthError ? bad(error.message, error.status) : bad("unauthorized", 401);
  }

  const payer = normalizeAddress(owner.walletAddress);
  const paymentIntentId = optionalString(input.paymentIntentId);
  const clientOperationId = safeRequestId(input.clientOperationId);
  const db = supabaseAdmin();
  if (!db) return bad("server_unconfigured", 503);
  let recipient: string;
  let amountUnits: number;
  let transferKey: string;
  let intentExpiresAt: number | null = null;

  if (paymentIntentId) {
    const result = await db.from("payment_intents")
      .select("id,payer,recipient,amount_usdc_units,expires_at,settled_at,tx_hash,client_operation_id,superseded_at")
      .eq("id", paymentIntentId).maybeSingle();
    if (result.error || !result.data) return bad("intent_not_found", 404);
    const intent = result.data as IntentRow;
    if (normalizeAddress(intent.payer) !== payer) return bad("intent_not_owned", 403);
    if (intent.superseded_at) return bad("intent_superseded", 409);
    if (intent.client_operation_id && intent.client_operation_id !== clientOperationId) {
      return bad("operation_mismatch", 409);
    }
    if (intent.settled_at && phase !== "status") return bad("intent_already_settled", 409);
    recipient = normalizeAddress(intent.recipient);
    amountUnits = Number(intent.amount_usdc_units);
    transferKey = intent.client_operation_id ?? paymentIntentId;
    intentExpiresAt = new Date(intent.expires_at).getTime();
  } else {
    // Wallet withdrawals use the same rail but have no commerce intent.
    recipient = normalizeAddress(String(input.recipientAddress ?? ""));
    amountUnits = usdToUnits(input.amountUsd);
    const withdrawalRequestId = safeRequestId(input.requestId);
    if (!withdrawalRequestId) return bad("missing_request_id");
    transferKey = withdrawalRequestId;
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

    const existing = await findActiveTransferAttempt(db, payer, transferKey);
    const requestId = existing?.request_id ?? transferKey;
    if (existing) {
      if (normalizeAddress(existing.recipient) !== recipient
        || Number(existing.amount_usdc_units) !== amountUnits
        || existing.wallet_id !== walletId
        || (existing.payment_intent_id ?? undefined) !== paymentIntentId) {
        return bad("transfer_request_conflict", 409);
      }
    }
    const claimedAttemptId = safeRequestId(input.transferAttemptId);
    if (claimedAttemptId && existing && claimedAttemptId !== existing.request_id) {
      return bad("transfer_request_conflict", 409);
    }
    if (phase === "reset") {
      const failedAttemptId = safeRequestId(input.failedAttemptId);
      if (!failedAttemptId || !existing) return bad("transfer_not_found", 404);
      const reset = await db.rpc("reset_privy_transfer_attempt", {
        p_payer: payer, p_transfer_key: transferKey, p_failed_request_id: failedAttemptId,
      });
      if (reset.error || !reset.data) return bad("transfer_recovery_unavailable", 503);
      const value = asRecord(Array.isArray(reset.data) ? reset.data[0] : reset.data);
      const outcome = optionalString(value.outcome);
      const nextRequestId = safeRequestId(value.request_id);
      if (outcome === "terminal_status_required") return bad(outcome, 409);
      if (outcome !== "reset" || !nextRequestId) return bad("transfer_request_conflict", 409);
      return NextResponse.json({ ok: true, requestId: nextRequestId, status: "reset" });
    }
    if (phase === "status") {
      return existing ? recoverTransferAttempt(db, existing, appId, appSecret) : bad("transfer_not_found", 404);
    }
    if (intentExpiresAt !== null && (!Number.isFinite(intentExpiresAt)
      || intentExpiresAt <= Date.now() + PAYMENT_INTENT_SEND_SAFETY_MS)) {
      return bad("intent_expired", 409);
    }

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
        "privy-idempotency-key": requestId,
        "privy-request-expiry": String(requestExpiry),
      },
    };
    if (phase === "prepare") {
      if (existing && !canRetryCreate(existing)) return recoverTransferAttempt(db, existing, appId, appSecret);
      const payload = formatRequestForAuthorizationSignature(signatureInput);
      return NextResponse.json({ ok: true, payload: Buffer.from(payload).toString("base64"), requestExpiry });
    }

    const authorizationSignature = optionalString(input.authorizationSignature);
    if (!authorizationSignature || !/^[A-Za-z0-9+/]{40,512}={0,2}$/.test(authorizationSignature)) {
      return bad("wallet_authorization_failed", 403);
    }

    transferStage = "transfer_reserve";
    const attempt = await reserveTransferAttempt(db, {
      payer, transferKey, requestId, paymentIntentId, recipient, amountUnits, walletId,
    });
    if (!attempt.owns_create) return recoverTransferAttempt(db, attempt, appId, appSecret);

    transferStage = "transfer_create";
    const created = await fetch(transferUrl, {
      method: "POST",
      cache: "no-store",
      headers: {
        authorization: basicAuth(appId, appSecret),
        "content-type": "application/json",
        "privy-app-id": appId,
        "privy-authorization-signature": authorizationSignature,
        "privy-idempotency-key": requestId,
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
    const stored = await persistTransferAction(db, {
      payer, transferKey, requestId, paymentIntentId, recipient, amountUnits, walletId, actionId,
    });
    return recoverTransferAttempt(db, stored, appId, appSecret);
  } catch (error) {
    logTransferFailure(transferStage, error);
    const message = error instanceof Error ? error.message : "";
    if (message === "transfer_request_conflict") return bad("transfer_request_conflict", 409);
    if (message === "intent_superseded") return bad("intent_superseded", 409);
    if (message === "transfer_recovery_unavailable") return bad("transfer_recovery_unavailable", 503);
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

async function findActiveTransferAttempt(db: AdminDb, payer: string, transferKey: string): Promise<TransferActionRow | null> {
  const result = await db.from("privy_transfer_actions")
    .select("payer,transfer_key,request_id,payment_intent_id,recipient,amount_usdc_units,wallet_id,action_id,provider_status,tx_hash,create_lease_until,generation")
    .eq("payer", payer)
    .eq("transfer_key", transferKey)
    .is("retired_at", null)
    .maybeSingle();
  if (result.error) throw new Error("transfer_recovery_unavailable");
  return result.data ? result.data as TransferActionRow : null;
}

async function reserveTransferAttempt(db: AdminDb, value: {
  payer: string;
  transferKey: string;
  requestId: string;
  paymentIntentId?: string;
  recipient: string;
  amountUnits: number;
  walletId: string;
}): Promise<TransferActionRow> {
  const result = await db.rpc("reserve_privy_transfer_attempt", {
    p_payer: value.payer,
    p_transfer_key: value.transferKey,
    p_request_id: value.requestId,
    p_payment_intent_id: value.paymentIntentId ?? null,
    p_recipient: value.recipient,
    p_amount_usdc_units: value.amountUnits,
    p_wallet_id: value.walletId,
  });
  if (result.error || !result.data) throw new Error("transfer_recovery_unavailable");
  const attempt = result.data as TransferActionRow & { outcome?: string };
  if (attempt.outcome === "intent_superseded") throw new Error("intent_superseded");
  if (attempt.outcome === "conflict") throw new Error("transfer_request_conflict");
  if (attempt.outcome !== "reserved") throw new Error("transfer_recovery_unavailable");
  return attempt;
}

async function persistTransferAction(db: AdminDb, value: {
  payer: string;
  transferKey: string;
  requestId: string;
  paymentIntentId?: string;
  recipient: string;
  amountUnits: number;
  walletId: string;
  actionId: string;
}): Promise<TransferActionRow> {
  const saved = await db.from("privy_transfer_actions").update({
    action_id: value.actionId,
    provider_status: "pending",
    create_lease_until: null,
    updated_at: new Date().toISOString(),
  })
    .eq("payer", value.payer)
    .eq("request_id", value.requestId)
    .is("action_id", null);
  if (saved.error) throw new Error("transfer_recovery_unavailable");
  const stored = await findActiveTransferAttempt(db, value.payer, value.transferKey);
  if (!stored) throw new Error("transfer_recovery_unavailable");
  if (stored.action_id !== value.actionId
    || normalizeAddress(stored.recipient) !== value.recipient
    || Number(stored.amount_usdc_units) !== value.amountUnits
    || stored.wallet_id !== value.walletId
    || (stored.payment_intent_id ?? undefined) !== value.paymentIntentId) {
    throw new Error("transfer_request_conflict");
  }
  return stored;
}

function canRetryCreate(action: TransferActionRow) {
  if (action.action_id || action.provider_status === "failed") return false;
  if (action.create_lease_until === null) return true;
  const leaseUntil = new Date(action.create_lease_until ?? "").getTime();
  return Number.isFinite(leaseUntil) && leaseUntil <= Date.now();
}

async function recoverTransferAttempt(db: AdminDb, action: TransferActionRow, appId: string, appSecret: string) {
  if (action.provider_status === "succeeded" && action.tx_hash) {
    return NextResponse.json({ ok: true, txHash: action.tx_hash, actionId: action.action_id, status: "succeeded" });
  }
  if (action.provider_status === "failed") {
    return NextResponse.json({
      ok: false, error: "transfer_failed_terminal", requestId: action.request_id,
      actionId: action.action_id, status: "failed",
    }, { status: 409 });
  }
  if (!action.action_id) {
    const error = canRetryCreate(action) ? "transfer_create_recoverable" : "transfer_pending";
    return NextResponse.json({ ok: false, error, requestId: action.request_id, status: "creating" }, { status: error === "transfer_pending" ? 202 : 409 });
  }
  const result = await pollTransferAction({ walletId: action.wallet_id, actionId: action.action_id, appId, appSecret });
  const update = result.status === "succeeded"
    ? { provider_status: result.status, tx_hash: result.txHash, updated_at: new Date().toISOString() }
    : { provider_status: result.status, updated_at: new Date().toISOString() };
  const saved = await db.from("privy_transfer_actions").update(update)
    .eq("payer", action.payer)
    .eq("request_id", action.request_id);
  if (saved.error) throw new Error("transfer_recovery_unavailable");
  if (result.status === "succeeded") {
    return NextResponse.json({ ok: true, txHash: result.txHash, actionId: action.action_id, status: result.status });
  }
  if (result.status === "failed") {
    return NextResponse.json({
      ok: false, error: "transfer_failed_terminal", providerError: result.error,
      requestId: action.request_id, actionId: action.action_id, status: result.status,
    }, { status: 409 });
  }
  return NextResponse.json({ ok: false, error: "transfer_pending", actionId: action.action_id, status: result.status }, { status: 202 });
}

async function pollTransferAction(args: { walletId: string; actionId: string; appId: string; appSecret: string }): Promise<ActionPollResult> {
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
      return { status: "succeeded", txHash: hashes.at(-1)! };
    }
    if (action.status === "rejected" || action.status === "failed") {
      return { status: "failed", error: providerError(action) };
    }
    await delay(ACTION_POLL_MS);
  }
  return { status: "pending" };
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
