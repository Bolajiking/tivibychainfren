import type { CommerceSettlementOutcome } from "@/lib/commerce";
import type { MoneyMoment } from "@/lib/types";

export interface SettlementRequestArgs {
  moment: MoneyMoment;
  txHash: string;
  payer: string;
  recipient: string;
  amountUsd: number;
  resource?: { kind: "stream" | "video"; playbackId: string; viewMode?: string };
  product?: { id: string; name?: string; imageColor?: string };
  checkoutSessionId?: string;
  message?: string;
  sender?: string;
}

export type SettlementResponse =
  | { ok: true; outcome?: "settled"; orderId?: string; receiptRef?: string }
  | { ok: false; error: string; outcome?: Exclude<CommerceSettlementOutcome, "settled">; receiptRef?: string };

export function settlementRequest(args: SettlementRequestArgs) {
  if (args.moment !== "buy") return args;
  return {
    moment: "buy" as const,
    txHash: args.txHash,
    payer: args.payer,
    product: args.product ? { id: args.product.id } : undefined,
    ...(args.checkoutSessionId ? { checkoutSessionId: args.checkoutSessionId } : {}),
  };
}

export function settlementResponse(value: unknown): SettlementResponse {
  if (isOkResponse(value)) {
    return {
      ok: true,
      ...(value.outcome === "settled" ? { outcome: "settled" as const } : {}),
      ...(typeof value.orderId === "string" ? { orderId: value.orderId } : {}),
      ...(typeof value.receiptRef === "string" ? { receiptRef: value.receiptRef } : {}),
    };
  }
  const error = errorFromResponse(value) ?? "settle_failed";
  const outcome = commerceOutcomeFromResponse(value);
  const receiptRef = stringField(value, "receiptRef");
  return { ok: false, error, ...(outcome ? { outcome } : {}), ...(receiptRef ? { receiptRef } : {}) };
}

function stringField(value: unknown, key: string): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" && field ? field : undefined;
}

function isOkResponse(value: unknown): value is { ok: true; outcome?: unknown; orderId?: unknown; receiptRef?: unknown } {
  return typeof value === "object" && value !== null && "ok" in value && (value as { ok?: unknown }).ok === true;
}

function errorFromResponse(value: unknown): string | null {
  if (typeof value !== "object" || value === null || !("error" in value)) return null;
  const error = (value as { error?: unknown }).error;
  return typeof error === "string" && error ? error : null;
}

function commerceOutcomeFromResponse(value: unknown): Exclude<CommerceSettlementOutcome, "settled"> | undefined {
  if (typeof value !== "object" || value === null || !("outcome" in value)) return undefined;
  const outcome = (value as { outcome?: unknown }).outcome;
  return outcome === "duplicate_purchase" || outcome === "oversold" || outcome === "checkout_expired"
    || outcome === "delivery_required" || outcome === "price_or_product_changed" ? outcome : undefined;
}
