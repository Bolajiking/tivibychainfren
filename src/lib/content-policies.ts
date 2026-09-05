import { parseUsdcUnitsDto, validateContentPolicy } from "@/lib/access-model";
import type { ContentAccessPolicy, ResourceKind, UsdcUnitsDto, ValidationResult } from "@/lib/types";

export type ContentPolicyChoice = "inherited" | ContentAccessPolicy;

export interface ContentPolicyInput {
  policy: ContentAccessPolicy;
  amountUsdcUnits: bigint | null;
  includesReplay: boolean | null;
}

export interface ContentPolicyRevision {
  offerRevision: number;
  policy: ContentAccessPolicy;
  amountUsdcUnits: UsdcUnitsDto | null;
  includesReplay: boolean | null;
  livestreamEventId: string | null;
  canonicalReplayId: string | null;
}

export interface PublicContentPolicy {
  resourceKind: ResourceKind;
  resourceId: string;
  policy: ContentAccessPolicy | null;
  amountUsdcUnits: UsdcUnitsDto | null;
  includesReplay: boolean | null;
  canonicalReplayId: string | null;
  offerRevision: number;
  resolutionState: "active" | "legacy_only";
}

export interface ContentPolicyRequest {
  policy: ContentPolicyChoice;
  amountUsdcUnits?: string;
  includesReplay?: boolean;
}

const CONTENT_POLICIES = new Set<ContentAccessPolicy>([
  "public",
  "members_only",
  "one_time_only",
  "members_or_one_time",
]);
const SERVER_OWNED_FIELDS = [
  "creatorId",
  "creator_id",
  "livestreamEventId",
  "livestream_event_id",
  "canonicalReplayId",
  "canonical_replay_id",
];

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function inheritedContentPolicy(channelHasPaidPlans: boolean): ContentAccessPolicy {
  return channelHasPaidPlans ? "members_only" : "public";
}

export function parseContentPolicyInput(
  input: unknown,
  context: { resourceKind: ResourceKind; inheritedPolicy: ContentAccessPolicy },
): ValidationResult<ContentPolicyInput> {
  const record = recordOf(input);
  if (!record) return { ok: false, error: "invalid_content_policy_input" };
  if (SERVER_OWNED_FIELDS.some((field) => Object.prototype.hasOwnProperty.call(record, field))) {
    return { ok: false, error: "server_owned_content_identity" };
  }
  const selected = record.policy === undefined || record.policy === "inherited"
    ? context.inheritedPolicy
    : record.policy;
  if (!CONTENT_POLICIES.has(selected as ContentAccessPolicy)) {
    return { ok: false, error: "invalid_content_policy" };
  }

  let amountUsdcUnits: bigint | null = null;
  if (selected === "one_time_only" || selected === "members_or_one_time") {
    const amount = parseUsdcUnitsDto(record.amountUsdcUnits);
    if (!amount.ok) return amount;
    amountUsdcUnits = amount.value;
  } else if (record.amountUsdcUnits !== undefined && record.amountUsdcUnits !== null) {
    return { ok: false, error: "content_policy_does_not_sell_access" };
  }

  const validated = validateContentPolicy({
    resourceKind: context.resourceKind,
    policy: selected,
    amountUsdcUnits,
    ...(record.includesReplay !== undefined ? { includesReplay: record.includesReplay } : {}),
  });
  if (!validated.ok) return validated;
  return {
    ok: true,
    value: {
      policy: validated.value.policy,
      amountUsdcUnits: validated.value.amountUsdcUnits,
      includesReplay: validated.value.includesReplay,
    },
  };
}

export function nextContentPolicyRevision(
  current: { offerRevision: number; livestreamEventId: string | null; canonicalReplayId: string | null },
  input: ContentPolicyInput,
  resourceKind: ResourceKind,
): ContentPolicyRevision {
  return {
    offerRevision: current.offerRevision + 1,
    policy: input.policy,
    amountUsdcUnits: input.amountUsdcUnits === null ? null : input.amountUsdcUnits.toString() as UsdcUnitsDto,
    includesReplay: resourceKind === "livestream" ? input.includesReplay : null,
    livestreamEventId: resourceKind === "livestream" ? current.livestreamEventId : null,
    canonicalReplayId: resourceKind === "livestream" ? current.canonicalReplayId : null,
  };
}

export function contentPolicyRpcInput(
  creatorId: string,
  resourceKind: ResourceKind,
  resourceId: string,
  input: ContentPolicyInput,
) {
  return {
    p_creator_id: creatorId.toLowerCase(),
    p_resource_kind: resourceKind,
    p_resource_id: resourceId,
    p_policy: input.policy,
    p_amount_usdc_units: input.amountUsdcUnits?.toString() ?? null,
    p_includes_replay: input.includesReplay,
  };
}
