"use client";

import { getAccessToken } from "@/lib/auth/privy-bridge";

export async function requestChannelTransition(input: { creatorUsername: string; planId: string; revision: number }) {
  const token = await getAccessToken();
  if (!token) throw new Error("unauthorized");
  const response = await fetch(`/api/channels/${encodeURIComponent(input.creatorUsername)}/access`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ targetPlanId: input.planId, targetRevision: input.revision }),
  });
  const result = await response.json().catch(() => null) as { ok?: boolean; transition?: { starts_at?: string }; error?: string } | null;
  if (!response.ok || result?.ok !== true || !result.transition) throw new Error(result?.error ?? "transition_failed");
  const startsAt = new Date(result.transition.starts_at ?? Date.now());
  if (Number.isNaN(startsAt.getTime())) throw new Error("transition_failed");
  return { startsAt };
}

export async function createRecurringAgreement(input: {
  creatorUsername: string;
  planId: string;
  revision: number;
  subscriptionId: string;
  payerAddress: string;
}) {
  const token = await getAccessToken();
  if (!token) throw new Error("unauthorized");
  const response = await fetch("/api/memberships/agreements", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(input),
  });
  const result = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok || result?.ok !== true) throw new Error(typeof result?.error === "string" ? result.error : "agreement_failed");
  return { agreementId: String(result.agreementId), state: String(result.state) };
}

export async function cancelRecurringAgreement(agreementId: string) {
  const token = await getAccessToken();
  if (!token) throw new Error("unauthorized");
  const response = await fetch(`/api/memberships/agreements/${encodeURIComponent(agreementId)}/cancel`, {
    method: "POST", headers: { authorization: `Bearer ${token}` },
  });
  const result = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok && response.status !== 202) throw new Error(typeof result?.error === "string" ? result.error : "cancellation_failed");
  return result;
}
