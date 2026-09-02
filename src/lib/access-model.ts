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
};

type PlanValidationInput = {
  billingKind?: unknown;
  durationKind?: unknown;
  durationDays?: unknown;
  interval?: unknown;
  amountUsdcUnits?: unknown;
};

export type ValidatedPlanTerms = Pick<
  PlanRevision,
  "billingKind" | "durationKind" | "durationDays" | "interval" | "amountUsdcUnits"
>;

export interface ContentPolicyInput {
  resourceKind?: unknown;
  policy?: unknown;
  amountUsdcUnits?: unknown;
  includesReplay?: unknown;
}

export interface ValidatedContentPolicy {
  resourceKind: ResourceKind;
  policy: ContentAccessPolicy;
  amountUsdcUnits: bigint | null;
  includesReplay: boolean | null;
}

const WALLET_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const ONE_TIME_POLICIES = new Set<ContentAccessPolicy>([
  "one_time_only",
  "members_or_one_time",
]);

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
    return value > 0n
      ? { ok: true, value }
      : { ok: false, error: "invalid_amount_usdc_units" };
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return { ok: true, value: BigInt(value) };
  }
  return { ok: false, error: "invalid_amount_usdc_units" };
}

export function validatePlan(
  input: PlanValidationInput,
): ValidationResult<ValidatedPlanTerms> {
  const amount = positiveUsdcUnits(input.amountUsdcUnits);
  if (!amount.ok) return amount;

  if (input.billingKind === "one_time") {
    if (input.interval !== undefined && input.interval !== null) {
      return { ok: false, error: "one_time_plan_has_interval" };
    }
    if (input.durationKind !== "permanent" && input.durationKind !== "fixed") {
      return { ok: false, error: "invalid_duration_kind" };
    }
    if (input.durationKind === "permanent") {
      if (input.durationDays !== undefined && input.durationDays !== null) {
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
    if (!Number.isSafeInteger(input.durationDays) || Number(input.durationDays) <= 0) {
      return { ok: false, error: "invalid_duration_days" };
    }
    return {
      ok: true,
      value: {
        billingKind: "one_time",
        durationKind: "fixed",
        durationDays: input.durationDays as number,
        interval: null,
        amountUsdcUnits: amount.value,
      },
    };
  }

  if (input.billingKind === "recurring") {
    if (
      (input.durationKind !== undefined && input.durationKind !== null) ||
      (input.durationDays !== undefined && input.durationDays !== null)
    ) {
      return { ok: false, error: "recurring_plan_has_duration" };
    }
    if (input.interval !== "monthly" && input.interval !== "annual") {
      return { ok: false, error: "invalid_recurring_interval" };
    }
    return {
      ok: true,
      value: {
        billingKind: "recurring",
        durationKind: null,
        durationDays: null,
        interval: input.interval,
        amountUsdcUnits: amount.value,
      },
    };
  }

  return { ok: false, error: "invalid_billing_kind" };
}

export function validateChannelPlans(
  plans: readonly PlanValidationInput[],
): ValidationResult<ValidatedPlanTerms[]> {
  if (!Array.isArray(plans)) return { ok: false, error: "invalid_channel_plans" };
  const value: ValidatedPlanTerms[] = [];
  for (const plan of plans) {
    const result = validatePlan(plan);
    if (!result.ok) return result;
    value.push(result.value);
  }
  return { ok: true, value };
}

export function validateContentPolicy(
  input: ContentPolicyInput,
): ValidationResult<ValidatedContentPolicy> {
  if (input.resourceKind !== "livestream" && input.resourceKind !== "vod") {
    return { ok: false, error: "invalid_resource_kind" };
  }
  if (
    input.policy !== "public" &&
    input.policy !== "members_only" &&
    input.policy !== "one_time_only" &&
    input.policy !== "members_or_one_time"
  ) {
    return { ok: false, error: "invalid_content_policy" };
  }
  if (input.resourceKind === "vod" && input.includesReplay !== undefined && input.includesReplay !== null) {
    return { ok: false, error: "replay_setting_requires_livestream" };
  }

  let amountUsdcUnits: bigint | null = null;
  if (ONE_TIME_POLICIES.has(input.policy)) {
    const amount = positiveUsdcUnits(input.amountUsdcUnits);
    if (!amount.ok) return amount;
    amountUsdcUnits = amount.value;
  } else if (input.amountUsdcUnits !== undefined && input.amountUsdcUnits !== null) {
    return { ok: false, error: "content_policy_does_not_sell_access" };
  }

  if (
    input.resourceKind === "livestream" &&
    input.includesReplay !== undefined &&
    typeof input.includesReplay !== "boolean"
  ) {
    return { ok: false, error: "invalid_replay_setting" };
  }

  return {
    ok: true,
    value: {
      resourceKind: input.resourceKind,
      policy: input.policy,
      amountUsdcUnits,
      includesReplay:
        input.resourceKind === "livestream"
          ? typeof input.includesReplay === "boolean"
            ? input.includesReplay
            : true
          : null,
    },
  };
}

function requiredText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validIsoTimestamp(value: unknown): value is string {
  return requiredText(value) && Number.isFinite(Date.parse(value));
}

export function validateChannelAccessGrant(
  input: ChannelAccessGrant,
): ValidationResult<ChannelAccessGrant> {
  const creator = normalizeWalletAddress(input.creatorId);
  if (!creator.ok) return creator;
  const member = normalizeWalletAddress(input.memberWallet);
  if (!member.ok) return member;
  if (!requiredText(input.id) || !requiredText(input.sourcePlanId) || !requiredText(input.sourcePaymentId)) {
    return { ok: false, error: "invalid_grant_source" };
  }
  if (!Number.isSafeInteger(input.sourcePlanRevision) || input.sourcePlanRevision <= 0) {
    return { ok: false, error: "invalid_plan_revision" };
  }
  if (!validIsoTimestamp(input.startsAt)) return { ok: false, error: "invalid_grant_start" };
  if (!(["permanent", "fixed_term", "recurring_term"] as ChannelGrantKind[]).includes(input.grantKind)) {
    return { ok: false, error: "invalid_grant_kind" };
  }
  if (input.grantKind === "permanent" && input.expiresAt !== null) {
    return { ok: false, error: "permanent_grant_has_expiry" };
  }
  if (input.grantKind !== "permanent") {
    if (!validIsoTimestamp(input.expiresAt) || Date.parse(input.expiresAt) <= Date.parse(input.startsAt)) {
      return { ok: false, error: "invalid_grant_expiry" };
    }
  }
  return {
    ok: true,
    value: { ...input, creatorId: creator.value, memberWallet: member.value },
  };
}

export function validateContentEntitlement(
  input: ContentEntitlement,
): ValidationResult<ContentEntitlement> {
  const creator = normalizeWalletAddress(input.creatorId);
  if (!creator.ok) return creator;
  const buyer = normalizeWalletAddress(input.buyerWallet);
  if (!buyer.ok) return buyer;
  if (
    !requiredText(input.id) ||
    !requiredText(input.resourceId) ||
    !requiredText(input.sourcePaymentId)
  ) {
    return { ok: false, error: "invalid_entitlement_source" };
  }
  if (input.resourceKind !== "livestream" && input.resourceKind !== "vod") {
    return { ok: false, error: "invalid_resource_kind" };
  }
  if (!Number.isSafeInteger(input.sourceOfferRevision) || input.sourceOfferRevision <= 0) {
    return { ok: false, error: "invalid_offer_revision" };
  }
  if (!validIsoTimestamp(input.settledAt)) return { ok: false, error: "invalid_settled_at" };
  if (input.resourceKind === "vod" && input.livestreamEventId !== undefined) {
    return { ok: false, error: "event_scope_requires_livestream" };
  }
  if (input.livestreamEventId !== undefined && !requiredText(input.livestreamEventId)) {
    return { ok: false, error: "invalid_livestream_event_id" };
  }
  return {
    ok: true,
    value: { ...input, creatorId: creator.value, buyerWallet: buyer.value },
  };
}
