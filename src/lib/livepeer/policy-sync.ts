import type { ViewMode } from "@/lib/types";

const LIVEPEER_API = "https://livepeer.studio/api";

export type LivepeerPlaybackPolicy = { type: string; [key: string]: unknown };

export function requiresJwtPolicyUpgrade(currentMode: ViewMode, nextMode: ViewMode, providerId: string): boolean {
  return currentMode === "free" && nextMode !== "free" && Boolean(providerId);
}

/** Enforce JWT before committing a free-to-paid database transition. */
export async function ensureJwtPlaybackPolicy({
  kind,
  providerId,
  apiKey = process.env.LIVEPEER_API_KEY ?? "",
  fetcher = fetch,
}: {
  kind: "stream" | "asset";
  providerId: string;
  apiKey?: string;
  fetcher?: typeof fetch;
}): Promise<LivepeerPlaybackPolicy | null> {
  if (!apiKey) throw new Error("livepeer_policy_unconfigured");
  const current = await providerPolicyRequest(kind, providerId, "GET", apiKey, fetcher);
  const original = asPlaybackPolicy(current?.playbackPolicy) ?? { type: "public" };
  if (original.type === "jwt") return null;
  await providerPolicyRequest(kind, providerId, "PATCH", apiKey, fetcher, { playbackPolicy: { type: "jwt" } });
  return original;
}

async function providerPolicyRequest(
  kind: "stream" | "asset",
  providerId: string,
  method: "GET" | "PATCH",
  apiKey: string,
  fetcher: typeof fetch,
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await fetcher(`${LIVEPEER_API}/${kind}/${encodeURIComponent(providerId)}`, {
    method,
    headers: { authorization: `Bearer ${apiKey}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const value = await response.json().catch(() => null);
  if (!response.ok) throw new Error("livepeer_policy_update_failed");
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function asPlaybackPolicy(value: unknown): LivepeerPlaybackPolicy | null {
  if (!value || typeof value !== "object") return null;
  const type = (value as Record<string, unknown>).type;
  return typeof type === "string" ? { ...(value as Record<string, unknown>), type } : null;
}
