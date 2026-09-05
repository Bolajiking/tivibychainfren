import type {
  ChannelAccessGrant,
  ChannelGrantKind,
  ChannelPlanBillingKind,
  ChannelPlanDurationKind,
  ChannelPlanInterval,
  ContentAccessPolicy,
  ContentEntitlement,
  NormalizedWalletAddress,
  PlanRevision,
  ResourceKind,
  UsdcUnitsDto,
  ValidationResult,
} from "@/lib/types";

export type {
  ChannelAccessGrant,
  ChannelGrantKind,
  ChannelPlanBillingKind,
  ChannelPlanDurationKind,
  ChannelPlanInterval,
  ContentAccessPolicy,
  ContentEntitlement,
  NormalizedWalletAddress,
  PlanRevision,
  ResourceKind,
  UsdcUnitsDto,
};

export type ValidatedPlanTerms = Pick<
  PlanRevision,
  "billingKind" | "durationKind" | "durationDays" | "interval" | "amountUsdcUnits"
>;

export interface ValidatedContentPolicy {
  resourceKind: ResourceKind;
  policy: ContentAccessPolicy;
  amountUsdcUnits: bigint | null;
  includesReplay: boolean | null;
}

const WALLET_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const RFC3339_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|([+-])(\d{2}):(\d{2}))$/;
const CANONICAL_UTC_RFC3339_PATTERN = /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const GRANT_KINDS: readonly ChannelGrantKind[] = ["permanent", "fixed_term", "recurring_term"];
const ONE_TIME_POLICIES = new Set<ContentAccessPolicy>(["one_time_only", "members_or_one_time"]);

export const POSTGRES_BIGINT_MAX = 9223372036854775807n;
export const POSTGRES_INTEGER_MAX = 2147483647;

function plainRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null
    ? value as Record<string, unknown>
    : null;
}

function requiredText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function normalizeWalletAddress(
  address: unknown,
): ValidationResult<NormalizedWalletAddress> {
  if (typeof address !== "string" || !WALLET_PATTERN.test(address)) {
    return { ok: false, error: "invalid_wallet_address" };
  }
  return { ok: true, value: address.toLowerCase() as NormalizedWalletAddress };
}

function positiveUsdcUnits(value: unknown): ValidationResult<bigint> {
  if (typeof value === "bigint") {
    return value > 0n && value <= POSTGRES_BIGINT_MAX
      ? { ok: true, value }
      : { ok: false, error: "invalid_amount_usdc_units" };
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return { ok: true, value: BigInt(value) };
  }
  return { ok: false, error: "invalid_amount_usdc_units" };
}

export function serializeUsdcUnitsDto(value: unknown): ValidationResult<UsdcUnitsDto> {
  const amount = positiveUsdcUnits(value);
  return amount.ok
    ? { ok: true, value: amount.value.toString() as UsdcUnitsDto }
    : amount;
}

export function parseUsdcUnitsDto(value: unknown): ValidationResult<bigint> {
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) {
    return { ok: false, error: "invalid_amount_usdc_units" };
  }
  try {
    return positiveUsdcUnits(BigInt(value));
  } catch {
    return { ok: false, error: "invalid_amount_usdc_units" };
  }
}

