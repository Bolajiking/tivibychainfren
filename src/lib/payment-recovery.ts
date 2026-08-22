import type { CommerceSettlementOutcome } from "@/lib/commerce";
import type { SettlementRequestArgs, SettlementResponse } from "@/lib/payment-settlement";

export type PendingSettlement = SettlementRequestArgs;

export type CommercePaymentClassification =
  | { kind: "settled" }
  | { kind: "paid_terminal"; outcome: Exclude<CommerceSettlementOutcome, "settled"> }
  | { kind: "retryable"; error: string };

export function paymentRecoveryAction(pending: PendingSettlement | null): "settle_only" | "send_then_settle" {
  return pending ? "settle_only" : "send_then_settle";
}

export function classifyCommercePaymentResult(result: SettlementResponse): CommercePaymentClassification {
  if (result.ok) return { kind: "settled" };
  if (result.outcome) return { kind: "paid_terminal", outcome: result.outcome };
  return { kind: "retryable", error: result.error };
}
