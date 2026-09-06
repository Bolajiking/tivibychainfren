import type { ContentAccessPolicy } from "@/lib/types";

export type AccessReason =
  | "public"
  | "creator"
  | "channel_grant"
  | "content_entitlement"
  | "payment_confirmed"
  | "expired"
  | "cancelled"
  | "resource_unavailable"
  | "access_denied"
  | "access_unavailable";

export interface ViewerAccessSummary {
  allowed: boolean;
  reason: AccessReason;
  grantStatus?: "scheduled" | "active" | "grace" | "expired" | "cancelled";
  expiresAt?: string | null;
  cancellationRequestedAt?: string | null;
}

export interface AccessPlanOffer {
  planId: string;
  revision: number;
  name: string;
  description?: string | null;
  billingKind: "one_time" | "recurring";
  durationKind: "permanent" | "fixed" | null;
  durationDays: number | null;
  interval: "monthly" | "annual" | null;
  amountUsdcUnits: string;
  recurringCheckoutAvailable: boolean;
}

export interface ContentOffer {
  policy: ContentAccessPolicy | null;
  amountUsdcUnits: string | null;
  offerRevision: number;
  includesReplay?: boolean | null;
}

export type ConfiguredAccessChoice = {
  key: string;
  kind: "content" | "channel";
  label: string;
  renewalLabel: string;
  amountUsd: number;
  offerRevision: number;
  planId?: string;
  billingKind: "one_time" | "recurring";
  interval?: "monthly" | "annual" | null;
};

export function channelPlanTerm(plan: Pick<AccessPlanOffer, "billingKind" | "durationKind" | "durationDays" | "interval">): string {
  if (plan.billingKind === "recurring") {
    return plan.interval === "annual" ? "Renews annually · cancel anytime" : "Renews monthly · cancel anytime";
  }
  return plan.durationKind === "fixed"
    ? `One payment · ${plan.durationDays ?? 0} days · does not renew automatically`
    : "One payment · permanent access";
}

export function configuredAccessChoices(input: {
  content?: ContentOffer | null;
  plans?: AccessPlanOffer[];
  resourceKind?: "stream" | "video";
}): ConfiguredAccessChoice[] {
  const result: ConfiguredAccessChoice[] = [];
  const content = input.content;
  if (content && (content.policy === "one_time_only" || content.policy === "members_or_one_time")
    && positiveUnits(content.amountUsdcUnits) && Number.isSafeInteger(content.offerRevision) && content.offerRevision > 0) {
    const noun = input.resourceKind === "video" ? "replay" : "stream";
    result.push({
      key: `content:${content.offerRevision}`,
      kind: "content",
      label: input.resourceKind !== "video" && content.includesReplay ? `Buy this ${noun} + replay` : `Buy this ${noun}`,
      renewalLabel: "One payment · permanent access",
      amountUsd: Number(content.amountUsdcUnits) / 1_000_000,
      offerRevision: content.offerRevision,
      billingKind: "one_time",
    });
  }
  for (const plan of input.plans ?? []) {
    if (plan.billingKind === "recurring" && !plan.recurringCheckoutAvailable) continue;
    if (!positiveUnits(plan.amountUsdcUnits) || !Number.isSafeInteger(plan.revision) || plan.revision < 1) continue;
    result.push({
      key: `plan:${plan.planId}:${plan.revision}`,
      kind: "channel",
      label: plan.name,
      renewalLabel: channelPlanTerm(plan),
      amountUsd: Number(plan.amountUsdcUnits) / 1_000_000,
      offerRevision: plan.revision,
      planId: plan.planId,
      billingKind: plan.billingKind,
      interval: plan.interval,
    });
  }
  return result;
}

export function watchAccessState(summary: ViewerAccessSummary) {
  if (summary.allowed) {
    if (summary.grantStatus === "grace") return { action: "watch" as const, detail: expiryDetail("Access is in its grace period", summary.expiresAt) };
    if (summary.cancellationRequestedAt) return { action: "watch" as const, detail: expiryDetail("Cancelled · access remains active", summary.expiresAt) };
    return { action: "watch" as const, detail: summary.reason === "creator" ? "Creator access" : "Access active" };
  }
  if (summary.reason === "payment_confirmed") return { action: "recover" as const, detail: "Payment confirmed · finishing access. Do not pay again." };
  if (summary.reason === "expired") return { action: "buy" as const, detail: expiryDetail("Access expired", summary.expiresAt) };
  if (summary.reason === "cancelled") return { action: "buy" as const, detail: "Membership cancelled" };
  if (summary.reason === "resource_unavailable") return { action: "unavailable" as const, detail: "This resource is unavailable." };
  if (summary.reason === "access_unavailable") return { action: "unavailable" as const, detail: "Access status is temporarily unavailable." };
  return { action: "buy" as const, detail: "Choose an available access option." };
}

export function channelRelationshipSummary(value: unknown, now = Date.now()): ViewerAccessSummary {
  const relationship = record(value);
  const grant = record(relationship?.grant);
  const agreement = record(relationship?.agreement);
  const status = grant?.status;
  const expiresAt = typeof grant?.expires_at === "string" ? grant.expires_at : null;
  const cancellationRequestedAt = typeof agreement?.cancellation_requested_at === "string" ? agreement.cancellation_requested_at : null;
  if ((status === "active" || status === "grace") && (!expiresAt || Date.parse(expiresAt) > now)) {
    return { allowed: true, reason: "channel_grant", grantStatus: status, expiresAt, cancellationRequestedAt };
  }
  if (agreement?.state === "pending_authorization") return { allowed: false, reason: "payment_confirmed" };
  if (status === "expired" || (expiresAt && Date.parse(expiresAt) <= now)) return { allowed: false, reason: "expired", grantStatus: "expired", expiresAt };
  if (status === "cancelled" || agreement?.state === "cancelled") return { allowed: false, reason: "cancelled", grantStatus: "cancelled", expiresAt };
  return { allowed: false, reason: "access_denied" };
}

export type PurchaseKind = "channel" | "content" | "digital" | "physical";
export type PurchaseItem = { id: string; kind: PurchaseKind; state: string; [key: string]: unknown };

export function groupPurchases(items: PurchaseItem[]) {
  const groups: Record<PurchaseKind, PurchaseItem[]> = { channel: [], content: [], digital: [], physical: [] };
  for (const item of items) groups[item.kind].push(item);
  return groups;
}

function positiveUnits(value: string | null | undefined) {
  return typeof value === "string" && /^[1-9]\d*$/.test(value);
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function expiryDetail(prefix: string, expiresAt?: string | null) {
  if (!expiresAt) return prefix;
  const date = new Date(expiresAt);
  if (Number.isNaN(date.getTime())) return prefix;
  return `${prefix} · ${date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })}`;
}