export function validatePlan(input: unknown): ValidationResult<ValidatedPlanTerms> {
  const record = plainRecord(input);
  if (!record) return { ok: false, error: "invalid_plan" };
  const amount = positiveUsdcUnits(record.amountUsdcUnits);
  if (!amount.ok) return amount;

  if (record.billingKind === "one_time") {
    if (record.interval !== undefined && record.interval !== null) {
      return { ok: false, error: "one_time_plan_has_interval" };
    }
    if (record.durationKind !== "permanent" && record.durationKind !== "fixed") {
      return { ok: false, error: "invalid_duration_kind" };
    }
    if (record.durationKind === "permanent") {
      if (record.durationDays !== undefined && record.durationDays !== null) {
        return { ok: false, error: "permanent_plan_has_duration" };
      }
      return {
        ok: true,
        value: {
          billingKind: "one_time",
          durationKind: "permanent",
          durationDays: null,
          interval: null,
          amountUsdcUnits: amount.value,
        },
      };
    }
    if (!Number.isSafeInteger(record.durationDays) || Number(record.durationDays) <= 0 || Number(record.durationDays) > POSTGRES_INTEGER_MAX) {
      return { ok: false, error: "invalid_duration_days" };
    }
    return {
      ok: true,
      value: {
        billingKind: "one_time",
        durationKind: "fixed",
        durationDays: record.durationDays as number,
        interval: null,
        amountUsdcUnits: amount.value,
      },
    };
  }

  if (record.billingKind === "recurring") {
    if (
      (record.durationKind !== undefined && record.durationKind !== null) ||
      (record.durationDays !== undefined && record.durationDays !== null)
    ) {
      return { ok: false, error: "recurring_plan_has_duration" };
    }
    if (record.interval !== "monthly" && record.interval !== "annual") {
      return { ok: false, error: "invalid_recurring_interval" };
    }
    return {
      ok: true,
      value: {
        billingKind: "recurring",
        durationKind: null,
        durationDays: null,
        interval: record.interval,
        amountUsdcUnits: amount.value,
      },
    };
  }

  return { ok: false, error: "invalid_billing_kind" };
}

export function validateChannelPlans(input: unknown): ValidationResult<ValidatedPlanTerms[]> {
  if (!Array.isArray(input)) return { ok: false, error: "invalid_channel_plans" };
  const value: ValidatedPlanTerms[] = [];
  for (const plan of input) {
    const result = validatePlan(plan);
    if (!result.ok) return result;
    value.push(result.value);
  }
  return { ok: true, value };
}

export function validateContentPolicy(input: unknown): ValidationResult<ValidatedContentPolicy> {
  const record = plainRecord(input);
  if (!record) return { ok: false, error: "invalid_content_policy_input" };
  if (record.resourceKind !== "livestream" && record.resourceKind !== "vod") {
    return { ok: false, error: "invalid_resource_kind" };
  }
  if (
    record.policy !== "public" &&
    record.policy !== "members_only" &&
    record.policy !== "one_time_only" &&
    record.policy !== "members_or_one_time"
  ) {
    return { ok: false, error: "invalid_content_policy" };
  }
  if (record.resourceKind === "vod" && record.includesReplay !== undefined && record.includesReplay !== null) {
    return { ok: false, error: "replay_setting_requires_livestream" };
  }

  let amountUsdcUnits: bigint | null = null;
  if (ONE_TIME_POLICIES.has(record.policy)) {
    const amount = positiveUsdcUnits(record.amountUsdcUnits);
    if (!amount.ok) return amount;
    amountUsdcUnits = amount.value;
  } else if (record.amountUsdcUnits !== undefined && record.amountUsdcUnits !== null) {
    return { ok: false, error: "content_policy_does_not_sell_access" };
  }

  if (
    record.resourceKind === "livestream" &&
    record.includesReplay !== undefined &&
    typeof record.includesReplay !== "boolean"
  ) {
    return { ok: false, error: "invalid_replay_setting" };
  }

  return {
    ok: true,
    value: {
      resourceKind: record.resourceKind,
      policy: record.policy,
      amountUsdcUnits,
      includesReplay:
        record.resourceKind === "livestream"
          ? typeof record.includesReplay === "boolean"
            ? record.includesReplay
            : true
          : null,
    },
  };
}

function normalizeRfc3339Timestamp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = RFC3339_PATTERN.exec(value);
  if (!match) return null;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, , zone, , offsetHourText, offsetMinuteText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  if (year < 1 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) return null;
  if (zone !== "Z" && (Number(offsetHourText) > 23 || Number(offsetMinuteText) > 59)) return null;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return null;
  const normalized = new Date(timestamp).toISOString();
  return CANONICAL_UTC_RFC3339_PATTERN.test(normalized) ? normalized : null;
}

