"use client";

import { getAccessToken } from "@/lib/auth/privy-bridge";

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
