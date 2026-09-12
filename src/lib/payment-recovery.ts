import type { CommerceSettlementOutcome } from "@/lib/commerce";
import type { SettlementRequestArgs, SettlementResponse } from "@/lib/payment-settlement";

type LocalProjectionMetadata = {
  unlockKeys?: string[];
  recipientName?: string;
};

export type PendingSettlement = SettlementRequestArgs & LocalProjectionMetadata;
export const PENDING_PAYMENT_STORAGE_KEY = "tvinbio-pending-payment-v1";
export const PENDING_PAYMENT_ACTION_STORAGE_KEY = "tvinbio-pending-payment-action-v1";
export const PENDING_TRANSFER_STORAGE_KEY = "tvinbio-pending-transfer-v1";

export type PendingPaymentAction = Omit<PendingSettlement, "txHash"> & {
  paymentIntentId: string;
  /** Caller-generated identity for exactly one intentional payment operation. */
  clientOperationId?: string;
};

export type PendingTransfer = {
  requestId: string;
  payer: string;
  recipient: string;
  amountUsd: number;
};

export type CommercePaymentClassification =
  | { kind: "settled" }
  | { kind: "paid_terminal"; outcome: Exclude<CommerceSettlementOutcome, "settled"> }
  | { kind: "rejected"; error: string }
  | { kind: "retryable"; error: string };

export function paymentRecoveryAction(pending: PendingSettlement | null): "settle_only" | "send_then_settle" {
  return pending ? "settle_only" : "send_then_settle";
}

export function serializePendingPayment(pending: PendingSettlement): string {
  return JSON.stringify(pending);
}

export function savePendingPayment(pending: PendingSettlement) {
  return writePaymentStorage(PENDING_PAYMENT_STORAGE_KEY, serializePendingPayment(pending));
}

export function loadPendingPayment(payer: string): PendingSettlement | null {
  return parsePendingPayment(readPaymentStorage(PENDING_PAYMENT_STORAGE_KEY), payer);
}

export function clearPendingPayment(txHash?: string) {
  if (txHash) {
    const stored = readPaymentStorage(PENDING_PAYMENT_STORAGE_KEY);
    try {
      if ((JSON.parse(stored ?? "null") as { txHash?: unknown } | null)?.txHash !== txHash) return;
    } catch { /* malformed state is safe to clear */ }
  }
  removePaymentStorage(PENDING_PAYMENT_STORAGE_KEY);
}

export function parsePendingPayment(value: string | null, payer: string): PendingSettlement | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<PendingSettlement>;
    if (!parsed || typeof parsed !== "object") return null;
    if (!isMoneyMoment(parsed.moment) || typeof parsed.txHash !== "string" || typeof parsed.payer !== "string") return null;
    if (parsed.payer.toLowerCase() !== payer.toLowerCase()) return null;
    if (typeof parsed.paymentIntentId !== "string" || !parsed.paymentIntentId) return null;
    if (typeof parsed.recipient !== "string" || !Number.isFinite(parsed.amountUsd) || !(Number(parsed.amountUsd) > 0)) return null;
    return parsed as PendingSettlement;
  } catch {
    return null;
  }
}

export function serializePendingPaymentAction(pending: PendingPaymentAction): string {
  return JSON.stringify(pending);
}

export function createClientPaymentOperationId(): string {
  return crypto.randomUUID();
}

export function savePendingPaymentAction(pending: PendingPaymentAction) {
  return writePaymentStorage(PENDING_PAYMENT_ACTION_STORAGE_KEY, serializePendingPaymentAction(pending));
}

export function loadPendingPaymentAction(payer: string): PendingPaymentAction | null {
  return parsePendingPaymentAction(readPaymentStorage(PENDING_PAYMENT_ACTION_STORAGE_KEY), payer);
}

export function clearPendingPaymentAction(paymentIntentId?: string) {
  if (paymentIntentId) {
    const pending = parsePendingPaymentAction(readPaymentStorage(PENDING_PAYMENT_ACTION_STORAGE_KEY), "");
    if (pending && pending.paymentIntentId !== paymentIntentId) return;
  }
  removePaymentStorage(PENDING_PAYMENT_ACTION_STORAGE_KEY);
}