export function validateChannelAccessGrant(input: unknown): ValidationResult<ChannelAccessGrant> {
  const record = plainRecord(input);
  if (!record) return { ok: false, error: "invalid_channel_access_grant" };
  const creator = normalizeWalletAddress(record.creatorId);
  if (!creator.ok) return creator;
  const member = normalizeWalletAddress(record.memberWallet);
  if (!member.ok) return member;
  if (!requiredText(record.id) || !requiredText(record.sourcePlanId) || !requiredText(record.sourcePaymentId)) {
    return { ok: false, error: "invalid_grant_source" };
  }
  if (!Number.isSafeInteger(record.sourcePlanRevision) || Number(record.sourcePlanRevision) <= 0) {
    return { ok: false, error: "invalid_plan_revision" };
  }
  const startsAt = normalizeRfc3339Timestamp(record.startsAt);
  if (!startsAt) return { ok: false, error: "invalid_grant_start" };
  if (!GRANT_KINDS.includes(record.grantKind as ChannelGrantKind)) {
    return { ok: false, error: "invalid_grant_kind" };
  }
  if (record.grantKind === "permanent" && record.expiresAt !== null) {
    return { ok: false, error: "permanent_grant_has_expiry" };
  }
  let expiresAt: string | null = null;
  if (record.grantKind !== "permanent") {
    expiresAt = normalizeRfc3339Timestamp(record.expiresAt);
    if (!expiresAt || Date.parse(expiresAt) <= Date.parse(startsAt)) {
      return { ok: false, error: "invalid_grant_expiry" };
    }
  }
  return {
    ok: true,
    value: {
      id: record.id,
      creatorId: creator.value,
      memberWallet: member.value,
      sourcePlanId: record.sourcePlanId,
      sourcePlanRevision: record.sourcePlanRevision as number,
      sourcePaymentId: record.sourcePaymentId,
      grantKind: record.grantKind as ChannelGrantKind,
      startsAt,
      expiresAt,
    },
  };
}

export function validateContentEntitlement(input: unknown): ValidationResult<ContentEntitlement> {
  const record = plainRecord(input);
  if (!record) return { ok: false, error: "invalid_content_entitlement" };
  const creator = normalizeWalletAddress(record.creatorId);
  if (!creator.ok) return creator;
  const buyer = normalizeWalletAddress(record.buyerWallet);
  if (!buyer.ok) return buyer;
  if (!requiredText(record.id) || !requiredText(record.resourceId) || !requiredText(record.sourcePaymentId)) {
    return { ok: false, error: "invalid_entitlement_source" };
  }
  if (record.resourceKind !== "livestream" && record.resourceKind !== "vod") {
    return { ok: false, error: "invalid_resource_kind" };
  }
  if (!Number.isSafeInteger(record.sourceOfferRevision) || Number(record.sourceOfferRevision) <= 0) {
    return { ok: false, error: "invalid_offer_revision" };
  }
  const settledAt = normalizeRfc3339Timestamp(record.settledAt);
  if (!settledAt) return { ok: false, error: "invalid_settled_at" };
  if (record.resourceKind === "vod" && record.livestreamEventId !== undefined) {
    return { ok: false, error: "event_scope_requires_livestream" };
  }
  if (record.livestreamEventId !== undefined && !requiredText(record.livestreamEventId)) {
    return { ok: false, error: "invalid_livestream_event_id" };
  }
  const value: ContentEntitlement = {
    id: record.id,
    buyerWallet: buyer.value,
    creatorId: creator.value,
    resourceKind: record.resourceKind,
    resourceId: record.resourceId,
    sourceOfferRevision: record.sourceOfferRevision as number,
    sourcePaymentId: record.sourcePaymentId,
    settledAt,
  };
  if (typeof record.livestreamEventId === "string") value.livestreamEventId = record.livestreamEventId;
  return { ok: true, value };
}
