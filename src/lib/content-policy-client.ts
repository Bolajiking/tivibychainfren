import { getAccessToken } from "@/lib/auth/privy-bridge";
import type { ContentPolicyRequest, PublicContentPolicy } from "@/lib/content-policies";
import type { ResourceKind } from "@/lib/types";

export async function getContentPolicy(kind: ResourceKind, resourceId: string): Promise<PublicContentPolicy | null> {
  const response = await fetch(policyPath(kind, resourceId), { cache: "no-store" });
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.ok !== true) return null;
  return data.policy as PublicContentPolicy;
}

export async function updateContentPolicy(
  kind: ResourceKind,
  resourceId: string,
  policy: ContentPolicyRequest,
  walletAddress: string,
): Promise<PublicContentPolicy> {
  const token = await getAccessToken();
  const headers = new Headers({ "content-type": "application/json", "x-tvinbio-wallet": walletAddress.toLowerCase() });
  if (token) headers.set("authorization", `Bearer ${token}`);
  const response = await fetch(policyPath(kind, resourceId), {
    method: "PATCH",
    headers,
    body: JSON.stringify({ ...policy, walletAddress }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.ok !== true) throw new Error(data?.error ?? "content_policy_update_failed");
  return data.policy as PublicContentPolicy;
}

export async function replaceCanonicalReplay(
  livestreamResourceId: string,
  replayId: string,
  walletAddress: string,
): Promise<PublicContentPolicy> {
  const token = await getAccessToken();
  const headers = new Headers({ "content-type": "application/json", "x-tvinbio-wallet": walletAddress.toLowerCase() });
  if (token) headers.set("authorization", `Bearer ${token}`);
  const response = await fetch(policyPath("livestream", livestreamResourceId), {
    method: "PATCH",
    headers,
    body: JSON.stringify({ action: "replace_canonical_replay", replayId, walletAddress }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.ok !== true) throw new Error(data?.error ?? "canonical_replay_update_failed");
  return data.policy as PublicContentPolicy;
}

function policyPath(kind: ResourceKind, resourceId: string) {
  return `/api/content/${kind}/${encodeURIComponent(resourceId)}/policy`;
}
