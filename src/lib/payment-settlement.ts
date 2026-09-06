import type { CommerceSettlementOutcome } from "@/lib/commerce";
import type { MoneyMoment } from "@/lib/types";

export type PaymentSubject =
  | { kind: "channel_plan"; planId: string }
  | { kind: "content_offer"; resourceKind: "livestream" | "vod"; resourceId: string }
  | { kind: "store_product"; productId: string }
  | { kind: "tip"; creatorId: string; resourceKind?: "livestream" | "vod"; resourceId?: string };

export function paymentSubjectFromMoment(input: Record<string, unknown>): PaymentSubject | null {
  if (input.moment === "subscribe" && typeof input.planId === "string" && input.planId.trim()) {
    return { kind: "channel_plan", planId: input.planId.trim().toLowerCase() };
  }
  if (input.moment === "buy" && typeof input.productId === "string" && input.productId.trim()) {
    return { kind: "store_product", productId: input.productId.trim() };
  }
  const resource = input.resource && typeof input.resource === "object" && !Array.isArray(input.resource)
    ? input.resource as Record<string, unknown> : null;
  const playbackId = typeof resource?.playbackId === "string" ? resource.playbackId.trim() : "";
  const resourceKind = resource?.kind === "stream" ? "livestream" : resource?.kind === "video" ? "vod" : null;
  if (input.moment === "unlock" && resourceKind && playbackId) {
    return { kind: "content_offer", resourceKind, resourceId: playbackId };
  }
  if (input.moment === "tip" && typeof input.creatorId === "string" && input.creatorId.trim()) {
    return {
      kind: "tip",
      creatorId: input.creatorId.trim().toLowerCase(),
      ...(resourceKind && playbackId ? { resourceKind, resourceId: playbackId } : {}),
    };
  }
  return null;
}

export interface SettlementRequestArgs {
  moment: MoneyMoment;
  /** Server-issued, payer-bound quote. Required by every real payment. */
  paymentIntentId?: string;
  txHash: string;
  payer: string;
  recipient: string;
  amountUsd: number;
  /** Accepted channel plan identity; retained locally so recovery cannot switch offers. */
  planId?: string;
  offerRevision?: number;
  resource?: { kind: "stream" | "video"; playbackId: string; viewMode?: string };
  product?: { id: string; name?: string; imageColor?: string };
  checkoutSessionId?: string;
  message?: string;
  sender?: string;
}

export type SettlementResponse =
  | { ok: true; outcome?: "settled"; orderId?: string; receiptRef?: string }
  | { ok: false; error: string; outcome?: Exclude<CommerceSettlementOutcome, "settled">; receiptRef?: string;
      recoveryReason?: string; recoveryStatus?: string };

export function settlementRequest(args: SettlementRequestArgs) {
  return {
    moment: args.moment,
    ...(args.paymentIntentId ? { paymentIntentId: args.paymentIntentId } : {}),
    txHash: args.txHash,
    payer: args.payer,
  };
}

type TransferLog = { address: string; topics: readonly string[]; data: string };

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** Matches one exact ERC-20 Transfer without depending on a permissive decoder. */
export function hasExactUsdcTransfer(
  logs: readonly TransferLog[],
  expected: { usdcContract: string; sender: string; recipient: string; amountUnits: bigint },
): boolean {
  const contract = expected.usdcContract.toLowerCase();
  const sender = addressTopic(expected.sender);
  const recipient = addressTopic(expected.recipient);
  return logs.some((log) => {
    if (log.address.toLowerCase() !== contract || log.topics.length < 3) return false;
    if (log.topics[0]?.toLowerCase() !== TRANSFER_TOPIC) return false;
    if (log.topics[1]?.toLowerCase() !== sender || log.topics[2]?.toLowerCase() !== recipient) return false;
    try { return BigInt(log.data) === expected.amountUnits; } catch { return false; }
  });
}

function addressTopic(address: string): string {
  return `0x${address.toLowerCase().replace(/^0x/, "").padStart(64, "0")}`;
}

export function mockPaymentIntentId(moment: string, payer: string, subject: string, checkoutSessionId?: string, clientOperationId?: string): string {
  return ["mock-intent", moment, encodeURIComponent(payer.toLowerCase()), encodeURIComponent(subject),
    encodeURIComponent(checkoutSessionId ?? ""), encodeURIComponent(clientOperationId ?? "")].join("|");
}

export function parseMockPaymentIntentId(value: string): { moment: string; payer: string; subject: string; checkoutSessionId?: string; clientOperationId?: string } | null {
  const [prefix, moment, encodedPayer, encodedSubject, encodedCheckout, encodedOperation, ...extra] = value.split("|");
  if (prefix !== "mock-intent" || !moment || !encodedPayer || !encodedSubject || extra.length) return null;
  try {
    const payer = decodeURIComponent(encodedPayer).toLowerCase();
    const subject = decodeURIComponent(encodedSubject);
    const checkoutSessionId = decodeURIComponent(encodedCheckout ?? "");
    const clientOperationId = decodeURIComponent(encodedOperation ?? "");
    return { moment, payer, subject, ...(checkoutSessionId ? { checkoutSessionId } : {}),
      ...(clientOperationId ? { clientOperationId } : {}) };
  } catch { return null; }
}

/** Stable fake chain identity for retries of one mock intent or withdrawal request. */
export async function mockTransferHash(identity: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`tvinbio-mock-transfer:${identity}`));
  return `0x${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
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
  const recoveryReason = stringField(value, "recoveryReason");
  const recoveryStatus = stringField(value, "recoveryStatus");
  return { ok: false, error, ...(outcome ? { outcome } : {}), ...(receiptRef ? { receiptRef } : {}),
    ...(recoveryReason ? { recoveryReason } : {}), ...(recoveryStatus ? { recoveryStatus } : {}) };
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
    || outcome === "delivery_required" || outcome === "price_or_product_changed"
    || outcome === "duplicate_payment_recovery_required" || outcome === "payment_recovery_required" ? outcome : undefined;
}
