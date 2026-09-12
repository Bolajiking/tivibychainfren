import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { contentPolicyRpcInput, inheritedContentPolicy, parseContentPolicyInput } from "@/lib/content-policies";
import type { ResourceKind } from "@/lib/types";

export async function publishCreatorContentPolicy(
  db: SupabaseClient,
  input: { creatorId: string; resourceKind: ResourceKind; resourceId: string; policyInput: unknown },
) {
  const prepared = await prepareCreatorContentPolicy(db, input);
  if (!prepared.ok) return prepared;
  const result = await db.rpc("publish_content_access_policy", contentPolicyRpcInput(
    input.creatorId,
    input.resourceKind,
    input.resourceId,
    prepared.policy,
  ));
  if (result.error) return { ok: false as const, error: "content_policy_update_failed" };
  return { ok: true as const, value: result.data, policy: prepared.policy };
}

/** Validate a creator policy without writing it, for transactional wrapper RPCs. */
export async function prepareCreatorContentPolicy(
  db: SupabaseClient,
  input: { creatorId: string; resourceKind: ResourceKind; resourceId: string; policyInput: unknown },
) {
  const activePlans = await db.from("channel_access_plans")
    .select("plan_id", { count: "exact", head: true })
    .eq("creator_id", input.creatorId)
    .eq("status", "active");
  if (activePlans.error) return { ok: false as const, error: "channel_default_unavailable" };
  const inherited = inheritedContentPolicy((activePlans.count ?? 0) > 0);
  const parsed = parseContentPolicyInput(input.policyInput, {
    resourceKind: input.resourceKind,
    inheritedPolicy: inherited,
  });
  if (!parsed.ok) return parsed;
  return { ok: true as const, policy: parsed.value };
}
