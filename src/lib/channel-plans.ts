import { parseUsdcUnitsDto, validatePlan, type ValidatedPlanTerms } from "@/lib/access-model";
import type { ChannelPlanBillingKind, ChannelPlanDurationKind, ChannelPlanInterval, UsdcUnitsDto, ValidationResult } from "@/lib/types";

export interface ChannelPlanInput extends ValidatedPlanTerms {
  name: string;
  description: string | null;
}

export interface ChannelPlanRow {
  plan_id: string;
  revision: number;
  creator_id: string;
  payout_recipient: string;
  name: string;
  description: string | null;
  status: "draft" | "active" | "archived";
  billing_kind: ChannelPlanBillingKind;
  duration_kind: ChannelPlanDurationKind | null;
  duration_days: number | null;
  recurring_interval: ChannelPlanInterval | null;
  amount_usdc_units: string;
  published_at: string | null;
  created_at: string;
}

export interface PublicChannelPlan {
  planId: string;
  revision: number;
  name: string;
  description: string | null;
  status: "active" | "archived";
  billingKind: ChannelPlanBillingKind;
  durationKind: ChannelPlanDurationKind | null;
  durationDays: number | null;
  interval: ChannelPlanInterval | null;
  amountUsdcUnits: UsdcUnitsDto;
  publishedAt: string | null;
  recurringCheckoutAvailable: boolean;
}

const FORBIDDEN_IDENTITY_FIELDS = ["creatorId", "creator_id", "payoutRecipient", "payout_recipient"];

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function parseChannelPlanInput(input: unknown): ValidationResult<ChannelPlanInput> {
  const record = recordOf(input);
  if (!record) return { ok: false, error: "invalid_plan" };
  if (FORBIDDEN_IDENTITY_FIELDS.some((field) => Object.prototype.hasOwnProperty.call(record, field))) {
    return { ok: false, error: "server_owned_plan_identity" };
  }
  const name = typeof record.name === "string" ? record.name.trim() : "";
  if (!name || name.length > 80) return { ok: false, error: "invalid_plan_name" };
  const description = record.description == null ? null : typeof record.description === "string" ? record.description.trim() : null;
  if (record.description != null && description === null) return { ok: false, error: "invalid_plan_description" };
  if (description && description.length > 500) return { ok: false, error: "invalid_plan_description" };

  const amount = parseUsdcUnitsDto(record.amountUsdcUnits);
  if (!amount.ok) return amount;
  const terms = validatePlan({
    billingKind: record.billingKind,
    durationKind: record.durationKind,
    durationDays: record.durationDays,
    interval: record.interval,
    amountUsdcUnits: amount.value,
  });
  if (!terms.ok) return terms;
  return { ok: true, value: { name, description: description || null, ...terms.value } };
}

export function planInputToRow(
  input: ChannelPlanInput,
  identity: { creatorId: string; payoutRecipient: string; planId: string; revision: number; now?: string },
): ChannelPlanRow {
  const now = identity.now ?? new Date().toISOString();
  return {
    plan_id: identity.planId,
    revision: identity.revision,
    creator_id: identity.creatorId.toLowerCase(),
    payout_recipient: identity.payoutRecipient.toLowerCase(),
    name: input.name,
    description: input.description,
    status: "active",
    billing_kind: input.billingKind,
    duration_kind: input.durationKind,
    duration_days: input.durationDays,
    recurring_interval: input.interval,
    amount_usdc_units: input.amountUsdcUnits.toString(),
    published_at: now,
    created_at: now,
  };
}

export function toPublicChannelPlans(
  rows: ChannelPlanRow[],
  capability: { recurringCheckoutAvailable: boolean },
  options: { includeArchived?: boolean; includeUnavailableRecurring?: boolean } = {},
): PublicChannelPlan[] {
  return rows
    .filter((row) => (options.includeArchived ? row.status !== "draft" : row.status === "active"))
    .filter((row) => row.billing_kind !== "recurring" || capability.recurringCheckoutAvailable || options.includeUnavailableRecurring)
    .map((row) => ({
      planId: row.plan_id,
      revision: Number(row.revision),
      name: row.name,
      description: row.description,
      status: row.status === "archived" ? "archived" : "active",
      billingKind: row.billing_kind,
      durationKind: row.duration_kind,
      durationDays: row.duration_days == null ? null : Number(row.duration_days),
      interval: row.recurring_interval,
      amountUsdcUnits: String(row.amount_usdc_units) as UsdcUnitsDto,
      publishedAt: row.published_at,
      recurringCheckoutAvailable: row.billing_kind !== "recurring" || capability.recurringCheckoutAvailable,
    }));
}

/** Remains fail-closed until every server-only recurring dependency is configured. */
export const recurringCheckoutAvailable = process.env.RECURRING_MAINNET_ENABLED === "true"
  && /^0x[0-9a-fA-F]{40}$/.test(process.env.BASE_SUBSCRIPTION_OWNER_ADDRESS ?? "")
  && Boolean(process.env.CDP_API_KEY_ID && process.env.CDP_API_KEY_SECRET && process.env.CDP_WALLET_SECRET && process.env.PAYMASTER_URL)
  && (process.env.CRON_SECRET?.length ?? 0) >= 32;

export function channelPlanRpcInput(creatorId: string, planId: string, input: ChannelPlanInput) {
  return {
    p_creator_id: creatorId,
    p_plan_id: planId,
    p_name: input.name,
    p_description: input.description,
    p_billing_kind: input.billingKind,
    p_duration_kind: input.durationKind,
    p_duration_days: input.durationDays,
    p_recurring_interval: input.interval,
    p_amount_usdc_units: input.amountUsdcUnits.toString(),
  };
}