export function parsePendingPaymentAction(value: string | null, payer: string): PendingPaymentAction | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<PendingPaymentAction>;
    if (!parsed || typeof parsed !== "object" || !isMoneyMoment(parsed.moment) || parsed.moment === "fund") return null;
    if (typeof parsed.paymentIntentId !== "string" || !parsed.paymentIntentId) return null;
    if (typeof parsed.payer !== "string" || (payer && parsed.payer.toLowerCase() !== payer.toLowerCase())) return null;
    if (typeof parsed.recipient !== "string" || !Number.isFinite(parsed.amountUsd) || !(Number(parsed.amountUsd) > 0)) return null;
    return parsed as PendingPaymentAction;
  } catch {
    return null;
  }
}

export function samePendingPaymentAction(
  pending: PendingPaymentAction,
  requested: Omit<Pick<PendingPaymentAction, "moment" | "amountUsd" | "recipient" | "planId" | "offerRevision" | "resource" | "product" | "checkoutSessionId">, "recipient">
    & { recipient?: string },
) {
  if (pending.moment !== requested.moment || pending.amountUsd !== requested.amountUsd) return false;
  if (requested.recipient && pending.recipient.toLowerCase() !== requested.recipient.toLowerCase()) return false;
  if ((pending.resource?.kind ?? null) !== (requested.resource?.kind ?? null)) return false;
  if ((pending.resource?.playbackId ?? null) !== (requested.resource?.playbackId ?? null)) return false;
  if ((pending.planId ?? null) !== (requested.planId ?? null)) return false;
  if ((pending.offerRevision ?? null) !== (requested.offerRevision ?? null)) return false;
  if ((pending.product?.id ?? null) !== (requested.product?.id ?? null)) return false;
  return (pending.checkoutSessionId ?? null) === (requested.checkoutSessionId ?? null);
}

/** A mined transfer may only resume the exact checkout/action that created it. */
export function samePendingSettlement(
  pending: PendingSettlement,
  requested: Parameters<typeof samePendingPaymentAction>[1],
) {
  return samePendingPaymentAction(pending as PendingPaymentAction, requested);
}

/**
 * Retry only the idempotent settlement confirmation. No transfer primitive is
 * accepted here, which makes it impossible for automatic recovery to resend
 * USDC while Privy auth or the network is still becoming ready.
 */
export async function retryPendingSettlement(
  pending: PendingSettlement,
  settle: (value: PendingSettlement) => Promise<SettlementResponse>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  maxAttempts = 5,
): Promise<SettlementResponse> {
  let result: SettlementResponse = { ok: false, error: "settle_unreachable" };
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      result = await settle(pending);
    } catch {
      result = { ok: false, error: "settle_unreachable" };
    }
    if (classifyCommercePaymentResult(result).kind !== "retryable") return result;
    if (attempt + 1 < maxAttempts) await sleep(750 * (2 ** attempt));
  }
  return result;
}

export function serializePendingTransfer(pending: PendingTransfer): string {
  return JSON.stringify(pending);
}

export function savePendingTransfer(pending: PendingTransfer) {
  return writePaymentStorage(PENDING_TRANSFER_STORAGE_KEY, serializePendingTransfer(pending));
}

export function loadPendingTransfer(payer: string): PendingTransfer | null {
  return parsePendingTransfer(readPaymentStorage(PENDING_TRANSFER_STORAGE_KEY), payer);
}

export function clearPendingTransfer(requestId?: string) {
  if (requestId) {
    const pending = parsePendingTransfer(readPaymentStorage(PENDING_TRANSFER_STORAGE_KEY), "");
    if (pending && pending.requestId !== requestId) return;
  }
  removePaymentStorage(PENDING_TRANSFER_STORAGE_KEY);
}

export async function settleWithBestEffortRecovery<T>(
  pending: PendingSettlement,
  settle: (value: PendingSettlement) => Promise<T>,
  onPersistence?: (persisted: boolean) => void,
): Promise<{ persisted: boolean; settlement: T }> {
  const persisted = savePendingPayment(pending);
  onPersistence?.(persisted);
  const settlement = await settle(pending);
  return { persisted, settlement };
}

