import type { CommerceSettlementOutcome } from "@/lib/commerce";
import type { SettlementRequestArgs, SettlementResponse } from "@/lib/payment-settlement";

export type PendingSettlement = SettlementRequestArgs;
export const PENDING_PAYMENT_STORAGE_KEY = "tvinbio-pending-payment-v1";

export type CommercePaymentClassification =
  | { kind: "settled" }
  | { kind: "paid_terminal"; outcome: Exclude<CommerceSettlementOutcome, "settled"> }
  | { kind: "retryable"; error: string };

export function paymentRecoveryAction(pending: PendingSettlement | null): "settle_only" | "send_then_settle" {
  return pending ? "settle_only" : "send_then_settle";
}

export function serializePendingPayment(pending: PendingSettlement): string {
  return JSON.stringify(pending);
}

export function savePendingPayment(pending: PendingSettlement) {
  if (typeof window !== "undefined") window.localStorage.setItem(PENDING_PAYMENT_STORAGE_KEY, serializePendingPayment(pending));
}

export function loadPendingPayment(payer: string): PendingSettlement | null {
  if (typeof window === "undefined") return null;
  return parsePendingPayment(window.localStorage.getItem(PENDING_PAYMENT_STORAGE_KEY), payer);
}

export function clearPendingPayment(txHash?: string) {
  if (typeof window === "undefined") return;
  if (txHash) {
    const stored = window.localStorage.getItem(PENDING_PAYMENT_STORAGE_KEY);
    try {
      if ((JSON.parse(stored ?? "null") as { txHash?: unknown } | null)?.txHash !== txHash) return;
    } catch { /* malformed state is safe to clear */ }
  }
  window.localStorage.removeItem(PENDING_PAYMENT_STORAGE_KEY);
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

function isMoneyMoment(value: unknown): value is PendingSettlement["moment"] {
  return value === "unlock" || value === "subscribe" || value === "tip" || value === "buy" || value === "fund";
}

export function classifyCommercePaymentResult(result: SettlementResponse): CommercePaymentClassification {
  if (result.ok) return { kind: "settled" };
  if (result.outcome) return { kind: "paid_terminal", outcome: result.outcome };
  return { kind: "retryable", error: result.error };
}