/** Server settlement is canonical; persisted client projections must never undo it. */
export function runBestEffortLocalEffects(effects: Array<() => void>) {
  for (const effect of effects) {
    try { effect(); } catch { /* server settlement remains authoritative */ }
  }
}

function readPaymentStorage(key: string): string | null {
  if (typeof window === "undefined") return null;
  try { return window.localStorage.getItem(key); } catch { return null; }
}

function writePaymentStorage(key: string, value: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    window.localStorage.setItem(key, value);
    return true;
  } catch { return false; }
}

function removePaymentStorage(key: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    window.localStorage.removeItem(key);
    return true;
  } catch { return false; }
}

export function parsePendingTransfer(value: string | null, payer: string): PendingTransfer | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<PendingTransfer>;
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.requestId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(parsed.requestId)) return null;
    if (typeof parsed.payer !== "string" || (payer && parsed.payer.toLowerCase() !== payer.toLowerCase())) return null;
    if (typeof parsed.recipient !== "string" || !Number.isFinite(parsed.amountUsd) || !(Number(parsed.amountUsd) > 0)) return null;
    return parsed as PendingTransfer;
  } catch {
    return null;
  }
}

function isMoneyMoment(value: unknown): value is PendingSettlement["moment"] {
  return value === "unlock" || value === "subscribe" || value === "tip" || value === "buy" || value === "fund";
}

export function classifyCommercePaymentResult(result: SettlementResponse): CommercePaymentClassification {
  if (result.ok) return { kind: "settled" };
  if (result.outcome) return { kind: "paid_terminal", outcome: result.outcome };
  if (result.error === "tx_unverified") return { kind: "rejected", error: result.error };
  return { kind: "retryable", error: result.error };
}

/** Paid-terminal outcomes have a receipt, but must never project access locally. */
export function shouldGrantLocalAccess(result: SettlementResponse): boolean {
  return classifyCommercePaymentResult(result).kind === "settled";
}

export function hasProjectedTransaction(txHash: string, transactions: ReadonlyArray<{ txHash?: string }>): boolean {
  const canonical = txHash.toLowerCase();
  return transactions.some((transaction) => transaction.txHash?.toLowerCase() === canonical);
}

/** One terminal projection for normal confirmation and every recovery branch. */
export function runTerminalPaymentProjection(args: {
  settlement: Pick<PendingSettlement, "txHash">;
  result: SettlementResponse;
  unlockKeys: string[];
  projectLedger: () => void;
  grantAccess: (keys: string[]) => void;
}) {
  runBestEffortLocalEffects([
    args.projectLedger,
    ...(shouldGrantLocalAccess(args.result) ? [() => args.grantAccess(args.unlockKeys)] : []),
  ]);
}

/**
 * Completes one terminal client projection, including recovery-state cleanup.
 * Callers provide their store actions so reload recovery and interactive flows
 * share the same rules without coupling this module to React hooks.
 */
export function completeTerminalPaymentProjection(args: {
  settlement: Pick<PendingSettlement, "txHash" | "paymentIntentId">;
  result: SettlementResponse;
  unlockKeys: string[];
  hasProjectedLedger: () => boolean;
  projectLedger: () => void;
  grantAccess: (keys: string[]) => void;
  clearSettlement?: (txHash: string) => void;
  clearAction?: (paymentIntentId: string) => void;
}) {
  const paymentIntentId = args.settlement.paymentIntentId;
  runTerminalPaymentProjection({
    settlement: args.settlement,
    result: args.result,
    unlockKeys: args.unlockKeys,
    projectLedger: () => {
      if (!args.hasProjectedLedger()) args.projectLedger();
    },
    grantAccess: args.grantAccess,
  });
  runBestEffortLocalEffects([
    () => (args.clearSettlement ?? clearPendingPayment)(args.settlement.txHash),
    ...(paymentIntentId
      ? [() => (args.clearAction ?? clearPendingPaymentAction)(paymentIntentId)]
      : []),
  ]);
}
